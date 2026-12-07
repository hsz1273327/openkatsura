export const PLUGIN_UI_PROTOCOL = 'hana.plugin.ui' as const;
export const PLUGIN_UI_PROTOCOL_VERSION = 1 as const;

/**
 * Plugin surface session 的线协议名（#1629）：宿主把会话凭证以
 * `PLUGIN_SURFACE_SESSION_QUERY` 追加在 iframe src 上；iframe 页面调用本插件
 * route handler 时通过 `PLUGIN_SURFACE_SESSION_HEADER`（或同名 query）回传。
 * 服务端、桌面宿主与 iframe SDK 共用这一份定义。
 */
export const PLUGIN_SURFACE_SESSION_HEADER = 'X-Hana-Plugin-Surface-Session' as const;
export const PLUGIN_SURFACE_SESSION_QUERY = 'pluginSurfaceSession' as const;

export const PLUGIN_UI_ERROR_CODE = {
  BAD_MESSAGE: 'BAD_MESSAGE',
  UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  CAPABILITY_DENIED: 'CAPABILITY_DENIED',
  SLOT_DENIED: 'SLOT_DENIED',
  TIMEOUT: 'TIMEOUT',
  HOST_ERROR: 'HOST_ERROR',
} as const;

export const PLUGIN_UI_CAPABILITY = {
  TOAST_SHOW: 'toast.show',
  EXTERNAL_OPEN: 'external.open',
  SESSION_FILE_OPEN: 'sessionFile.open',
  RESOURCE_OPEN: 'resource.open',
  RESOURCE_PICK: 'resource.pick',
  RESOURCE_REQUEST_ACCESS: 'resource.requestAccess',
  UI_RESIZE: 'ui.resize',
  CLIPBOARD_WRITE_TEXT: 'clipboard.writeText',
} as const;

export const PLUGIN_RESOURCE_CAPABILITY = {
  READ: 'resource.read',
  SEARCH: 'resource.search',
  WRITE: 'resource.write',
  MATERIALIZE: 'resource.materialize',
  WATCH: 'resource.watch',
} as const;

export type PluginUiErrorCode =
  (typeof PLUGIN_UI_ERROR_CODE)[keyof typeof PLUGIN_UI_ERROR_CODE];

export type PluginUiCapabilityName =
  (typeof PLUGIN_UI_CAPABILITY)[keyof typeof PLUGIN_UI_CAPABILITY];

export type PluginResourceCapabilityName =
  (typeof PLUGIN_RESOURCE_CAPABILITY)[keyof typeof PLUGIN_RESOURCE_CAPABILITY];

export type PluginResourceRef =
  | { kind: 'local-file'; path: string }
  | { kind: 'mount'; mountId: string; path: string }
  | { kind: 'session-file'; fileId: string; sessionId?: string; sessionPath?: string }
  | { kind: 'resource'; resourceId: string }
  | { kind: 'url'; url: string };

export interface PluginResourceVersion {
  mtimeMs?: number;
  size?: number | null;
  sha256?: string;
  etag?: string;
  sequence?: number;
}

export type PluginResourceDescriptor = PluginResourceRef & {
  provider?: string;
  filePath?: string;
  displayName?: string;
};

export interface PluginResourceStat {
  resourceKey: string;
  resource: PluginResourceDescriptor;
  exists: boolean;
  isDirectory: boolean;
  version?: PluginResourceVersion;
  filePath?: string;
}

export interface PluginResourceReadResult {
  resourceKey: string;
  resource: PluginResourceDescriptor;
  content: Uint8Array;
  version?: PluginResourceVersion;
  filePath?: string;
}

export interface PluginResourceMutationResult {
  changeType: 'created' | 'modified';
  resourceKey: string;
  resource: PluginResourceDescriptor;
  version?: PluginResourceVersion;
  filePath?: string;
}

export interface PluginResourceWriteConflictResult {
  ok: false;
  conflict: true;
  resourceKey: string;
  resource: PluginResourceDescriptor;
  version?: PluginResourceVersion;
  filePath?: string;
}

export type PluginResourceWriteExpectedVersionResult =
  | PluginResourceMutationResult
  | PluginResourceWriteConflictResult;

export interface PluginResourceMoveResult {
  oldResourceKey: string;
  newResourceKey: string;
  oldResource: PluginResourceDescriptor;
  newResource: PluginResourceDescriptor;
  oldFilePath?: string;
  newFilePath?: string;
}

export interface PluginResourceTrashOptions {
  namespace?: string;
  metadata?: Record<string, unknown>;
}

export interface PluginResourceTrashResult {
  resourceKey: string;
  resource: PluginResourceDescriptor;
  trashId: string;
  trashPath?: string;
  payloadPath?: string;
  filePath?: string;
}

export interface PluginResourceEdit {
  oldText: string;
  newText: string;
}

export interface PluginResourceListItem {
  name: string;
  isDirectory: boolean;
  size: number | null;
  mtimeMs: number;
}

export interface PluginResourceListResult {
  resourceKey: string;
  resource: PluginResourceDescriptor;
  items: PluginResourceListItem[];
}

export interface PluginResourceSearchOptions {
  query?: string;
  [key: string]: unknown;
}

export interface PluginResourceSearchMatch {
  filePath: string;
  line: number;
  text: string;
  name?: string;
  relativePath?: string;
  parentSubdir?: string;
  isDirectory?: boolean;
  size?: number | null;
  mtimeMs?: number;
}

export interface PluginResourceSearchResult {
  resourceKey: string;
  resource: PluginResourceDescriptor;
  matches: PluginResourceSearchMatch[];
}

export interface PluginResourceMaterializeResult {
  resourceKey: string;
  resource: PluginResourceDescriptor;
  filePath: string;
  version?: PluginResourceVersion;
}

