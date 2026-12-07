import { createModuleLogger } from "../lib/debug-log.ts";
import {
  normalizeProviderClass,
  normalizeProviderRuntimePolicy,
} from "./provider-types.ts";

const log = createModuleLogger("provider-bus");

export interface ProviderBusEventBus {
  handle: (
    type: string,
    handler: (
      payload?: Record<string, unknown>,
      requestContext?: { caller?: { pluginId?: string } | null } | null,
    ) => unknown,
  ) => (() => void) | void;
  subscribe?: (
    listener: (event: { type?: string; pluginId?: string } | null | undefined) => void,
    filter?: { types?: string[] | Set<string> },
  ) => (() => void) | void;
}

export interface ProviderRegistryLike {
  get(id: string): Record<string, unknown> | null;
  getAll(): Map<string, Record<string, unknown>>;
  getPluginContribution?(id: string): Record<string, unknown> | null;
  registerProviderContribution(plugin: Record<string, unknown>): void;
  unregisterProviderContribution?(
    providerId: string,
    options?: { pluginId?: string | null },
  ): boolean;
  unregisterProviderContributionsByPlugin?(pluginId: string): string[];
  reload(): void;
}

export interface RegisterProviderBusOptions {
  getProviderRegistry: () => ProviderRegistryLike | null | undefined;
  onProvidersChanged?: () => void | Promise<void>;
}

