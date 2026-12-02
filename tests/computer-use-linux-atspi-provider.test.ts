import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinuxAtspiProvider } from "../core/computer-use/providers/linux-atspi-provider.ts";
import { LINUX_ATSPI_HELPER_SCRIPT } from "../core/computer-use/providers/linux-atspi-script.ts";
import { COMPUTER_USE_ERRORS } from "../core/computer-use/errors.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeHelperDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hana-linux-atspi-test-"));
  tempDirs.push(dir);
  return dir;
}

function argValue(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] || null : null;
}

function writeHelperResult(args: string[], payload: Record<string, unknown>) {
  const resultPath = argValue(args, "--result");
  if (!resultPath) return false;
  fs.writeFileSync(resultPath, JSON.stringify(payload), "utf8");
  return true;
}

function makeRunner(
  handler: (
    command: string,
    args: string[],
    options?: Record<string, unknown>,
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }> | { stdout: string; stderr: string; exitCode: number },
) {
  const calls: Array<{
    command: string;
    args: string[];
    options?: Record<string, unknown>;
    request?: Record<string, unknown>;
  }> = [];
  return {
    calls,
    runner: {
      run: vi.fn(async (command: string, args: string[] = [], options: Record<string, unknown> = {}) => {
        const call: {
          command: string;
          args: string[];
          options?: Record<string, unknown>;
          request?: Record<string, unknown>;
        } = { command, args, options };
        const requestPath = argValue(args, "--request");
        if (requestPath && fs.existsSync(requestPath)) {
          call.request = JSON.parse(fs.readFileSync(requestPath, "utf8")) as Record<string, unknown>;
        }
        calls.push(call);
        return await handler(command, args, options);
      }),
    },
  };
}

