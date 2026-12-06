import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  DEFAULT_SESSION_MODE,
  ENGINEERING_COORDINATOR_BLOCKED_TOOLS,
  SESSION_MODES,
  buildSessionModePrompt,
  isEngineeringSessionMode,
  normalizeSessionMode,
} from "../core/session-mode.ts";
import {
  SESSION_PERMISSION_MODES,
  classifySessionPermission,
} from "../core/session-permission-mode.ts";
import { PreferencesManager } from "../core/preferences-manager.ts";
import { createPreferencesRoute } from "../server/routes/preferences.ts";
import { authorizeHttpRoute } from "../server/http/route-security.ts";

describe("Issue #40: Lightweight vs Engineering session mode", () => {
  it("normalizes valid session modes and defaults unknown inputs to lightweight", () => {
    expect(DEFAULT_SESSION_MODE).toBe("lightweight");
    expect(normalizeSessionMode("lightweight")).toBe("lightweight");
    expect(normalizeSessionMode("ENGINEERING")).toBe("engineering");
    expect(normalizeSessionMode({ sessionMode: "engineering" })).toBe("engineering");
    expect(normalizeSessionMode({ mode: "lightweight" })).toBe("lightweight");
    expect(normalizeSessionMode("invalid")).toBe("lightweight");
    expect(normalizeSessionMode(null)).toBe("lightweight");

    expect(isEngineeringSessionMode("engineering")).toBe(true);
    expect(isEngineeringSessionMode("lightweight")).toBe(false);
    expect(isEngineeringSessionMode(undefined)).toBe(false);
  });

  it("keeps lightweight prompt overhead empty and emits coordinator guidance in engineering mode", () => {
    expect(buildSessionModePrompt(SESSION_MODES.LIGHTWEIGHT, "en")).toBe("");
    expect(buildSessionModePrompt(SESSION_MODES.LIGHTWEIGHT, "zh")).toBe("");

    const enPrompt = buildSessionModePrompt(SESSION_MODES.ENGINEERING, "en");
    expect(enPrompt).toContain("Engineering Coordinator");
    expect(enPrompt).toContain('role: "coding"');
    expect(enPrompt).toContain('role: "research"');

    const zhPrompt = buildSessionModePrompt(SESSION_MODES.ENGINEERING, "zh-CN");
    expect(zhPrompt).toContain("工程协调模式");
    expect(zhPrompt).toContain('role: "coding"');
  });

  it("gates heavy workspace write/command tools on the main session in engineering mode while keeping read/subagent tools and subagent execution open", () => {
    for (const toolName of ENGINEERING_COORDINATOR_BLOCKED_TOOLS) {
      // Lightweight mode allows direct execution in operate mode
      const lightDecision = classifySessionPermission({
        mode: SESSION_PERMISSION_MODES.OPERATE,
        toolName,
        context: { isSubagent: false, sessionMode: SESSION_MODES.LIGHTWEIGHT },
      });
      expect(lightDecision.action, `lightweight ${toolName}`).toBe("allow");

      // Engineering mode blocks direct heavy mutations on main coordinator session
      const engDecision = classifySessionPermission({
        mode: SESSION_PERMISSION_MODES.OPERATE,
        toolName,
        context: { isSubagent: false, sessionMode: SESSION_MODES.ENGINEERING },
      });
      expect(engDecision, `engineering main ${toolName}`).toMatchObject({
        action: "deny",
        code: "ACTION_BLOCKED_BY_ENGINEERING_MODE",
        details: { toolName, layer: "engineering_coordinator" },
      });

      // Dispatched subagents (isSubagent: true) are NOT blocked by engineering mode
      const subagentDecision = classifySessionPermission({
        mode: SESSION_PERMISSION_MODES.OPERATE,
        toolName,
        context: { isSubagent: true, sessionMode: SESSION_MODES.ENGINEERING },
      });
      expect(subagentDecision.action, `engineering subagent ${toolName}`).toBe("allow");
    }

    // Read-only & coordination tools remain allowed in engineering mode
    for (const toolName of ["read", "grep", "find", "ls", "web_search", "subagent", "subagent_reply"]) {
      const decision = classifySessionPermission({
        mode: SESSION_PERMISSION_MODES.OPERATE,
        toolName,
        context: { isSubagent: false, sessionMode: SESSION_MODES.ENGINEERING },
      });
      expect(decision.action, `engineering coordinator allowed ${toolName}`).toBe("allow");
    }
  });

  it("persists session_mode_default via PreferencesManager", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hana-session-mode-"));
    const userDir = path.join(tmpRoot, "user");
    const agentsDir = path.join(tmpRoot, "agents");
    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    try {
      const prefs = new PreferencesManager({ userDir, agentsDir });
      expect(prefs.getSessionModeDefault()).toBe("lightweight");

      expect(prefs.setSessionModeDefault("engineering")).toBe("engineering");
      const reloaded = new PreferencesManager({ userDir, agentsDir });
      expect(reloaded.getSessionModeDefault()).toBe("engineering");

      expect(reloaded.setSessionModeDefault("lightweight")).toBe("lightweight");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("serves GET/PUT /preferences/session-mode-default with validation", async () => {
    let stored = "lightweight";
    const engine = {
      getSessionModeDefault: vi.fn(() => stored),
      setSessionModeDefault: vi.fn((mode: string) => {
        stored = mode;
        return stored;
      }),
    };
    const app = new Hono();
    app.route("/api", createPreferencesRoute(engine));

    const getRes = await app.request("/api/preferences/session-mode-default");
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ sessionMode: "lightweight" });

    const putRes = await app.request("/api/preferences/session-mode-default", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionMode: "engineering" }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({ ok: true, sessionMode: "engineering" });

    const badRes = await app.request("/api/preferences/session-mode-default", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionMode: "invalid-mode" }),
    });
    expect(badRes.status).toBe(400);
  });

  it("authorizes /api/session-mode and /api/preferences/session-mode-default with chat scope", () => {
    const chatPrincipal = {
      kind: "device",
      connectionKind: "remote",
      credentialKind: "device_token",
      scopes: ["chat"],
    };
    const readOnlyPrincipal = {
      kind: "device",
      connectionKind: "remote",
      credentialKind: "device_token",
      scopes: ["files.read"],
    };

    for (const [method, routePath] of [
      ["GET", "/api/session-mode"],
      ["POST", "/api/session-mode"],
      ["GET", "/api/preferences/session-mode-default"],
      ["PUT", "/api/preferences/session-mode-default"],
    ]) {
      expect(authorizeHttpRoute({ method, path: routePath, principal: chatPrincipal }), `${method} ${routePath}`)
        .toMatchObject({ allowed: true });
      expect(authorizeHttpRoute({ method, path: routePath, principal: readOnlyPrincipal }), `${method} ${routePath}`)
        .toMatchObject({ allowed: false, error: "insufficient_scope", requiredScope: "chat" });
    }
  });
});
