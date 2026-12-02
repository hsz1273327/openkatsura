import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createPreferencesRoute } from "../server/routes/preferences.ts";

function makeApp(engine: Record<string, unknown>, options: Record<string, unknown> = {}) {
  const app = new Hono();
  app.route("/api", createPreferencesRoute(engine, options));
  return app;
}

function makeEngine(options: { computerUseSettings?: Record<string, unknown> } = {}) {
  const computerUseSettings = options.computerUseSettings || {
    enabled: true,
    provider_by_platform: { darwin: "macos:cua", win32: "windows:uia", linux: "mock" },
    allow_windows_input_injection: false,
    app_approvals: [],
  };
  const computerHost = {
    getStatus: vi.fn(async () => ({ selectedProviderId: "mock", providers: [] })),
    requestPermissions: vi.fn(async () => ({ providerId: "mock", available: true, permissions: [] })),
  };
  return {
    getSharedModels: vi.fn(() => ({})),
    getSearchConfig: vi.fn(() => ({})),
    getUtilityApi: vi.fn(() => ({})),
    setSharedModels: vi.fn(),
    setSearchConfig: vi.fn(),
    setUtilityApi: vi.fn(),
    currentAgentId: "hana",
    emitEvent: vi.fn(),
    getComputerUseSettings: vi.fn(() => computerUseSettings),
    setComputerUseSettings: vi.fn((settings) => settings),
    updateComputerUseSettings: undefined as undefined | ((settings: { enabled?: boolean }) => Promise<Record<string, unknown>>),
    approveComputerUseApp: vi.fn((approval) => ({ app_approvals: [approval] })),
    revokeComputerUseApp: vi.fn(() => ({ app_approvals: [] })),
    getComputerHost: vi.fn(() => computerHost),
    computerHost,
  };
}

