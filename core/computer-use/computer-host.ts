import { COMPUTER_USE_ERRORS, computerUseError } from "./errors.ts";
import { ComputerUseQueue } from "./computer-use-queue.ts";
import { assertComputerUseModelSupported } from "./model-policy.ts";
import { ComputerLeaseRegistry } from "./lease-registry.ts";
import { resolveComputerProviderId } from "./provider-contract.ts";
import { isComputerUseAppApproved, normalizeComputerUseSettings } from "./settings.ts";
import { ACCESS_MODE_READ_ONLY, normalizeAccessMode } from "../config-coordinator.ts";

const ACTION_CAPABILITY = {
  click_element: "elementActions",
  double_click: "pointClick",
  type_text: "elementActions",
  press_key: "keyboardInput",
  scroll: "elementActions",
  click_point: "pointClick",
  drag: "drag",
  perform_secondary_action: "elementActions",
};

const CAPABILITY_ALLOWED_VALUES = new Set([
  true,
  "allowed",
  "semantic",
  "focused",
  "pidScoped",
]);

const FOREGROUND_CAPABILITY_VALUES = new Set(["foreground"]);

function sameLeaseOwner(lease, ctx: any = {}) {
  if (!lease) return false;
  if ((lease.agentId || null) !== (ctx?.agentId || null)) return false;
  const ctxSessionId = ctx?.sessionId || null;
  const ctxSessionPath = ctx?.sessionPath || null;
  if (ctxSessionId && lease.sessionId) return lease.sessionId === ctxSessionId;
  if (ctxSessionId && !lease.sessionId && ctxSessionPath) return lease.sessionPath === ctxSessionPath;
  return !!ctxSessionPath && lease.sessionPath === ctxSessionPath;
}

function targetAppId( target: any = {}) {
  return target.appId
    || (target.pid || target.processId ? `pid:${target.pid || target.processId}` : null)
    || null;
}

function cloneLease(lease) {
  if (!lease) return null;
  return {
    ...lease,
    allowedActions: Array.isArray(lease.allowedActions) ? [...lease.allowedActions] : [],
    providerState: lease.providerState && typeof lease.providerState === "object"
      ? structuredClone(lease.providerState)
      : {},
  };
}

function findSnapshotElement(snapshot, elementId) {
  if (!elementId || !Array.isArray(snapshot?.elements)) return null;
  return snapshot.elements.find((element) => String(element?.elementId) === String(elementId)) || null;
}

function actionCapabilitiesFromProvider( capabilities: any = {}) {
  return {
    backgroundControl: capabilities?.backgroundControl,
    elementActions: capabilities?.elementActions,
    elementDoubleClick: capabilities?.elementDoubleClick,
    pointClick: capabilities?.pointClick,
    drag: capabilities?.drag,
    textInput: capabilities?.textInput,
    keyboardInput: capabilities?.keyboardInput,
    requiresForegroundForInput: capabilities?.requiresForegroundForInput === true,
  };
}

function capabilityKeyForAction(capabilities, action: any = {}) {
  if (action?.type === "double_click" && action?.elementId && capabilities?.elementDoubleClick !== undefined) {
    return "elementDoubleClick";
  }
  return ACTION_CAPABILITY[action?.type];
}

export class ComputerHost {
  declare _defaultProviderId: any;
  declare _disposed: boolean;
  declare _getAccessMode: any;
  declare _getPrimaryAgentId: any;
  declare _getSettings: any;
  declare _leaseSlotLocked: boolean;
  declare _leases: any;
  declare _now: () => number;
  declare _pendingTeardowns: number;
  declare _platform: any;
  declare _providers: any;
  declare _queue: ComputerUseQueue;
  constructor({
    providers,
    defaultProviderId,
    leases = new ComputerLeaseRegistry(),
    platform = process.platform,
    getSettings = () => ({}),
    getAccessMode = () => "operate",
    getPrimaryAgentId = () => null,
    queueWaitTimeoutMs = 5 * 60 * 1000,
    now = () => Date.now(),
  }: {
    providers: unknown;
    defaultProviderId?: string;
    leases?: unknown;
    platform?: NodeJS.Platform | string;
    getSettings?: () => unknown;
    getAccessMode?: (_sessionPath?: unknown) => unknown;
    getPrimaryAgentId?: () => string | null;
    queueWaitTimeoutMs?: number;
    now?: () => number;
  }) {
    if (!providers) throw new Error("ComputerHost requires providers");
    this._providers = providers;
    this._defaultProviderId = defaultProviderId;
    this._leases = leases;
    this._platform = platform;
    this._getSettings = getSettings;
    this._getAccessMode = getAccessMode;
    this._getPrimaryAgentId = getPrimaryAgentId;
    this._now = now;
    this._leaseSlotLocked = false;
    this._pendingTeardowns = 0;
    this._disposed = false;
    this._queue = new ComputerUseQueue({ now, defaultTimeoutMs: queueWaitTimeoutMs });
  }

