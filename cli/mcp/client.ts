// MCP 客户端:JSON-RPC 2.0 over stdio(一行一条)或 Streamable HTTP(一条消息一个 POST)。
// 双时代:先按 2026-07-28 发 server/discover(每个请求自带 _meta 版本与能力,没有握手);
// 服务器不认就回退 2025-06-18 的 initialize 握手。工具、资源和取消共用请求归属;不做 OAuth 或 prompts。
// 收发的消息都交给 onRpc,检视器据此可见;进度通知不交,用户在表单里的回答先遮掉。stderr 逐行交给 onLog,不当错误。
// 服务器向用户要输入有两种送法:旧协议是它在调用途中发来 elicitation/create;新协议是调用先答 input_required,带上回答重发。

import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fetchWithinOrigin } from "../../src/origin-fetch.js";
import { sendableHeaders } from "../../src/providers/http.js";
import { sseData } from "../../src/providers/sse.js";
import { stopProcessTree } from "../process-tree.js";
import { type InputAnswer, type InputForm, parseInputForm } from "./elicitation.js";
import {
  httpFailure,
  isUnavailable,
  McpOutcomeUnknownError,
  McpProtocolError,
  McpUnavailableError,
} from "./errors.js";
import { type McpBearer, MORE_PERMISSION, signInHint } from "./oauth.js";

export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSION = "2025-06-18";
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const UNSUPPORTED_VERSION = -32022;
/** 进程退出后等它的 stderr 读完,最多这么久。 */
const LAST_WORDS_MS = 200;
/** 前面混了文字的应答先留这么久,等单独一行的那条。 */
const HELD_REPLY_MS = 1_000;
const MAX_LOG_LINE = 64 * 1024;
/** 关闭时等正在做的令牌刷新,最多这么久。 */
const REFRESH_SETTLE_MS = 2000;
/** 服务器只给状态、不要输入时,隔这么久再问;每次加倍,到上限为止。 */
const RESUME_BASE_MS = 250;
const RESUME_MAX_MS = 5000;
const NOT_RECORDED = "<not recorded>";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** 记录用的副本:用户在表单里的回答不留下;服务器托我们保管的状态可能含着它们,也不留。 */
function recorded(message: JsonRpcMessage): JsonRpcMessage {
  const answer = (value: unknown) =>
    isObject(value) && value.content !== undefined ? { ...value, content: NOT_RECORDED } : value;
  const { params, result } = message;
  if (isObject(params) && (params.inputResponses !== undefined || "requestState" in params))
    return {
      ...message,
      params: {
        ...params,
        ...(isObject(params.inputResponses) && {
          inputResponses: Object.fromEntries(
            Object.entries(params.inputResponses).map(([key, value]) => [key, answer(value)]),
          ),
        }),
        ...("requestState" in params && { requestState: NOT_RECORDED }),
      },
    };
  if (isObject(result) && result.resultType === "input_required" && "requestState" in result)
    return { ...message, result: { ...result, requestState: NOT_RECORDED } };
  return message;
}

/** 一行里第一个像 JSON-RPC 消息开头的位置。 */
const ENVELOPE = /\{\s*"(?:jsonrpc|id|result|error|method)"\s*:/;

/**
 * 解析不了的一行(混进 NaN、被截断)是对哪个请求的应答:顶层要有 jsonrpc、id 和 result 或 error。
 * 服务器也会往 stdout 打带 id 的日志,三样不齐的不算。
 */
function brokenReplyId(text: string): number | undefined {
  const key = /"(jsonrpc|id|result|error|method)"\s*:\s*(?:"?(\d+)"?(?=[\s,}]))?/y;
  const seen = new Set<string>();
  let id: number | undefined;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === '"') {
      key.lastIndex = i;
      const [, name, value] = (depth === 1 && key.exec(text)) || [];
      if (name === "method") return undefined;
      if (name) seen.add(name);
      if (name === "id" && value !== undefined) id ??= Number(value);
      // 齐了就停:坏掉的正文里引号可能不成对,往后数的层数靠不住。
      if (id !== undefined && seen.has("jsonrpc") && (seen.has("result") || seen.has("error")))
        return id;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    }
  }
  return undefined;
}

