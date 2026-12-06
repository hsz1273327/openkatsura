import { createModuleLogger } from "../../lib/debug-log.ts";
import type {
  SubagentBackendRegistry,
  SubagentExecutionBackend,
} from "./execution-backend.ts";
import {
  HeadlessCliDriverRegistry,
  normalizeHeadlessCliDriverSpec,
  type HeadlessCliDriverSpec,
} from "./headless-cli-driver.ts";

const log = createModuleLogger("subagent-backend-bus");

export interface SubagentBackendBusEventBus {
  handle: (
    type: string,
    handler: (payload?: Record<string, unknown>, requestContext?: { caller?: { pluginId?: string } | null } | null) => unknown,
  ) => (() => void) | void;
  subscribe?: (
    listener: (event: { type?: string; pluginId?: string } | null | undefined) => void,
    filter?: { types?: string[] | Set<string> },
  ) => (() => void) | void;
}

export interface RegisterSubagentBackendBusOptions {
  backendRegistry: SubagentBackendRegistry;
  driverRegistry: HeadlessCliDriverRegistry;
  createCliBackend?: (driver: HeadlessCliDriverSpec) => SubagentExecutionBackend;
}

function getCallerPluginId(requestContext: { caller?: { pluginId?: string } | null } | null | undefined): string | null {
  const raw = requestContext?.caller?.pluginId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function ownerLabel(pluginId: string | null | undefined): string {
  return pluginId ? `plugin "${pluginId}"` : "host";
}

function assertPluginOwnership(
  existingPluginId: string | null | undefined,
  callerPluginId: string | null,
  label: string,
): string | null {
  if (!callerPluginId) return null; // Host calls are authoritative.
  if (existingPluginId !== callerPluginId) {
    return `${label} is owned by ${ownerLabel(existingPluginId)} and cannot be modified by plugin "${callerPluginId}".`;
  }
  return null;
}

function attachPluginOwner(
  backend: SubagentExecutionBackend,
  pluginId: string | null,
): SubagentExecutionBackend {
  if (!pluginId || backend.pluginId === pluginId) return backend;
  return {
    id: backend.id,
    type: backend.type,
    ...(backend.driverId !== undefined ? { driverId: backend.driverId } : {}),
    ...(backend.name !== undefined ? { name: backend.name } : {}),
    ...(backend.description !== undefined ? { description: backend.description } : {}),
    pluginId,
    ...(backend.driver !== undefined ? { driver: backend.driver } : {}),
    supports: (role) => backend.supports(role),
    execute: (input, onProgress) => backend.execute(input, onProgress),
  };
}

/**
 * Registers EventBus handlers enabling Plugin Protocol 1.1 plugins (with `app/subagent.backend`)
 * to register and unregister headless CLI drivers or custom SubagentExecutionBackend instances.
 */
export function registerSubagentBackendBusHandlers(
  eventBus: SubagentBackendBusEventBus | null | undefined,
  options: RegisterSubagentBackendBusOptions,
): () => void {
  if (!eventBus || typeof eventBus.handle !== "function") return () => {};
  const { backendRegistry, driverRegistry, createCliBackend } = options;

  const cleanups: Array<(() => void) | void> = [];

  cleanups.push(
    eventBus.handle("subagent:register-backend", (payload = {}, requestContext = null) => {
      try {
        const callerPluginId = getCallerPluginId(requestContext);
        const replace = payload?.replace === true;
        const customBackend = payload?.backend as SubagentExecutionBackend | undefined;
        const rawDriver = payload?.driver as Record<string, unknown> | undefined;

        if (!customBackend && !rawDriver) {
          return { ok: false, error: 'Payload must include either "driver" or "backend".' };
        }

        if (customBackend) {
          if (customBackend.id === "builtin" || customBackend.type === "builtin") {
            return { ok: false, error: 'Cannot register or override the built-in "builtin" subagent backend.' };
          }
          const ownedBackend = attachPluginOwner(customBackend, callerPluginId);
          const prevBackend = backendRegistry.get(ownedBackend.id);
          if (prevBackend) {
            if (!replace) {
              return { ok: false, error: `SubagentExecutionBackend "${ownedBackend.id}" is already registered.` };
            }
            const ownershipError = assertPluginOwnership(
              prevBackend.pluginId,
              callerPluginId,
              `SubagentExecutionBackend "${ownedBackend.id}"`,
            );
            if (ownershipError) return { ok: false, error: ownershipError };
          }

          // Validate driver spec upfront before mutating either registry.
          let validatedDriver: HeadlessCliDriverSpec | null = null;
          let prevDriver: HeadlessCliDriverSpec | null = null;
          if (rawDriver) {
            validatedDriver = normalizeHeadlessCliDriverSpec(rawDriver, { pluginId: callerPluginId });
            prevDriver = driverRegistry.get(validatedDriver.id);
            if (prevDriver) {
              if (!replace) {
                return { ok: false, error: `HeadlessCliDriver "${validatedDriver.id}" is already registered.` };
              }
              const ownershipError = assertPluginOwnership(
                prevDriver.pluginId,
                callerPluginId,
                `HeadlessCliDriver "${validatedDriver.id}"`,
              );
              if (ownershipError) return { ok: false, error: ownershipError };
            }
          }

          // Mutate atomically with rollback on failure.
          let driverCommitted = false;
          let backendRemoved = false;
          try {
            if (validatedDriver) {
              driverRegistry.register(validatedDriver, { pluginId: callerPluginId, replace });
              driverCommitted = true;
            }
            if (prevBackend) {
              backendRegistry.unregister(ownedBackend.id);
              backendRemoved = true;
            }
            backendRegistry.register(ownedBackend);
          } catch (err) {
            if (backendRemoved && prevBackend) {
              try { backendRegistry.register(prevBackend); } catch { /* best-effort rollback */ }
            }
            if (driverCommitted && validatedDriver) {
              driverRegistry.unregister(validatedDriver.id);
              if (prevDriver) {
                try { driverRegistry.register(prevDriver, { pluginId: prevDriver.pluginId ?? null }); } catch { /* best-effort rollback */ }
              }
            }
            throw err;
          }

          log.log(`subagent backend registered: ${ownedBackend.id} (plugin=${callerPluginId ?? "host"})`);
          return {
            ok: true,
            id: ownedBackend.id,
            driverId: ownedBackend.driverId ?? validatedDriver?.id ?? null,
          };
        }

        if (typeof createCliBackend !== "function") {
          return {
            ok: false,
            error: "Driver-only registration requires a configured CLI backend factory (createCliBackend).",
          };
        }

        const spec = normalizeHeadlessCliDriverSpec(rawDriver!, { pluginId: callerPluginId });
        const prevDriver = driverRegistry.get(spec.id);
        if (prevDriver) {
          if (!replace) {
            return { ok: false, error: `HeadlessCliDriver "${spec.id}" is already registered.` };
          }
          const ownershipError = assertPluginOwnership(
            prevDriver.pluginId,
            callerPluginId,
            `HeadlessCliDriver "${spec.id}"`,
          );
          if (ownershipError) return { ok: false, error: ownershipError };
        }

        const backend = attachPluginOwner(createCliBackend(spec), callerPluginId);
        const prevBackend = backendRegistry.get(backend.id);
        if (prevBackend) {
          if (!replace) {
            return { ok: false, error: `SubagentExecutionBackend "${backend.id}" is already registered.` };
          }
          const ownershipError = assertPluginOwnership(
            prevBackend.pluginId,
            callerPluginId,
            `SubagentExecutionBackend "${backend.id}"`,
          );
          if (ownershipError) return { ok: false, error: ownershipError };
        }

        let driverCommitted = false;
        let backendRemoved = false;
        try {
          const registeredSpec = driverRegistry.register(spec, {
            pluginId: callerPluginId,
            replace,
          });
          driverCommitted = true;
          if (prevBackend) {
            backendRegistry.unregister(backend.id);
            backendRemoved = true;
          }
          backendRegistry.register(backend);
          log.log(`headless CLI driver + backend registered: ${registeredSpec.id} (plugin=${callerPluginId ?? "host"})`);
          return { ok: true, id: backend.id, driverId: registeredSpec.id, driver: registeredSpec };
        } catch (err) {
          if (backendRemoved && prevBackend) {
            try { backendRegistry.register(prevBackend); } catch { /* best-effort rollback */ }
          }
          if (driverCommitted) {
            driverRegistry.unregister(spec.id);
            if (prevDriver) {
              try { driverRegistry.register(prevDriver, { pluginId: prevDriver.pluginId ?? null }); } catch { /* best-effort rollback */ }
            }
          }
          throw err;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    }),
  );

  cleanups.push(
    eventBus.handle("subagent:unregister-backend", (payload = {}, requestContext = null) => {
      try {
        const callerPluginId = getCallerPluginId(requestContext);
        const rawId = typeof payload?.id === "string" ? payload.id.trim() : "";
        const rawDriverId = typeof payload?.driverId === "string" ? payload.driverId.trim() : "";
        const targetId = rawId || rawDriverId;
        if (!targetId) {
          return { ok: false, error: "id or driverId is required." };
        }
        if (targetId === "builtin") {
          return { ok: false, error: 'Cannot unregister the built-in "builtin" subagent backend.' };
        }

        const candidateBackendIds = new Set<string>([targetId]);
        if (rawDriverId) {
          candidateBackendIds.add(`cli:${rawDriverId}`);
        } else if (!targetId.startsWith("cli:")) {
          candidateBackendIds.add(`cli:${targetId}`);
        }

        const targetDriverId = rawDriverId || (targetId.startsWith("cli:") ? targetId.slice(4) : targetId);
        const existingDriver = driverRegistry.get(targetDriverId);
        if (existingDriver) {
          const ownershipError = assertPluginOwnership(
            existingDriver.pluginId,
            callerPluginId,
            `HeadlessCliDriver "${targetDriverId}"`,
          );
          if (ownershipError) return { ok: false, error: ownershipError };
        }

        for (const bid of candidateBackendIds) {
          const existingBackend = backendRegistry.get(bid);
          if (existingBackend) {
            const ownershipError = assertPluginOwnership(
              existingBackend.pluginId,
              callerPluginId,
              `SubagentExecutionBackend "${bid}"`,
            );
            if (ownershipError) return { ok: false, error: ownershipError };
          }
        }

        let removedBackend = false;
        for (const bid of candidateBackendIds) {
          if (backendRegistry.unregister(bid)) {
            removedBackend = true;
          }
        }
        const removedDriver = driverRegistry.unregister(targetDriverId);
        const removed = removedBackend || removedDriver;
        if (removed) {
          log.log(`subagent backend unregistered: ${targetId} (plugin=${callerPluginId ?? "host"})`);
        }
        return { ok: true, removed };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    }),
  );

  cleanups.push(
    eventBus.handle("subagent:list-backends", () => ({
      ok: true,
      backends: backendRegistry.describeAll(),
      drivers: driverRegistry.list(),
    })),
  );

  if (typeof eventBus.subscribe === "function") {
    cleanups.push(
      eventBus.subscribe(
        (event) => {
          if (event?.type !== "plugin_unloaded") return;
          const pluginId = typeof event.pluginId === "string" ? event.pluginId.trim() : "";
          if (!pluginId) return;
          const removedBackends = backendRegistry.unregisterByPlugin(pluginId);
          const removedDrivers = driverRegistry.unregisterByPlugin(pluginId);
          if (removedBackends.length > 0 || removedDrivers.length > 0) {
            log.log(
              `auto-unregistered subagent backends for unloaded plugin "${pluginId}": backends=[${removedBackends.join(",")}] drivers=[${removedDrivers.join(",")}]`,
            );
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