export interface PluginResourceWatchTarget {
  ref?: PluginResourceRef;
  filePath: string;
  isDirectory?: boolean;
  resourceKey: string;
  resource: PluginResourceDescriptor;
}

export interface PluginResourceEventCursor {
  streamId?: string;
  sequence: number;
  occurredAt?: string;
}

export interface PluginResourceError {
  code: string;
  message: string;
  capability?: PluginResourceCapabilityName | string;
  resource?: PluginResourceDescriptor;
  cursor?: PluginResourceEventCursor;
  safeMessage?: string;
  details?: unknown;
}

export interface PluginResourceOpenInput {
  resource: PluginResourceRef | Record<string, unknown>;
  mode?: 'preview' | 'reveal' | 'download' | string;
}

export interface PluginResourceOpenResult {
  opened: boolean;
}

export interface PluginResourcePickInput {
  mode?: 'file' | 'directory' | string;
  multiple?: boolean;
  capability?: PluginResourceCapabilityName | string;
}

export interface PluginResourcePickResult {
  resources: Array<PluginResourceRef | Record<string, unknown>>;
}

export interface PluginResourceRequestAccessInput {
  capability: PluginResourceCapabilityName | string;
  resource?: PluginResourceRef | Record<string, unknown>;
  reason?: string;
}

export interface PluginResourceRequestAccessResult {
  granted: boolean;
  capability: PluginResourceCapabilityName | string;
}

export type PluginUiSlot = 'page' | 'widget' | 'card' | 'settings';

export type PluginUiMessageKind = 'event' | 'request' | 'response' | 'error';

export interface PluginUiError {
  code: PluginUiErrorCode | string;
  message: string;
  details?: unknown;
}

export interface PluginUiMessage {
  protocol: typeof PLUGIN_UI_PROTOCOL;
  version: typeof PLUGIN_UI_PROTOCOL_VERSION;
  id?: string;
  kind: PluginUiMessageKind;
  type: string;
  payload?: unknown;
  error?: PluginUiError;
}

export type PluginUiParseResult =
  | { ok: true; value: PluginUiMessage }
  | {
      ok: false;
      error: {
        code:
          | typeof PLUGIN_UI_ERROR_CODE.BAD_MESSAGE
          | typeof PLUGIN_UI_ERROR_CODE.UNSUPPORTED_VERSION;
        message: string;
      };
    };