/** 错误正文是不是一条 JSON-RPC 消息;网关自己的错误页也常是带数字 code 的 JSON。 */
function parseMessage(body: string): Partial<JsonRpcMessage> | undefined {
  try {
    const parsed = JSON.parse(body) as Partial<JsonRpcMessage> | null;
    return parsed?.jsonrpc === "2.0" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 服务器说这个会话号已经无效。规范 2025-06-18(Transports, Session Management 第 3、4 条)定的是 404;
 * 也有服务器回 400 并在正文里说明,那时还没读到请求,正文不带它的 id。带着这次请求的 id 是对它的答复:
 * 工具可能已经执行过,错误里提到 session 也不重发。
 */
const sessionRefused = (status: number, body: string, id: number | string): boolean =>
  status === 404 ||
  (status === 400 &&
    parseMessage(body)?.id !== id &&
    /(invalid|unknown|expired|no valid|not found)[^.]{0,40}\bsession|\bsession\b[^.]{0,40}(invalid|unknown|expired|not found|not exist|terminated)|not initialized/i.test(
      body,
    ));

export type McpTransportConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | {
      url: string;
      headers?: Record<string, string>;
      /** OAuth 令牌来源;配置了 Authorization 头时不使用。 */
      auth?: McpBearer;
    };

export type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type McpToolDef = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name?: string }
  | { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
  | { type: string };

export type McpCallResult = {
  content: McpContent[];
  isError?: boolean;
  structuredContent?: unknown;
};

export type McpCapabilities = {
  tools?: { listChanged?: boolean };
  resources?: { listChanged?: boolean; subscribe?: boolean };
  [key: string]: unknown;
};

export type McpResource = {
  uri: string;
  name: string;
  [key: string]: unknown;
};
export type McpResourceTemplate = {
  uriTemplate: string;
  name: string;
  [key: string]: unknown;
};
export type McpResourceContent = {
  uri: string;
  mimeType?: string;
} & ({ text: string } | { blob: string });
export type McpResourcePage = { resources: McpResource[]; nextCursor?: string };
export type McpTemplatePage = { resourceTemplates: McpResourceTemplate[]; nextCursor?: string };
export type McpReadResult = { contents: McpResourceContent[] };
type RequestOptions = { signal?: AbortSignal; timeoutMs?: number };

export type McpProgress = { progress: number; total?: number; message?: string };
/** 一次工具调用附带的回调。给了 onProgress 才向服务器要进度;给了 ask 才说自己能把表单交给用户。 */
export type McpCallHooks = {
  onProgress?: (progress: McpProgress) => void;
  /** shared:分不清是哪次调用在问(旧协议 stdio 上几次同时在跑)。 */
  ask?: (form: InputForm, signal: AbortSignal, shared?: boolean) => Promise<InputAnswer>;
};

export type McpConnectInfo = {
  era: "modern" | "legacy";
  protocolVersion: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  capabilities?: McpCapabilities;
};

export type McpClientOptions = {
  clientVersion?: string;
  /** 我们愿意说的版本,优先级从前到后。 */
  protocolVersions?: string[];
  /** 有界面能把表单交给用户。旧协议在握手时声明;新协议按每次调用给没给 ask 声明。 */
  elicitation?: boolean;
  /** 单个请求的超时毫秒数(工具调用可另给)。 */
  requestTimeoutMs?: number;
  onRpc?: (direction: "send" | "receive", message: JsonRpcMessage) => void;
  /** 请求结束后释放适配器持有的调用归属,包含取消、超时和传输失败。 */
  onRequestSettled?: (id: number) => void;
  onLog?: (line: string) => void;
  /** 服务器退出前的最后一行写进报错之前先经过它。 */
  cleanReason?: (line: string) => string;
  onNotification?: (method: string, params: unknown) => void;
  /** 会话失效后重新握手成功;新会话的能力与工具表可能不同。 */
  onSessionRenewed?: (info: McpConnectInfo) => void;
  onExit?: (code: number | null, signal: string | null) => void;
  /** 只透传这些环境变量给 stdio 子进程(加上配置里显式给的)。 */
  envWhitelist?: string[];
};

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  hooks: McpCallHooks;
  /** 请求结束(任何原因)时中止。 */
  done: AbortSignal;
  /** 停住超时计时;返回的函数让它接着走。 */
  hold(): () => void;
  /** 上一次的进度;它只能变大。 */
  progress: number;
};

const DEFAULT_ENV_WHITELIST = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "ComSpec",
  "PATHEXT",
  "LANG",
];

/** 界面没有及时收走表单也不卡住:停下时按取消算,调用者自己看 signal。 */
function unlessStopped(answer: Promise<InputAnswer>, stop: AbortSignal): Promise<InputAnswer> {
  return new Promise((resolve, reject) => {
    const cancel = () => resolve({ action: "cancel" });
    if (stop.aborted) cancel();
    stop.addEventListener("abort", cancel, { once: true });
    answer.then(resolve, reject).finally(() => stop.removeEventListener("abort", cancel));
  });
}

export class McpClient {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  /** 进程退出后的说明:退出码与它最后写到 stderr 的一行。 */
  private exited: Promise<Error> | undefined;
  private child: ChildProcess | undefined;
  private era: "modern" | "legacy" = "modern";
  private version = MODERN_VERSION;
  private sessionId: string | undefined;
  /** 正在换会话;并行的请求等同一次。 */
  private renewing: Promise<void> | undefined;
  private startupTimeoutMs = 10000;
  private closed = false;
  private closing: Promise<void> | undefined;
  /** 连接没了(进程退出或关闭)时中止,原因就是那个错误。 */
  private readonly ended = new AbortController();
  /** 旧协议:正在等用户回答的表单,键是服务器给这次请求的编号。 */
  private readonly asking = new Map<number | string, AbortController>();

  constructor(
    readonly name: string,
    private readonly transport: McpTransportConfig,
    private readonly opts: McpClientOptions = {},
  ) {}

  get isHttp(): boolean {
    return "url" in this.transport;
  }

