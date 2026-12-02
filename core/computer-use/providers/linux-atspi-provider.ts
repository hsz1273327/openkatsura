import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { COMPUTER_USE_ERRORS, computerUseError } from "../errors.ts";
import { createCommandRunner } from "./command-runner.ts";
import { LINUX_ATSPI_HELPER_SCRIPT } from "./linux-atspi-script.ts";

const DEFAULT_MAX_RESULT_BYTES = 32 * 1024 * 1024;
const RESULT_PREVIEW_BYTES = 2048;
export const LINUX_ATSPI_ALLOWED_ACTIONS = Object.freeze([
  "click_element",
  "perform_secondary_action",
  "type_text",
  "press_key",
  "scroll",
  "stop",
]);
const ELEMENT_BOUND_ACTIONS = new Set([
  "click_element",
  "perform_secondary_action",
  "type_text",
  "scroll",
]);

interface HelperRunResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
}

interface HelperCommandRunner {
  run: (
    command: string,
    args?: string[],
    options?: Record<string, unknown>,
  ) => Promise<HelperRunResult>;
}

interface LinuxAtspiSettingsSnapshot {
  allow_linux_input_injection?: boolean;
  linux_portal_restore_token?: string | null;
}

interface LinuxPermissionContext {
  prompt?: boolean;
  requestInputInjection?: boolean;
  restoreToken?: string | null;
}

interface LinuxLeaseTarget {
  appId?: string | null;
  appName?: string | null;
  name?: string | null;
  processId?: number | string | null;
  pid?: number | string | null;
  windowId?: string | number | null;
  desktopId?: string | null;
}

interface LinuxLease {
  leaseId?: string;
  appId?: string | null;
  windowId?: string | null;
  providerState?: Record<string, unknown>;
}

interface LinuxSnapshotElement {
  elementId: string;
  role?: string;
  label?: string;
  value?: unknown;
  enabled?: boolean;
  bounds?: Record<string, unknown> | null;
  patterns?: string[];
  accessibleId?: string;
}

interface LinuxActionPayload {
  type: string;
  elementId?: string;
  text?: string;
  key?: string;
  direction?: string;
  amount?: number;
  snapshotId?: string;
  snapshotElement?: LinuxSnapshotElement;
  snapshotDisplay?: Record<string, unknown> | null;
}

function defaultPythonCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  existsSync: (p: string) => boolean = fs.existsSync,
): string {
  if (env.HANA_LINUX_PYTHON) return env.HANA_LINUX_PYTHON;
  if (platform === "linux" && existsSync("/usr/bin/python3")) {
    return "/usr/bin/python3";
  }
  return "python3";
}

function defaultHelperDir(
  env: NodeJS.ProcessEnv = process.env,
  getuid: (() => number) | undefined = process.getuid,
): string {
  const runtimeDir = typeof env.XDG_RUNTIME_DIR === "string" ? env.XDG_RUNTIME_DIR.trim() : "";
  if (runtimeDir) {
    return path.join(runtimeDir, "hana-computer-use", "linux-atspi");
  }
  const uidSuffix = typeof getuid === "function" ? String(getuid()) : "user";
  return path.join(os.tmpdir(), `hana-computer-use-${uidSuffix}`, "linux-atspi");
}

function helperScriptHash(script: string): string {
  return crypto.createHash("sha256").update(script, "utf8").digest("hex");
}

function helperRunPaths(helperDir: string) {
  const id = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  return {
    requestPath: path.join(helperDir, `linux-atspi-request-${id}.json`),
    resultPath: path.join(helperDir, `linux-atspi-result-${id}.json`),
  };
}

function removeIfPresent(filePath: string) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors for transient helper temp files.
  }
}