const MESSAGE_KINDS = new Set<PluginUiMessageKind>([
  'event',
  'request',
  'response',
  'error',
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function badMessage(message: string): PluginUiParseResult {
  return {
    ok: false,
    error: {
      code: PLUGIN_UI_ERROR_CODE.BAD_MESSAGE,
      message,
    },
  };
}

export function parsePluginUiMessage(value: unknown): PluginUiParseResult {
  if (!isObject(value)) {
    return badMessage('Plugin UI messages must be objects.');
  }

  if (value.protocol !== PLUGIN_UI_PROTOCOL) {
    return badMessage('Plugin UI message protocol is missing or invalid.');
  }

  if (value.version !== PLUGIN_UI_PROTOCOL_VERSION) {
    return {
      ok: false,
      error: {
        code: PLUGIN_UI_ERROR_CODE.UNSUPPORTED_VERSION,
        message: `Unsupported Plugin UI protocol version: ${String(value.version)}.`,
      },
    };
  }

  if (typeof value.kind !== 'string' || !MESSAGE_KINDS.has(value.kind as PluginUiMessageKind)) {
    return badMessage('Plugin UI message kind is missing or invalid.');
  }

  if (typeof value.type !== 'string' || value.type.trim() === '') {
    return badMessage('Plugin UI message type must be a non-empty string.');
  }

  const kind = value.kind as PluginUiMessageKind;
  if (kind !== 'event' && (typeof value.id !== 'string' || value.id.trim() === '')) {
    return badMessage(`Plugin UI ${kind} messages must include a non-empty id.`);
  }

  if (kind === 'error') {
    if (!isObject(value.error)) {
      return badMessage('Plugin UI error messages must include an error object.');
    }
    if (typeof value.error.code !== 'string' || value.error.code.trim() === '') {
      return badMessage('Plugin UI error code must be a non-empty string.');
    }
    if (typeof value.error.message !== 'string' || value.error.message.trim() === '') {
      return badMessage('Plugin UI error message must be a non-empty string.');
    }
  }

  return {
    ok: true,
    value: value as unknown as PluginUiMessage,
  };
}

export function isPluginUiMessage(value: unknown): value is PluginUiMessage {
  return parsePluginUiMessage(value).ok;
}

/**
 * OpenKatsura Plugin Protocol 1.1 — Manifest types, capability catalog,
 * v1-to-1.1 mapping, and syntax + semantic validator.
 *
 * Distinct from OpenHanako v2 (integer 2) and legacy v1 (integer 1 / omitted),
 * OpenKatsura uses string `"1.1"` (`manifestVersion: "1.1"`).
 */

export const PLUGIN_PROTOCOL_1_1_VERSION = '1.1' as const;

export const PLUGIN_PROTOCOL_1_1_ERROR_CODE = {
  MANIFEST_INVALID: 'PLUGIN_MANIFEST_INVALID',
  MANIFEST_UNSUPPORTED_VERSION: 'PLUGIN_MANIFEST_UNSUPPORTED_VERSION',
  CAPABILITY_NOT_DECLARED: 'PLUGIN_CAPABILITY_NOT_DECLARED',
  CAPABILITY_NOT_GRANTED: 'PLUGIN_CAPABILITY_NOT_GRANTED',
} as const;

export type PluginProtocol11ErrorCode =
  (typeof PLUGIN_PROTOCOL_1_1_ERROR_CODE)[keyof typeof PLUGIN_PROTOCOL_1_1_ERROR_CODE];

export type PluginCapability11Group =
  | 'tools'
  | 'resources'
  | 'network'
  | 'sessions'
  | 'agents'
  | 'models'
  | 'providers'
  | 'extensions'
  | 'runtime'
  | 'ui';

export type PluginCapability11Risk = 'low' | 'medium' | 'high';

export const PLUGIN_CAPABILITY_1_1 = {
  // 1. Tools & Commands
  TOOLS_EXPOSE_TO_MODEL: 'app/tools.expose-to-model',
  COMMANDS_REGISTER: 'app/commands.register',
  // 2. Resources & Network
  RESOURCES_READ: 'app/resources.read',
  RESOURCES_WRITE: 'app/resources.write',
  RESOURCES_WATCH: 'app/resources.watch',
  NETWORK_FETCH: 'app/network.fetch',
  // 3. Sessions & Agents
  SESSIONS_READ: 'app/sessions.read',
  SESSIONS_WRITE: 'app/sessions.write',
  SESSION_START_TURN: 'app/session.start-turn',
  AGENTS_READ: 'app/agents.read',
  AGENTS_WRITE: 'app/agents.write',
  SUBAGENT_BACKEND: 'app/subagent.backend',
  // 4. Models, Media & Usage
  MODELS_SAMPLE: 'app/models.sample',
  MEDIA_GENERATE: 'app/media.generate',
  USAGE_READ: 'app/usage.read',
  // 5. Providers & Bridge
  PROVIDER_PROVIDE: 'app/provider.provide',
  PROVIDER_CREDENTIALS_READ: 'app/provider.credentials.read',
  BRIDGE_PROVIDE: 'app/bridge.provide',
  TRACKER_PROVIDE: 'app/tracker.provide',
  // 6. Extensions & IPC
  ROUTES_REGISTER: 'app/routes.register',
  BUS_HANDLE: 'app/bus.handle',
  HOOKS_INTERCEPT: 'app/hooks.intercept',
  // 7. Background Tasks & Process
  TASKS_MANAGE: 'app/tasks.manage',
  PROCESS_SPAWN: 'app/process.spawn',
  // 8. UI Host Capabilities
  UI_OPEN_EXTERNAL: 'app/ui.open-external',
  UI_CLIPBOARD_WRITE: 'app/ui.clipboard-write',
  UI_RESOURCES: 'app/ui.resources',
} as const;

export type PluginCapability11 =
  (typeof PLUGIN_CAPABILITY_1_1)[keyof typeof PLUGIN_CAPABILITY_1_1];

export interface PluginCapability11Spec {
  readonly id: PluginCapability11;
  readonly group: PluginCapability11Group;
  readonly risk: PluginCapability11Risk;
  readonly legacyV1Equivalents: readonly string[];
  readonly requiresRestartOnChange?: boolean;
  readonly summaryEn: string;
  readonly summaryZh: string;
}

export const PLUGIN_CAPABILITY_1_1_CATALOG: readonly PluginCapability11Spec[] = Object.freeze([
  {
    id: PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL,
    group: 'tools',
    risk: 'medium',
    legacyV1Equivalents: ['tools', 'registerTool'],
    summaryEn: 'Expose plugin tools to the LLM for autonomous invocation.',
    summaryZh: '允许将插件工具暴露给模型自动调用。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.COMMANDS_REGISTER,
    group: 'tools',
    risk: 'low',
    legacyV1Equivalents: ['commands.slash'],
    summaryEn: 'Register custom slash command handlers.',
    summaryZh: '允许注册自定义斜杠命令处理器。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.RESOURCES_READ,
    group: 'resources',
    risk: 'medium',
    legacyV1Equivalents: ['resource.read', 'resource.search', 'resource.materialize'],
    summaryEn: 'Read, search, and materialize user workspace resources outside plugin dataDir.',
    summaryZh: '读取、搜索与物化插件数据目录之外的用户工作区资源。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.RESOURCES_WRITE,
    group: 'resources',
    risk: 'high',
    legacyV1Equivalents: ['resource.write'],
    summaryEn: 'Create, modify, move, or delete user workspace resources outside plugin dataDir.',
    summaryZh: '创建、修改、移动或删除插件数据目录之外的用户工作区资源。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.RESOURCES_WATCH,
    group: 'resources',
    risk: 'medium',
    legacyV1Equivalents: ['resource.watch'],
    summaryEn: 'Subscribe to file and resource change notifications.',
    summaryZh: '监听文件与用户资源变更事件。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.NETWORK_FETCH,
    group: 'network',
    risk: 'medium',
    legacyV1Equivalents: ['network.fetch'],
    summaryEn: 'Send outbound HTTP/HTTPS requests constrained by manifest network.allowedHosts.',
    summaryZh: '按 manifest 中 network.allowedHosts 白名单发起受控外网请求。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.SESSIONS_READ,
    group: 'sessions',
    risk: 'medium',
    legacyV1Equivalents: ['session.read'],
    summaryEn: 'Read session lists, transcripts, and session metadata.',
    summaryZh: '读取会话列表、历史消息与会话元数据。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.SESSIONS_WRITE,
    group: 'sessions',
    risk: 'high',
    legacyV1Equivalents: ['session.write'],
    summaryEn: 'Create or update sessions and append custom messages or cards.',
    summaryZh: '创建或修改会话，以及写入自定义消息与卡片。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.SESSION_START_TURN,
    group: 'sessions',
    risk: 'high',
    legacyV1Equivalents: ['session.start-turn'],
    summaryEn: 'Trigger a model turn inside a session (consumes user model quota).',
    summaryZh: '在会话中主动触发模型回复（消耗模型额度）。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.AGENTS_READ,
    group: 'agents',
    risk: 'low',
    legacyV1Equivalents: ['agent.read'],
    summaryEn: 'Read agent list and basic agent metadata.',
    summaryZh: '读取助手列表与基础信息。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.AGENTS_WRITE,
    group: 'agents',
    risk: 'high',
    legacyV1Equivalents: ['agent.write'],
    summaryEn: 'Modify agent configuration or persona files.',
    summaryZh: '修改助手配置或人设文件。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND,
    group: 'agents',
    risk: 'high',
    legacyV1Equivalents: ['subagent:register-backend'],
    summaryEn: 'Register an external headless CLI or custom Subagent execution backend.',
    summaryZh: '注册外部无头 CLI 或自定义 Subagent 执行后端。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.MODELS_SAMPLE,
    group: 'models',
    risk: 'medium',
    legacyV1Equivalents: ['model.sample'],
    summaryEn: 'Invoke configured chat or utility models directly from plugin code.',
    summaryZh: '由插件直接调用已配置的模型进行采样推理。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.MEDIA_GENERATE,
    group: 'models',
    risk: 'medium',
    legacyV1Equivalents: ['media.generate'],
    summaryEn: 'Invoke image, video, or audio generation providers.',
    summaryZh: '调用图片、视频或音频生成能力。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.USAGE_READ,
    group: 'models',
    risk: 'low',
    legacyV1Equivalents: ['usage.read'],
    summaryEn: 'Read LLM token usage ledger and llm_usage events.',
    summaryZh: '读取 LLM 用量账本与 llm_usage 事件。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE,
    group: 'providers',
    risk: 'medium',
    legacyV1Equivalents: ['providers', 'provider.read', 'providers.manage'],
    summaryEn: 'Register custom chat or media model providers.',
    summaryZh: '注册自定义模型或媒体生成供应商。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.PROVIDER_CREDENTIALS_READ,
    group: 'providers',
    risk: 'high',
    legacyV1Equivalents: ['provider.credentials.read'],
    summaryEn: 'Read stored credentials for configured model providers.',
    summaryZh: '读取已配置模型供应商的凭据（高敏感权限）。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE,
    group: 'providers',
    risk: 'high',
    legacyV1Equivalents: ['bridge:register-provider'],
    summaryEn: 'Register a social-platform Bridge driver for OpenKatsura Workstations.',
    summaryZh: '注册社交平台 Bridge 驱动，接入 OpenKatsura 工位收发消息。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.TRACKER_PROVIDE,
    group: 'providers',
    risk: 'medium',
    legacyV1Equivalents: ['tracker:register-adapter'],
    summaryEn: 'Register a WorkTracker adapter (e.g. GitHub, Gitea) for issue and milestone tracking.',
    summaryZh: '注册 WorkTracker 适配器（如 GitHub、Gitea）用于工单与里程碑协作。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.ROUTES_REGISTER,
    group: 'extensions',
    risk: 'medium',
    legacyV1Equivalents: ['routes'],
    summaryEn: 'Mount plugin HTTP routes under /api/plugins/<pluginId>/* (required for Page/Widget UI).',
    summaryZh: '在 /api/plugins/<pluginId>/* 挂载插件 HTTP 路由（Page/Widget 页面依赖此权限）。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.BUS_HANDLE,
    group: 'extensions',
    risk: 'medium',
    legacyV1Equivalents: ['bus.handle'],
    summaryEn: 'Expose custom bus capabilities callable by other plugins.',
    summaryZh: '在事件总线上注册自定义能力供其他插件调用。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.HOOKS_INTERCEPT,
    group: 'extensions',
    risk: 'high',
    legacyV1Equivalents: ['extensions'],
    summaryEn: 'Intercept Pi SDK runtime events (tool calls, model requests).',
    summaryZh: '拦截 Pi SDK 运行时事件（工具调用、模型请求钩子）。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.TASKS_MANAGE,
    group: 'runtime',
    risk: 'medium',
    legacyV1Equivalents: ['task.read', 'task.write', 'task.control'],
    summaryEn: 'Register, schedule, update, and cancel background tasks and deferred results.',
    summaryZh: '注册、调度、更新与取消后台任务及延迟结果投递。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN,
    group: 'runtime',
    risk: 'high',
    legacyV1Equivalents: [],
    requiresRestartOnChange: true,
    summaryEn: 'Spawn external child processes (grants --allow-child-process in isolated-worker mode).',
    summaryZh: '拉起外部子进程（在 isolated-worker 模式下授予 --allow-child-process）。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.UI_OPEN_EXTERNAL,
    group: 'ui',
    risk: 'low',
    legacyV1Equivalents: ['external.open'],
    summaryEn: 'Allow plugin WebView/iframe surfaces to open external URLs.',
    summaryZh: '允许插件页面调用宿主打开外部链接。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.UI_CLIPBOARD_WRITE,
    group: 'ui',
    risk: 'medium',
    legacyV1Equivalents: ['clipboard.writeText'],
    summaryEn: 'Allow plugin WebView/iframe surfaces to write text to the system clipboard.',
    summaryZh: '允许插件页面写入系统剪贴板。',
  },
  {
    id: PLUGIN_CAPABILITY_1_1.UI_RESOURCES,
    group: 'ui',
    risk: 'medium',
    legacyV1Equivalents: ['resource.open', 'resource.pick', 'resource.requestAccess', 'sessionFile.open'],
    summaryEn: 'Allow plugin WebView/iframe surfaces to request host resource preview, picker, or access dialogs.',
    summaryZh: '允许插件页面请求宿主打开、选择或申请访问用户资源。',
  },
]);

export const PLUGIN_CAPABILITY_1_1_LIST: readonly PluginCapability11[] = Object.freeze(
  PLUGIN_CAPABILITY_1_1_CATALOG.map((spec) => spec.id),
);

export const PLUGIN_CAPABILITY_1_1_SET: ReadonlySet<string> = new Set(PLUGIN_CAPABILITY_1_1_LIST);

export const PLUGIN_CAPABILITY_1_1_BY_ID: ReadonlyMap<PluginCapability11, PluginCapability11Spec> = new Map(
  PLUGIN_CAPABILITY_1_1_CATALOG.map((spec) => [spec.id, spec]),
);

const V1_TO_1_1_MAP = new Map<string, PluginCapability11>();
for (const spec of PLUGIN_CAPABILITY_1_1_CATALOG) {
  for (const legacy of spec.legacyV1Equivalents) {
    V1_TO_1_1_MAP.set(legacy, spec.id);
  }
}

export function mapV1CapabilityTo11(v1Capability: string): PluginCapability11 | null {
  if (typeof v1Capability !== 'string') return null;
  const trimmed = v1Capability.trim();
  if (!trimmed) return null;
  if (PLUGIN_CAPABILITY_1_1_SET.has(trimmed)) return trimmed as PluginCapability11;
  return V1_TO_1_1_MAP.get(trimmed) ?? null;
}

export type PluginLocalizedText = string | Readonly<Record<string, string>>;

export type PluginExecutionMode = 'in-process' | 'isolated-worker';

export type PluginActivationMode = 'on-startup' | 'on-demand';

export type PluginHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';

export interface PluginManifest11NetworkPolicy {
  allowedHosts: string[];
  methods?: PluginHttpMethod[];
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface PluginManifest11ToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  sessionPermission?: {
    readOnly?: boolean;
  };
}

export interface PluginManifest11Activation {
  mode: PluginActivationMode;
  idleTimeoutMs?: number;
  tools?: PluginManifest11ToolDecl[];
}

export interface PluginManifest11SurfaceContribution {
  title: PluginLocalizedText;
  route: string;
  icon?: string;
}

export interface PluginManifest11InputStatusContribution {
  id: string;
  title: PluginLocalizedText;
  tooltip?: PluginLocalizedText;
  icon?: string;
  toolName: string;
}

export interface PluginManifest11Contributes {
  page?: PluginManifest11SurfaceContribution;
  widget?: PluginManifest11SurfaceContribution;
  configuration?: Record<string, unknown>;
  settings?: {
    title?: PluginLocalizedText;
    ui?: { route: string };
    schema?: Record<string, unknown>;
  };
  ui?: {
    inputStatus?: PluginManifest11InputStatusContribution[];
  };
}

export interface PluginManifest11 {
  manifestVersion: typeof PLUGIN_PROTOCOL_1_1_VERSION;
  id: string;
  name: string;
  version: string;
  description?: string;
  minAppVersion?: string;
  entry?: string;
  icon?: string;
  execution?: PluginExecutionMode;
  capabilities: PluginCapability11[];
  network?: PluginManifest11NetworkPolicy;
  activation?: PluginManifest11Activation;
  contributes?: PluginManifest11Contributes;
  dependencies?: Record<string, string>;
}

export interface PluginManifestValidationIssue {
  path: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

export type PluginManifest11ValidationResult =
  | {
      ok: true;
      manifest: PluginManifest11;
      errors: PluginManifestValidationIssue[];
      warnings: PluginManifestValidationIssue[];
    }
  | {
      ok: false;
      errors: PluginManifestValidationIssue[];
      warnings: PluginManifestValidationIssue[];
    };

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HOST_PATTERN_RE = /^(?:\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$|^localhost$/;
const HTTP_METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const EXECUTION_MODES = new Set<string>(['in-process', 'isolated-worker']);
const ACTIVATION_MODES = new Set<string>(['on-startup', 'on-demand']);
const MIN_IDLE_TIMEOUT_MS = 10_000;
const MAX_IDLE_TIMEOUT_MS = 86_400_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) {
    return false;
  }
  const normalized = value.replace(/\\/g, '/');
  return !normalized.split('/').some((seg) => seg === '..');
}

function validateLocalizedText(
  value: unknown,
  path: string,
  errors: PluginManifestValidationIssue[],
): void {
  if (typeof value === 'string') {
    if (!value.trim()) {
      errors.push({ path, code: 'EMPTY_STRING', message: 'Localized text string must not be empty.', severity: 'error' });
    }
    return;
  }
  if (!isPlainObject(value)) {
    errors.push({ path, code: 'INVALID_TYPE', message: 'Expected a non-empty string or locale map object.', severity: 'error' });
    return;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    errors.push({ path, code: 'EMPTY_OBJECT', message: 'Locale map must contain at least one locale entry.', severity: 'error' });
    return;
  }
  for (const [locale, text] of entries) {
    if (!isNonEmptyString(text)) {
      errors.push({ path: `${path}/${locale}`, code: 'EMPTY_STRING', message: `Locale "${locale}" must be a non-empty string.`, severity: 'error' });
    }
  }
}

export function isPluginManifest11(input: unknown): boolean {
  return isPlainObject(input) && input.manifestVersion === PLUGIN_PROTOCOL_1_1_VERSION;
}

export function validatePluginManifest11(input: unknown): PluginManifest11ValidationResult {
  const errors: PluginManifestValidationIssue[] = [];
  const warnings: PluginManifestValidationIssue[] = [];

  if (!isPlainObject(input)) {
    return {
      ok: false,
      errors: [{ path: '', code: 'INVALID_ROOT', message: 'Manifest must be a JSON object.', severity: 'error' }],
      warnings,
    };
  }

  // manifestVersion
  if (input.manifestVersion !== PLUGIN_PROTOCOL_1_1_VERSION) {
    errors.push({
      path: '/manifestVersion',
      code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.MANIFEST_UNSUPPORTED_VERSION,
      message: `Expected manifestVersion "${PLUGIN_PROTOCOL_1_1_VERSION}", got ${JSON.stringify(input.manifestVersion)}.`,
      severity: 'error',
    });
  }

  // Disallow legacy v1 trust field in 1.1 manifests
  if (Object.prototype.hasOwnProperty.call(input, 'trust')) {
    errors.push({
      path: '/trust',
      code: 'LEGACY_FIELD_FORBIDDEN',
      message: 'Plugin Protocol 1.1 does not use "trust"; declare fine-grained capabilities in "capabilities" instead.',
      severity: 'error',
    });
  }

  // id
  if (typeof input.id !== 'string' || !PLUGIN_ID_RE.test(input.id)) {
    errors.push({
      path: '/id',
      code: 'INVALID_PLUGIN_ID',
      message: 'Manifest "id" must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
      severity: 'error',
    });
  }

  // name
  if (!isNonEmptyString(input.name) || input.name.trim().length > 120) {
    errors.push({
      path: '/name',
      code: 'INVALID_NAME',
      message: 'Manifest "name" must be a non-empty string (max 120 chars).',
      severity: 'error',
    });
  }

  // version
  if (typeof input.version !== 'string' || !SEMVER_RE.test(input.version)) {
    errors.push({
      path: '/version',
      code: 'INVALID_SEMVER',
      message: 'Manifest "version" must be a valid semantic version (e.g. "1.0.0").',
      severity: 'error',
    });
  }

  // Optional description
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 500)) {
    errors.push({
      path: '/description',
      code: 'INVALID_DESCRIPTION',
      message: 'Manifest "description" must be a string (max 500 chars).',
      severity: 'error',
    });
  }

  // Optional minAppVersion
  if (input.minAppVersion !== undefined && (typeof input.minAppVersion !== 'string' || !SEMVER_RE.test(input.minAppVersion))) {
    errors.push({
      path: '/minAppVersion',
      code: 'INVALID_SEMVER',
      message: 'Manifest "minAppVersion" must be a valid semantic version.',
      severity: 'error',
    });
  }

  // Optional entry
  if (input.entry !== undefined) {
    if (!isNonEmptyString(input.entry) || !isSafeRelativePath(input.entry)) {
      errors.push({
        path: '/entry',
        code: 'INVALID_ENTRY_PATH',
        message: 'Manifest "entry" must be a safe relative path inside the plugin directory.',
        severity: 'error',
      });
    }
  }

  // Optional icon
  if (input.icon !== undefined) {
    if (!isNonEmptyString(input.icon) || !isSafeRelativePath(input.icon)) {
      errors.push({
        path: '/icon',
        code: 'INVALID_ICON_PATH',
        message: 'Manifest "icon" must be a safe relative path inside the plugin directory.',
        severity: 'error',
      });
    }
  }

  // execution
  const execution: PluginExecutionMode = input.execution === undefined ? 'in-process' : (input.execution as PluginExecutionMode);
  if (input.execution !== undefined && (typeof input.execution !== 'string' || !EXECUTION_MODES.has(input.execution))) {
    errors.push({
      path: '/execution',
      code: 'INVALID_EXECUTION_MODE',
      message: 'Manifest "execution" must be "in-process" or "isolated-worker".',
      severity: 'error',
    });
  }

  // capabilities (required array)
  const declaredCaps = new Set<PluginCapability11>();
  if (!Array.isArray(input.capabilities)) {
    errors.push({
      path: '/capabilities',
      code: 'MISSING_CAPABILITIES',
      message: 'Manifest "capabilities" is required and must be an array (use [] for zero-capability plugins).',
      severity: 'error',
    });
  } else {
    input.capabilities.forEach((cap, idx) => {
      if (typeof cap !== 'string' || !PLUGIN_CAPABILITY_1_1_SET.has(cap)) {
        errors.push({
          path: `/capabilities/${idx}`,
          code: 'UNKNOWN_CAPABILITY',
          message: `Unknown Protocol 1.1 capability: ${JSON.stringify(cap)}.`,
          severity: 'error',
        });
        return;
      }
      if (declaredCaps.has(cap as PluginCapability11)) {
        errors.push({
          path: `/capabilities/${idx}`,
          code: 'DUPLICATE_CAPABILITY',
          message: `Duplicate capability declaration: "${cap}".`,
          severity: 'error',
        });
        return;
      }
      declaredCaps.add(cap as PluginCapability11);
    });
  }

  // Semantic check: isolated-worker requires explicit entry
  if (execution === 'isolated-worker' && !isNonEmptyString(input.entry)) {
    errors.push({
      path: '/entry',
      code: 'ISOLATED_WORKER_REQUIRES_ENTRY',
      message: 'Manifests with execution "isolated-worker" must declare an "entry" script.',
      severity: 'error',
    });
  }

  // Semantic warning: process.spawn without isolated-worker
  if (declaredCaps.has(PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN) && execution !== 'isolated-worker') {
    warnings.push({
      path: '/execution',
      code: 'PROCESS_SPAWN_IN_PROCESS_WARNING',
      message: 'Declaring "app/process.spawn" is most effective with execution "isolated-worker" (Node Permission Model enforcement).',
      severity: 'warning',
    });
  }

  // network
  if (input.network !== undefined) {
    if (!isPlainObject(input.network)) {
      errors.push({ path: '/network', code: 'INVALID_TYPE', message: 'Manifest "network" must be an object.', severity: 'error' });
    } else {
      if (!declaredCaps.has(PLUGIN_CAPABILITY_1_1.NETWORK_FETCH)) {
        errors.push({
          path: '/network',
          code: 'MISSING_REQUIRED_CAPABILITY',
          message: 'Declaring "network" policy requires "app/network.fetch" in "capabilities".',
          severity: 'error',
        });
      }
      if (!Array.isArray(input.network.allowedHosts) || input.network.allowedHosts.length === 0) {
        errors.push({
          path: '/network/allowedHosts',
          code: 'INVALID_ALLOWED_HOSTS',
          message: '"network.allowedHosts" must be a non-empty array of host patterns.',
          severity: 'error',
        });
      } else {
        const seenHosts = new Set<string>();
        input.network.allowedHosts.forEach((host, idx) => {
          if (typeof host !== 'string' || !HOST_PATTERN_RE.test(host)) {
            errors.push({
              path: `/network/allowedHosts/${idx}`,
              code: 'INVALID_HOST_PATTERN',
              message: `Invalid host pattern ${JSON.stringify(host)}. Use a hostname like "api.example.com" or "*.example.com" (no whitespace, scheme, path, or bare "*").`,
              severity: 'error',
            });
            return;
          }
          if (seenHosts.has(host)) {
            errors.push({
              path: `/network/allowedHosts/${idx}`,
              code: 'DUPLICATE_HOST_PATTERN',
              message: `Duplicate host pattern in network.allowedHosts: ${JSON.stringify(host)}.`,
              severity: 'error',
            });
            return;
          }
          seenHosts.add(host);
        });
      }
      if (input.network.methods !== undefined) {
        if (!Array.isArray(input.network.methods) || input.network.methods.length === 0) {
          errors.push({ path: '/network/methods', code: 'INVALID_METHODS', message: '"network.methods" must be a non-empty array of HTTP methods.', severity: 'error' });
        } else {
          input.network.methods.forEach((m, idx) => {
            if (typeof m !== 'string' || !HTTP_METHODS.has(m)) {
              errors.push({ path: `/network/methods/${idx}`, code: 'INVALID_HTTP_METHOD', message: `Unsupported HTTP method: ${JSON.stringify(m)}.`, severity: 'error' });
            }
          });
        }
      }
      if (input.network.timeoutMs !== undefined && (typeof input.network.timeoutMs !== 'number' || !Number.isInteger(input.network.timeoutMs) || input.network.timeoutMs < 100 || input.network.timeoutMs > 300_000)) {
        errors.push({ path: '/network/timeoutMs', code: 'INVALID_TIMEOUT', message: '"network.timeoutMs" must be an integer between 100 and 300000.', severity: 'error' });
      }
      if (input.network.maxResponseBytes !== undefined && (typeof input.network.maxResponseBytes !== 'number' || !Number.isInteger(input.network.maxResponseBytes) || input.network.maxResponseBytes < 1024 || input.network.maxResponseBytes > 52_428_800)) {
        errors.push({ path: '/network/maxResponseBytes', code: 'INVALID_MAX_BYTES', message: '"network.maxResponseBytes" must be an integer between 1024 and 52428800 (50 MiB).', severity: 'error' });
      }
    }
  }

  // activation
  if (input.activation !== undefined) {
    if (!isPlainObject(input.activation)) {
      errors.push({ path: '/activation', code: 'INVALID_TYPE', message: 'Manifest "activation" must be an object.', severity: 'error' });
    } else {
      const mode = input.activation.mode;
      if (typeof mode !== 'string' || !ACTIVATION_MODES.has(mode)) {
        errors.push({ path: '/activation/mode', code: 'INVALID_ACTIVATION_MODE', message: '"activation.mode" must be "on-startup" or "on-demand".', severity: 'error' });
      }
      if (input.activation.idleTimeoutMs !== undefined) {
        if (mode !== 'on-demand') {
          errors.push({ path: '/activation/idleTimeoutMs', code: 'IDLE_TIMEOUT_REQUIRES_ON_DEMAND', message: '"activation.idleTimeoutMs" is only valid when activation.mode is "on-demand".', severity: 'error' });
        } else if (typeof input.activation.idleTimeoutMs !== 'number' || !Number.isInteger(input.activation.idleTimeoutMs) || input.activation.idleTimeoutMs < MIN_IDLE_TIMEOUT_MS || input.activation.idleTimeoutMs > MAX_IDLE_TIMEOUT_MS) {
          errors.push({ path: '/activation/idleTimeoutMs', code: 'INVALID_IDLE_TIMEOUT', message: `"activation.idleTimeoutMs" must be an integer between ${MIN_IDLE_TIMEOUT_MS} and ${MAX_IDLE_TIMEOUT_MS}.`, severity: 'error' });
        }
      }
      if (input.activation.tools !== undefined) {
        if (!Array.isArray(input.activation.tools)) {
          errors.push({ path: '/activation/tools', code: 'INVALID_TYPE', message: '"activation.tools" must be an array.', severity: 'error' });
        } else {
          if (input.activation.tools.length > 0 && !declaredCaps.has(PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL)) {
            errors.push({
              path: '/activation/tools',
              code: 'MISSING_REQUIRED_CAPABILITY',
              message: 'Declaring "activation.tools" requires "app/tools.expose-to-model" in "capabilities".',
              severity: 'error',
            });
          }
          const seenToolNames = new Set<string>();
          input.activation.tools.forEach((tool, idx) => {
            const base = `/activation/tools/${idx}`;
            if (!isPlainObject(tool)) {
              errors.push({ path: base, code: 'INVALID_TYPE', message: 'Tool declaration must be an object.', severity: 'error' });
              return;
            }
            if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) {
              errors.push({ path: `${base}/name`, code: 'INVALID_TOOL_NAME', message: 'Tool "name" must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.', severity: 'error' });
            } else if (seenToolNames.has(tool.name)) {
              errors.push({ path: `${base}/name`, code: 'DUPLICATE_TOOL_NAME', message: `Duplicate tool declaration: "${tool.name}".`, severity: 'error' });
            } else {
              seenToolNames.add(tool.name);
            }
            if (!isNonEmptyString(tool.description)) {
              errors.push({ path: `${base}/description`, code: 'EMPTY_STRING', message: 'Tool "description" must be a non-empty string.', severity: 'error' });
            }
            if (!isPlainObject(tool.parameters)) {
              errors.push({ path: `${base}/parameters`, code: 'INVALID_TYPE', message: 'Tool "parameters" must be a JSON Schema object.', severity: 'error' });
            }
          });
        }
      }
    }
  }

  // contributes
  if (input.contributes !== undefined) {
    if (!isPlainObject(input.contributes)) {
      errors.push({ path: '/contributes', code: 'INVALID_TYPE', message: 'Manifest "contributes" must be an object.', severity: 'error' });
    } else {
      const validateSurface = (key: 'page' | 'widget') => {
        const surface = input.contributes && (input.contributes as Record<string, unknown>)[key];
        if (surface === undefined) return;
        const base = `/contributes/${key}`;
        if (!isPlainObject(surface)) {
          errors.push({ path: base, code: 'INVALID_TYPE', message: `"contributes.${key}" must be an object.`, severity: 'error' });
          return;
        }
        validateLocalizedText(surface.title, `${base}/title`, errors);
        if (typeof surface.route !== 'string' || !surface.route.startsWith('/')) {
          errors.push({ path: `${base}/route`, code: 'INVALID_ROUTE', message: `"contributes.${key}.route" must start with "/".`, severity: 'error' });
        }
        if (!declaredCaps.has(PLUGIN_CAPABILITY_1_1.ROUTES_REGISTER)) {
          errors.push({
            path: base,
            code: 'MISSING_REQUIRED_CAPABILITY',
            message: `Declaring "contributes.${key}" requires "app/routes.register" in "capabilities".`,
            severity: 'error',
          });
        }
      };
      validateSurface('page');
      validateSurface('widget');

      if (input.contributes.configuration !== undefined && !isPlainObject(input.contributes.configuration)) {
        errors.push({ path: '/contributes/configuration', code: 'INVALID_TYPE', message: '"contributes.configuration" must be a JSON Schema object.', severity: 'error' });
      }

      if (input.contributes.settings !== undefined) {
        const settings = input.contributes.settings;
        if (!isPlainObject(settings)) {
          errors.push({ path: '/contributes/settings', code: 'INVALID_TYPE', message: '"contributes.settings" must be an object.', severity: 'error' });
        } else {
          if (settings.title !== undefined) {
            validateLocalizedText(settings.title, '/contributes/settings/title', errors);
          }
          if (settings.ui !== undefined) {
            if (!isPlainObject(settings.ui) || typeof settings.ui.route !== 'string' || !settings.ui.route.startsWith('/')) {
              errors.push({ path: '/contributes/settings/ui/route', code: 'INVALID_ROUTE', message: '"contributes.settings.ui.route" must start with "/".', severity: 'error' });
            }
            if (!declaredCaps.has(PLUGIN_CAPABILITY_1_1.ROUTES_REGISTER)) {
              errors.push({
                path: '/contributes/settings/ui',
                code: 'MISSING_REQUIRED_CAPABILITY',
                message: 'Declaring "contributes.settings.ui" requires "app/routes.register" in "capabilities".',
                severity: 'error',
              });
            }
          }
          if (settings.schema !== undefined && !isPlainObject(settings.schema)) {
            errors.push({ path: '/contributes/settings/schema', code: 'INVALID_TYPE', message: '"contributes.settings.schema" must be a JSON Schema object.', severity: 'error' });
          }
        }
      }

      if (input.contributes.ui !== undefined) {
        if (!isPlainObject(input.contributes.ui)) {
          errors.push({ path: '/contributes/ui', code: 'INVALID_TYPE', message: '"contributes.ui" must be an object.', severity: 'error' });
        } else if (input.contributes.ui.inputStatus !== undefined) {
          if (!Array.isArray(input.contributes.ui.inputStatus)) {
            errors.push({ path: '/contributes/ui/inputStatus', code: 'INVALID_TYPE', message: '"contributes.ui.inputStatus" must be an array.', severity: 'error' });
          } else {
            input.contributes.ui.inputStatus.forEach((item, idx) => {
              const base = `/contributes/ui/inputStatus/${idx}`;
              if (!isPlainObject(item)) {
                errors.push({ path: base, code: 'INVALID_TYPE', message: 'inputStatus entry must be an object.', severity: 'error' });
                return;
              }
              if (!isNonEmptyString(item.id)) {
                errors.push({ path: `${base}/id`, code: 'EMPTY_STRING', message: 'inputStatus "id" must be a non-empty string.', severity: 'error' });
              }
              validateLocalizedText(item.title, `${base}/title`, errors);
              if (item.tooltip !== undefined) validateLocalizedText(item.tooltip, `${base}/tooltip`, errors);
              if (!isNonEmptyString(item.toolName) || !TOOL_NAME_RE.test(item.toolName)) {
                errors.push({ path: `${base}/toolName`, code: 'INVALID_TOOL_NAME', message: 'inputStatus "toolName" must be a valid tool name.', severity: 'error' });
              }
            });
          }
        }
      }
    }
  }

  // dependencies
  if (input.dependencies !== undefined) {
    if (!isPlainObject(input.dependencies)) {
      errors.push({ path: '/dependencies', code: 'INVALID_TYPE', message: 'Manifest "dependencies" must be an object mapping plugin id to version range.', severity: 'error' });
    } else {
      for (const [depId, depRange] of Object.entries(input.dependencies)) {
        if (!PLUGIN_ID_RE.test(depId) || !isNonEmptyString(depRange)) {
          errors.push({ path: `/dependencies/${depId}`, code: 'INVALID_DEPENDENCY', message: `Invalid dependency "${depId}": ${JSON.stringify(depRange)}.`, severity: 'error' });
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  return {
    ok: true,
    manifest: input as unknown as PluginManifest11,
    errors: [],
    warnings,
  };
}
