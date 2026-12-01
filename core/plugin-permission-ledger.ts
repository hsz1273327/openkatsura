/**
 * PluginPermissionLedger — Per-plugin, per-capability persistent grant ledger
 * for OpenKatsura Plugin Protocol 1.1.
 *
 * All capabilities are Default Deny: only an explicit `"allowed"` record grants
 * a capability. Absence of a record, `"denied"`, or an unknown capability all
 * resolve to not granted.
 */
import {
  PLUGIN_CAPABILITY_1_1_BY_ID,
  PLUGIN_CAPABILITY_1_1_SET,
  type PluginCapability11,
} from "../packages/plugin-protocol/src/index.ts";
import { appendSecurityAuditEvent } from "./security-audit-log.ts";

export type PluginPermissionDecision = "allowed" | "denied";

export interface PluginPermissionRecord {
  decision: PluginPermissionDecision;
  updatedAt: string;
  pluginVersion?: string | null;
}

export interface PluginPermissionEntry {
  pluginVersion?: string | null;
  grants: Record<string, PluginPermissionRecord>;
}

export type PluginPermissionMap = Record<string, PluginPermissionEntry>;

export interface PluginPermissionReconcileResult {
  pluginId: string;
  pluginVersion: string | null;
  addedCapabilities: PluginCapability11[];
  removedCapabilities: string[];
  pendingCapabilities: PluginCapability11[];
}

export interface PluginPermissionLedgerOptions {
  preferencesManager?: {
    getPluginPermissions?: () => PluginPermissionMap;
    savePluginPermissions?: (map: PluginPermissionMap) => PluginPermissionMap;
  } | null;
  hanakoHome?: string | null;
  now?: () => Date;
}

function normalizePluginId(pluginId: unknown): string {
  const id = typeof pluginId === "string" ? pluginId.trim() : "";
  if (!id) throw new Error("pluginId is required");
  return id;
}

type CodedHttpError = Error & { status?: number; code?: string };

function assertKnownCapability(capability: unknown): PluginCapability11 {
  const cap = typeof capability === "string" ? capability.trim() : "";
  if (!cap || !PLUGIN_CAPABILITY_1_1_SET.has(cap)) {
    const err: CodedHttpError = new Error(`Unknown Plugin Protocol 1.1 capability: "${cap}"`);
    err.status = 400;
    err.code = "UNKNOWN_CAPABILITY";
    throw err;
  }
  return cap as PluginCapability11;
}

function cloneEntry(entry: PluginPermissionEntry | undefined): PluginPermissionEntry {
  const grants: Record<string, PluginPermissionRecord> = {};
  if (entry?.grants && typeof entry.grants === "object") {
    for (const [cap, rec] of Object.entries(entry.grants)) {
      if (!rec || (rec.decision !== "allowed" && rec.decision !== "denied")) continue;
      grants[cap] = {
        decision: rec.decision,
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
        ...(rec.pluginVersion ? { pluginVersion: rec.pluginVersion } : {}),
      };
    }
  }
  return {
    ...(entry?.pluginVersion ? { pluginVersion: entry.pluginVersion } : {}),
    grants,
  };
}

function cloneMap(raw: unknown): PluginPermissionMap {
  const result: PluginPermissionMap = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result;
  for (const [pluginId, entry] of Object.entries(raw as Record<string, PluginPermissionEntry>)) {
    if (!pluginId.trim() || !entry || typeof entry !== "object") continue;
    result[pluginId] = cloneEntry(entry);
  }
  return result;
}

export class PluginPermissionLedger {
  declare _prefs: PluginPermissionLedgerOptions["preferencesManager"];
  declare _hanakoHome: string | null;
  declare _now: () => Date;
  declare _memory: PluginPermissionMap;

  constructor(opts: PluginPermissionLedgerOptions = {}) {
    this._prefs = opts.preferencesManager ?? null;
    this._hanakoHome = opts.hanakoHome ?? null;
    this._now = opts.now ?? (() => new Date());
    this._memory = {};
  }