describe("Computer Use preference routes", () => {
  it("returns settings and provider status", async () => {
    const engine = makeEngine();
    const app = makeApp(engine);

    const res = await app.request("/api/preferences/computer-use");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.selectedProviderId).toBe("mock");
    expect(body.settings.provider_by_platform.darwin).toBe("macos:cua");
  });

  it("does not initialize or probe ComputerHost while Computer Use is disabled", async () => {
    const engine = makeEngine({
      computerUseSettings: {
        enabled: false,
        provider_by_platform: { darwin: "macos:cua", win32: "windows:uia", linux: "mock" },
        allow_windows_input_injection: false,
        app_approvals: [],
      },
    });
    const app = makeApp(engine);

    const res = await app.request("/api/preferences/computer-use");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(engine.getComputerHost).not.toHaveBeenCalled();
    expect(engine.computerHost.getStatus).not.toHaveBeenCalled();
    expect(body.status).toMatchObject({
      enabled: false,
      providers: [],
      activeLease: null,
    });
    expect(body.selectedProviderId).toBe(body.settings.provider_by_platform[process.platform] || null);
  });

  it("updates settings", async () => {
    const engine = makeEngine();
    const app = makeApp(engine);

    const res = await app.request("/api/preferences/computer-use", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider_by_platform: { darwin: "mock" } }),
    });

    expect(res.status).toBe(200);
    expect(engine.setComputerUseSettings).toHaveBeenCalledWith({ provider_by_platform: { darwin: "mock" } });
  });

  it("uses the async Computer Use settings updater when available", async () => {
    const engine = makeEngine();
    const updateSpy = vi.fn(async (settings: { enabled?: boolean }) => ({
      enabled: settings.enabled,
      provider_by_platform: { darwin: "macos:cua", win32: "windows:uia", linux: "mock" },
      allow_windows_input_injection: false,
      app_approvals: [],
    }));
    engine.updateComputerUseSettings = updateSpy;
    const app = makeApp(engine);

    const res = await app.request("/api/preferences/computer-use", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });

    expect(res.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith({ enabled: false });
    expect(engine.setComputerUseSettings).not.toHaveBeenCalled();
  });

  it("approves and revokes apps", async () => {
    const engine = makeEngine();
    const app = makeApp(engine);
    const approval = { providerId: "macos:cua", appId: "com.apple.calculator", appName: "Calculator" };

    const approved = await app.request("/api/preferences/computer-use/approvals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(approval),
    });
    const revoked = await app.request("/api/preferences/computer-use/approvals", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "macos:cua", appId: "com.apple.calculator" }),
    });

    expect(approved.status).toBe(200);
    expect(revoked.status).toBe(200);
    expect(engine.approveComputerUseApp).toHaveBeenCalledWith(approval);
    expect(engine.revokeComputerUseApp).toHaveBeenCalledWith({ providerId: "macos:cua", appId: "com.apple.calculator" });
  });

  it("requests system permissions through the selected provider", async () => {
    const engine = makeEngine();
    const app = makeApp(engine);

    const res = await app.request("/api/preferences/computer-use/request-permissions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "mock" }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.result.providerId).toBe("mock");
    expect(engine.computerHost.requestPermissions).toHaveBeenCalledWith({}, "mock");
  });

  it("forwards Linux portal permission prompt and input-injection flags", async () => {
    const engine = makeEngine();
    const app = makeApp(engine, { platform: "linux" });

    const res = await app.request("/api/preferences/computer-use/request-permissions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerId: "linux:atspi",
        prompt: true,
        requestInputInjection: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(engine.computerHost.requestPermissions).toHaveBeenCalledWith(
      { prompt: true, requestInputInjection: true },
      "linux:atspi",
    );
  });

  it("exposes Computer Use on Linux with linux:atspi as default provider", async () => {
    const engine = makeEngine({
      computerUseSettings: {
        enabled: true,
        provider_by_platform: { darwin: "macos:cua", win32: "windows:uia", linux: "linux:atspi" },
        allow_windows_input_injection: false,
        allow_linux_input_injection: false,
        linux_input_prompted: false,
        linux_portal_restore_token: null,
        app_approvals: [],
      },
    });
    engine.computerHost.getStatus = vi.fn(async () => ({ selectedProviderId: "linux:atspi", providers: [] }));
    const app = makeApp(engine, { platform: "linux" });

    const res = await app.request("/api/preferences/computer-use");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.settings.enabled).toBe(true);
    expect(body.selectedProviderId).toBe("linux:atspi");
  });

  it("keeps Computer Use unavailable on unsupported platforms even if stored settings were enabled", async () => {
    const engine = makeEngine();
    const app = makeApp(engine, { platform: "freebsd" });

    const res = await app.request("/api/preferences/computer-use");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(engine.getComputerHost).not.toHaveBeenCalled();
    expect(body.settings.enabled).toBe(false);
    expect(body.status).toMatchObject({
      enabled: false,
      platform: "freebsd",
      supported: false,
      providers: [],
      activeLease: null,
    });
    expect(body.selectedProviderId).toBeNull();

    const put = await app.request("/api/preferences/computer-use", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    const putBody = await put.json();

    expect(put.status).toBe(400);
    expect(putBody.error).toMatch(/not supported/i);
    expect(engine.setComputerUseSettings).not.toHaveBeenCalled();
  });

  it("includes dedicated Computer Use executor and FIFO queue status when enabled", async () => {
    const engine = makeEngine();
    (engine as { getComputerUseExecutor?: () => unknown }).getComputerUseExecutor = () => ({
      getStatus: () => ({
        executorId: "computer-use-executor",
        threadId: "computer-use-executor",
        busy: true,
        activeTask: { taskId: "t-1", appName: "Calculator", status: "running" },
        queueLength: 2,
        queue: [],
      }),
    });
    const app = makeApp(engine);

    const res = await app.request("/api/preferences/computer-use");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.executor).toMatchObject({
      executorId: "computer-use-executor",
      busy: true,
      queueLength: 2,
      activeTask: { appName: "Calculator" },
    });
  });

});