  async getStatus( ctx: any = {}) {
    const providers = [];
    for (const provider of this._providers.list()) {
      providers.push({
        providerId: provider.providerId,
        capabilities: provider.capabilities,
        status: provider.getStatus ? await provider.getStatus(ctx) : { available: true },
      });
    }
    const settings = this._settings();
    const selectedProviderId = this._resolveProviderId(ctx, {});
    const activeLease = this._leases.getActiveLease?.() || null;
    const queue = this._queue.getSnapshot(this._now());
    return {
      enabled: settings.enabled === true,
      platform: this._platform,
      defaultProviderId: this._defaultProviderId,
      selectedProviderId,
      providers,
      queue,
      activeLease: activeLease ? {
        leaseId: activeLease.leaseId,
        ...(activeLease.sessionId ? { sessionId: activeLease.sessionId } : {}),
        sessionPath: activeLease.sessionPath,
        agentId: activeLease.agentId,
        providerId: activeLease.providerId,
        appId: activeLease.appId,
        windowId: activeLease.windowId,
        createdAt: activeLease.createdAt,
      } : null,
    };
  }

  getActiveLease( ctx: any = {}) {
    return cloneLease(this._leases.getActiveLeaseFor?.(ctx) || null);
  }

  async listApps( ctx: any = {}, providerId = null) {
    this._assertRuntimeAllowed(ctx);
    assertComputerUseModelSupported(ctx.model);
    const provider = this._providers.require(this._resolveProviderId(ctx, { providerId }));
    return await provider.listApps(ctx);
  }

  async createLease(ctx, target: any = {}) {
    this._assertNotAbortedOrDisposed(ctx);
    this._assertRuntimeAllowed(ctx);
    assertComputerUseModelSupported(ctx.model);
    const providerId = this._resolveProviderId(ctx, target);
    const provider = this._providers.require(providerId);
    this._assertAppApproved(provider, providerId, target, ctx);

    let reservedByQueue = false;
    for (;;) {
      if (this._disposed || ctx?.signal?.aborted) {
        if (reservedByQueue) {
          this._leaseSlotLocked = false;
          this._pumpQueue();
        }
        this._assertNotAbortedOrDisposed(ctx);
      }
      const activeLease = this._leases.getActiveLease?.() || null;
      const isSameOwner = Boolean(activeLease && sameLeaseOwner(activeLease, ctx));
      if (!reservedByQueue) {
        if (!this._leaseSlotLocked && this._pendingTeardowns === 0 && (!activeLease || isSameOwner)) {
          this._leaseSlotLocked = true;
          break;
        }
        await this._queue.enqueue({
          owner: ctx,
          providerId,
          appId: targetAppId(target),
          signal: ctx?.signal || null,
          timeoutMs: target?.queueTimeoutMs ?? ctx?.queueTimeoutMs,
        });
        reservedByQueue = true;
        continue;
      }
      break;
    }

    try {
      this._assertNotAbortedOrDisposed(ctx);
      this._assertRuntimeAllowed(ctx);
      assertComputerUseModelSupported(ctx.model);
      this._assertAppApproved(provider, providerId, target, ctx);

      const currentActive = this._leases.getActiveLease?.() || null;
      if (currentActive && sameLeaseOwner(currentActive, ctx)) {
        if (this._leaseMatchesTarget(currentActive, providerId, target)) {
          return currentActive;
        }
        await this._releaseLeaseRecordAndProvider(currentActive);
        this._assertNotAbortedOrDisposed(ctx);
      } else if (currentActive) {
        throw computerUseError(COMPUTER_USE_ERRORS.LEASE_RELEASED, "Computer lease slot remained busy.");
      }

      const providerLease = await provider.createLease?.(ctx, target);
      if (this._disposed || ctx?.signal?.aborted) {
        if (providerLease) {
          const orphanLease = {
            leaseId: null,
            providerId,
            appId: providerLease.appId || target.appId,
            windowId: providerLease.windowId || target.windowId || null,
            providerState: providerLease.providerState || {},
          };
          try {
            await provider.stop?.(ctx, orphanLease);
          } catch {
            // Best-effort cleanup of a newly created provider lease when cancelled mid-flight.
          }
          try {
            await provider.releaseLease?.(ctx, orphanLease);
          } catch {
            // Best-effort cleanup of a newly created provider lease when cancelled mid-flight.
          }
        }
        this._assertNotAbortedOrDisposed(ctx);
      }
      return this._leases.createLease(ctx, {
        providerId,
        appId: providerLease?.appId || target.appId,
        windowId: providerLease?.windowId || target.windowId || null,
        allowedActions: providerLease?.allowedActions || ["click_element", "type_text", "press_key", "scroll", "perform_secondary_action", "stop"],
        providerState: providerLease?.providerState || {},
      });
    } finally {
      this._leaseSlotLocked = false;
      this._pumpQueue();
    }
  }