  _readAll(): PluginPermissionMap {
    if (typeof this._prefs?.getPluginPermissions === "function") {
      return cloneMap(this._prefs.getPluginPermissions());
    }
    return cloneMap(this._memory);
  }

  _writeAll(next: PluginPermissionMap): PluginPermissionMap {
    const normalized = cloneMap(next);
    if (typeof this._prefs?.savePluginPermissions === "function") {
      return cloneMap(this._prefs.savePluginPermissions(normalized));
    }
    this._memory = normalized;
    return cloneMap(this._memory);
  }

  _audit(action: string, pluginId: string, metadata: Record<string, unknown>, actor?: Record<string, unknown> | null) {
    if (!this._hanakoHome) return;
    try {
      appendSecurityAuditEvent(this._hanakoHome, {
        action,
        target: `plugin.permissions.${pluginId}`,
        result: "success",
        actor: actor || null,
        metadata,
      });
    } catch {
      // Best-effort audit write; never block ledger mutations
    }
  }

  query(pluginId: string, capability: string): PluginPermissionRecord | null {
    const id = typeof pluginId === "string" ? pluginId.trim() : "";
    const cap = typeof capability === "string" ? capability.trim() : "";
    if (!id || !cap) return null;
    const all = this._readAll();
    const rec = all[id]?.grants?.[cap];
    if (!rec || (rec.decision !== "allowed" && rec.decision !== "denied")) return null;
    return { ...rec };
  }

  isGranted(pluginId: string, capability: string): boolean {
    if (!PLUGIN_CAPABILITY_1_1_SET.has(capability)) return false;
    return this.query(pluginId, capability)?.decision === "allowed";
  }

  getPluginPermissions(pluginId: string): PluginPermissionEntry & { pluginId: string } {
    const id = normalizePluginId(pluginId);
    const all = this._readAll();
    const entry = cloneEntry(all[id]);
    return {
      pluginId: id,
      ...entry,
    };
  }

  listAll(): PluginPermissionMap {
    return this._readAll();
  }

  setDecision(
    pluginId: string,
    capability: string,
    decision: PluginPermissionDecision,
    opts: { pluginVersion?: string | null; actor?: Record<string, unknown> | null } = {},
  ): PluginPermissionRecord {
    const id = normalizePluginId(pluginId);
    const cap = assertKnownCapability(capability);
    if (decision !== "allowed" && decision !== "denied") {
      const err: CodedHttpError = new Error(`Invalid permission decision: "${String(decision)}"`);
      err.status = 400;
      err.code = "INVALID_DECISION";
      throw err;
    }

    const all = this._readAll();
    const entry = cloneEntry(all[id]);
    const record: PluginPermissionRecord = {
      decision,
      updatedAt: this._now().toISOString(),
      ...(opts.pluginVersion ? { pluginVersion: opts.pluginVersion } : {}),
    };
    entry.grants[cap] = record;
    if (opts.pluginVersion) {
      entry.pluginVersion = opts.pluginVersion;
    }
    all[id] = entry;
    this._writeAll(all);

    this._audit(
      decision === "allowed" ? "settings.plugin.permission.grant" : "settings.plugin.permission.deny",
      id,
      { pluginId: id, capability: cap, decision, pluginVersion: opts.pluginVersion ?? null },
      opts.actor,
    );
    return { ...record };
  }

  grant(
    pluginId: string,
    capability: string,
    opts: { pluginVersion?: string | null; actor?: Record<string, unknown> | null } = {},
  ): PluginPermissionRecord {
    return this.setDecision(pluginId, capability, "allowed", opts);
  }

  deny(
    pluginId: string,
    capability: string,
    opts: { pluginVersion?: string | null; actor?: Record<string, unknown> | null } = {},
  ): PluginPermissionRecord {
    return this.setDecision(pluginId, capability, "denied", opts);
  }

