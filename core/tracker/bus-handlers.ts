/**
 * WorkTracker EventBus Handlers (`core/tracker/bus-handlers.ts`)
 *
 * Enables Plugin Protocol 1.1 plugins (with `app/tracker.provide`) to register,
 * unregister, and list WorkTracker adapters at runtime, with ownership isolation
 * and automatic cleanup when `plugin_unloaded` fires.
 */
import { createModuleLogger } from "../../lib/debug-log.ts";
import type { WorkTrackerAdapter } from "./types.ts";
import type { WorkTrackerRegistry } from "./registry.ts";

const log = createModuleLogger("tracker-bus");

export interface TrackerBusEventBus {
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

export interface RegisterWorkTrackerBusOptions {
  getRegistry: () => WorkTrackerRegistry | null | undefined;
}

function getCallerPluginId(
  requestContext: { caller?: { pluginId?: string } | null } | null | undefined,
): string | null {
  const raw = requestContext?.caller?.pluginId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function registerWorkTrackerBusHandlers(
  eventBus: TrackerBusEventBus | null | undefined,
  options: RegisterWorkTrackerBusOptions,
): () => void {
  if (!eventBus || typeof eventBus.handle !== "function") return () => {};

  const { getRegistry } = options;
  const cleanups: Array<(() => void) | void> = [];

  cleanups.push(
    eventBus.handle("tracker:register-adapter", (payload = {}, requestContext = null) => {
      try {
        const registry = getRegistry();
        if (!registry) return { ok: false, error: "WorkTrackerRegistry is unavailable." };
        const adapter = payload?.adapter as WorkTrackerAdapter | undefined;
        if (!adapter || typeof adapter !== "object") {
          return { ok: false, error: 'Payload must include an "adapter" object.' };
        }
        const callerPluginId = getCallerPluginId(requestContext);
        registry.registerAdapter(adapter, { pluginId: callerPluginId });
        log.log(`tracker adapter registered: ${adapter.id} (plugin=${callerPluginId ?? "host"})`);
        return {
          ok: true,
          adapterId: adapter.id,
          pluginId: callerPluginId,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg };
      }
    }),
  );

  cleanups.push(
    eventBus.handle("tracker:unregister-adapter", (payload = {}, requestContext = null) => {
      try {
        const registry = getRegistry();
        if (!registry) return { ok: false, error: "WorkTrackerRegistry is unavailable." };
        const adapterId = typeof payload?.adapterId === "string" ? payload.adapterId.trim() : "";
        if (!adapterId) {
          return { ok: false, error: 'Payload must include a non-empty "adapterId".' };
        }
        const callerPluginId = getCallerPluginId(requestContext);
        const removed = registry.unregisterAdapter(adapterId, { pluginId: callerPluginId });
        if (removed) {
          log.log(`tracker adapter unregistered: ${adapterId} (plugin=${callerPluginId ?? "host"})`);
        }
        return { ok: true, adapterId, removed };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg };
      }
    }),
  );

  cleanups.push(
    eventBus.handle("tracker:list-adapters", () => {
      const registry = getRegistry();
      if (!registry) return { ok: false, error: "WorkTrackerRegistry is unavailable.", adapters: [] };
      return { ok: true, adapters: registry.listAdapters() };
    }),
  );

  if (typeof eventBus.subscribe === "function") {
    cleanups.push(
      eventBus.subscribe(
        (event) => {
          if (event?.type !== "plugin_unloaded") return;
          const pluginId = typeof event.pluginId === "string" ? event.pluginId.trim() : "";
          if (!pluginId) return;
          const registry = getRegistry();
          if (!registry) return;
          const removed = registry.unregisterAdaptersByPlugin(pluginId);
          if (removed.length > 0) {
            log.log(
              `auto-unregistered tracker adapters for unloaded plugin "${pluginId}": [${removed.join(", ")}]`,
            );
          }
        },
        { types: ["plugin_unloaded"] },
      ),
    );
  }

  return () => {
    for (const cleanup of cleanups) {
      if (typeof cleanup === "function") cleanup();
    }
  };
}