describe("Linux AT-SPI provider contract", () => {
  it("contains valid Python 3 syntax in LINUX_ATSPI_HELPER_SCRIPT", () => {
    const probe = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
      input: LINUX_ATSPI_HELPER_SCRIPT,
      encoding: "utf8",
    });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    expect(probe.status).toBe(0);
    expect(probe.stderr).toBe("");
  });

  it("reports unsupported-platform on non-Linux hosts without spawning helper", async () => {
    const { runner, calls } = makeRunner(() => ({ stdout: "", stderr: "", exitCode: 0 }));
    const provider = createLinuxAtspiProvider({ platform: "darwin", runner, helperDir: makeHelperDir() });

    const status = await provider.getStatus();
    expect(status).toEqual({
      providerId: "linux:atspi",
      available: false,
      reason: "unsupported-platform",
      platform: "darwin",
    });
    expect(calls).toHaveLength(0);
    await expect(provider.listApps()).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.PROVIDER_UNAVAILABLE,
    });
  });

  it("writes hashed Python helper and forwards settings diagnostics in getStatus()", async () => {
    const { runner, calls } = makeRunner((_command, args) => {
      writeHelperResult(args, {
        ok: true,
        data: {
          available: true,
          reason: null,
          sessionType: "wayland",
          desktop: "ubuntu:GNOME",
          permissions: [
            { name: "atspi", granted: true },
            { name: "screenshot", granted: true, backend: "portal-screenshot" },
            { name: "input-injection", granted: false, requiresPortalAuth: true },
          ],
          diagnostics: { atspiAppCount: 4 },
        },
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      command: "python3",
      runner,
      helperDir: makeHelperDir(),
      getSettings: () => ({
        allow_linux_input_injection: true,
        linux_portal_restore_token: "restore-abc",
      }),
    });

    const status = await provider.getStatus();

    expect(status).toMatchObject({
      providerId: "linux:atspi",
      available: false,
      reason: "backend-incomplete",
      sessionType: "wayland",
      desktop: "ubuntu:GNOME",
      diagnostics: { atspiAppCount: 4 },
    });
    expect(provider.capabilities).toMatchObject({
      platform: "linux",
      screenshot: false,
      accessibilityTree: false,
      elementActions: false,
      keyboardInput: "unsupported",
    });
    expect(calls[0].command).toBe("python3");
    expect(calls[0].args[0]).toMatch(/linux-atspi-helper-[a-f0-9]{16}\.py$/);
    expect(calls[0].args).toContain("--request");
    expect(calls[0].args).toContain("--result");
    expect(calls[0].request).toEqual({
      command: "status",
      inputInjectionAllowed: true,
      hasPortalRestoreToken: true,
    });
    const reqPath = argValue(calls[0].args, "--request");
    const resPath = argValue(calls[0].args, "--result");
    expect(reqPath && fs.existsSync(reqPath)).toBe(false);
    expect(resPath && fs.existsSync(resPath)).toBe(false);
  });

  it("maps ENOENT python launch error in getStatus() to python3-not-found", async () => {
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      command: "missing-python3",
      helperDir: makeHelperDir(),
      runner: {
        run: vi.fn(async () => {
          const err = new Error("spawn missing-python3 ENOENT") as Error & { code?: string };
          err.code = "ENOENT";
          throw err;
        }),
      },
    });

    await expect(provider.getStatus()).resolves.toMatchObject({
      providerId: "linux:atspi",
      available: false,
      reason: "python3-not-found",
    });
  });

  it("handles requestPermissions() and passes restoreToken", async () => {
    const { runner, calls } = makeRunner((_command, args) => {
      writeHelperResult(args, {
        ok: true,
        data: {
          available: true,
          sessionType: "wayland",
          permissions: [{ name: "input-injection", granted: true }],
          inputAuthorized: true,
          restoreToken: "portal-token-999",
        },
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
      getSettings: () => ({ allow_linux_input_injection: false }),
    });

    const result = await provider.requestPermissions({ prompt: true, requestInputInjection: true });

    expect(calls[0].request).toMatchObject({
      command: "request_permissions",
      prompt: true,
      requestInputInjection: true,
    });
    expect(result).toMatchObject({
      providerId: "linux:atspi",
      available: true,
      inputAuthorized: true,
      restoreToken: "portal-token-999",
    });
  });

  it("blocks press_key until Linux input injection authorization is enabled", async () => {
    const { runner, calls } = makeRunner((_command, args) => {
      writeHelperResult(args, { ok: true, data: { ok: true } });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    let allowInput = false;
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
      getSettings: () => ({ allow_linux_input_injection: allowInput }),
    });

    const lease = await provider.createLease({}, { pid: 123, windowId: "win-1" });
    await expect(provider.performAction({}, lease, { type: "press_key", key: "Return" })).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL,
    });
    expect(calls).toHaveLength(0);

    allowInput = true;
    await expect(provider.performAction({}, lease, { type: "press_key", key: "Return" })).resolves.toEqual({
      ok: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].request).toMatchObject({
      command: "perform_action",
      inputInjectionAllowed: true,
      action: { type: "press_key", key: "Return" },
    });
  });

  it("rejects oversized helper result files before parsing into memory", async () => {
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const provider = createLinuxAtspiProvider({
        platform: "linux",
        helperDir: makeHelperDir(),
        maxResultBytes: 128,
        runner: {
          run: vi.fn(async (_command, args = []) => {
            const resultPath = argValue(args, "--result");
            if (resultPath) {
              fs.writeFileSync(resultPath, '{"ok":true,"data":{"apps":[]}}', "utf8");
              fs.truncateSync(resultPath, 129);
            }
            return { stdout: "", stderr: "", exitCode: 0 };
          }),
        },
      });

      await expect(provider.listApps()).rejects.toMatchObject({
        code: COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
        message: expect.stringContaining("exceeded the payload limit"),
      });
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("derives valid appId for desktopId-only leases without producing window:null", async () => {
    const { runner } = makeRunner(() => ({ stdout: "", stderr: "", exitCode: 0 }));
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
    });

    const lease = await provider.createLease({}, { desktopId: "org.gnome.Calculator.desktop" });

    expect(lease.appId).toBe("org.gnome.Calculator.desktop");
    expect(lease.windowId).toBeNull();
  });

  it.skipIf(process.platform === "win32")("creates helper dir with 0700 and helper/request files with 0600 modes", async () => {
    const helperDir = makeHelperDir();
    let seenHelperMode: number | null = null;
    let seenRequestMode: number | null = null;
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      helperDir,
      runner: {
        run: vi.fn(async (_command, args = []) => {
          seenHelperMode = fs.statSync(args[0]).mode & 0o777;
          const requestPath = argValue(args, "--request");
          if (requestPath) {
            seenRequestMode = fs.statSync(requestPath).mode & 0o777;
          }
          writeHelperResult(args, { ok: true, data: { available: true, permissions: [] } });
          return { stdout: "", stderr: "", exitCode: 0 };
        }),
      },
    });

    await provider.getStatus();

    expect(fs.statSync(helperDir).mode & 0o777).toBe(0o700);
    expect(seenHelperMode).toBe(0o600);
    expect(seenRequestMode).toBe(0o600);
  });
});
