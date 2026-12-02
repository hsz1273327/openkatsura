import { describe, expect, it, vi } from "vitest";
import { ComputerHost } from "../core/computer-use/computer-host.ts";
import { ComputerProviderRegistry } from "../core/computer-use/provider-registry.ts";
import { createMockComputerProvider } from "../core/computer-use/providers/mock-provider.ts";
import { COMPUTER_USE_ERRORS } from "../core/computer-use/errors.ts";

function makeHost(provider = createMockComputerProvider({ providerId: "mock" })) {
  const providers = new ComputerProviderRegistry();
  providers.register(provider);
  return {
    host: new ComputerHost({
      providers,
      defaultProviderId: "mock",
      getSettings: () => ({ enabled: true }),
    }),
    provider,
  };
}

const ctx = {
  sessionPath: "/tmp/session.jsonl",
  agentId: "hana",
  model: { id: "gpt-5.5", provider: "openai", input: ["text", "image"] },
};

describe("ComputerHost", () => {
  it("blocks text-only models before creating a lease", async () => {
    const { host } = makeHost();
    await expect(host.createLease({
      ...ctx,
      model: { id: "deepseek-v4-pro", provider: "deepseek", input: ["text"] },
    }, { appId: "app.notes" })).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.REQUIRES_VISION_MODEL,
    });
  });

  it("creates a lease and returns a snapshot with screenshot content", async () => {
    const { host } = makeHost();
    const lease = await host.createLease(ctx, { appId: "app.notes", windowId: "win-1" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    expect(snapshot).toMatchObject({
      leaseId: lease.leaseId,
      providerId: "mock",
      mode: "vision-native",
      appId: "app.notes",
      allowedActions: expect.arrayContaining(["click_element"]),
    });
    expect(snapshot.snapshotId).toBeTruthy();
    expect(snapshot.screenshot.type).toBe("image");
  });

  it("selects a platform provider from settings and keeps provider-owned state on the lease", async () => {
    const providers = new ComputerProviderRegistry();
    providers.register(createMockComputerProvider({ providerId: "mock" }));
    providers.register(createMockComputerProvider({ providerId: "windows:uia" }));
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      platform: "win32",
      getSettings: () => ({ enabled: true, provider_by_platform: { win32: "windows:uia" } }),
    });

    const status = await host.getStatus(ctx);
    const lease = await host.createLease(ctx, { appId: "app.notes" });

    expect(status.selectedProviderId).toBe("windows:uia");
    expect(lease.providerId).toBe("windows:uia");
    expect(lease.providerState).toMatchObject({ mock: true });
  });

  it("selects the Windows UIA provider by default when it is available", async () => {
    const providers = new ComputerProviderRegistry();
    providers.register(createMockComputerProvider({ providerId: "mock" }));
    providers.register(createMockComputerProvider({ providerId: "windows:uia" }));
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      platform: "win32",
      getSettings: () => ({ enabled: true }),
    });

    const status = await host.getStatus(ctx);
    const lease = await host.createLease(ctx, { appId: "app.notes" });

    expect(status.selectedProviderId).toBe("windows:uia");
    expect(lease.providerId).toBe("windows:uia");
  });

  it("rejects stale snapshot actions", async () => {
    const { host } = makeHost();
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    await host.getAppState(ctx, lease.leaseId);

    await expect(host.performAction(ctx, lease.leaseId, {
      type: "click_element",
      snapshotId: "old",
      elementId: "mock-button",
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.STALE_SNAPSHOT });
  });

  it("rejects unsupported provider capabilities", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.elementActions = false;
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    await expect(host.performAction(ctx, lease.leaseId, {
      type: "click_element",
      snapshotId: snapshot.snapshotId,
      elementId: "mock-button",
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.CAPABILITY_UNSUPPORTED });
  });

  it("uses a dedicated keyboard capability for press_key", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.keyboardInput = "unsupported";
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    await expect(host.performAction(ctx, lease.leaseId, {
      type: "press_key",
      snapshotId: snapshot.snapshotId,
      key: "return",
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.CAPABILITY_UNSUPPORTED });
  });

  it("allows element-indexed double click without enabling raw point clicks", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.pointClick = "requiresApproval";
    provider.capabilities.elementDoubleClick = true;
    (provider as any).createLease = async (_ctx: any, target: any) => ({
      appId: target?.appId || "app.notes",
      windowId: target?.windowId || "win-1",
      allowedActions: ["double_click", "click_point", "stop"],
      providerState: {},
    });
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    await expect(host.performAction(ctx, lease.leaseId, {
      type: "double_click",
      snapshotId: snapshot.snapshotId,
      elementId: "mock-button",
    })).resolves.toMatchObject({ ok: true, action: "double_click" });
    await expect(host.performAction(ctx, lease.leaseId, {
      type: "click_point",
      snapshotId: snapshot.snapshotId,
      x: 10,
      y: 20,
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL });
  });

  it("rejects explicit foreground capability values for Windows-style raw input", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.pointClick = "foreground";
    provider.capabilities.drag = "foreground";
    provider.capabilities.keyboardInput = "foreground";
    (provider as any).createLease = async (_ctx: any, target: any) => ({
      appId: target?.appId || "app.notes",
      windowId: target?.windowId || "win-1",
      allowedActions: ["click_point", "drag", "press_key", "stop"],
      providerState: {},
    });
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    await expect(host.performAction(ctx, lease.leaseId, {
      type: "click_point",
      snapshotId: snapshot.snapshotId,
      x: 10,
      y: 20,
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.ACTION_REQUIRES_FOREGROUND });
    await expect(host.performAction(ctx, lease.leaseId, {
      type: "press_key",
      snapshotId: snapshot.snapshotId,
      key: "Return",
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.ACTION_REQUIRES_FOREGROUND });
  });

  it("accepts pid-scoped keyboard capability for macOS Cua key input", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.keyboardInput = "pidScoped";
    (provider as any).createLease = async (_ctx: any, target: any) => ({
      appId: target?.appId || "app.notes",
      windowId: target?.windowId || "win-1",
      allowedActions: ["press_key", "stop"],
      providerState: {},
    });
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    await expect(host.performAction(ctx, lease.leaseId, {
      type: "press_key",
      snapshotId: snapshot.snapshotId,
      key: "Return",
    })).resolves.toMatchObject({ ok: true, action: "press_key" });
  });

  it("marks native-cursor providers as provider-rendered for action presentation", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    (provider.capabilities as any).nativeCursor = true;
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });

    expect(host.getActionPresentation(ctx, lease.leaseId, "click_element")).toMatchObject({
      providerId: "mock",
      inputMode: "background",
      visualSurface: "provider",
    });
  });

  it("requires app approval for non-isolated providers", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.isolated = false;
    const providers = new ComputerProviderRegistry();
    providers.register(provider);
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      getSettings: () => ({ enabled: true }),
    });

    await expect(host.createLease(ctx, { appId: "app.notes" }))
      .rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.APP_APPROVAL_REQUIRED });
  });

  it("allows a session-scoped app approval lease without persistent app approval", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.isolated = false;
    const providers = new ComputerProviderRegistry();
    providers.register(provider);
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      getSettings: () => ({ enabled: true, app_approvals: [] }),
    });

    const lease = await host.createLease({
      ...ctx,
      computerUseAppApproval: { mode: "session" },
    }, { appId: "app.notes" });

    expect(lease.providerId).toBe("mock");
    await expect(host.createLease({
      ...ctx,
      sessionPath: "/tmp/another-session.jsonl",
    }, { appId: "app.notes" })).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.APP_APPROVAL_REQUIRED,
    });
  });

  it("allows non-isolated providers after app approval", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.capabilities.isolated = false;
    const providers = new ComputerProviderRegistry();
    providers.register(provider);
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      getSettings: () => ({
        enabled: true,
        app_approvals: [{ providerId: "mock", appId: "app.notes", approvedAt: "2026-05-01T00:00:00.000Z" }],
      }),
    });

    const lease = await host.createLease(ctx, { appId: "app.notes" });
    expect(lease.providerId).toBe("mock");
  });

  it("stops and releases a lease", async () => {
    const { host } = makeHost();
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    await host.stop(ctx, lease.leaseId);

    await expect(host.getAppState(ctx, lease.leaseId))
      .rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.LEASE_RELEASED });
  });

  it("disposes active leases and provider runtimes", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    provider.stop = vi.fn(async () => ({ ok: true }));
    provider.releaseLease = vi.fn(async () => ({ released: true }));
    (provider as any).dispose = vi.fn(async () => ({ disposed: true }));
    const { host } = makeHost(provider);
    const lease = await host.createLease(ctx, { appId: "app.notes" });

    await host.dispose();

    expect(provider.stop).toHaveBeenCalledWith(
      { sessionPath: ctx.sessionPath, agentId: ctx.agentId },
      expect.objectContaining({ leaseId: lease.leaseId }),
    );
    expect(provider.releaseLease).toHaveBeenCalledWith(
      { sessionPath: ctx.sessionPath, agentId: ctx.agentId },
      expect.objectContaining({ leaseId: lease.leaseId }),
    );
    expect((provider as any).dispose).toHaveBeenCalledOnce();
    await expect(host.getAppState(ctx, lease.leaseId))
      .rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.LEASE_RELEASED });
  });

  it("fails closed when the global switch is off", async () => {
    const providers = new ComputerProviderRegistry();
    providers.register(createMockComputerProvider({ providerId: "mock" }));
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      getSettings: () => ({ enabled: false }),
    });

    const status = await host.getStatus(ctx);
    expect(status.enabled).toBe(false);
    await expect(host.listApps(ctx)).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.DISABLED,
      details: { reason: "global-disabled" },
    });
  });

  it("allows only the main agent to use the computer", async () => {
    const { host } = makeHost();
    host._getPrimaryAgentId = () => "main";

    await expect(host.listApps({ ...ctx, agentId: "sidecar" })).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.DISABLED,
      details: { reason: "not-primary-agent" },
    });
  });

  it("blocks computer use in read-only sessions", async () => {
    const providers = new ComputerProviderRegistry();
    providers.register(createMockComputerProvider({ providerId: "mock" }));
    const host = new ComputerHost({
      providers,
      defaultProviderId: "mock",
      getSettings: () => ({ enabled: true }),
      getAccessMode: () => "read_only",
    });

    await expect(host.listApps(ctx)).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.DISABLED,
      details: { reason: "read-only-session" },
    });
  });

  it("queues concurrent sessions in strict FIFO order without preempting an active lease", async () => {
    const { host } = makeHost();
    const order: string[] = [];
    const leaseA = await host.createLease(ctx, { appId: "app.notes" });
    order.push("acquire:A");

    let leaseBResolved = false;
    let leaseCResolved = false;
    const ctxB = { ...ctx, sessionPath: "/tmp/session-b.jsonl" };
    const ctxC = { ...ctx, sessionPath: "/tmp/session-c.jsonl" };

    const promiseB = host.createLease(ctxB, { appId: "app.notes" }).then((lease) => {
      leaseBResolved = true;
      order.push("acquire:B");
      return lease;
    });
    const promiseC = host.createLease(ctxC, { appId: "app.notes" }).then((lease) => {
      leaseCResolved = true;
      order.push("acquire:C");
      return lease;
    });

    await Promise.resolve();
    expect(leaseBResolved).toBe(false);
    expect(leaseCResolved).toBe(false);

    const statusWhileActive = await host.getStatus(ctx);
    expect(statusWhileActive.activeLease?.leaseId).toBe(leaseA.leaseId);
    expect(statusWhileActive.queue).toMatchObject({
      length: 2,
      waiters: [
        expect.objectContaining({ position: 1, sessionPath: "/tmp/session-b.jsonl", appId: "app.notes" }),
        expect.objectContaining({ position: 2, sessionPath: "/tmp/session-c.jsonl", appId: "app.notes" }),
      ],
    });

    // Session A keeps running uninterrupted until it explicitly stops.
    const snapshotA = await host.getAppState(ctx, leaseA.leaseId);
    expect(snapshotA.leaseId).toBe(leaseA.leaseId);

    order.push("stop:A");
    await host.stop(ctx, leaseA.leaseId);
    const leaseB = await promiseB;
    expect(leaseB.sessionPath).toBe("/tmp/session-b.jsonl");
    expect(leaseCResolved).toBe(false);

    order.push("stop:B");
    await host.stop(ctxB, leaseB.leaseId);
    const leaseC = await promiseC;
    expect(leaseC.sessionPath).toBe("/tmp/session-c.jsonl");

    expect(order).toEqual(["acquire:A", "stop:A", "acquire:B", "stop:B", "acquire:C"]);
  });

  it("waits for provider cleanup to complete before promoting the next queued waiter", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    const originalCreateLease = provider.createLease;
    let createLeaseCalls = 0;
    let finishStop: (() => void) | null = null;
    let cleanupFinished = false;
    (provider as any).createLease = vi.fn(async (...args: any[]) => {
      createLeaseCalls += 1;
      if (createLeaseCalls === 2) {
        expect(cleanupFinished).toBe(true);
      }
      return (originalCreateLease as any)(...args);
    });
    (provider as any).stop = vi.fn(async () => new Promise((resolve) => {
      finishStop = () => {
        cleanupFinished = true;
        resolve({ ok: true });
      };
    }));
    const { host } = makeHost(provider);
    const leaseA = await host.createLease(ctx, { appId: "app.notes" });

    const nextLeasePromise = host.createLease({
      ...ctx,
      sessionPath: "/tmp/other-session.jsonl",
    }, { appId: "app.notes" });
    const stopPromise = host.stop(ctx, leaseA.leaseId);
    await Promise.resolve();
    await Promise.resolve();

    expect(provider.createLease).toHaveBeenCalledTimes(1);
    finishStop?.();
    await stopPromise;
    const next = await nextLeasePromise;

    expect(next.sessionPath).toBe("/tmp/other-session.jsonl");
    expect(provider.stop).toHaveBeenCalledOnce();
    expect(provider.createLease).toHaveBeenCalledTimes(2);
  });

  it("supports AbortSignal cancellation and queue wait timeouts without disturbing the active holder", async () => {
    const { host } = makeHost();
    const leaseA = await host.createLease(ctx, { appId: "app.notes" });
    const controller = new AbortController();

    const abortedWait = host.createLease(
      { ...ctx, sessionPath: "/tmp/aborted-waiter.jsonl", signal: controller.signal },
      { appId: "app.notes" },
    );
    const timedOutWait = host.createLease(
      { ...ctx, sessionPath: "/tmp/timeout-waiter.jsonl" },
      { appId: "app.notes", queueTimeoutMs: 25 },
    );
    const survivingWait = host.createLease(
      { ...ctx, sessionPath: "/tmp/surviving-waiter.jsonl" },
      { appId: "app.notes" },
    );

    controller.abort();
    await expect(abortedWait).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.QUEUE_ABORTED });
    await expect(timedOutWait).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.QUEUE_TIMEOUT });

    // Active holder still works normally
    const snapshotA = await host.getAppState(ctx, leaseA.leaseId);
    expect(snapshotA.leaseId).toBe(leaseA.leaseId);

    // Aborting session A promotes the surviving waiter cleanly
    host.abortSession(ctx.sessionPath);
    const promoted = await survivingWait;
    expect(promoted.sessionPath).toBe("/tmp/surviving-waiter.jsonl");
  });

  it("cancels pending queue waiters on abortSession and host.dispose()", async () => {
    const { host } = makeHost();
    await host.createLease(ctx, { appId: "app.notes" });

    const ctxB = { ...ctx, sessionPath: "/tmp/queued-b.jsonl" };
    const ctxC = { ...ctx, sessionPath: "/tmp/queued-c.jsonl" };
    const waitB = host.createLease(ctxB, { appId: "app.notes" });
    const waitC = host.createLease(ctxC, { appId: "app.notes" });

    host.abortSession(ctxB.sessionPath);
    await expect(waitB).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.QUEUE_ABORTED });

    await host.dispose();
    await expect(waitC).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.QUEUE_ABORTED });
  });

  it("allows the active owner to switch target apps cleanly without queuing behind itself", async () => {
    const { host } = makeHost();
    const first = await host.createLease(ctx, { appId: "app.notes" });
    const switched = await host.createLease(ctx, { appId: "app.terminal" });

    expect(switched.leaseId).not.toBe(first.leaseId);
    expect(switched.appId).toBe("app.terminal");
    await expect(host.getAppState(ctx, first.leaseId))
      .rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.LEASE_RELEASED });
  });

  it("rejects already-aborted or mid-flight aborted createLease calls without leaking provider leases", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    let createLeaseCalls = 0;
    let stopCalls = 0;
    let releaseCalls = 0;
    const originalCreateLease = provider.createLease;
    let resolveInFlight: (() => void) | null = null;
    provider.createLease = async (leaseCtx, target) => {
      createLeaseCalls += 1;
      if (createLeaseCalls === 1) {
        await new Promise<void>((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return originalCreateLease(leaseCtx, target);
    };
    const originalStop = provider.stop;
    provider.stop = async () => {
      stopCalls += 1;
      return originalStop();
    };
    const originalReleaseLease = provider.releaseLease;
    provider.releaseLease = async () => {
      releaseCalls += 1;
      return originalReleaseLease ? originalReleaseLease() : { released: true };
    };

    const { host } = makeHost(provider);

    // Pre-aborted signal must fail before invoking provider.createLease.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(host.createLease({ ...ctx, signal: preAborted.signal }, { appId: "app.notes" }))
      .rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.QUEUE_ABORTED });
    expect(createLeaseCalls).toBe(0);

    // Mid-flight abort during provider.createLease must clean up and reject.
    const midFlight = new AbortController();
    const pendingLease = host.createLease({ ...ctx, signal: midFlight.signal }, { appId: "app.notes" });
    await vi.waitFor(() => expect(resolveInFlight).not.toBeNull());
    midFlight.abort();
    resolveInFlight?.();

    await expect(pendingLease).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.QUEUE_ABORTED });
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(releaseCalls).toBeGreaterThanOrEqual(1);
    expect((await host.getStatus(ctx)).activeLease).toBeNull();
  });

  it("blocks new createLease calls until abortSession async provider teardown completes", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    let teardownDone = false;
    let releaseTeardown: (() => void) | null = null;
    const originalCreateLease = provider.createLease;
    provider.createLease = async (leaseCtx, target) => {
      if (leaseCtx.sessionPath === "/tmp/next-after-abort.jsonl") {
        expect(teardownDone).toBe(true);
      }
      return originalCreateLease(leaseCtx, target);
    };
    provider.stop = async () => {
      await new Promise<void>((resolve) => {
        releaseTeardown = () => {
          teardownDone = true;
          resolve();
        };
      });
      return { ok: true };
    };

    const { host } = makeHost(provider);
    await host.createLease(ctx, { appId: "app.notes" });

    host.abortSession(ctx.sessionPath);
    await vi.waitFor(() => expect(releaseTeardown).not.toBeNull());

    let nextResolved = false;
    const nextLeasePromise = host.createLease(
      { ...ctx, sessionPath: "/tmp/next-after-abort.jsonl" },
      { appId: "app.notes" },
    ).then((lease) => {
      nextResolved = true;
      return lease;
    });

    await Promise.resolve();
    expect(nextResolved).toBe(false);

    releaseTeardown?.();
    const nextLease = await nextLeasePromise;
    expect(nextLease.sessionPath).toBe("/tmp/next-after-abort.jsonl");
  });

  it("reuses the active lease for the same session and target", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    let createLeaseCalls = 0;
    const originalCreateLease = provider.createLease;
    provider.createLease = async (...args) => {
      createLeaseCalls += 1;
      return originalCreateLease(...args);
    };
    const { host } = makeHost(provider);

    const first = await host.createLease(ctx, { appId: "app.notes" });
    const second = await host.createLease(ctx, { appId: "app.notes" });

    expect(second.leaseId).toBe(first.leaseId);
    expect(createLeaseCalls).toBe(1);
  });

  it("reuses a sessionId-keyed active lease when the session path moved", async () => {
    const provider = createMockComputerProvider({ providerId: "mock" });
    let createLeaseCalls = 0;
    const originalCreateLease = provider.createLease;
    provider.createLease = async (...args) => {
      createLeaseCalls += 1;
      return originalCreateLease(...args);
    };
    const { host } = makeHost(provider);
    const sessionId = "sess_computer_host_stable";

    const first = await host.createLease({
      ...ctx,
      sessionId,
      sessionPath: "/tmp/original-session.jsonl",
    }, { appId: "app.notes" });
    const second = await host.createLease({
      ...ctx,
      sessionId,
      sessionPath: "/tmp/moved-session.jsonl",
    }, { appId: "app.notes" });
    const snapshot = await host.getAppState({
      ...ctx,
      sessionId,
      sessionPath: "/tmp/moved-session.jsonl",
    }, first.leaseId);

    expect(second.leaseId).toBe(first.leaseId);
    expect(snapshot.leaseId).toBe(first.leaseId);
    expect(createLeaseCalls).toBe(1);
  });

  it("resolves missing lease and snapshot ids from the current session lease", async () => {
    const { host, provider } = makeHost();
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await (host as any).getAppState(ctx);

    expect(snapshot.leaseId).toBe(lease.leaseId);

    await host.performAction(ctx, undefined, {
      type: "click_element",
      elementId: "mock-button",
    });
    await (host as any).stop(ctx);

    expect(provider.actions.at(-2)).toMatchObject({
      leaseId: lease.leaseId,
      action: {
        type: "click_element",
        snapshotId: snapshot.snapshotId,
        elementId: "mock-button",
      },
    });
    expect(provider.actions.at(-1)).toMatchObject({ action: { type: "stop" } });
    await expect(host.getAppState(ctx, lease.leaseId))
      .rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.LEASE_RELEASED });
  });

  it("passes snapshot-bound element metadata to providers before element actions", async () => {
    const { host, provider } = makeHost();
    const lease = await host.createLease(ctx, { appId: "app.notes" });
    const snapshot = await host.getAppState(ctx, lease.leaseId);

    await host.performAction(ctx, lease.leaseId, {
      type: "click_element",
      snapshotId: snapshot.snapshotId,
      elementId: "mock-button",
    });

    expect(provider.actions.at(-1)).toMatchObject({
      action: {
        type: "click_element",
        snapshotId: snapshot.snapshotId,
        elementId: "mock-button",
        snapshotElement: {
          elementId: "mock-button",
          role: "button",
          label: "Continue",
        },
        snapshotDisplay: { width: 800, height: 600, scaleFactor: 1 },
      },
    });
  });
});