function textPreview(value: unknown, limit = 4000): string {
  const text = String(value || "");
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}...[truncated ${text.length - limit} chars]`;
}

function decodePreviewBuffer(buffer: Buffer): string {
  return buffer.toString("utf8").replace(/\0+$/g, "");
}

function readFileSegment(filePath: string, start: number, length: number): string {
  if (length <= 0) return "";
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    return decodePreviewBuffer(buffer.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
}

function resultTextPreview(resultText: string, resultSize: number) {
  const text = String(resultText || "");
  if (Buffer.byteLength(text, "utf8") <= RESULT_PREVIEW_BYTES * 2) {
    return {
      resultHeadPreview: text,
      resultTailPreview: text,
    };
  }
  return {
    resultHeadPreview: textPreview(text.slice(0, RESULT_PREVIEW_BYTES), RESULT_PREVIEW_BYTES),
    resultTailPreview: textPreview(
      text.slice(Math.max(0, text.length - RESULT_PREVIEW_BYTES)),
      RESULT_PREVIEW_BYTES,
    ),
    resultTruncated: true,
    resultSize,
  };
}

function resultFileDiagnostics(
  resultPath: string | null,
  resultText: string | null = null,
  stat: fs.Stats | null = null,
): Record<string, unknown> {
  const size = stat?.size ?? (resultText == null ? null : Buffer.byteLength(String(resultText), "utf8"));
  const base: Record<string, unknown> = { resultPath, resultSize: size };
  if (!resultPath || size == null) return base;
  if (resultText != null) {
    return { ...base, ...resultTextPreview(resultText, size) };
  }
  try {
    const headLength = Math.min(RESULT_PREVIEW_BYTES, size);
    const tailLength = Math.min(RESULT_PREVIEW_BYTES, size);
    const tailStart = Math.max(0, size - tailLength);
    return {
      ...base,
      resultHeadPreview: readFileSegment(resultPath, 0, headLength),
      resultTailPreview: readFileSegment(resultPath, tailStart, tailLength),
      resultTruncated: size > RESULT_PREVIEW_BYTES * 2,
    };
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    return {
      ...base,
      resultPreviewReadCode: error?.code || null,
      resultPreviewReadError: error?.message || String(err),
    };
  }
}

function helperDiagnostics(
  providerId: string,
  result: HelperRunResult | undefined,
  resultInfo: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    providerId,
    stdoutPreview: textPreview(result?.stdout),
    stderrPreview: textPreview(result?.stderr),
    ...resultInfo,
  };
}

function readHelperResultFile(
  resultPath: string,
  providerId: string,
  result: HelperRunResult,
  maxResultBytes: number,
): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resultPath);
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    throw computerUseError(COMPUTER_USE_ERRORS.PROVIDER_CRASHED, "Linux AT-SPI helper did not write result JSON.", {
      ...helperDiagnostics(providerId, result, resultFileDiagnostics(resultPath)),
      readCode: error?.code || null,
    });
  }

  if (stat.size > maxResultBytes) {
    throw computerUseError(
      COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
      "Linux AT-SPI helper result JSON exceeded the payload limit.",
      {
        ...helperDiagnostics(providerId, result, resultFileDiagnostics(resultPath, null, stat)),
        maxResultBytes,
      },
    );
  }

  try {
    return fs.readFileSync(resultPath, "utf8");
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    throw computerUseError(COMPUTER_USE_ERRORS.PROVIDER_CRASHED, "Linux AT-SPI helper result JSON could not be read.", {
      ...helperDiagnostics(providerId, result, resultFileDiagnostics(resultPath, null, stat)),
      readCode: error?.code || null,
    });
  }
}

function ensurePrivateDir(dirPath: string) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Helper directory is not a regular directory: ${dirPath}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Helper directory is not owned by the current user: ${dirPath}`);
  }
  fs.chmodSync(dirPath, 0o700);
}

function ensureHelperFile(helperDir: string, helperScript: string): string {
  const hash = helperScriptHash(helperScript);
  const helperPath = path.join(helperDir, `linux-atspi-helper-${hash.slice(0, 16)}.py`);
  try {
    ensurePrivateDir(helperDir);
    let current: string | null = null;
    try {
      current = fs.readFileSync(helperPath, "utf8");
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      if (error?.code !== "ENOENT") throw err;
    }
    if (current !== helperScript) {
      fs.writeFileSync(helperPath, helperScript, { encoding: "utf8", mode: 0o600 });
    }
    fs.chmodSync(helperPath, 0o600);
    return helperPath;
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    throw computerUseError(
      COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
      `Linux AT-SPI helper file could not be prepared: ${error?.message || String(err)}`,
      { helperPath, launchCode: error?.code || null },
    );
  }
}