  async releaseLease(ctx, leaseId) {
    return this._queue.serializeCommand(async () => {
      const lease = this._leases.getLease(ctx, leaseId);
      if (!lease) return false;
      let provider = null;
      try {
        provider = this._providers.require(lease.providerId);
      } catch {
        provider = null;
      }
      let released = false;
      try {
        await provider?.releaseLease?.(ctx, lease);
      } finally {
        released = this._leases.releaseLease(ctx, leaseId);
        this._pumpQueue();
      }
      return released;
    });
  }

  async getAppState(ctx, leaseId) {
    return this._queue.serializeCommand(async () => {
      this._assertRuntimeAllowed(ctx);
      assertComputerUseModelSupported(ctx.model);
      const lease = this._resolveActiveLease(ctx, leaseId);
      const provider = this._providers.require(lease.providerId);
      const raw = await provider.getAppState(ctx, lease);
      return this._leases.recordSnapshot(ctx, lease.leaseId, {
        ...raw,
        leaseId: lease.leaseId,
        providerId: lease.providerId,
        allowedActions: Array.isArray(lease.allowedActions) ? [...lease.allowedActions] : [],
        actionCapabilities: actionCapabilitiesFromProvider(provider.capabilities),
        mode: raw.mode || "vision-native",
      });
    });
  }

  async performAction(ctx, leaseId, action) {
    return this._queue.serializeCommand(async () => {
      this._assertRuntimeAllowed(ctx);
      assertComputerUseModelSupported(ctx.model);
      const lease = this._resolveActiveLease(ctx, leaseId);
      const snapshotId = action?.snapshotId || lease.lastSnapshotId;
      const snapshot = this._leases.validateSnapshot(ctx, lease.leaseId, snapshotId);
      if (lease.allowedActions.length && !lease.allowedActions.includes(action?.type)) {
        throw computerUseError(COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY, `Action blocked by lease policy: ${action?.type}`, {
          action: action?.type,
          allowedActions: lease.allowedActions,
        });
      }

      const provider = this._providers.require(lease.providerId);
      this._assertCapability(provider.capabilities, action);
      const providerAction = {
        ...action,
        snapshotId,
        snapshotDisplay: snapshot?.display || null,
      };
      if (action?.elementId) {
        const snapshotElement = findSnapshotElement(snapshot, action.elementId);
        if (!snapshotElement) {
          throw computerUseError(
            COMPUTER_USE_ERRORS.TARGET_NOT_FOUND,
            `Element not found in snapshot: ${action.elementId}`,
            { leaseId: lease.leaseId, snapshotId, elementId: action.elementId },
          );
        }
        providerAction.snapshotElement = snapshotElement;
      }
      return await provider.performAction(ctx, lease, providerAction);
    });
  }

  getActionPresentation(ctx, leaseId, actionType) {
    const lease = leaseId
      ? this._leases.getLease(ctx, leaseId)
      : this._leases.getActiveLeaseFor?.(ctx);
    if (!lease) return {};
    const provider = this._providers.require(lease.providerId);
    const capabilityKey = ACTION_CAPABILITY[actionType];
    const capabilityValue = capabilityKey ? provider.capabilities?.[capabilityKey] : null;
    const requiresForeground = FOREGROUND_CAPABILITY_VALUES.has(capabilityValue);
    return {
      providerId: lease.providerId,
      inputMode: requiresForeground ? "foreground-input" : "background",
      requiresForeground,
      interruptKey: requiresForeground ? "Escape" : null,
      visualSurface: provider.capabilities?.nativeCursor === true ? "provider" : "renderer",
    };
  }