function getCallerPluginId(
  requestContext: { caller?: { pluginId?: string } | null } | null | undefined,
): string | null {
  const raw = requestContext?.caller?.pluginId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/**
 * Registers EventBus handlers enabling Plugin Protocol 1.1 plugins (with `app/provider.provide`)
 * to register, unregister, and list typed providers (`cloud-api` | `local-runtime`) at runtime,
 * with automatic cleanup when `plugin_unloaded` fires.
 */
export function registerProviderBusHandlers(
  eventBus: ProviderBusEventBus | null | undefined,
  options: RegisterProviderBusOptions,
): () => void {
  if (!eventBus || typeof eventBus.handle !== "function") return () => {};

  const { getProviderRegistry, onProvidersChanged } = options;
  const cleanups: Array<(() => void) | void> = [];

  cleanups.push(
    eventBus.handle("provider:register", async (payload = {}, requestContext = null) => {
      try {
        const registry = getProviderRegistry();
        if (!registry) return { ok: false, error: "ProviderRegistry is unavailable." };

        const rawProvider = payload?.provider;
        if (!rawProvider || typeof rawProvider !== "object" || Array.isArray(rawProvider)) {
          return { ok: false, error: 'Payload must include a "provider" object.' };
        }
        const provider = rawProvider as Record<string, unknown>;
        const id = typeof provider.id === "string" ? provider.id.trim() : "";
        if (!id) {
          return { ok: false, error: "Provider requires a non-empty id." };
        }

        const callerPluginId = getCallerPluginId(requestContext);
        const existing = registry.get(id);
        if (existing) {
          if (existing.isBuiltin) {
            return { ok: false, error: `Cannot override built-in provider "${id}".` };
          }
          const existingSource = existing.source as { pluginId?: string | null } | undefined;
          const existingOwner = existingSource?.pluginId ?? null;
          if (callerPluginId && existingOwner !== callerPluginId) {
            return {
              ok: false,
              error: `Provider "${id}" is owned by ${existingOwner ? `plugin "${existingOwner}"` : "host"} and cannot be overwritten by plugin "${callerPluginId}".`,
            };
          }
        }

        const providerClass = normalizeProviderClass(provider.providerClass, {
          runtime: (provider.runtime as { kind?: unknown } | null) ?? null,
          baseUrl: provider.defaultBaseUrl,
          authType: provider.authType,
        });
        const runtimePolicy = normalizeProviderRuntimePolicy(provider.runtimePolicy, providerClass);

        const contribution: Record<string, unknown> = {
          ...provider,
          id,
          providerClass,
          runtimePolicy,
          ...(callerPluginId
            ? {
                _pluginId: callerPluginId,
                source: { kind: "plugin", pluginId: callerPluginId },
              }
            : {}),
        };

        const prevPlugin = typeof registry.getPluginContribution === "function"
          ? registry.getPluginContribution(id)
          : null;

        registry.registerProviderContribution(contribution);
        try {
          registry.reload();
        } catch (reloadErr) {
          // Roll back the failed contribution and restore a consistent registry state.
          try {
            if (prevPlugin) {
              registry.registerProviderContribution(prevPlugin);
            } else if (typeof registry.unregisterProviderContribution === "function") {
              registry.unregisterProviderContribution(id, { pluginId: callerPluginId });
            }
            registry.reload();
          } catch {
            // Best-effort rollback; surface the original reload error below.
          }
          throw reloadErr;
        }
        if (typeof onProvidersChanged === "function") {
          await onProvidersChanged();
        }
        log.log(`provider registered: ${id} (class=${providerClass}, plugin=${callerPluginId ?? "host"})`);
        return { ok: true, id, providerClass, runtimePolicy };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    }),
  );

  cleanups.push(
    eventBus.handle("provider:unregister", async (payload = {}, requestContext = null) => {
      try {
        const registry = getProviderRegistry();
        if (!registry) return { ok: false, error: "ProviderRegistry is unavailable." };

        const rawId = typeof payload?.providerId === "string"
          ? payload.providerId.trim()
          : (typeof payload?.id === "string" ? payload.id.trim() : "");
        if (!rawId) {
          return { ok: false, error: "providerId or id is required." };
        }

        const callerPluginId = getCallerPluginId(requestContext);
        const existing = registry.get(rawId);
        if (existing) {
          if (existing.isBuiltin) {
            return { ok: false, error: `Cannot unregister built-in provider "${rawId}".` };
          }
          const existingSource = existing.source as { pluginId?: string | null } | undefined;
          const existingOwner = existingSource?.pluginId ?? null;
          if (callerPluginId && existingOwner !== callerPluginId) {
            return {
              ok: false,
              error: `Provider "${rawId}" is owned by ${existingOwner ? `plugin "${existingOwner}"` : "host"} and cannot be unregistered by plugin "${callerPluginId}".`,
            };
          }
        }

        const removed = typeof registry.unregisterProviderContribution === "function"
          ? registry.unregisterProviderContribution(rawId, { pluginId: callerPluginId })
          : false;
        if (removed) {
          registry.reload();
          if (typeof onProvidersChanged === "function") {
            await onProvidersChanged();
          }
          log.log(`provider unregistered: ${rawId} (plugin=${callerPluginId ?? "host"})`);
        }
        return { ok: true, removed };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    }),
  );

  cleanups.push(
    eventBus.handle("provider:list", () => {
      const registry = getProviderRegistry();
      if (!registry) return { ok: false, error: "ProviderRegistry is unavailable.", providers: [] };
      const providers = [...registry.getAll().values()].map((entry) => ({
        id: entry.id,
        displayName: entry.displayName,
        providerClass: entry.providerClass,
        runtimePolicy: entry.runtimePolicy,
        modalities: entry.modalities ?? [],
        isBuiltin: Boolean(entry.isBuiltin),
        pluginId: (entry.source as { pluginId?: string | null } | undefined)?.pluginId ?? null,
      }));
      return { ok: true, providers };
    }),
  );

  if (typeof eventBus.subscribe === "function") {
    cleanups.push(
      eventBus.subscribe(
        (event) => {
          if (event?.type !== "plugin_unloaded") return;
          const pluginId = typeof event.pluginId === "string" ? event.pluginId.trim() : "";
          if (!pluginId) return;
          const registry = getProviderRegistry();
          if (!registry || typeof registry.unregisterProviderContributionsByPlugin !== "function") return;
          const removed = registry.unregisterProviderContributionsByPlugin(pluginId);
          if (removed.length > 0) {
            registry.reload();
            void Promise.resolve(onProvidersChanged?.()).catch(() => {});
            log.log(`auto-unregistered providers for unloaded plugin "${pluginId}": [${removed.join(",")}]`);
          }
        },
        { types: ["plugin_unloaded"] },
      ),
    );
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        if (typeof cleanup === "function") cleanup();
      } catch {
        // ignore cleanup errors
      }
    }
  };
}