interface LinuxAppWindow {
  windowId: string;
  title: string;
  bounds: Record<string, unknown> | null;
}

interface LinuxAppEntry {
  appId: string;
  name: string;
  pid: number | null;
  windows: LinuxAppWindow[];
  providerData: {
    processId: number | null;
    desktopId: unknown;
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePidAppId(appId: unknown): number | null {
  const match = /^pid:(\d+)$/.exec(String(appId || ""));
  return match ? Number(match[1]) : null;
}

function appMatchesTarget(app: LinuxAppEntry, target: LinuxLeaseTarget): boolean {
  const pid = target.processId ?? target.pid ?? parsePidAppId(target.appId);
  if (pid != null && app.pid != null && Number(pid) === Number(app.pid)) return true;
  const desktopId = String(target.desktopId || "").trim().toLowerCase().replace(/\.desktop$/i, "");
  const appDesktop = String(app.providerData?.desktopId || "").trim().toLowerCase().replace(/\.desktop$/i, "");
  if (desktopId && appDesktop && desktopId === appDesktop) return true;
  const queries = [target.appId, target.name, target.appName]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter((v) => Boolean(v) && !v.startsWith("pid:"));
  if (!queries.length) return false;
  const haystacks = [
    app.appId.toLowerCase(),
    app.name.toLowerCase(),
    appDesktop,
    ...app.windows.map((w) => w.title.toLowerCase()),
  ].filter(Boolean);
  return queries.some((q) => haystacks.some((h) => h === q || h.includes(q) || q.includes(h)));
}

function normalizeTarget(target: LinuxLeaseTarget = {}) {
  const processId = target.processId ?? target.pid ?? parsePidAppId(target.appId);
  const parsedPid = processId != null && processId !== "" ? Number(processId) : null;
  return {
    appId: target.appId || (parsedPid ? `pid:${parsedPid}` : null),
    appName: target.name || target.appName || null,
    desktopId: target.desktopId || null,
    processId: Number.isFinite(parsedPid) ? parsedPid : null,
    windowId: target.windowId != null && String(target.windowId).trim() ? String(target.windowId).trim() : null,
  };
}

function normalizeApps(data: Record<string, unknown>) {
  const apps = Array.isArray(data?.apps) ? data.apps : [];
  return apps.map((item) => {
    const app = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const processId = app.processId ?? app.pid ?? null;
    const rawWindows = Array.isArray(app.windows) ? app.windows : [];
    const windows = rawWindows
      .map((winItem) => {
        const win = (winItem && typeof winItem === "object" ? winItem : {}) as Record<string, unknown>;
        return {
          windowId: String(win.windowId ?? ""),
          title: String(win.title || win.name || ""),
          bounds: (win.bounds as Record<string, unknown> | null) || null,
        };
      })
      .filter((win) => win.windowId);
    return {
      appId: String(app.appId || (processId != null ? `pid:${String(processId)}` : app.name || "unknown")),
      name: String(app.name || app.appId || "Linux App"),
      pid: processId != null ? Number(processId) : null,
      windows,
      providerData: {
        processId: processId != null ? Number(processId) : null,
        desktopId: app.desktopId || null,
      },
    };
  });
}

function normalizeDisplay(
  display: Record<string, unknown> | undefined,
  screenshot: Record<string, unknown> | string | undefined,
) {
  const source = display || {};
  const shot = screenshot && typeof screenshot === "object" ? screenshot : {};
  const width = Number(source.width ?? shot.width ?? 0);
  const height = Number(source.height ?? shot.height ?? 0);
  const scaleFactor = Number(source.scaleFactor ?? shot.scaleFactor ?? 1) || 1;
  return {
    width,
    height,
    scaleFactor,
    x: Number(source.x ?? 0),
    y: Number(source.y ?? 0),
    ...(source.screenBounds ? { screenBounds: source.screenBounds } : {}),
  };
}

function normalizeSnapshot(data: Record<string, unknown>, lease: LinuxLease) {
  const screenshotPayload = data?.screenshot as Record<string, unknown> | string | undefined;
  const screenshotData = typeof screenshotPayload === "string"
    ? screenshotPayload
    : typeof screenshotPayload?.data === "string"
      ? screenshotPayload.data
      : "";
  if (!screenshotData) {
    throw computerUseError(
      COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
      "Linux AT-SPI helper did not return screenshot image data.",
      { leaseId: lease.leaseId || null },
    );
  }
  const elements = Array.isArray(data.elements)
    ? data.elements.map((entry) => {
      const el = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      return {
        elementId: String(el.elementId || ""),
        role: String(el.role || "element"),
        label: String(el.label || ""),
        value: el.value,
        enabled: el.enabled !== false,
        bounds: (el.bounds as Record<string, unknown> | null) || null,
        patterns: Array.isArray(el.patterns) ? el.patterns : [],
        accessibleId: String(el.accessibleId || ""),
      };
    })
    : [];

  return {
    mode: "vision-native",
    appId: String(data.appId || lease.appId || ""),
    windowId: String(data.windowId || lease.windowId || ""),
    screenshot: {
      type: "image",
      mimeType: (typeof screenshotPayload === "object" && typeof screenshotPayload?.mimeType === "string")
        ? screenshotPayload.mimeType
        : "image/png",
      data: screenshotData,
    },
    display: normalizeDisplay(
      data.display as Record<string, unknown> | undefined,
      screenshotPayload,
    ),
    focusedElementId: typeof data.focusedElementId === "string" ? data.focusedElementId : null,
    elements,
    providerState: (data.providerState as Record<string, unknown>) || lease.providerState || {},
  };
}

function validateAction(action: LinuxActionPayload) {
  if (action.type === "press_key" && !String(action.key || "").trim()) {
    throw computerUseError(
      COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY,
      "Linux action press_key requires key.",
      { action: action.type, field: "key" },
    );
  }
  if (action.type === "type_text" && typeof action.text !== "string") {
    throw computerUseError(
      COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY,
      "Linux action type_text requires text.",
      { action: action.type, field: "text" },
    );
  }
  if (action.type === "scroll" && !String(action.direction || "").trim()) {
    throw computerUseError(
      COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY,
      "Linux action scroll requires direction.",
      { action: action.type, field: "direction" },
    );
  }
}

function assertSnapshotBoundElement(action: LinuxActionPayload) {
  if (!action?.elementId || !ELEMENT_BOUND_ACTIONS.has(action.type)) return;
  if (action.snapshotElement && String(action.snapshotElement.elementId) === String(action.elementId)) return;
  throw computerUseError(
    COMPUTER_USE_ERRORS.STALE_SNAPSHOT,
    "Linux AT-SPI element actions require metadata from the current snapshot.",
    { action: action.type, elementId: action.elementId, snapshotId: action.snapshotId || null },
  );
}

export function createLinuxAtspiProvider({
  providerId = "linux:atspi",
  platform = process.platform,
  command = defaultPythonCommand(process.env, platform),
  runner = createCommandRunner() as unknown as HelperCommandRunner,
  helperScript = LINUX_ATSPI_HELPER_SCRIPT,
  helperDir = defaultHelperDir(),
  timeoutMs = 30000,
  permissionTimeoutMs = 60000,
  launchRetryAttempts = 5,
  launchRetryDelayMs = 400,
  maxResultBytes = DEFAULT_MAX_RESULT_BYTES,
  getSettings = () => ({} as LinuxAtspiSettingsSnapshot),
  onRestoreTokenUpdate = undefined,
}: {
  providerId?: string;
  platform?: string;
  command?: string;
  runner?: HelperCommandRunner;
  helperScript?: string;
  helperDir?: string;
  timeoutMs?: number;
  permissionTimeoutMs?: number;
  launchRetryAttempts?: number;
  launchRetryDelayMs?: number;
  maxResultBytes?: number;
  getSettings?: () => LinuxAtspiSettingsSnapshot;
  onRestoreTokenUpdate?: (restoreToken: string | null) => void;
} = {}) {
  let helperPath: string | null = null;

  async function runHelper(payload: Record<string, unknown>, customTimeoutMs?: number): Promise<Record<string, unknown>> {
    helperPath ||= ensureHelperFile(helperDir, helperScript);
    const { requestPath, resultPath } = helperRunPaths(helperDir);
    let result: HelperRunResult;
    try {
      try {
        fs.writeFileSync(requestPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
        fs.chmodSync(requestPath, 0o600);
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        throw computerUseError(
          COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
          `Linux AT-SPI helper request file could not be prepared: ${error?.message || String(err)}`,
          { providerId, writeCode: error?.code || null },
        );
      }

      try {
        result = await runner.run(
          command,
          [helperPath, "--request", requestPath, "--result", resultPath],
          { timeoutMs: customTimeoutMs ?? timeoutMs },
        );
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        throw computerUseError(
          COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
          `Linux AT-SPI helper failed to launch: ${error?.message || String(err)}`,
          { providerId, launchCode: error?.code || null },
        );
      }

      if (result.exitCode !== 0) {
        throw computerUseError(
          COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
          result.stderr?.trim() || `Linux AT-SPI helper exited with code ${String(result.exitCode)}`,
          {
            ...helperDiagnostics(providerId, result),
            exitCode: result.exitCode ?? null,
          },
        );
      }

      const resultText = readHelperResultFile(resultPath, providerId, result, maxResultBytes);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(resultText || "").trim()) as Record<string, unknown>;
      } catch {
        throw computerUseError(
          COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
          "Linux AT-SPI helper returned invalid JSON.",
          helperDiagnostics(providerId, result, resultFileDiagnostics(resultPath, resultText)),
        );
      }

      if (!parsed?.ok) {
        throw computerUseError(
          (typeof parsed?.errorCode === "string" && parsed.errorCode) || COMPUTER_USE_ERRORS.PROVIDER_CRASHED,
          (typeof parsed?.message === "string" && parsed.message) || "Linux AT-SPI helper failed.",
          (parsed?.details && typeof parsed.details === "object" ? parsed.details : {}) as Record<string, unknown>,
        );
      }
      return (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>;
    } finally {
      removeIfPresent(requestPath);
      removeIfPresent(resultPath);
    }
  }

  function syncRestoreToken(payload: Record<string, unknown>, currentToken: string | null | undefined) {
    if (!Object.prototype.hasOwnProperty.call(payload, "restoreToken")) return;
    const raw = payload.restoreToken;
    const nextToken = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    if (nextToken !== (currentToken || null)) {
      onRestoreTokenUpdate?.(nextToken);
    }
  }

  function ensureLinux() {
    if (platform !== "linux") {
      throw computerUseError(COMPUTER_USE_ERRORS.PROVIDER_UNAVAILABLE, "Linux AT-SPI is available only on Linux.", {
        providerId,
        platform,
      });
    }
  }

  function leaseFromMatchedApp(app: LinuxAppEntry, target: LinuxLeaseTarget) {
    const requestedWinId = target.windowId != null ? String(target.windowId).trim() : "";
    const matchedWindow = requestedWinId
      ? app.windows.find((w) => w.windowId === requestedWinId) || app.windows[0]
      : app.windows[0];
    const windowId = matchedWindow?.windowId || requestedWinId || null;
    const processId = app.pid ?? parsePidAppId(app.appId);
    const desktopId = typeof app.providerData?.desktopId === "string"
      ? app.providerData.desktopId
      : (target.desktopId || null);
    const resolvedAppId = app.appId || desktopId || (windowId ? `window:${windowId}` : null);
    return {
      appId: resolvedAppId,
      windowId,
      allowedActions: [...LINUX_ATSPI_ALLOWED_ACTIONS],
      providerState: {
        appId: resolvedAppId,
        appName: app.name || target.appName || target.name || null,
        desktopId,
        processId,
        windowId,
      },
    };
  }

  return {
    providerId,
    capabilities: {
      platform: "linux",
      observationModes: ["vision-native", "semantic-only"],
      screenshot: true,
      accessibilityTree: true,
      elementActions: true,
      elementDoubleClick: false,
      backgroundControl: "partial",
      pointClick: "unsupported",
      drag: "unsupported",
      textInput: "semantic",
      keyboardInput: "allowed",
      requiresForegroundForInput: false,
      isolated: false,
    },

    async getStatus() {
      if (platform !== "linux") {
        return { providerId, available: false, reason: "unsupported-platform", platform };
      }
      const settings = getSettings?.() || {};
      try {
        const data = await runHelper({
          command: "status",
          inputInjectionAllowed: settings.allow_linux_input_injection === true,
          hasPortalRestoreToken: Boolean(settings.linux_portal_restore_token),
        });
        return {
          providerId,
          available: data.available !== false,
          reason: data.reason || null,
          sessionType: data.sessionType || null,
          desktop: data.desktop || null,
          permissions: Array.isArray(data.permissions) ? data.permissions : [],
          diagnostics: data.diagnostics || {},
        };
      } catch (err) {
        const error = err as Error & { details?: Record<string, unknown>; code?: string };
        const launchCode = error?.details?.launchCode || error?.code;
        return {
          providerId,
          available: false,
          reason: launchCode === "ENOENT" ? "python3-not-found" : "status-failed",
          error: error?.message || String(err),
        };
      }
    },

    async requestPermissions(ctx: LinuxPermissionContext = {}) {
      ensureLinux();
      const settings = getSettings?.() || {};
      const data = await runHelper(
        {
          command: "request_permissions",
          prompt: ctx?.prompt !== false,
          requestInputInjection: ctx?.requestInputInjection !== false,
          inputInjectionAllowed: settings.allow_linux_input_injection === true,
          hasPortalRestoreToken: Boolean(ctx?.restoreToken || settings.linux_portal_restore_token),
          restoreToken: ctx?.restoreToken || settings.linux_portal_restore_token || null,
        },
        permissionTimeoutMs,
      );
      syncRestoreToken(data, settings.linux_portal_restore_token);
      return {
        providerId,
        available: data.available !== false,
        reason: data.reason || null,
        sessionType: data.sessionType || null,
        desktop: data.desktop || null,
        permissions: Array.isArray(data.permissions) ? data.permissions : [],
        diagnostics: data.diagnostics || {},
        inputAuthorized: data.inputAuthorized === true,
        ...(typeof data.restoreToken === "string" && data.restoreToken
          ? { restoreToken: data.restoreToken }
          : {}),
        ...(data.portalAuth ? { portalAuth: data.portalAuth } : {}),
      };
    },

    async listApps({ includeDesktopEntries = true }: { includeDesktopEntries?: boolean } = {}) {
      ensureLinux();
      return normalizeApps(await runHelper({
        command: "list_apps",
        ...(includeDesktopEntries ? {} : { includeDesktopEntries: false }),
      }));
    },

    async createLease(_ctx: Record<string, unknown>, target: LinuxLeaseTarget = {}) {
      ensureLinux();
      const nativeTarget = normalizeTarget(target);
      if (!nativeTarget.processId && !nativeTarget.windowId && !nativeTarget.appName && !nativeTarget.desktopId) {
        throw computerUseError(
          COMPUTER_USE_ERRORS.TARGET_NOT_FOUND,
          "Linux AT-SPI lease target requires appId, app name, desktopId, processId, or windowId.",
          { target },
        );
      }

      if (nativeTarget.processId && nativeTarget.windowId) {
        return {
          appId: nativeTarget.appId || nativeTarget.appName || nativeTarget.desktopId || `window:${nativeTarget.windowId}`,
          windowId: nativeTarget.windowId,
          allowedActions: [...LINUX_ATSPI_ALLOWED_ACTIONS],
          providerState: nativeTarget,
        };
      }

      const runningApps = await this.listApps();
      const matched = runningApps.find((candidate) => appMatchesTarget(candidate, target));
      if (matched) {
        return leaseFromMatchedApp(matched, target);
      }

      if (nativeTarget.processId || nativeTarget.windowId) {
        return {
          appId: nativeTarget.appId || nativeTarget.appName || nativeTarget.desktopId || `window:${String(nativeTarget.windowId)}`,
          windowId: nativeTarget.windowId,
          allowedActions: [...LINUX_ATSPI_ALLOWED_ACTIONS],
          providerState: nativeTarget,
        };
      }

      const launched = await runHelper({
        command: "launch_app",
        target: nativeTarget,
      });
      const lookupTarget: LinuxLeaseTarget = {
        ...target,
        desktopId: (typeof launched?.desktopId === "string" && launched.desktopId) || target.desktopId,
        appName: (typeof launched?.appName === "string" && launched.appName) || target.appName || target.name,
      };
      const attempts = Math.max(1, Number(launchRetryAttempts) || 1);
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const afterLaunchApps = await this.listApps({ includeDesktopEntries: false });
        const found = afterLaunchApps.find((candidate) => appMatchesTarget(candidate, lookupTarget));
        if (found) {
          return leaseFromMatchedApp(found, lookupTarget);
        }
        if (attempt < attempts - 1 && launchRetryDelayMs > 0) {
          await sleep(launchRetryDelayMs);
        }
      }

      throw computerUseError(
        COMPUTER_USE_ERRORS.TARGET_NOT_FOUND,
        `Launched Linux application did not expose an AT-SPI window: ${lookupTarget.appName || lookupTarget.desktopId || "unknown"}`,
        { target: lookupTarget },
      );
    },

    async getAppState(_ctx: Record<string, unknown>, lease: LinuxLease) {
      ensureLinux();
      const settings = getSettings?.() || {};
      const data = await runHelper({
        command: "get_app_state",
        target: lease.providerState || {},
        restoreToken: settings.linux_portal_restore_token || null,
      });
      return normalizeSnapshot(data, lease);
    },

    async performAction(_ctx: Record<string, unknown>, lease: LinuxLease, action: LinuxActionPayload) {
      ensureLinux();
      if (!LINUX_ATSPI_ALLOWED_ACTIONS.includes(action.type)) {
        throw computerUseError(
          COMPUTER_USE_ERRORS.CAPABILITY_UNSUPPORTED,
          `Unsupported Linux AT-SPI action: ${action.type}`,
          { action: action.type },
        );
      }
      validateAction(action);
      const settings = getSettings?.() || {};
      if (action.type === "press_key" && settings.allow_linux_input_injection !== true) {
        throw computerUseError(
          COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL,
          "Linux keyboard input injection requires user authorization in Computer Use settings.",
          { providerId, action: action.type },
        );
      }
      assertSnapshotBoundElement(action);
      if (action.type === "type_text" && !action.elementId && settings.allow_linux_input_injection !== true) {
        throw computerUseError(
          COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL,
          "Linux text input without a target element requires user authorization in Computer Use settings.",
          { providerId, action: action.type },
        );
      }
      const res = await runHelper({
        command: "perform_action",
        target: lease.providerState || {},
        restoreToken: settings.linux_portal_restore_token || null,
        inputInjectionAllowed: settings.allow_linux_input_injection === true,
        action: {
          ...action,
          ...(action.snapshotElement ? { snapshotElement: action.snapshotElement } : {}),
          ...(action.snapshotDisplay ? { snapshotDisplay: action.snapshotDisplay } : {}),
        },
      });
      syncRestoreToken(res, settings.linux_portal_restore_token);
      return res;
    },

    async releaseLease() {
      return { released: true };
    },

    async stop() {
      return { stopped: true };
    },
  };
}