  async stop(ctx, leaseId) {
    return this._queue.serializeCommand(async () => {
      const lease = leaseId
        ? this._leases.getLease(ctx, leaseId)
        : this._leases.getActiveLeaseFor?.(ctx);
      if (!lease) return false;
      const provider = this._providers.require(lease.providerId);
      let released = false;
      try {
        await provider.stop?.(ctx, lease);
      } finally {
        released = this._leases.releaseLease(ctx, lease.leaseId);
        this._pumpQueue();
      }
      return released;
    });
  }

  async dispose() {
    this._disposed = true;
    this._queue.cancelAll("ComputerHost disposed.");
    const activeLease = this._leases.getActiveLease?.() || null;
    if (activeLease) {
      await this._releaseLeaseRecordAndProvider(activeLease);
    }

    for (const provider of this._providers.list()) {
      try {
        await provider.dispose?.();
      } catch {
        // Keep disposing remaining providers during process shutdown.
      }
    }
  }

  abortSession(sessionRef) {
    this._queue.cancelMatching(sessionRef);
    const activeLease = this._leases.getActiveLease?.() || null;
    const wasActiveBefore = Boolean(activeLease && activeLease.status === "active");
    this._leases.releaseBySession(sessionRef);
    if (wasActiveBefore && activeLease && activeLease.status !== "active") {
      this._pendingTeardowns += 1;
      this._queue.serializeCommand(async () => {
        await this._releaseLeaseRecordAndProvider(activeLease);
      }).finally(() => {
        this._pendingTeardowns = Math.max(0, this._pendingTeardowns - 1);
        this._pumpQueue();
      }).catch(() => {});
    } else {
      this._pumpQueue();
    }
  }

  async requestPermissions( ctx: any = {}, providerId = null) {
    const resolvedProviderId = this._resolveProviderId(ctx, { providerId });
    const provider = this._providers.require(resolvedProviderId);
    if (typeof provider.requestPermissions === "function") {
      return await provider.requestPermissions(ctx);
    }
    return provider.getStatus ? await provider.getStatus({ ...ctx, prompt: true }) : { available: true, permissions: [] };
  }

  _settings() {
    return normalizeComputerUseSettings(this._getSettings?.() || {});
  }

  _assertRuntimeAllowed( ctx: any = {}) {
    const settings = this._settings();
    if (settings.enabled !== true) {
      throw computerUseError(
        COMPUTER_USE_ERRORS.DISABLED,
        "Computer Use is turned off in global settings.",
        { reason: "global-disabled" },
      );
    }
    const primaryAgentId = this._getPrimaryAgentId?.() || null;
    if (primaryAgentId && ctx?.agentId && ctx.agentId !== primaryAgentId) {
      throw computerUseError(
        COMPUTER_USE_ERRORS.DISABLED,
        "Computer Use is only available to the main agent.",
        { reason: "not-primary-agent", agentId: ctx.agentId, primaryAgentId },
      );
    }
    const accessMode = normalizeAccessMode(ctx?.accessMode || this._getAccessMode?.(ctx?.sessionPath));
    if (accessMode === ACCESS_MODE_READ_ONLY) {
      throw computerUseError(
        COMPUTER_USE_ERRORS.DISABLED,
        "Computer Use is unavailable in read-only sessions.",
        { reason: "read-only-session", accessMode },
      );
    }
  }

  _resolveActiveLease( ctx: any = {}, leaseId) {
    if (leaseId) return this._leases.requireActiveLease(ctx, leaseId);
    const lease = this._leases.getActiveLeaseFor?.(ctx);
    if (lease) return lease;
    const lastLease = this._leases.getLastLeaseFor?.(ctx);
    if (lastLease && lastLease.status !== "active") {
      throw computerUseError(
        COMPUTER_USE_ERRORS.LEASE_RELEASED,
        `Computer lease is not active: ${lastLease.leaseId}`,
        { status: lastLease.status, leaseId: lastLease.leaseId },
      );
    }
    throw computerUseError(
      COMPUTER_USE_ERRORS.LEASE_NOT_FOUND,
      "Computer lease not found for current session.",
      {
        reason: "missing-lease-id",
        requestedSessionPath: ctx?.sessionPath || null,
        requestedAgentId: ctx?.agentId || null,
      },
    );
  }