  /** 连接并判定时代。startupTimeoutMs 内没有任何应答按旧版处理,再失败才算失败。 */
  async connect(startupTimeoutMs = 10000): Promise<McpConnectInfo> {
    this.startupTimeoutMs = startupTimeoutMs;
    if (!this.isHttp) this.spawnChild();
    const versions = this.opts.protocolVersions ?? [MODERN_VERSION, LEGACY_VERSION];
    this.version = versions[0] ?? MODERN_VERSION;
    this.era = "modern";
    let discover: unknown;
    try {
      discover = await this.request("server/discover", {}, startupTimeoutMs);
    } catch (err) {
      if (err instanceof McpProtocolError && err.code === UNSUPPORTED_VERSION) {
        const supported = (err.data as { supported?: string[] } | undefined)?.supported ?? [];
        const pick = versions.find((v) => supported.includes(v) && v !== LEGACY_VERSION);
        if (!pick) return this.legacyHandshake(startupTimeoutMs);
        this.version = pick;
        discover = await this.request("server/discover", {}, startupTimeoutMs);
      } else {
        // 其它错误或超时:按 spec,一律当旧版回退,不绑定具体错误码。
        return this.legacyHandshake(startupTimeoutMs);
      }
    }
    const d = discover as {
      supportedVersions?: string[];
      instructions?: string;
      capabilities?: McpCapabilities;
      _meta?: Record<string, unknown>;
    };
    const supported = d.supportedVersions ?? [];
    const pick = versions.find((v) => supported.includes(v) && v !== LEGACY_VERSION);
    if (pick) this.version = pick;
    const serverInfo = d._meta?.[META_SERVER_INFO] as McpConnectInfo["serverInfo"];
    return {
      era: "modern",
      protocolVersion: this.version,
      ...(serverInfo && { serverInfo }),
      ...(d.instructions && { instructions: d.instructions }),
      ...(d.capabilities && { capabilities: d.capabilities }),
    };
  }

  private async legacyHandshake(timeoutMs: number): Promise<McpConnectInfo> {
    this.era = "legacy";
    this.version = LEGACY_VERSION;
    const result = (await this.request(
      "initialize",
      {
        protocolVersion: LEGACY_VERSION,
        capabilities: this.opts.elicitation ? { elicitation: {} } : {},
        clientInfo: { name: "clarook", version: this.opts.clientVersion ?? "0.1.0" },
      },
      timeoutMs,
    )) as {
      protocolVersion?: string;
      serverInfo?: McpConnectInfo["serverInfo"];
      instructions?: string;
      capabilities?: McpCapabilities;
    };
    // 服务器回的版本不在我们清单里也先接受并记下:tools 的形状在这几版之间没变。
    if (result.protocolVersion) this.version = result.protocolVersion;
    await this.notify("notifications/initialized", {});
    return {
      era: "legacy",
      protocolVersion: this.version,
      ...(result.serverInfo && { serverInfo: result.serverInfo }),
      ...(result.instructions && { instructions: result.instructions }),
      ...(result.capabilities && { capabilities: result.capabilities }),
    };
  }

  /** 全部工具,跟着 nextCursor 翻到底。 */
  async listTools(): Promise<McpToolDef[]> {
    const out: McpToolDef[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const r = (await this.request("tools/list", cursor !== undefined ? { cursor } : {})) as {
        tools?: McpToolDef[];
        nextCursor?: string;
      };
      out.push(...(r.tools ?? []));
      if (r.nextCursor === undefined) return out;
      if (seen.has(r.nextCursor)) throw new Error(`mcp ${this.name}: tools/list repeated cursor`);
      seen.add(r.nextCursor);
      cursor = r.nextCursor;
    }
    throw new Error(`mcp ${this.name}: tools/list exceeded 100 pages`);
  }

  /** 超时只算服务器用掉的时间:等用户填表单的时间不算,重发几次合用同一份。 */
  async callTool(
    name: string,
    args: unknown,
    opts: RequestOptions & McpCallHooks = {},
  ): Promise<McpCallResult> {
    const { signal, onProgress } = opts;
    const limitMs = opts.timeoutMs ?? this.opts.requestTimeoutMs ?? 60000;
    // 同一次调用的表单一份一份来。用户取消了一份,后面的不再弹出:服务器不能靠反复问来逼一个回答。
    let dismissed = false;
    let previous: Promise<unknown> = Promise.resolve();
    const show = opts.ask;
    const ask: McpCallHooks["ask"] =
      show &&
      ((form, stop, shared = false) => {
        const answer = previous.then(async (): Promise<InputAnswer> => {
          if ((dismissed && !shared) || stop.aborted) return { action: "cancel" };
          const given = await unlessStopped(show(form, stop), stop);
          // 分不清是谁问的,取消一张不能连带别的调用。
          if (!shared) dismissed = given.action === "cancel" && !stop.aborted;
          return given;
        });
        previous = answer.catch(() => {});
        return answer;
      });
    const hooks = { ...(onProgress && { onProgress }), ...(ask && { ask }) };
    let left = limitMs;
    let pause = RESUME_BASE_MS;
    let resume: Record<string, unknown> = {};
    for (;;) {
      const sent = Date.now();
      const r = (await this.request(
        "tools/call",
        { name, arguments: args ?? {}, ...resume },
        left,
        signal,
        name,
        { ...hooks, limitMs },
      )) as McpCallResult & { resultType?: unknown };
      if (r.resultType === undefined || r.resultType === "complete")
        return { ...r, content: Array.isArray(r.content) ? r.content : [] };
      // 服务器还要问用户才算完:这时没有结果,不能当成空的成功交给模型。
      if (r.resultType !== "input_required" || !ask || this.era === "legacy")
        throw new Error(`mcp ${this.name}: tools/call requires unsupported additional interaction`);
      if (dismissed)
        throw new Error(`mcp ${this.name}: tools/call asked again after the form was cancelled`);
      const { inputRequests, requestState } = r as {
        inputRequests?: unknown;
        requestState?: unknown;
      };
      const stop = AbortSignal.any([this.ended.signal, ...(signal ? [signal] : [])]);
      left -= Date.now() - sent;
      if (inputRequests !== undefined)
        resume = { inputResponses: await this.collect(inputRequests, ask, stop) };
      else if (typeof requestState === "string") {
        // 只给状态:服务器想让我们过一会儿再来。
        await delay(Math.min(pause, Math.max(0, left)), undefined, { signal: stop }).catch(
          () => {},
        );
        left -= pause;
        pause = Math.min(pause * 2, RESUME_MAX_MS);
        resume = {};
      } else throw new Error(`mcp ${this.name}: tools/call returned an invalid request for input`);
      if (requestState !== undefined) resume.requestState = requestState;
      if (stop.aborted) throw this.stopped();
      if (left <= 0)
        throw new McpUnavailableError(
          `mcp ${this.name}: tools/call timed out after ${limitMs}ms; the server did not finish it`,
        );
    }
  }

