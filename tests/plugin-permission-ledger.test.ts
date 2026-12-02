import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreferencesManager } from "../core/preferences-manager.ts";
import { PluginPermissionLedger } from "../core/plugin-permission-ledger.ts";
import { createPluginsRoute } from "../server/routes/plugins.ts";
import { PLUGIN_CAPABILITY_1_1 } from "../packages/plugin-protocol/src/index.ts";

const tempDirs: string[] = [];

function makeTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "katsura-perm-ledger-"));
  tempDirs.push(dir);
  const userDir = path.join(dir, "user");
  const agentsDir = path.join(dir, "agents");
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  return { dir, userDir, agentsDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PluginPermissionLedger", () => {
  it("enforces default deny, persists grants across reload, and supports deny/revoke/clear", () => {
    const { dir, userDir, agentsDir } = makeTempHome();
    const prefs = new PreferencesManager({ userDir, agentsDir });
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs, hanakoHome: dir });

    expect(ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(false);
    expect(ledger.query("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBeNull();

    ledger.grant("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE, { pluginVersion: "1.1.0" });
    ledger.deny("bridge-qq", PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN, { pluginVersion: "1.1.0" });

    expect(ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(true);
    expect(ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN)).toBe(false);
    expect(ledger.query("bridge-qq", PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN)?.decision).toBe("denied");

    // Reload from disk via fresh PreferencesManager
    const prefs2 = new PreferencesManager({ userDir, agentsDir });
    const ledger2 = new PluginPermissionLedger({ preferencesManager: prefs2, hanakoHome: dir });
    expect(ledger2.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(true);
    expect(ledger2.query("bridge-qq", PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN)?.decision).toBe("denied");

    // Revoke reverts to default deny
    expect(ledger2.revoke("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(true);
    expect(ledger2.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(false);
    expect(ledger2.revoke("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(false);

    // Clear removes all records for plugin
    expect(ledger2.clearPlugin("bridge-qq")).toBe(true);
    expect(ledger2.listAll()).toEqual({});
  });

  it("rejects unknown capabilities and reconciles version upgrades without auto-granting new capabilities", () => {
    const ledger = new PluginPermissionLedger();
    expect(() => ledger.grant("p1", "app/does-not-exist")).toThrow(/Unknown Plugin Protocol 1\.1 capability/);

    ledger.grant("p1", PLUGIN_CAPABILITY_1_1.RESOURCES_READ, { pluginVersion: "1.0.0" });
    ledger.grant("p1", PLUGIN_CAPABILITY_1_1.USAGE_READ, { pluginVersion: "1.0.0" });

    // Upgrade to 1.1.0: drops usage.read, keeps resources.read, adds network.fetch
    const rec = ledger.reconcilePluginVersion("p1", "1.1.0", [
      PLUGIN_CAPABILITY_1_1.RESOURCES_READ,
      PLUGIN_CAPABILITY_1_1.NETWORK_FETCH,
    ]);
    expect(rec.removedCapabilities).toEqual([PLUGIN_CAPABILITY_1_1.USAGE_READ]);
    expect(rec.addedCapabilities).toEqual([PLUGIN_CAPABILITY_1_1.NETWORK_FETCH]);
    expect(rec.pendingCapabilities).toEqual([PLUGIN_CAPABILITY_1_1.NETWORK_FETCH]);

    // Existing grant retained; new capability NOT auto-granted; removed capability pruned
    expect(ledger.isGranted("p1", PLUGIN_CAPABILITY_1_1.RESOURCES_READ)).toBe(true);
    expect(ledger.isGranted("p1", PLUGIN_CAPABILITY_1_1.NETWORK_FETCH)).toBe(false);
    expect(ledger.query("p1", PLUGIN_CAPABILITY_1_1.USAGE_READ)).toBeNull();
  });
});

describe("Plugin permission REST routes", () => {
  function makeRouteApp() {
    const { dir, userDir, agentsDir } = makeTempHome();
    const prefs = new PreferencesManager({ userDir, agentsDir });
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs, hanakoHome: dir });
    const lifecycleOrder: string[] = [];
    const engine = {
      pluginPermissionLedger: ledger,
      syncPluginExtensions: vi.fn().mockResolvedValue(undefined),
      removePluginInstallRecord: vi.fn(),
      pluginManager: {
        listPlugins: vi.fn(() => [
          {
            id: "bridge-qq",
            pluginKey: "community:bridge-qq",
            source: "community",
            status: "loaded",
            version: "1.1.0",
            capabilities: [
              PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE,
              PLUGIN_CAPABILITY_1_1.NETWORK_FETCH,
            ],
          },
        ]),
        unloadPlugin: vi.fn(async () => {
          lifecycleOrder.push(`unload:granted=${ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)}`);
        }),
        enablePlugin: vi.fn(async () => {
          lifecycleOrder.push(`enable:granted=${ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)}`);
        }),
        removePlugin: vi.fn().mockResolvedValue(null),
      },
    };
    const app = new Hono();
    app.route("/api", createPluginsRoute(engine));
    return { app, ledger, engine, lifecycleOrder };
  }

  it("supports GET, PUT (body & encoded param), DELETE revoke, auto-reloads Bridge plugins, and clears ledger on uninstall", async () => {
    const { app, ledger, lifecycleOrder } = makeRouteApp();

    const getInitial = await app.request("/api/plugins/bridge-qq/permissions");
    expect(getInitial.status).toBe(200);
    const initialBody = await getInitial.json();
    expect(initialBody.pendingCapabilities).toEqual([
      PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE,
      PLUGIN_CAPABILITY_1_1.NETWORK_FETCH,
    ]);

    // Reject missing decision with 400 (never default-allow)
    const missingDecisionRes = await app.request("/api/plugins/bridge-qq/permissions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capability: PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE }),
    });
    expect(missingDecisionRes.status).toBe(400);
    expect((await missingDecisionRes.json()).code).toBe("INVALID_DECISION");
    expect(ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(false);

    // Grant app/bridge.provide via JSON body -> persists allowed, then reloads plugin
    const grantRes = await app.request("/api/plugins/bridge-qq/permissions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capability: PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE, decision: "allowed" }),
    });
    expect(grantRes.status).toBe(200);
    const grantBody = await grantRes.json();
    expect(grantBody.record.decision).toBe("allowed");
    expect(grantBody.reloaded).toBe(true);
    expect(ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(true);
    expect(lifecycleOrder).toEqual(["enable:granted=true"]);

    // Deny non-bridge capability via URL-encoded path parameter -> no auto-reload needed
    const encodedCap = encodeURIComponent(PLUGIN_CAPABILITY_1_1.NETWORK_FETCH);
    const denyRes = await app.request(`/api/plugins/bridge-qq/permissions/${encodedCap}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "denied" }),
    });
    expect(denyRes.status).toBe(200);
    expect((await denyRes.json()).reloaded).toBe(false);
    expect(ledger.query("bridge-qq", PLUGIN_CAPABILITY_1_1.NETWORK_FETCH)?.decision).toBe("denied");

    // Reject unknown capability with 400
    const badRes = await app.request("/api/plugins/bridge-qq/permissions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capability: "app/unknown", decision: "allowed" }),
    });
    expect(badRes.status).toBe(400);

    // Revoke app/bridge.provide via DELETE -> unloads while still granted (for bridge:unregister-provider), then revokes, then reloads
    const encodedBridge = encodeURIComponent(PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE);
    const revokeRes = await app.request(`/api/plugins/bridge-qq/permissions/${encodedBridge}`, {
      method: "DELETE",
    });
    expect(revokeRes.status).toBe(200);
    const revokeBody = await revokeRes.json();
    expect(revokeBody.revoked).toBe(true);
    expect(revokeBody.reloaded).toBe(true);
    expect(ledger.isGranted("bridge-qq", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE)).toBe(false);
    expect(lifecycleOrder).toEqual([
      "enable:granted=true",
      "unload:granted=true",
      "enable:granted=false",
    ]);

    // Uninstall clears remaining records
    const uninstallRes = await app.request("/api/plugins/bridge-qq", { method: "DELETE" });
    expect(uninstallRes.status).toBe(200);
    expect(ledger.listAll()).toEqual({});
  });
});