  revoke(
    pluginId: string,
    capability: string,
    opts: { actor?: Record<string, unknown> | null } = {},
  ): boolean {
    const id = normalizePluginId(pluginId);
    const cap = assertKnownCapability(capability);
    const all = this._readAll();
    if (!all[id]?.grants?.[cap]) return false;
    delete all[id].grants[cap];
    this._writeAll(all);

    this._audit(
      "settings.plugin.permission.revoke",
      id,
      { pluginId: id, capability: cap },
      opts.actor,
    );
    return true;
  }

  clearPlugin(pluginId: string, opts: { actor?: Record<string, unknown> | null } = {}): boolean {
    const id = normalizePluginId(pluginId);
    const all = this._readAll();
    if (!all[id]) return false;
    delete all[id];
    this._writeAll(all);

    this._audit(
      "settings.plugin.permission.clear",
      id,
      { pluginId: id },
      opts.actor,
    );
    return true;
  }

  /**
   * Reconcile persisted grants when a plugin is installed or upgraded:
   * - Removes grants for capabilities no longer declared by the plugin.
   * - Preserves existing grants for capabilities still declared.
   * - Never auto-grants newly added capabilities (returned in `pendingCapabilities`).
   */
  reconcilePluginVersion(
    pluginId: string,
    nextVersion: string | null,
    declaredCapabilities: readonly string[],
  ): PluginPermissionReconcileResult {
    const id = normalizePluginId(pluginId);
    const declaredSet = new Set<PluginCapability11>();
    for (const rawCap of declaredCapabilities || []) {
      if (typeof rawCap === "string" && PLUGIN_CAPABILITY_1_1_SET.has(rawCap)) {
        declaredSet.add(rawCap as PluginCapability11);
      }
    }

    const all = this._readAll();
    const hadEntry = Boolean(all[id]);
    const entry = cloneEntry(all[id]);
    const removedCapabilities: string[] = [];
    for (const existingCap of Object.keys(entry.grants)) {
      if (!declaredSet.has(existingCap as PluginCapability11)) {
        delete entry.grants[existingCap];
        removedCapabilities.push(existingCap);
      }
    }

    const addedCapabilities: PluginCapability11[] = [];
    const pendingCapabilities: PluginCapability11[] = [];
    for (const cap of declaredSet) {
      const rec = entry.grants[cap];
      if (!rec) {
        addedCapabilities.push(cap);
        pendingCapabilities.push(cap);
      } else if (rec.decision !== "allowed") {
        pendingCapabilities.push(cap);
      }
    }

    const versionChanged = (entry.pluginVersion || null) !== (nextVersion || null);
    if (nextVersion) entry.pluginVersion = nextVersion;
    if (hadEntry || removedCapabilities.length > 0 || versionChanged) {
      all[id] = entry;
      this._writeAll(all);
    }

    return {
      pluginId: id,
      pluginVersion: nextVersion || null,
      addedCapabilities,
      removedCapabilities,
      pendingCapabilities,
    };
  }

  describePluginCapabilities(pluginId: string, declaredCapabilities: readonly string[] = []) {
    const entry = this.getPluginPermissions(pluginId);
    const items = [];
    const seen = new Set<string>();
    for (const rawCap of declaredCapabilities) {
      if (typeof rawCap !== "string" || !PLUGIN_CAPABILITY_1_1_SET.has(rawCap) || seen.has(rawCap)) continue;
      seen.add(rawCap);
      const cap = rawCap as PluginCapability11;
      const spec = PLUGIN_CAPABILITY_1_1_BY_ID.get(cap)!;
      const record = entry.grants[cap] || null;
      items.push({
        capability: cap,
        group: spec.group,
        risk: spec.risk,
        requiresRestartOnChange: spec.requiresRestartOnChange === true,
        summaryEn: spec.summaryEn,
        summaryZh: spec.summaryZh,
        decision: record?.decision ?? null,
        granted: record?.decision === "allowed",
        updatedAt: record?.updatedAt ?? null,
      });
    }
    return {
      pluginId: entry.pluginId,
      pluginVersion: entry.pluginVersion ?? null,
      capabilities: items,
      grants: entry.grants,
      pendingCapabilities: items.filter((item) => !item.granted).map((item) => item.capability),
    };
  }
}