  /** 等用户时被停下:连接没了就是那个原因,否则是这一次被打断。这时没有在途的请求。 */
  private stopped(): Error {
    return this.ended.signal.aborted
      ? (this.ended.signal.reason as Error)
      : new Error(`mcp ${this.name}: tools/call aborted while the server waited for input`);
  }

  /** 新协议:一次可以要几份输入。先全部看懂再逐份问;有一份做不了就整个不问。 */
  private async collect(
    requests: unknown,
    ask: NonNullable<McpCallHooks["ask"]>,
    stop: AbortSignal,
  ): Promise<Record<string, InputAnswer>> {
    const forms = Object.entries(isObject(requests) ? requests : {}).map(([key, value]) => {
      const { method, params } = isObject(value) ? value : {};
      if (method !== "elicitation/create")
        throw new Error(
          `mcp ${this.name}: tools/call requires unsupported additional interaction${typeof method === "string" ? ` (${method})` : ""}`,
        );
      try {
        return [key, parseInputForm(params)] as const;
      } catch (error) {
        throw new Error(
          `mcp ${this.name}: tools/call asked for input that cannot be shown: ${(error as Error).message}`,
        );
      }
    });
    if (!forms.length)
      throw new Error(`mcp ${this.name}: tools/call returned an invalid request for input`);
    const answers: [string, InputAnswer][] = [];
    for (const [key, form] of forms) {
      answers.push([key, await ask(form, stop)]);
      if (stop.aborted) throw this.stopped();
    }
    return Object.fromEntries(answers);
  }

  async listResources(
    cursor: string | undefined,
    opts: RequestOptions = {},
  ): Promise<McpResourcePage> {
    return (await this.resourceRequest(
      "resources/list",
      cursor === undefined ? {} : { cursor },
      "resources",
      (item) => typeof item.uri === "string" && typeof item.name === "string",
      opts,
    )) as McpResourcePage;
  }

  async listResourceTemplates(
    cursor: string | undefined,
    opts: RequestOptions = {},
  ): Promise<McpTemplatePage> {
    return (await this.resourceRequest(
      "resources/templates/list",
      cursor === undefined ? {} : { cursor },
      "resourceTemplates",
      (item) => typeof item.uriTemplate === "string" && typeof item.name === "string",
      opts,
    )) as McpTemplatePage;
  }

  async readResource(uri: string, opts: RequestOptions = {}): Promise<McpReadResult> {
    return (await this.resourceRequest(
      "resources/read",
      { uri },
      "contents",
      (item) =>
        typeof item.uri === "string" &&
        (typeof item.text === "string" || typeof item.blob === "string") &&
        (item.mimeType === undefined || typeof item.mimeType === "string"),
      opts,
    )) as McpReadResult;
  }

  private async resourceRequest(
    method: string,
    params: unknown,
    field: string,
    validItem: (item: Record<string, unknown>) => boolean,
    opts: RequestOptions,
  ): Promise<unknown> {
    const value = await this.request(method, params, opts.timeoutMs, opts.signal);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(`mcp ${this.name}: invalid ${method} result`);
    const result = value as Record<string, unknown>;
    if (result.resultType !== undefined && result.resultType !== "complete")
      throw new Error(`mcp ${this.name}: ${method} requires unsupported additional interaction`);
    const items = result[field];
    if (
      !Array.isArray(items) ||
      !items.every(
        (item) => item && typeof item === "object" && !Array.isArray(item) && validItem(item),
      ) ||
      (result.nextCursor !== undefined && typeof result.nextCursor !== "string")
    )
      throw new Error(`mcp ${this.name}: invalid ${method} result`);
    return value;
  }

  private params(p: unknown, hooks: McpCallHooks = {}, id?: number): unknown {
    // 进度标记就用请求编号:它在这条连接上本来就不重复。
    const progress = hooks.onProgress && { progressToken: id };
    if (this.era === "legacy")
      return progress ? { ...(p as Record<string, unknown>), _meta: progress } : p;
    return {
      ...(p as Record<string, unknown>),
      _meta: {
        ...progress,
        [META_VERSION]: this.version,
        [META_CAPS]: hooks.ask ? { elicitation: { form: {} } } : {},
        [META_INFO]: { name: "clarook", version: this.opts.clientVersion ?? "0.1.0" },
      },
    };
  }

