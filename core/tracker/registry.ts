/**
 * WorkTrackerRegistry (`core/tracker/registry.ts`)
 *
 * Manages:
 *   1. Pluggable WorkTracker adapters (built-in `local` + Plugin Protocol 1.1 adapters)
 *      with ownership enforcement and automatic plugin-unload cleanup.
 *   2. Persistent project/workspace tracker bindings (`work-trackers/bindings.json`).
 *   3. Owner-only secret credentials (`work-trackers/credentials.json` via `writeSecretFileSync`),
 *      never exposed in plaintext through public binding APIs.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteSync } from "../../shared/safe-fs.ts";
import { writeSecretFileSync } from "../../shared/secret-fs.ts";
import { createLocalWorkTrackerAdapter } from "./local-adapter.ts";
import {
  validateWorkTrackerAdapter,
  type WorkTrackerAdapter,
  type WorkTrackerAdapterSummary,
  type WorkTrackerBinding,
  type WorkTrackerCallContext,
  type WorkTrackerCredentials,
} from "./types.ts";

export interface CreateBindingInput {
  id?: string;
  projectKey: string;
  adapterId: string;
  displayName?: string;
  config?: Record<string, unknown>;
  credentials?: WorkTrackerCredentials;
  enabled?: boolean;
}

export interface UpdateBindingPatch {
  displayName?: string;
  config?: Record<string, unknown>;
  credentials?: WorkTrackerCredentials | null;
  enabled?: boolean;
}

interface StoredBinding {
  id: string;
  projectKey: string;
  adapterId: string;
  displayName: string;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export class WorkTrackerRegistry {
  private readonly _baseDir: string;
  private readonly _bindingsPath: string;
  private readonly _credentialsPath: string;
  private readonly _adapters = new Map<string, WorkTrackerAdapter>();
  private readonly _bindings = new Map<string, StoredBinding>();
  private readonly _credentials = new Map<string, WorkTrackerCredentials>();

  constructor(opts: { hanakoHome: string }) {
    if (!opts?.hanakoHome) {
      throw new Error("WorkTrackerRegistry requires hanakoHome");
    }
    this._baseDir = path.join(opts.hanakoHome, "work-trackers");
    this._bindingsPath = path.join(this._baseDir, "bindings.json");
    this._credentialsPath = path.join(this._baseDir, "credentials.json");

    // Always register built-in local adapter
    const localAdapter = createLocalWorkTrackerAdapter({ baseDir: this._baseDir });
    this._adapters.set(localAdapter.id, localAdapter);

    this._loadFromDisk();
  }

  // ── Adapter Management ──────────────────────────────────────────────────────

  registerAdapter(
    adapter: WorkTrackerAdapter,
    options: { pluginId?: string | null } = {},
  ): void {
    const check = validateWorkTrackerAdapter(adapter);
    if (!check.ok) {
      throw new Error("error" in check ? check.error : "Invalid WorkTracker adapter.");
    }
    const id = adapter.id.trim();
    if (id === "local") {
      throw new Error('Cannot override built-in "local" WorkTracker adapter.');
    }
    const callerPluginId = options.pluginId ?? adapter.pluginId ?? null;
    const existing = this._adapters.get(id);
    if (existing) {
      if (existing.kind === "builtin") {
        throw new Error(`Cannot override built-in WorkTracker adapter "${id}".`);
      }
      if (callerPluginId && existing.pluginId && existing.pluginId !== callerPluginId) {
        throw new Error(
          `WorkTracker adapter "${id}" is owned by plugin "${existing.pluginId}" and cannot be overwritten by "${callerPluginId}".`,
        );
      }
    }
    this._adapters.set(id, {
      ...adapter,
      id,
      kind: callerPluginId ? "plugin" : adapter.kind || "plugin",
      pluginId: callerPluginId,
    });
  }

  unregisterAdapter(
    adapterId: string,
    options: { pluginId?: string | null } = {},
  ): boolean {
    const id = String(adapterId || "").trim();
    const existing = this._adapters.get(id);
    if (!existing) return false;
    if (existing.kind === "builtin") {
      throw new Error(`Cannot unregister built-in WorkTracker adapter "${id}".`);
    }
    if (options.pluginId && existing.pluginId && existing.pluginId !== options.pluginId) {
      throw new Error(
        `WorkTracker adapter "${id}" is owned by plugin "${existing.pluginId}" and cannot be unregistered by "${options.pluginId}".`,
      );
    }
    return this._adapters.delete(id);
  }

  unregisterAdaptersByPlugin(pluginId: string): string[] {
    const removed: string[] = [];
    for (const [id, adapter] of this._adapters.entries()) {
      if (adapter.kind === "plugin" && adapter.pluginId === pluginId) {
        this._adapters.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  getAdapter(adapterId: string): WorkTrackerAdapter | null {
    return this._adapters.get(String(adapterId || "").trim()) || null;
  }

  listAdapters(): WorkTrackerAdapterSummary[] {
    return [...this._adapters.values()].map((a) => ({
      id: a.id,
      displayName: a.displayName || a.id,
      kind: a.kind,
      pluginId: a.pluginId ?? null,
      description: a.description || "",
      supportsWatch: typeof a.watchChanges === "function",
      ...(a.configSchema ? { configSchema: structuredClone(a.configSchema) } : {}),
    }));
  }

  // ── Binding & Credential Management ─────────────────────────────────────────

  listBindings(filter: { projectKey?: string; adapterId?: string } = {}): WorkTrackerBinding[] {
    const projectKey = typeof filter.projectKey === "string" ? filter.projectKey.trim() : "";
    const adapterId = typeof filter.adapterId === "string" ? filter.adapterId.trim() : "";
    const out: WorkTrackerBinding[] = [];
    for (const stored of this._bindings.values()) {
      if (projectKey && stored.projectKey !== projectKey) continue;
      if (adapterId && stored.adapterId !== adapterId) continue;
      out.push(this._toPublicBinding(stored));
    }
    return out;
  }

  getBinding(bindingId: string): WorkTrackerBinding | null {
    const stored = this._bindings.get(String(bindingId || "").trim());
    return stored ? this._toPublicBinding(stored) : null;
  }

  createBinding(input: CreateBindingInput): WorkTrackerBinding {
    const projectKey = typeof input?.projectKey === "string" ? input.projectKey.trim() : "";
    const adapterId = typeof input?.adapterId === "string" ? input.adapterId.trim() : "";
    if (!projectKey) throw new Error("Binding requires a non-empty projectKey.");
    if (!adapterId) throw new Error("Binding requires a non-empty adapterId.");
    if (!this._adapters.has(adapterId)) {
      throw new Error(`Unknown WorkTracker adapter: "${adapterId}".`);
    }

    const id = (typeof input.id === "string" && input.id.trim())
      || `trk_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    if (FORBIDDEN_BINDING_IDS.has(id)) {
      throw new Error(`Invalid WorkTracker binding id: "${id}".`);
    }
    if (this._bindings.has(id)) {
      throw new Error(`WorkTracker binding "${id}" already exists.`);
    }

    const now = new Date().toISOString();
    const stored: StoredBinding = {
      id,
      projectKey,
      adapterId,
      displayName: (typeof input.displayName === "string" && input.displayName.trim()) || `${adapterId}:${projectKey}`,
      config: sanitizeNonSecretConfig(input.config),
      enabled: input.enabled !== false,
      createdAt: now,
      updatedAt: now,
    };

    this._bindings.set(id, stored);
    if (input.credentials && hasNonEmptyCredentials(input.credentials)) {
      this._credentials.set(id, cleanCredentials(input.credentials));
      this._saveCredentials();
    }
    this._saveBindings();
    return this._toPublicBinding(stored);
  }

  updateBinding(bindingId: string, patch: UpdateBindingPatch): WorkTrackerBinding {
    const id = String(bindingId || "").trim();
    const existing = this._bindings.get(id);
    if (!existing) {
      throw new Error(`WorkTracker binding not found: "${id}".`);
    }
    if (typeof patch.displayName === "string" && patch.displayName.trim()) {
      existing.displayName = patch.displayName.trim();
    }
    if (patch.config && typeof patch.config === "object" && !Array.isArray(patch.config)) {
      existing.config = { ...existing.config, ...sanitizeNonSecretConfig(patch.config) };
    }
    if (typeof patch.enabled === "boolean") {
      existing.enabled = patch.enabled;
    }
    if (patch.credentials === null) {
      this._credentials.delete(id);
      this._saveCredentials();
    } else if (patch.credentials && typeof patch.credentials === "object") {
      if (hasNonEmptyCredentials(patch.credentials)) {
        this._credentials.set(id, cleanCredentials(patch.credentials));
      } else {
        this._credentials.delete(id);
      }
      this._saveCredentials();
    }
    existing.updatedAt = new Date().toISOString();
    this._saveBindings();
    return this._toPublicBinding(existing);
  }

  deleteBinding(bindingId: string): boolean {
    const id = String(bindingId || "").trim();
    const deleted = this._bindings.delete(id);
    if (!deleted) return false;
    if (this._credentials.delete(id)) {
      this._saveCredentials();
    }
    this._saveBindings();
    return true;
  }

  /**
   * Resolves a binding, its registered adapter, and its runtime call context
   * (with decrypted/loaded owner-only credentials) for internal execution.
   */
  resolveExecution(bindingId: string): {
    binding: WorkTrackerBinding;
    adapter: WorkTrackerAdapter;
    context: WorkTrackerCallContext;
  } {
    const stored = this._bindings.get(String(bindingId || "").trim());
    if (!stored) {
      throw new Error(`WorkTracker binding not found: "${bindingId}".`);
    }
    const adapter = this._adapters.get(stored.adapterId);
    if (!adapter) {
      throw new Error(`WorkTracker adapter "${stored.adapterId}" is not loaded.`);
    }
    const creds = this._credentials.get(stored.id) || {};
    return {
      binding: this._toPublicBinding(stored),
      adapter,
      context: { credentials: { ...creds } },
    };
  }

  // ── Internal Persistence ────────────────────────────────────────────────────

  private _toPublicBinding(stored: StoredBinding): WorkTrackerBinding {
    return {
      ...structuredClone(stored),
      hasCredentials: this._credentials.has(stored.id),
    };
  }

  private _loadFromDisk(): void {
    if (fs.existsSync(this._bindingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this._bindingsPath, "utf-8")) as {
          bindings?: StoredBinding[];
        };
        for (const item of parsed.bindings || []) {
          if (item?.id && item?.projectKey && item?.adapterId) {
            this._bindings.set(item.id, item);
          }
        }
      } catch {
        // Corrupted bindings file starts empty without crashing startup
      }
    }

    if (fs.existsSync(this._credentialsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this._credentialsPath, "utf-8")) as Record<
          string,
          WorkTrackerCredentials
        >;
        for (const [id, creds] of Object.entries(parsed || {})) {
          if (creds && typeof creds === "object" && hasNonEmptyCredentials(creds)) {
            this._credentials.set(id, cleanCredentials(creds));
          }
        }
      } catch {
        // Ignore unreadable credentials file at startup
      }
    }
  }

  private _saveBindings(): void {
    fs.mkdirSync(this._baseDir, { recursive: true });
    const payload = {
      version: 1,
      bindings: [...this._bindings.values()],
    };
    atomicWriteSync(this._bindingsPath, JSON.stringify(payload, null, 2) + "\n");
  }

  private _saveCredentials(): void {
    fs.mkdirSync(this._baseDir, { recursive: true });
    const obj: Record<string, WorkTrackerCredentials> = Object.create(null);
    for (const [id, creds] of this._credentials.entries()) {
      if (FORBIDDEN_BINDING_IDS.has(id)) continue;
      obj[id] = creds;
    }
    writeSecretFileSync(this._credentialsPath, JSON.stringify(obj, null, 2) + "\n");
  }
}

const SECRET_CONFIG_KEYS = new Set(["token", "apiKey", "api_key", "password", "secret"]);
const FORBIDDEN_BINDING_IDS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeNonSecretConfig(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (SECRET_CONFIG_KEYS.has(k) || FORBIDDEN_BINDING_IDS.has(k)) continue;
    clean[k] = structuredClone(v);
  }
  return { ...clean };
}

function cleanCredentials(raw: WorkTrackerCredentials): WorkTrackerCredentials {
  const out: WorkTrackerCredentials = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_BINDING_IDS.has(k)) continue;
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

function hasNonEmptyCredentials(raw: WorkTrackerCredentials): boolean {
  return Object.values(raw).some((v) => typeof v === "string" && v.trim().length > 0);
}
