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
  it("contains valid Python 3 syntax and avoids Python 3.9+ removesuffix in LINUX_ATSPI_HELPER_SCRIPT", () => {
    expect(LINUX_ATSPI_HELPER_SCRIPT).not.toContain("removesuffix");
    const probe = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
      input: LINUX_ATSPI_HELPER_SCRIPT,
      encoding: "utf8",
    });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    expect(probe.status).toBe(0);
    expect(probe.stderr || "").not.toContain("Traceback");
  });

  it("handles malformed Exec= strings and missing Pillow gracefully in helper functions", () => {
    const pyCheck = [
      "import base64, importlib.util, pathlib, sys, tempfile",
      "sys.modules['PIL'] = None",
      "src = sys.stdin.read()",
      "with tempfile.NamedTemporaryFile('w', suffix='.py', delete=False) as tf:",
      "    tf.write(src)",
      "    path = tf.name",
      "spec = importlib.util.spec_from_file_location('linux_atspi_helper', path)",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "assert mod.strip_exec_field_codes('my-app --title \"unclosed %u') == ['my-app', '--title', '\"unclosed']",
      "assert mod.strip_desktop_suffix('Org.Test.desktop') == 'Org.Test'",
      "png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=')",
      "loaded = mod.load_captured_png_bytes(png)",
      "assert loaded['width'] == 1 and loaded['height'] == 1",
      "encoded = mod.encode_window_screenshot(loaded, {'x': 0, 'y': 0, 'width': 1, 'height': 1}, 'wayland')",
      "assert encoded['width'] == 1 and encoded['height'] == 1 and encoded['data']",
      "pathlib.Path(path).unlink(missing_ok=True)",
    ].join("\n");
    const probe = spawnSync("python3", ["-c", pyCheck], {
      input: LINUX_ATSPI_HELPER_SCRIPT,
      encoding: "utf8",
    });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    expect(probe.status).toBe(0);
    expect(probe.stderr || "").not.toContain("Traceback");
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
      available: true,
      reason: null,
      sessionType: "wayland",
      desktop: "ubuntu:GNOME",
      diagnostics: { atspiAppCount: 4 },
    });
    expect(provider.capabilities).toMatchObject({
      platform: "linux",
      screenshot: true,
      accessibilityTree: true,
      elementActions: true,
      textInput: "semantic",
      keyboardInput: "allowed",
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

  it("validates snapshot drift, actions, value editing, scroll, and key combos in helper functions", () => {
    const pyCheck = [
      "import importlib.util, pathlib, sys, tempfile",
      "src = sys.stdin.read()",
      "with tempfile.NamedTemporaryFile('w', suffix='.py', delete=False) as tf:",
      "    tf.write(src)",
      "    path = tf.name",
      "spec = importlib.util.spec_from_file_location('linux_atspi_helper_actions', path)",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "class FakeAction:",
      "    def __init__(self, names):",
      "        self.names = names",
      "        self.called = []",
      "    def get_n_actions(self): return len(self.names)",
      "    def get_name(self, i): return self.names[i]",
      "    def do_action(self, i): self.called.append(i); return True",
      "class FakeEdit:",
      "    def __init__(self): self.value = ''",
      "    def set_text_contents(self, t): self.value = t; return True",
      "class FakeValue:",
      "    def __init__(self): self.v = 10.0",
      "    def get_current_value(self): return self.v",
      "    def get_minimum_value(self): return 0.0",
      "    def get_maximum_value(self): return 100.0",
      "    def get_minimum_increment(self): return 5.0",
      "    def set_current_value(self, nv): self.v = nv",
      "class FakeExt: x = 10; y = 20; width = 80; height = 30",
      "class FakeNode:",
      "    def __init__(self, role, label, acc='', children=None, action=None, edit=None, val=None):",
      "        self._role = role; self._label = label; self._acc = acc",
      "        self._children = children or []",
      "        self._action = action; self._edit = edit; self._val = val",
      "    def get_child_count(self): return len(self._children)",
      "    def get_child_at_index(self, idx): return self._children[idx]",
      "    def get_role_name(self): return self._role",
      "    def get_name(self): return self._label",
      "    def get_accessible_id(self): return self._acc",
      "    def get_extents(self, _): return FakeExt()",
      "    def get_action_iface(self): return self._action",
      "    def get_editable_text_iface(self): return self._edit",
      "    def get_text_iface(self): return None",
      "    def get_value_iface(self): return self._val",
      "    def get_component_iface(self): return None",
      "class FakeAtspi:",
      "    class CoordType: SCREEN = 0",
      "btn = FakeNode('push button', 'Save', 'btn-save', action=FakeAction(['click', 'popup-menu']))",
      "class PyGiAction:",
      "    def __init__(self, names): self.names = names; self.called = []",
      "    def get_name(self): return 'Save'",
      "    def get_n_actions(self): return len(self.names)",
      "    def get_action_name(self, i): return self.names[i]",
      "    def do_action(self, i): self.called.append(i); return True",
      "pygi_btn = FakeNode('push button', 'Save', 'btn-pygi', action=PyGiAction(['click', 'popup-menu']))",
      "inp = FakeNode('entry', 'Title', edit=FakeEdit())",
      "sb = FakeNode('scroll bar', '', val=FakeValue())",
      "win = FakeNode('frame', 'Doc', children=[btn, inp, sb])",
      "assert mod.element_patterns(pygi_btn) == ['Action', 'action:click', 'action:popup-menu']",
      "ok_pygi, pat_pygi = mod.invoke_element_action(pygi_btn, mod.PRIMARY_ACTION_NAMES)",
      "assert ok_pygi and pat_pygi == 'Action:click'",
      "class CollidingZeroArgAction:",
      "    def __init__(self): self.called = []",
      "    def get_name(self): return 'Save'",
      "    def get_n_actions(self): return 1",
      "    def do_action(self, i): self.called.append(i); return True",
      "colliding_btn = FakeNode('push button', 'Save', 'btn-colliding', action=CollidingZeroArgAction())",
      "assert mod.read_action_name(colliding_btn.get_action_iface(), 0) == ''",
      "ok_col, pat_col = mod.invoke_element_action(colliding_btn, mod.PRIMARY_ACTION_NAMES)",
      "assert ok_col and pat_col == 'Action:0' and colliding_btn._action.called == [0]",
      "assert mod.find_element_by_id(win, 'atspi:0.0') is btn",
      "assert mod.find_element_by_id(win, 'atspi:0.99') is None",
      "assert mod.test_element_matches_snapshot(btn, {'role': 'push button', 'label': 'Save', 'accessibleId': 'btn-save'}, FakeAtspi())['ok'] is True",
      "assert mod.test_element_matches_snapshot(btn, {'role': 'push button', 'label': 'Other'}, FakeAtspi())['reason'] == 'label-mismatch'",
      "ok_click, pat_click = mod.invoke_element_action(btn, mod.PRIMARY_ACTION_NAMES)",
      "assert ok_click and pat_click == 'Action:click'",
      "ok_sec, pat_sec = mod.invoke_element_action(btn, mod.SECONDARY_ACTION_NAMES, allow_default_fallback=False)",
      "assert ok_sec and pat_sec == 'Action:popup-menu'",
      "ok_edit, pat_edit = mod.set_element_value(inp, 'Hello Linux')",
      "assert ok_edit and inp._edit.value == 'Hello Linux' and 'EditableText' in pat_edit",
      "ok_scr, _ = mod.scroll_element(sb, FakeAtspi(), 'down', 2)",
      "assert ok_scr and sb._val.v == 20.0",
      "mods, keys = mod.normalize_key_combo('Ctrl+Shift+c')",
      "assert mods == ['ctrl', 'shift'] and keys == ['c']",
      "assert mod.key_token_to_keysym('Return') == 0xFF0D",
      "pathlib.Path(path).unlink(missing_ok=True)",
    ].join("\n");
    const probe = spawnSync("python3", ["-c", pyCheck], {
      input: LINUX_ATSPI_HELPER_SCRIPT,
      encoding: "utf8",
    });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    expect(probe.status).toBe(0);
    expect(probe.stderr || "").not.toContain("Traceback");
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

  it("resolves running apps by desktopId in createLease() without launching", async () => {
    const { runner, calls } = makeRunner((_command, args) => {
      writeHelperResult(args, {
        ok: true,
        data: {
          apps: [{
            appId: "pid:4242",
            name: "Calculator",
            processId: 4242,
            desktopId: "org.gnome.Calculator.desktop",
            windows: [{
              windowId: "atspi:4242:0",
              title: "Calculator",
              bounds: { x: 0, y: 0, width: 420, height: 520 },
            }],
          }],
        },
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
    });

    const lease = await provider.createLease({}, { desktopId: "org.gnome.Calculator.desktop" });

    expect(calls).toHaveLength(1);
    expect(calls[0].request).toEqual({ command: "list_apps" });
    expect(lease).toMatchObject({
      appId: "pid:4242",
      windowId: "atspi:4242:0",
      providerState: {
        processId: 4242,
        desktopId: "org.gnome.Calculator.desktop",
        windowId: "atspi:4242:0",
      },
    });
  });

  it("launches closed apps via launch_app and polls list_apps until a window appears", async () => {
    let listCallCount = 0;
    const { runner, calls } = makeRunner((_command, args) => {
      const req = JSON.parse(fs.readFileSync(argValue(args, "--request")!, "utf8"));
      if (req.command === "list_apps") {
        listCallCount += 1;
        writeHelperResult(args, {
          ok: true,
          data: {
            apps: listCallCount >= 2 ? [{
              appId: "pid:9001",
              name: "Text Editor",
              processId: 9001,
              desktopId: "org.gnome.TextEditor.desktop",
              windows: [{ windowId: "atspi:9001:0", title: "Untitled", bounds: { x: 0, y: 0, width: 800, height: 600 } }],
            }] : [],
          },
        });
      } else if (req.command === "launch_app") {
        writeHelperResult(args, {
          ok: true,
          data: {
            launched: true,
            method: "gio-launch",
            desktopId: "org.gnome.TextEditor.desktop",
            appName: "Text Editor",
          },
        });
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
      launchRetryAttempts: 2,
      launchRetryDelayMs: 0,
    });

    const lease = await provider.createLease({}, { name: "Text Editor" });

    expect(calls.map((c) => c.request?.command)).toEqual(["list_apps", "launch_app", "list_apps"]);
    expect(calls[2].request).toEqual({ command: "list_apps", includeDesktopEntries: false });
    expect(lease).toMatchObject({
      appId: "pid:9001",
      windowId: "atspi:9001:0",
      providerState: { processId: 9001, desktopId: "org.gnome.TextEditor.desktop" },
    });
  });

  it("throws TARGET_NOT_FOUND when launched app never exposes an AT-SPI window", async () => {
    const { runner } = makeRunner((_command, args) => {
      const req = JSON.parse(fs.readFileSync(argValue(args, "--request")!, "utf8"));
      if (req.command === "list_apps") {
        writeHelperResult(args, { ok: true, data: { apps: [] } });
      } else if (req.command === "launch_app") {
        writeHelperResult(args, { ok: true, data: { launched: true, desktopId: "app.desktop", appName: "App" } });
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
      launchRetryAttempts: 2,
      launchRetryDelayMs: 0,
    });

    await expect(provider.createLease({}, { name: "App" })).rejects.toMatchObject({
      code: COMPUTER_USE_ERRORS.TARGET_NOT_FOUND,
    });
  });

  it("normalizes getAppState() screenshots, display bounds, and AT-SPI elements", async () => {
    const { runner } = makeRunner((_command, args) => {
      writeHelperResult(args, {
        ok: true,
        data: {
          appId: "pid:55",
          windowId: "atspi:55:0",
          screenshot: {
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
            mimeType: "image/png",
            width: 800,
            height: 600,
            scaleFactor: 1,
            screenBounds: { x: 0, y: 0, width: 800, height: 600 },
          },
          display: { width: 800, height: 600, scaleFactor: 1, x: 0, y: 0 },
          focusedElementId: "atspi:0.1",
          elements: [
            {
              elementId: "atspi:0.1",
              role: "push button",
              label: "Save",
              enabled: true,
              bounds: { x: 20, y: 30, width: 80, height: 32 },
              patterns: ["Action", "action:click"],
              accessibleId: "btn-save",
            },
          ],
          providerState: { processId: 55, windowId: "atspi:55:0" },
        },
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
    });

    const snapshot = await provider.getAppState({}, {
      leaseId: "lease-55",
      appId: "pid:55",
      windowId: "atspi:55:0",
      providerState: { processId: 55, windowId: "atspi:55:0" },
    });

    expect(snapshot).toMatchObject({
      mode: "vision-native",
      appId: "pid:55",
      windowId: "atspi:55:0",
      focusedElementId: "atspi:0.1",
      screenshot: { type: "image", mimeType: "image/png" },
      display: { width: 800, height: 600, scaleFactor: 1 },
      elements: [{
        elementId: "atspi:0.1",
        role: "push button",
        label: "Save",
        accessibleId: "btn-save",
        patterns: ["Action", "action:click"],
      }],
    });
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

  it("enforces snapshot metadata on element actions and gates unbound text input", async () => {
    const { runner, calls } = makeRunner((_command, args) => {
      writeHelperResult(args, { ok: true, data: { ok: true, mode: "background", pattern: "Action:click" } });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    let allowInput = false;
    const updatedTokens: Array<string | null> = [];
    const provider = createLinuxAtspiProvider({
      platform: "linux",
      runner,
      helperDir: makeHelperDir(),
      getSettings: () => ({ allow_linux_input_injection: allowInput, linux_portal_restore_token: "old-tok" }),
      onRestoreTokenUpdate: (tok) => updatedTokens.push(tok),
    });
    const lease = { leaseId: "l1", appId: "pid:9", windowId: "atspi:9:0", providerState: { processId: 9, windowId: "atspi:9:0" } };

    await expect(provider.performAction({}, lease, {
      type: "click_element",
      elementId: "atspi:0.1",
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.STALE_SNAPSHOT });

    await expect(provider.performAction({}, lease, {
      type: "type_text",
      text: "hello",
    })).rejects.toMatchObject({ code: COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL });

    const clickRes = await provider.performAction({}, lease, {
      type: "click_element",
      elementId: "atspi:0.1",
      snapshotElement: { elementId: "atspi:0.1", role: "push button", label: "Save" },
    });
    expect(clickRes).toMatchObject({ ok: true, mode: "background", pattern: "Action:click" });

    allowInput = true;
    const { runner: keyRunner } = makeRunner((_command, args) => {
      writeHelperResult(args, {
        ok: true,
        data: { ok: true, mode: "foreground-input", backend: "portal-remotedesktop", restoreToken: "rotated-tok" },
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const keyProvider = createLinuxAtspiProvider({
      platform: "linux",
      runner: keyRunner,
      helperDir: makeHelperDir(),
      getSettings: () => ({ allow_linux_input_injection: true, linux_portal_restore_token: "old-tok" }),
      onRestoreTokenUpdate: (tok) => updatedTokens.push(tok),
    });

    await expect(keyProvider.performAction({}, lease, { type: "press_key", key: "Ctrl+c" })).resolves.toMatchObject({
      ok: true,
      backend: "portal-remotedesktop",
    });
    expect(updatedTokens).toEqual(["rotated-tok"]);

    const { runner: clearRunner } = makeRunner((_command, args) => {
      writeHelperResult(args, {
        ok: true,
        data: { available: true, permissions: [], inputAuthorized: false, restoreToken: null },
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const clearProvider = createLinuxAtspiProvider({
      platform: "linux",
      runner: clearRunner,
      helperDir: makeHelperDir(),
      getSettings: () => ({ allow_linux_input_injection: true, linux_portal_restore_token: "rotated-tok" }),
      onRestoreTokenUpdate: (tok) => updatedTokens.push(tok),
    });
    await clearProvider.requestPermissions({ prompt: true });
    expect(updatedTokens).toEqual(["rotated-tok", null]);
    expect(calls).toHaveLength(1);
  });
});