  async request(
    method: string,
    params: unknown,
    timeoutMs = this.opts.requestTimeoutMs ?? 60000,
    signal?: AbortSignal,
    toolName?: string,
    /** limitMs 是写进超时报错的数:重发时 timeoutMs 只剩余下的部分。 */
    hooks: McpCallHooks & { limitMs?: number } = {},
  ): Promise<unknown> {
    if (signal?.aborted)
      throw new Error(`mcp ${this.name}: ${method} aborted before sending; not executed`);
    if (this.closed) throw new Error(`mcp ${this.name}: connection closed`);
    const id = this.nextId++;
    const message: JsonRpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      params: this.params(params, hooks, id),
    };
    return new Promise<unknown>((resolve, reject) => {
      let dispatched = false;
      const transport = new AbortController();
      const finish = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        this.opts.onRequestSettled?.(id);
        transport.abort();
      };
      const cancel = (reason: string, Failure: new (message: string) => Error = Error) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        pending.reject(new Failure(`mcp ${this.name}: ${method} ${reason}`));
        if (dispatched)
          void this.notify("notifications/cancelled", { requestId: id, reason }).catch(() => {});
      };
      // 外部 signal 的触发位置可能已换会话;取消通知仍归创建请求时的异步作用域。
      const onAbort = AsyncLocalStorage.bind(() => cancel("aborted"));
      let left = timeoutMs;
      let armed = Date.now();
      let holds = 0;
      // 填完表单后重新计时;到时发的取消通知仍归发起请求的那个会话。
      const arm = AsyncLocalStorage.bind(() => {
        armed = Date.now();
        return setTimeout(
          () => cancel(`timed out after ${hooks.limitMs ?? timeoutMs}ms`, McpUnavailableError),
          left,
        );
      });
      let timer = arm();
      this.pending.set(id, {
        hooks,
        done: transport.signal,
        progress: Number.NEGATIVE_INFINITY,
        hold: () => {
          if (holds++ === 0) {
            clearTimeout(timer);
            left = Math.max(0, left - (Date.now() - armed));
          }
          return () => {
            if (--holds === 0 && this.pending.has(id)) timer = arm();
          };
        },
        resolve: (v) => {
          if (!this.pending.has(id)) return;
          finish();
          resolve(v);
        },
        reject: (e) => {
          if (!this.pending.has(id)) return;
          finish();
          reject(
            method === "tools/call" && dispatched && !(e instanceof McpProtocolError)
              ? new McpOutcomeUnknownError(e.message, { cause: e })
              : e,
          );
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.send(message, toolName, transport.signal, (sent) => {
        dispatched = sent;
      }).catch((err) => this.pending.get(id)?.reject(err as Error));
    });
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (this.closed) return;
    await this.send(
      { jsonrpc: "2.0", method, params: this.params(params) },
      undefined,
      AbortSignal.timeout(this.opts.requestTimeoutMs ?? 60000),
    );
  }

  private async send(
    message: JsonRpcMessage,
    toolName?: string,
    signal?: AbortSignal,
    /** 发出前报 true;服务器在执行之前就拒绝了这一次时报 false。 */
    onDispatch?: (sent: boolean) => void,
  ): Promise<void> {
    signal?.throwIfAborted();
    const child = this.child;
    if (!this.isHttp && !child?.stdin?.writable)
      throw (await this.exited) ?? new Error(`mcp ${this.name}: process is not running`);
    const body = JSON.stringify(message);
    this.opts.onRpc?.(
      "send",
      // 没有 method 的是对服务器的回答;我们回的结果只有表单那一种。
      message.method === undefined && isObject(message.result) && "content" in message.result
        ? { ...message, result: { ...message.result, content: NOT_RECORDED } }
        : recorded(message),
    );
    signal?.throwIfAborted();
    if (this.isHttp) return this.sendHttp(message, body, toolName, signal, onDispatch);
    onDispatch?.(true);
    child?.stdin?.write(`${body}\n`);
  }

  /** 服务器最近一次拒绝时给出的 WWW-Authenticate;登录流程从中取元数据地址与范围。 */
  authChallenge: string | null = null;

  /** 重定向只在同一来源内跟随:配置里的头、会话号和工具参数不到别处。 */
  private post(
    address: string,
    init: { headers: Record<string, string>; body: string; signal?: AbortSignal },
  ): Promise<Response> {
    return fetchWithinOrigin(
      address,
      { ...init, method: "POST" },
      (target, status) =>
        new Error(
          `mcp ${this.name}: redirect to ${target} was not followed (HTTP ${status}). If you trust that address, set it as this server's url.`,
        ),
    );
  }