  _assertNotAbortedOrDisposed(ctx: { signal?: AbortSignal | null } = {}) {
    if (this._disposed) {
      throw computerUseError(COMPUTER_USE_ERRORS.QUEUE_ABORTED, "ComputerHost has been disposed.");
    }
    if (ctx?.signal?.aborted) {
      throw computerUseError(COMPUTER_USE_ERRORS.QUEUE_ABORTED, "Computer Use request was aborted.");
    }
  }

  _pumpQueue() {
    if (this._disposed || this._leaseSlotLocked || this._pendingTeardowns > 0) return;
    if (this._leases.getActiveLease?.()) return;
    if (!this._queue.hasWaiters()) return;
    this._leaseSlotLocked = true;
    const woke = this._queue.popNext();
    if (!woke) {
      this._leaseSlotLocked = false;
    }
  }

  async _releaseLeaseRecordAndProvider(lease) {
    this._leases.releaseLeaseRecord?.(lease);
    let provider = null;
    try {
      provider = this._providers.require(lease.providerId);
    } catch {
      return;
    }
    const leaseCtx = {
      ...(lease.sessionId ? { sessionId: lease.sessionId } : {}),
      sessionPath: lease.sessionPath || null,
      agentId: lease.agentId || null,
    };
    try {
      await provider.stop?.(leaseCtx, lease);
    } catch {
      // Teardown is best effort, but must complete before the next
      // queued lease begins so provider-level daemons cannot collide.
    }
    try {
      await provider.releaseLease?.(leaseCtx, lease);
    } catch {
      // Same best-effort cleanup policy as provider.stop above.
    }
  }

  _leaseMatchesTarget(lease, providerId, target: any = {}) {
    if (!lease || lease.providerId !== providerId) return false;
    const appId = targetAppId(target);
    if (appId && lease.appId !== appId) return false;
    const windowId = target.windowId ? String(target.windowId) : null;
    if (windowId && String(lease.windowId || "") !== windowId) return false;
    return Boolean(appId || windowId);
  }

  _assertCapability(capabilities, action) {
    const actionType = typeof action === "string" ? action : action?.type;
    const key = typeof action === "string"
      ? ACTION_CAPABILITY[actionType]
      : capabilityKeyForAction(capabilities, action);
    if (!key) return;
    const value = capabilities?.[key];
    if (CAPABILITY_ALLOWED_VALUES.has(value)) return;
    if (value === "foreground") {
      throw computerUseError(COMPUTER_USE_ERRORS.ACTION_REQUIRES_FOREGROUND, `Computer action requires foreground input: ${actionType}`, {
        action: actionType,
        capability: key,
        value,
      });
    }
    if (value === "requiresApproval") {
      throw computerUseError(COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL, `Computer action requires explicit input-injection approval: ${actionType}`, {
        action: actionType,
        capability: key,
        value,
      });
    }
    throw computerUseError(COMPUTER_USE_ERRORS.CAPABILITY_UNSUPPORTED, `Computer provider does not support action: ${actionType}`, {
      action: actionType,
      capability: key,
      value,
    });
  }

  _resolveProviderId( ctx: any = {}, target: any = {}) {
    return resolveComputerProviderId({
      explicitProviderId: target?.providerId || ctx?.providerId || null,
      settings: this._getSettings?.() || {},
      platform: this._platform,
      defaultProviderId: this._defaultProviderId,
      hasProvider: (providerId) => this._providers.has(providerId),
    });
  }

  _assertAppApproved(provider, providerId, target: any = {}, ctx: any = {}) {
    if (provider.capabilities?.isolated === true) return;
    const appId = target.appId
      || (target.pid || target.processId ? `pid:${target.pid || target.processId}` : null)
      || target.name
      || target.appName
      || null;
    if (appId && isComputerUseAppApproved(this._getSettings?.() || {}, { providerId, appId })) return;
    if (appId && ctx?.computerUseAppApproval?.mode === "session") return;
    throw computerUseError(
      COMPUTER_USE_ERRORS.APP_APPROVAL_REQUIRED,
      "Computer Use requires app approval before controlling this target.",
      { providerId, appId },
    );
  }
}