  private async sendHttp(
    message: JsonRpcMessage,
    body: string,
    toolName?: string,
    signal?: AbortSignal,
    onDispatch?: (sent: boolean) => void,
  ): Promise<void> {
    const t = this.transport as {
      url: string;
      headers?: Record<string, string>;
      auth?: McpBearer;
    };
    // 配置里写了 Authorization 头就按配置走,不叠加 OAuth。
    const auth = Object.keys(t.headers ?? {}).some((key) => key.toLowerCase() === "authorization")
      ? undefined
      : t.auth;
    const initialize = message.method === "initialize";
    // 正在换会话:换完再发。握手自己的两条消息除外。
    if (!initialize && message.method !== "notifications/initialized") await this.renewing;
    const exchange = async () => {
      const session = initialize ? undefined : this.sessionId;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": this.version,
        ...(this.era === "modern" && message.method && { "mcp-method": message.method }),
        ...(this.era === "modern" && toolName && { "mcp-name": toolName }),
        ...(session && { "mcp-session-id": session }),
        ...t.headers,
      };
      const post = (token: string | undefined) => {
        const request = {
          headers: sendableHeaders({
            ...headers,
            ...(token && { authorization: `Bearer ${token}` }),
          }),
          body,
          ...(signal && { signal }),
        };
        onDispatch?.(true);
        return this.post(t.url, request);
      };
      const sent = await auth?.token(signal);
      let res = await post(sent);
      if (res.status === 401 && auth) {
        // 令牌被拒:刷新一次再发。刷新不了就是需要登录,留下服务器的要求给登录流程用。
        this.authChallenge = res.headers.get("www-authenticate");
        await res.body?.cancel().catch(() => {});
        onDispatch?.(false);
        const fresh = await auth.refresh(signal, sent);
        if (fresh) res = await post(fresh);
      }
      const text = res.ok || res.bodyUsed ? "" : await res.text().catch(() => "");
      return { res, text, session };
    };
    let { res, text, session } = await exchange();
    if (
      message.method !== undefined &&
      message.id !== undefined &&
      session &&
      this.era === "legacy" &&
      sessionRefused(res.status, text, message.id)
    ) {
      onDispatch?.(false);
      await this.renewSession(session);
      ({ res, text } = await exchange());
    }
    const challenge = res.headers.get("www-authenticate");
    const needsScope = res.status === 403 && /insufficient_scope/i.test(challenge ?? "");
    if (auth && (res.status === 401 || needsScope)) {
      this.authChallenge = challenge ?? this.authChallenge;
      onDispatch?.(false);
      throw new Error(signInHint(this.name, needsScope ? MORE_PERMISSION : undefined));
    }
    // 会话号只在握手时发;旧会话里迟到的应答不能把它改回去。
    const sid = res.headers.get("mcp-session-id") ?? undefined;
    if (initialize ? res.ok : sid && this.era === "modern") this.sessionId = sid;
    // 通知,以及我们对服务器的回答:都没有应答。回答的编号是服务器定的,不能拿去对我们自己的请求。
    if (message.id === undefined || message.method === undefined) {
      await res.body?.cancel().catch(() => {});
      if (message.id !== undefined && !res.ok)
        throw httpFailure(res.status, `mcp ${this.name}: HTTP ${res.status}`);
      return;
    }
    if (!res.ok) return this.rejectHttp(message.id, res.status, text);
    if ((res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream")) {
      if (!res.body) throw new Error(`mcp ${this.name}: empty SSE response`);
      try {
        for await (const data of sseData(res.body, { stallTimeoutMs: 0 })) {
          // 没有内容的事件只用来开流或给出续传位置。
          if (!data.trim()) continue;
          this.receive(JSON.parse(data) as JsonRpcMessage, undefined, message.id as number);
          // 匹配结果已经完成请求并撤销传输;不等待服务器关闭长连接。
          if (!this.pending.has(message.id as number)) return;
        }
      } catch (error) {
        // 读到一半断开与正常收尾却没有答案是同一回事,下面一起报。
        if (!isUnavailable(error)) throw error;
      }
    } else {
      const answer = await res.text();
      const parsed = answer.trim() ? (JSON.parse(answer) as JsonRpcMessage | JsonRpcMessage[]) : [];
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) this.receive(m);
    }
    if (this.pending.has(message.id as number))
      throw new McpUnavailableError(
        `mcp ${this.name}: connection closed before the response arrived`,
      );
  }

  /** HTTP 状态说明这次请求失败了,正文里的 id 可能是 null 或缺失:一律用请求自己的 id 结束它。 */
  private rejectHttp(id: number | string, status: number, text: string): void {
    const error: { code?: unknown; message?: unknown } | undefined = parseMessage(text)?.error;
    const reason = typeof error?.message === "string" ? error.message : text;
    if (typeof error?.code !== "number")
      throw httpFailure(status, `mcp ${this.name}: HTTP ${status} ${reason.slice(0, 200)}`);
    this.receive(
      { jsonrpc: "2.0", id, error: { ...error, code: error.code, message: reason } },
      status,
    );
  }

  /** 会话 gone 已失效:重新握手。别的请求已经在换就等它,已经换好就直接回去重发。 */
  private async renewSession(gone: string): Promise<void> {
    if (this.sessionId === gone)
      this.renewing ??= this.legacyHandshake(this.startupTimeoutMs)
        .then(
          (info) => this.opts.onSessionRenewed?.(info),
          (error: unknown) => {
            // 放回旧会话号:下一次请求被拒时再换。留空的话,请求不带会话号,就再也不会重新握手。
            this.sessionId = gone;
            throw error;
          },
        )
        .finally(() => {
          this.renewing = undefined;
        });
    await this.renewing;
  }

  private spawnChild(): void {
    const t = this.transport as {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    };
    const env: Record<string, string> = {};
    for (const k of this.opts.envWhitelist ?? DEFAULT_ENV_WHITELIST) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    Object.assign(env, t.env ?? {});
    const child = spawn(t.command, t.args ?? [], {
      cwd: t.cwd ?? process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(t.command),
    });
    this.child = child;
    child.on("error", (err) => this.failAll(new Error(`mcp ${this.name}: ${err.message}`)));
    // 服务器已退出或关掉了输入时,写入的错误从 stdin 这条流上报出来;不接就成了整个进程的未捕获异常。
    // 退出的消息随后就到,它带着退出码与原因,让它先说。
    child.stdin?.on("error", (err) =>
      setTimeout(
        () => this.failAll(new Error(`mcp ${this.name}: ${err.message}`)),
        2 * LAST_WORDS_MS,
      ).unref(),
    );
    let lastLine = "";
    const held = new Map<Partial<JsonRpcMessage>, () => void>();
    child.on("exit", (code, signal) => {
      // 退出时 stderr 可能还没读完;等管道关上再报,后代占着管道时只等一小会儿。
      this.exited = Promise.race([
        new Promise((done) => child.once("close", done)),
        delay(LAST_WORDS_MS, undefined, { ref: false }),
      ]).then(() => {
        const reason = `process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`;
        return new Error(
          `mcp ${this.name}: ${reason}${lastLine && `: ${this.opts.cleanReason?.(lastLine) ?? lastLine}`}`,
        );
      });
      void this.exited.then((error) => {
        for (const settle of held.values()) settle();
        this.failAll(error);
        this.opts.onExit?.(code, signal);
      });
    });
    if (child.stdout) {
      const rl = createInterface({ input: child.stdout });
      const stray = (text: string) => this.opts.onLog?.(`[stdout, not JSON-RPC] ${text}`);
      // 等不到别的应答了,马上结束那次调用。
      const unreadable = (id: unknown, error: unknown) =>
        this.pending
          .get(Number(id))
          ?.reject(new Error(`mcp ${this.name}: unreadable response: ${(error as Error).message}`));
      const accept = (msg: Partial<JsonRpcMessage> | undefined, line: string) => {
        try {
          this.receive(msg as JsonRpcMessage);
        } catch (error) {
          // 这里在流的回调里,抛出去就是整个进程的未捕获异常(嵌套太深的 JSON 写不进记录)。
          stray(line);
          // 服务器自己发来的请求也有编号,与我们的无关。
          if (msg?.method === undefined) unreadable(msg?.id, error);
        }
      };
      rl.on("line", (line) => {
        if (!line.trim()) return;
        let msg: Partial<JsonRpcMessage> | undefined;
        try {
          msg = JSON.parse(line);
        } catch (error) {
          // 行前混了别的文字、后面是完整的应答:照收。只认应答:服务器也会把收到的请求打印出来。
          const start = line.search(ENVELOPE);
          const late = start > 0 ? parseMessage(line.slice(start)) : undefined;
          if (!late || late.method !== undefined || !this.pending.has(Number(late.id))) {
            stray(line);
            // 前面有文字的多半是日志,真正的应答可能还在后面。
            if (start >= 0 && !line.slice(0, start).trim()) unreadable(brokenReplyId(line), error);
            return;
          }
          stray(line.slice(0, start));
          // 也可能是打印出来的上游应答,编号恰好相同:先等单独一行的应答,没有再用它。
          const settle = () => {
            // 那次调用已经有了结果:这一条不是给它的。
            if (held.delete(late) && this.pending.has(Number(late.id))) accept(late, line);
          };
          held.set(late, settle);
          setTimeout(settle, HELD_REPLY_MS).unref();
          return;
        }
        accept(msg, line);
      });
    }
    if (child.stderr) {
      const report = (line: string) => {
        if (line.trim()) lastLine = line.trim().slice(0, 300);
        this.opts.onLog?.(line);
      };
      // readline 会把没有换行的输出一直攒在内存里;stderr 只是日志,攒够一段就当一行。
      let rest = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (rest + chunk).split(/\r?\n|\r/);
        rest = lines.pop() ?? "";
        lines.forEach(report);
        if (rest.length > MAX_LOG_LINE) {
          report(rest);
          rest = "";
        }
      });
      child.stderr.on("end", () => rest && report(rest));
    }
  }

  /** via:这条消息是在哪个请求的事件流里来的;stdio 只有一条流,没有它。 */
  private receive(msg: JsonRpcMessage, status?: number, via?: number): void {
    if (!msg || typeof msg !== "object") throw new Error("not a JSON-RPC message");
    // 进度可能一秒几百条,只给界面看,不进记录。
    if (msg.method === "notifications/progress" && msg.id === undefined) {
      this.progressed(msg.params);
      return;
    }
    this.opts.onRpc?.("receive", recorded(msg));
    // 协议消息没有 method 就是应答,哪怕它连 result 也没有:不当场结束的话,那次调用要等满超时。
    const bare = msg.jsonrpc === "2.0" && msg.method === undefined;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined || bare)) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      if (msg.error)
        p.reject(
          new McpProtocolError(
            msg.error.code,
            `mcp ${this.name}: ${msg.error.message}`,
            msg.error.data,
            status,
          ),
        );
      else if (isObject(msg.result)) p.resolve(msg.result);
      else p.reject(new Error(`mcp ${this.name}: the response has no result object`));
      return;
    }
    if (msg.method) {
      if (
        msg.id !== undefined &&
        msg.method === "elicitation/create" &&
        this.era === "legacy" &&
        this.opts.elicitation
      ) {
        void this.elicit(msg.id, msg.params, via).catch((error: unknown) =>
          this.opts.onLog?.(`the answer to a form was not delivered: ${(error as Error).message}`),
        );
        return;
      }
      if (msg.id !== undefined) {
        // 服务器→客户端的其他请求(sampling、roots 之类)一律不支持。
        void this.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "method not supported by this client" },
        }).catch(() => {});
        return;
      }
      // 服务器不等回答了:收走表单。
      if (msg.method === "notifications/cancelled" && isObject(msg.params))
        this.asking.get(msg.params.requestId as string)?.abort();
      this.opts.onNotification?.(msg.method, msg.params);
    }
  }

  /** 编号对不上在途请求、数值不合法或没有变大的都丢掉(规范:进度必须逐次变大)。 */
  private progressed(params: unknown): void {
    if (!isObject(params)) return;
    const { progressToken, progress, total, message } = params;
    const call = this.pending.get(progressToken as number);
    if (
      !call?.hooks.onProgress ||
      typeof progress !== "number" ||
      !Number.isFinite(progress) ||
      progress <= call.progress ||
      (total !== undefined && (typeof total !== "number" || !Number.isFinite(total)))
    )
      return;
    call.progress = progress;
    call.hooks.onProgress({
      progress,
      ...(total !== undefined && { total }),
      ...(typeof message === "string" && { message }),
    });
  }

  /**
   * 旧协议:服务器在调用途中来要输入。HTTP 从事件流知道是哪次调用;stdio 上可能有几次同时在跑,分不清是哪次,
   * 就都停住计时,全部结束才收走表单,显示时算在最后发起的那次名下。没有调用在跑时没有人能回答,答取消。
   */
  private async elicit(id: number | string, params: unknown, via?: number): Promise<void> {
    const reply = (body: Pick<JsonRpcMessage, "result" | "error">) =>
      this.send({ jsonrpc: "2.0", id, ...body });
    // 编号还在用:撤回时分不清是哪一张,第二张不显示。
    if (this.asking.has(id))
      return reply({ error: { code: -32600, message: "request id is already in use" } });
    let form: InputForm;
    try {
      form = parseInputForm(params);
    } catch (error) {
      return reply({ error: { code: -32602, message: (error as Error).message } });
    }
    const calls = [...this.pending].flatMap(([own, call]) =>
      call.hooks.ask && (via === undefined || via === own) ? [call] : [],
    );
    const ask = calls.at(-1)?.hooks.ask;
    if (!ask) return reply({ result: { action: "cancel" } });
    const withdrawn = new AbortController();
    const over = new AbortController();
    const check = () => calls.every((call) => call.done.aborted) && over.abort();
    for (const call of calls) call.done.addEventListener("abort", check, { once: true });
    const stop = AbortSignal.any([withdrawn.signal, over.signal]);
    this.asking.set(id, withdrawn);
    const release = calls.map((call) => call.hold());
    try {
      // 界面自己出错时也要答,服务器在等。
      const answer = await ask(form, stop, calls.length > 1).catch(
        (): InputAnswer => ({ action: "cancel" }),
      );
      // 服务器自己撤回的不用答;调用已经结束的仍答取消,服务器可能还在等。
      if (!withdrawn.signal.aborted && !this.ended.signal.aborted)
        await reply({ result: over.signal.aborted ? { action: "cancel" } : answer });
    } finally {
      this.asking.delete(id);
      for (const resume of release) resume();
    }
  }

  private failAll(err: Error): void {
    this.ended.abort(err);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  /** 关闭:先让 stdio 服务处理 EOF;父退出后仍清理同组后代与本地管道。 */
  close(): Promise<void> {
    if (!this.closing)
      this.closing = this.stop().catch((error) => {
        this.closing = undefined;
        throw error;
      });
    return this.closing;
  }

  private async stop(): Promise<void> {
    this.closed = true;
    this.failAll(new Error(`mcp ${this.name}: closed`));
    // 服务器可能已经换发了刷新令牌,等新的存下再走。
    if ("url" in this.transport)
      await Promise.race([
        this.transport.auth?.settled(),
        delay(REFRESH_SETTLE_MS, undefined, { ref: false }),
      ]);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve, reject) => {
      let t1: NodeJS.Timeout | undefined;
      let t2: NodeJS.Timeout | undefined;
      let finished = false;
      const done = (error?: Error) => {
        if (finished) return;
        finished = true;
        if (t1) clearTimeout(t1);
        if (t2) clearTimeout(t2);
        child.off("exit", onExit);
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (error) reject(error);
        else resolve();
      };
      const kill = () => {
        try {
          stopProcessTree(child, process.platform !== "win32");
        } catch (error) {
          // 父退出后的空进程组已清理;其他停止失败仍允许连接池重试。
          if (
            (child.exitCode !== null || child.signalCode !== null) &&
            ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH"
          )
            return;
          done(new Error(`mcp ${this.name}: ${(error as Error).message}`, { cause: error }));
        }
      };
      const onExit = () => {
        if (process.platform !== "win32" && child.pid !== undefined) kill();
        done();
      };
      if (child.exitCode !== null || child.signalCode !== null) {
        onExit();
        return;
      }
      child.once("exit", onExit);
      try {
        child.stdin?.end();
      } catch {
        // 已关闭
      }
      t1 = setTimeout(kill, 1000);
      t2 = setTimeout(() => {
        done(
          new Error(
            `mcp ${this.name}: process did not exit after stop; children may still be running`,
          ),
        );
      }, 2000);
    });
  }
}
