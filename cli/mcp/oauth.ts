// MCP 的 OAuth 登录:按受保护资源元数据找到授权服务器,注册或使用配置的客户端,
// 授权码加 PKCE 换取令牌,到期或被拒时刷新。令牌只写进 mcp-auth.json,不进日志、事件与报错文字。
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { clarookHome, readJsonFile, writeFileAtomic } from "../../src/config.js";
import { lockFile } from "../../src/file-lock.js";
import { errorMessage } from "../../src/providers/errors.js";
import { sendableHeaders } from "../../src/providers/http.js";
import { httpFailure, isUnavailable, McpUnavailableError } from "./errors.js";

export type McpOAuthConfig = {
  /** 已在授权服务器登记的客户端;不写则动态注册。 */
  clientId?: string;
  clientSecret?: string;
  /** 动态注册时报出的名字,缺省 clarook。 */
  clientName?: string;
  /** 回调监听端口,缺省取空闲端口。回调地址是 http://127.0.0.1:<port>/callback。 */
  callbackPort?: number;
  /** 空格分隔;不写则用服务器公布的范围。 */
  scope?: string;
  /** 直接指定授权服务器元数据文档,跳过发现。按配置信任它。 */
  authServerMetadataUrl?: string;
};

type AuthServer = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
};
type Tokens = {
  accessToken: string;
  refreshToken?: string;
  /** 毫秒时间戳;服务器没给有效期时缺省。 */
  expiresAt?: number;
  scope?: string;
};
export type StoredAuth = {
  url: string;
  resource: string;
  server: AuthServer;
  client: { id: string; secret?: string; redirectUri: string; registered?: true };
  tokens?: Tokens;
};

/** 一次调用等令牌端点答复,最多这么久。到时只是调用不等了,请求照样在后台做完。 */
const REFRESH_WAIT_MS = 15_000;
/** 刷新请求自己的上限:服务器换发后没读到答复,旧的刷新令牌多半已经作废,所以给慢的端点留足时间。 */
const REFRESH_LIMIT_MS = 5 * 60_000;
/** 等别处的刷新放开锁,最多这么久。比一次调用等答复的时间长;遇上更慢的端点就报错,登录留着。 */
const REFRESH_LOCK_WAIT_MS = 20_000;
const REFRESH_LOCK_RETRY_MS = 100;
/** 写凭据文件的锁只占几毫秒。 */
const WRITE_LOCK_RETRY_MS = 20;
const WRITE_LOCK_RETRIES = 100;
/** 换来的令牌只有这一份,丢了登录就失效:等到别的进程崩溃留下的写锁(60 秒后算作废)能接管为止。 */
const SETTLE_LOCK_WAIT_MS = 65_000;
const MAX_REDIRECTS = 5;

const isLockBusy = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ELOCKED";

/** 占着就隔一会儿再试,不挡住事件循环;到时还占着返回 undefined。 */
async function waitForLock(
  path: string,
  limitMs: number,
): Promise<ReturnType<typeof lockFile> | undefined> {
  for (let waited = 0; ; waited += REFRESH_LOCK_RETRY_MS)
    try {
      return lockFile(path);
    } catch (error) {
      if (!isLockBusy(error)) throw error;
      if (waited >= limitMs) return undefined;
      await delay(REFRESH_LOCK_RETRY_MS);
    }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const b64url = (data: Buffer) => data.toString("base64url");

/** 授权与令牌流量必须走 HTTPS;本机回环地址除外。 */
function secureUrl(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Error(`${what} is missing.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not a URL: ${value}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    throw new Error(`${what} must use HTTPS: ${value}`);
  return url.href;
}

export const mcpAuthPath = (): string => join(clarookHome(), "mcp-auth.json");

/** 凭据按"服务器名 + 地址"归属:同一地址不同名字(例如每个账户一个)各自登录。 */
export class McpAuthStore {
  constructor(private readonly path = mcpAuthPath()) {}
  private key(name: string, url: string): string {
    return `${name}\n${url}`;
  }
  private read(): Record<string, StoredAuth> {
    if (!existsSync(this.path)) return {};
    try {
      const data = readJsonFile(this.path) as Record<string, StoredAuth> | null;
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      throw new Error(`${this.path} is not valid JSON. Fix or remove it, then sign in again.`);
    }
  }
  /** 读改写放在文件锁里,别的进程同时改另一台服务器时不互相盖掉。返回 false 表示没有改动,不写。 */
  private change(
    apply: (data: Record<string, StoredAuth>) => boolean,
    held?: ReturnType<typeof lockFile>,
  ): void {
    let lock = held;
    for (let tries = 0; !lock; tries++)
      try {
        lock = lockFile(this.path);
      } catch (error) {
        if (!isLockBusy(error) || tries === WRITE_LOCK_RETRIES) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WRITE_LOCK_RETRY_MS);
      }
    try {
      const data = this.read();
      // 原子替换:写到一半中断不会留下读不了的半份;新文件按 0600 建,不沿用旧文件的权限位。
      if (apply(data)) writeFileAtomic(this.path, `${JSON.stringify(data, null, 2)}\n`);
    } finally {
      lock.release();
    }
  }
  get(name: string, url: string): StoredAuth | undefined {
    return this.read()[this.key(name, url)];
  }
  /** 这台服务器令牌的指纹:只用来比较登录状态变没变,不含令牌本身。没有令牌时为空串。 */
  stamp(name: string, url: string): string {
    const tokens = this.get(name, url)?.tokens;
    return tokens ? createHash("sha256").update(JSON.stringify(tokens)).digest("hex") : "";
  }
  set(name: string, auth: StoredAuth): void {
    this.change((data) => {
      data[this.key(name, auth.url)] = auth;
      return true;
    });
  }
  delete(name: string, url: string): boolean {
    if (!this.get(name, url)) return false;
    this.change((data) => delete data[this.key(name, url)]);
    return true;
  }
  /**
   * 写下一次刷新的结果:换来的令牌,或没有令牌(登录失效,客户端登记留着)。
   * 存储里已经不是用掉的那个刷新令牌时不动它:期间有人重新登录或登出了。返回此刻存着的访问令牌。
   */
  async settle(
    name: string,
    url: string,
    used: string,
    tokens?: Tokens,
  ): Promise<string | undefined> {
    const lock = await waitForLock(this.path, SETTLE_LOCK_WAIT_MS);
    if (!lock) throw new McpUnavailableError(`${this.path} is in use by another process`);
    this.change((data) => {
      const auth = data[this.key(name, url)];
      if (auth?.tokens?.refreshToken !== used) return false;
      const { tokens: _used, ...rest } = auth;
      data[this.key(name, url)] = { ...rest, ...(tokens && { tokens }) };
      return true;
    }, lock);
    return this.get(name, url)?.tokens?.accessToken;
  }
  /**
   * 授权服务器不认这个客户端了:去掉动态登记的标记,下一次登录重新注册。令牌留着,只有 invalid_grant 才删登录。
   * 配置里写死的客户端没有这个标记,期间换过的登记也不动。返回有没有去掉。
   */
  forgetClient(name: string, { url, client }: Pick<StoredAuth, "url" | "client">): boolean {
    let forgotten = false;
    this.change((data) => {
      const auth = data[this.key(name, url)];
      if (!auth?.client.registered || auth.client.id !== client.id) return false;
      const { registered: _registered, ...rest } = auth.client;
      data[this.key(name, url)] = { ...auth, client: rest };
      forgotten = true;
      return true;
    });
    return forgotten;
  }
  /** 刷新期间占着的锁,每台服务器一把,放开后不留文件。别处占着就等,到时报错。 */
  async refreshLock(name: string, url: string): Promise<{ release(): void }> {
    const id = createHash("sha256").update(this.key(name, url)).digest("hex").slice(0, 16);
    const lock = await waitForLock(`${this.path}.${id}`, REFRESH_LOCK_WAIT_MS);
    if (!lock) throw new McpUnavailableError("another refresh of it is still running");
    return lock;
  }
}

/**
 * 登录流量用的 fetch:发往服务器自己这个来源的请求带上配置的 headers(前面的网关可能要它们),
 * 发往别处的不带,重定向到别处之后也不带。请求自己写的头优先。
 */
export function serverFetch(
  serverUrl: string,
  headers: Record<string, string> = {},
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  if (!Object.keys(headers).length) return fetchImpl;
  sendableHeaders(headers);
  const { origin } = new URL(serverUrl);
  return async (input, init = {}) => {
    let url = new URL(String(input));
    let request = init;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url.origin !== origin) return fetchImpl(url.href, request);
      const merged = new Headers(headers);
      new Headers(request.headers).forEach((value, name) => {
        merged.set(name, value);
      });
      const response = await fetchImpl(url.href, {
        ...request,
        headers: merged,
        redirect: init.redirect ?? "manual",
      });
      const location = [301, 302, 303, 307, 308].includes(response.status)
        ? response.headers.get("location")
        : null;
      if (init.redirect || !location || !URL.canParse(location, url)) return response;
      await response.body?.cancel().catch(() => {});
      url = new URL(location, url);
      // 与 fetch 自己跟随时相同:301、302、303 之后改用没有正文的 GET。
      if (response.status < 307) {
        const { body: _body, ...rest } = request;
        request = { ...rest, method: "GET" };
      }
    }
    throw new Error("Too many redirects.");
  };
}

async function json(response: Response, what: string): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${what} failed: HTTP ${response.status}`);
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // 落到下面的统一报错。
  }
  throw new Error(`${what} did not return a JSON object.`);
}

/** WWW-Authenticate 里的 resource_metadata 与 scope;没有就是空对象。 */
export function parseChallenge(header: string | null): {
  resourceMetadata?: string;
  scope?: string;
} {
  const read = (name: string) =>
    header?.match(new RegExp(`${name}="([^"]*)"`, "i"))?.[1] ??
    header?.match(new RegExp(`${name}=([^\\s,]+)`, "i"))?.[1];
  const resourceMetadata = read("resource_metadata");
  const scope = read("scope");
  return { ...(resourceMetadata && { resourceMetadata }), ...(scope && { scope }) };
}

/** well-known 文档的位置:路径段插在 well-known 之后(RFC 8414、RFC 9728)。 */
function wellKnown(base: string, name: string): string[] {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  return [
    ...(path ? [`${url.origin}/.well-known/${name}${path}`] : []),
    `${url.origin}/.well-known/${name}`,
  ];
}

async function firstJson(
  urls: readonly string[],
  what: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  for (const url of urls) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: "application/json" },
        ...(signal && { signal }),
      });
      if (response.ok) return await json(response, what);
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return undefined;
}

/**
 * 元数据里的 resource 必须说的是用户配置的这台服务器(RFC 9728 §3.3),否则会替它去要别家资源的令牌再交给它。
 * 允许写得更宽:同源,路径按段是配置地址路径的前缀;末尾斜杠不算差别。
 */
function assertOwnResource(resource: string, serverUrl: string): void {
  const segments = (url: URL) => `${url.pathname.replace(/\/+$/, "")}/`;
  const server = new URL(serverUrl);
  const named = URL.canParse(resource) ? new URL(resource) : undefined;
  if (named?.origin === server.origin && segments(server).startsWith(segments(named))) return;
  throw new Error(
    `Protected resource metadata names ${resource}, which does not match the configured server ${server.origin}${server.pathname}. Sign-in was refused.`,
  );
}

/**
 * 签发者是不是要找的那个。末尾斜杠不算差别;Entra 的多租户元数据把租户那一段写成字面的 {tenantid},
 * 只有这一段路径可以不同。
 */
function sameIssuer(declared: string, expected: string): boolean {
  const [own, wanted] = [declared, expected].map((issuer) => issuer.replace(/\/+$/, "").split("/"));
  if (!own || !wanted || own.length !== wanted.length) return false;
  const different = own.flatMap((part, index) => (part === wanted[index] ? [] : [index]));
  const [at = 0] = different;
  // 前三段是协议与主机。
  return (
    !different.length ||
    (different.length === 1 && at >= 3 && own[at] === "{tenantid}" && Boolean(wanted[at]))
  );
}

/** 从 MCP 服务器地址找到它的授权服务器与可用范围。 */
export async function discover(
  serverUrl: string,
  options: {
    challenge?: ReturnType<typeof parseChallenge>;
    authServerMetadataUrl?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<{ resource: string; server: AuthServer; scope?: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const resourceDocs = options.challenge?.resourceMetadata
    ? [secureUrl(options.challenge.resourceMetadata, "Protected resource metadata URL")]
    : wellKnown(serverUrl, "oauth-protected-resource");
  const protectedResource = await firstJson(
    resourceDocs,
    "Protected resource metadata",
    fetchImpl,
    options.signal,
  );
  const resource =
    typeof protectedResource?.resource === "string" ? protectedResource.resource : serverUrl;
  assertOwnResource(resource, serverUrl);
  const advertised = Array.isArray(protectedResource?.scopes_supported)
    ? protectedResource.scopes_supported.filter((item) => typeof item === "string").join(" ")
    : "";
  let metadata: Record<string, unknown> | undefined;
  let expectedIssuer: string | undefined;
  if (options.authServerMetadataUrl) {
    metadata = await json(
      await fetchImpl(secureUrl(options.authServerMetadataUrl, "authServerMetadataUrl"), {
        headers: { accept: "application/json" },
        ...(options.signal && { signal: options.signal }),
      }),
      "Authorization server metadata",
    );
  } else {
    const servers = protectedResource?.authorization_servers;
    // 没有受保护资源元数据的旧服务器:把 MCP 服务器的源当作授权服务器。
    expectedIssuer =
      Array.isArray(servers) && typeof servers[0] === "string"
        ? servers[0]
        : new URL(serverUrl).origin;
    secureUrl(expectedIssuer, "Authorization server");
    metadata = await firstJson(
      [
        ...wellKnown(expectedIssuer, "oauth-authorization-server"),
        ...wellKnown(expectedIssuer, "openid-configuration"),
      ],
      "Authorization server metadata",
      fetchImpl,
      options.signal,
    );
    if (!metadata)
      throw new Error(
        `No authorization server metadata found for ${expectedIssuer}. Set oauth.authServerMetadataUrl for this server.`,
      );
    // 元数据必须自称是我们要找的那个签发者,否则可能被引到别处(RFC 8414 §3.3)。
    if (typeof metadata.issuer !== "string" || !sameIssuer(metadata.issuer, expectedIssuer))
      throw new Error(
        `Authorization server metadata names issuer ${String(metadata.issuer)}, expected ${expectedIssuer}.`,
      );
  }
  const methods = metadata.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes("S256"))
    throw new Error("The authorization server does not support PKCE with S256.");
  const scope = options.challenge?.scope || advertised;
  return {
    resource,
    server: {
      issuer: String(metadata.issuer ?? expectedIssuer ?? ""),
      authorizationEndpoint: secureUrl(metadata.authorization_endpoint, "authorization_endpoint"),
      tokenEndpoint: secureUrl(metadata.token_endpoint, "token_endpoint"),
      ...(typeof metadata.registration_endpoint === "string" && {
        registrationEndpoint: secureUrl(metadata.registration_endpoint, "registration_endpoint"),
      }),
    },
    ...(scope && { scope }),
  };
}

function tokensFrom(data: Record<string, unknown>, previous?: Tokens): Tokens {
  if (typeof data.access_token !== "string" || !data.access_token)
    throw new Error("The token response has no access_token.");
  if (data.token_type !== undefined && String(data.token_type).toLowerCase() !== "bearer")
    throw new Error(`Unsupported token type ${String(data.token_type)}.`);
  const refreshToken =
    typeof data.refresh_token === "string" ? data.refresh_token : previous?.refreshToken;
  const scope = typeof data.scope === "string" ? data.scope : previous?.scope;
  return {
    accessToken: data.access_token,
    ...(refreshToken && { refreshToken }),
    ...(typeof data.expires_in === "number" &&
      data.expires_in > 0 && { expiresAt: Date.now() + data.expires_in * 1000 }),
    ...(scope && { scope }),
  };
}

/** 令牌端点明确说这个刷新令牌(或授权码)不能再用。 */
class InvalidGrantError extends Error {}
/** 令牌端点不认这个客户端。 */
class InvalidClientError extends Error {}

async function tokenRequest(
  auth: Pick<StoredAuth, "server" | "client">,
  fields: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams({ ...fields, client_id: auth.client.id });
  // 有密钥的客户端用 Basic 认证;公开客户端只带 client_id。
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
    ...(auth.client.secret && {
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(auth.client.id)}:${encodeURIComponent(auth.client.secret)}`).toString("base64")}`,
    }),
  };
  const response = await fetchImpl(auth.server.tokenEndpoint, {
    method: "POST",
    headers,
    body,
    // 正文里有刷新令牌或授权码:不跟着重定向到别处。
    redirect: "error",
    ...(signal && { signal }),
  });
  if (response.ok) return json(response, "Token request");
  // 只取标准错误码,不把响应正文原样带进报错。
  const code = await response.json().then(
    (data) => (typeof data?.error === "string" ? data.error : ""),
    () => "",
  );
  const message = `Token request failed: HTTP ${response.status}${code && `: ${code}`}`;
  const failure = httpFailure(response.status, message);
  if (isUnavailable(failure)) throw failure;
  if (code === "invalid_grant") throw new InvalidGrantError(message);
  throw code === "invalid_client" ? new InvalidClientError(message) : failure;
}

/** 不认动态登记的客户端时把登记作废:回调端口固定时,否则每次登录都会再用它。 */
function dropRefusedClient(
  store: McpAuthStore,
  name: string,
  auth: Pick<StoredAuth, "url" | "client">,
  error: unknown,
): never {
  if (error instanceof InvalidClientError && store.forgetClient(name, auth))
    throw new Error(`${error.message}. The next sign-in registers a new client`);
  throw error;
}

export type LoginOptions = {
  store?: McpAuthStore;
  fetchImpl?: typeof fetch;
  /** 配置里这台服务器的 headers。 */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** 把授权页地址交给用户:打开浏览器,或显示出来让用户自己打开。 */
  open: (url: string) => void | Promise<void>;
  /** 浏览器在另一台机器上时,用户粘贴回来的跳转地址。 */
  pasted?: Promise<string | undefined>;
  challenge?: ReturnType<typeof parseChallenge>;
  timeoutMs?: number;
};

/** 完整登录一次并保存令牌。返回授予的范围。 */
export async function loginMcp(
  name: string,
  serverUrl: string,
  config: McpOAuthConfig,
  options: LoginOptions,
): Promise<{ scope?: string }> {
  const store = options.store ?? new McpAuthStore();
  const fetchImpl = serverFetch(serverUrl, options.headers, options.fetchImpl);
  const found = await discover(serverUrl, {
    ...(options.challenge && { challenge: options.challenge }),
    ...(config.authServerMetadataUrl && { authServerMetadataUrl: config.authServerMetadataUrl }),
    fetchImpl,
    ...(options.signal && { signal: options.signal }),
  });
  const state = b64url(randomBytes(16));
  const verifier = b64url(randomBytes(32));
  let finish!: (value: { code: string; state: string | null; iss: string | null }) => void;
  let fail!: (error: Error) => void;
  const answered = new Promise<{ code: string; state: string | null; iss: string | null }>(
    (resolve, reject) => {
      finish = resolve;
      fail = reject;
    },
  );
  const accept = (url: URL) => {
    const error = url.searchParams.get("error");
    if (error) fail(new Error(`Authorization was refused: ${error}`));
    const code = url.searchParams.get("code");
    if (!code) return false;
    finish({ code, state: url.searchParams.get("state"), iss: url.searchParams.get("iss") });
    return true;
  };
  const listener = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const ok = accept(url);
    res.writeHead(ok ? 200 : 400, { "content-type": "text/plain; charset=utf-8" });
    res.end(ok ? "Signed in. You can close this window." : "Sign-in did not complete.");
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(config.callbackPort ?? 0, "127.0.0.1", resolve);
  });
  const timer = setTimeout(
    () => fail(new Error("Sign-in timed out waiting for the browser.")),
    options.timeoutMs ?? 5 * 60_000,
  );
  const onAbort = () => fail(new Error("Sign-in was cancelled."));
  options.signal?.addEventListener("abort", onAbort);
  try {
    const redirectUri = `http://127.0.0.1:${(listener.address() as { port: number }).port}/callback`;
    const previous = store.get(name, serverUrl);
    // 登记过的客户端在回调地址不变时继续用;否则按配置或重新注册。
    let client: StoredAuth["client"];
    if (config.clientId)
      client = {
        id: config.clientId,
        ...(config.clientSecret && { secret: config.clientSecret }),
        redirectUri,
      };
    else if (
      previous?.client.registered &&
      previous.client.redirectUri === redirectUri &&
      previous.server.issuer === found.server.issuer
    )
      client = previous.client;
    else {
      if (!found.server.registrationEndpoint)
        throw new Error(
          "The authorization server does not support dynamic client registration. Set oauth.clientId for this server.",
        );
      const registered = await json(
        await fetchImpl(found.server.registrationEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            client_name: config.clientName ?? "clarook",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          ...(options.signal && { signal: options.signal }),
        }),
        "Client registration",
      );
      if (typeof registered.client_id !== "string")
        throw new Error("Client registration returned no client_id.");
      client = {
        id: registered.client_id,
        ...(typeof registered.client_secret === "string" && { secret: registered.client_secret }),
        redirectUri,
        registered: true,
      };
    }
    const scope = config.scope ?? found.scope;
    const authorize = new URL(found.server.authorizationEndpoint);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: client.id,
      redirect_uri: redirectUri,
      state,
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
      // 令牌只对这台 MCP 服务器有效(RFC 8707)。
      resource: found.resource,
      ...(scope && { scope }),
    }))
      authorize.searchParams.set(key, value);
    await options.open(authorize.href);
    void options.pasted?.then((text) => {
      if (!text) return;
      try {
        const address = text.trim();
        // 有的浏览器复制地址时不带 http://。
        const bare = /^[^\s/?#]+\/(?!\/)[^\s?#]*\?/.test(address);
        if (!accept(new URL(bare ? `http://${address}` : address)))
          fail(new Error("The pasted URL has no authorization code."));
      } catch {
        fail(new Error("The pasted text is not a URL."));
      }
    });
    const answer = await answered;
    if (answer.state !== state) throw new Error("Sign-in response does not match this request.");
    // 授权服务器给了 iss 就必须是我们找的那个(RFC 9207),防止把授权码交给别的服务器。
    if (answer.iss !== null && !sameIssuer(found.server.issuer, answer.iss))
      throw new Error("Sign-in response came from a different authorization server.");
    const auth = { url: serverUrl, resource: found.resource, server: found.server, client };
    const tokens = tokensFrom(
      await tokenRequest(
        auth,
        {
          grant_type: "authorization_code",
          code: answer.code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource: found.resource,
        },
        fetchImpl,
        options.signal,
      ).catch((error: unknown) => dropRefusedClient(store, name, auth, error)),
    );
    store.set(name, { ...auth, tokens });
    return { ...(tokens.scope && { scope: tokens.scope }) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    answered.catch(() => {});
    listener.closeAllConnections();
    listener.close();
  }
}

export type McpBearer = {
  /** 当前可用的访问令牌;快到期时先刷新。没有登录过返回 undefined。 */
  token(signal?: AbortSignal): Promise<string | undefined>;
  /**
   * 服务器拒绝了 rejected 这个令牌:返回能用的另一个,需要时刷新。要重新登录才行时返回 undefined;
   * 暂时刷新不了就抛错,登录留着。signal 只取消这一次等待,刷新本身照样做完。
   */
  refresh(signal?: AbortSignal, rejected?: string): Promise<string | undefined>;
  /** 正在做的刷新有了结果时兑现,从不拒绝;关闭前等它,换来的令牌才存得下。 */
  settled(): Promise<void>;
};

/** 留一分钟余量,不把马上到期的令牌发出去。 */
const expiring = ({ expiresAt }: Tokens): boolean =>
  expiresAt !== undefined && expiresAt - Date.now() < 60_000;

export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** 一台服务器的令牌来源。刷新令牌多半只能用一次:本进程同时到来的刷新合并成一次,进程之间用锁排队。 */
export function mcpBearer(
  name: string,
  serverUrl: string,
  options: {
    store?: McpAuthStore;
    fetchImpl?: typeof fetch;
    headers?: Record<string, string>;
    /** 程序在收尾:调用方已经不等的刷新到此为止,否则没有显式退出的入口要被它拖住几分钟。 */
    ending?: AbortSignal;
  } = {},
): McpBearer {
  const store = options.store ?? new McpAuthStore();
  /** 正在做的刷新:asked 在请求发出时兑现,调用方从那时起算自己等了多久。 */
  let refreshing: { result: Promise<string | undefined>; asked: Promise<void> } | undefined;
  /** 存储里此刻的情形:已有能用的令牌(或只能重新登录)就给 token,否则给要拿去刷新的那份。 */
  const look = (
    rejected: string | undefined,
  ): { token: string | undefined } | { auth: StoredAuth; tokens: Tokens; used: string } => {
    const auth = store.get(name, serverUrl);
    const tokens = auth?.tokens;
    if (tokens && tokens.accessToken !== rejected && !expiring(tokens))
      return { token: tokens.accessToken };
    return auth && tokens?.refreshToken
      ? { auth, tokens, used: tokens.refreshToken }
      : { token: undefined };
  };
  const noAnswer = (ms: number) =>
    new McpUnavailableError(`the token endpoint did not answer within ${ms / 1000} seconds`);
  const explained = (error: unknown): Error => {
    const reason = `mcp ${name}: could not refresh the sign-in: ${errorMessage(error)}. The stored sign-in is kept.`;
    return isUnavailable(error)
      ? new McpUnavailableError(reason)
      : new Error(`${reason} If this continues, sign in again. ${loginCommands(name)}`);
  };
  /** 刷新请求的期限:缺省等到上限;程序收尾时只保到一次调用肯等的时间。两个计时都不拦住退出。 */
  const refreshLimit = () => {
    const limit = new AbortController();
    let overdue = false;
    const check = () => {
      if (overdue && options.ending?.aborted) limit.abort(noAnswer(REFRESH_WAIT_MS));
    };
    const timers = [
      setTimeout(() => {
        overdue = true;
        check();
      }, REFRESH_WAIT_MS),
      setTimeout(() => limit.abort(noAnswer(REFRESH_LIMIT_MS)), REFRESH_LIMIT_MS),
    ];
    for (const timer of timers) timer.unref();
    options.ending?.addEventListener("abort", check);
    return {
      signal: limit.signal,
      clear() {
        for (const timer of timers) clearTimeout(timer);
        options.ending?.removeEventListener("abort", check);
      },
    };
  };
  const renew = async (
    rejected: string | undefined,
    asked: () => void,
  ): Promise<string | undefined> => {
    const lock = await store.refreshLock(name, serverUrl);
    try {
      // 等锁的时候别的进程可能已经换好了。
      const found = look(rejected);
      if ("token" in found) return found.token;
      const { auth, tokens, used } = found;
      const limit = refreshLimit();
      asked();
      const answer = await tokenRequest(
        auth,
        { grant_type: "refresh_token", refresh_token: used, resource: auth.resource },
        serverFetch(serverUrl, options.headers, options.fetchImpl),
        limit.signal,
      )
        .catch((error: unknown) => {
          if (error instanceof InvalidGrantError) return undefined;
          return dropRefusedClient(store, name, auth, error);
        })
        .finally(limit.clear);
      return await store.settle(name, serverUrl, used, answer && tokensFrom(answer, tokens));
    } finally {
      try {
        lock.release();
      } catch {
        // 进程停顿太久,锁已被别人接管;写入前核对过刷新令牌,这里不用再管。
      }
    }
  };
  /** 一次调用的等待。刷新还没有结果时,从请求发出(或这次调用到来)起等满时限就报错。 */
  const patient = async ({ result, asked }: NonNullable<typeof refreshing>) => {
    let timer: NodeJS.Timeout | undefined;
    const late = asked.then(
      () =>
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(explained(noAnswer(REFRESH_WAIT_MS))), REFRESH_WAIT_MS);
          timer.unref();
        }),
    );
    try {
      return await Promise.race([result, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const refresh = async (signal?: AbortSignal, rejected?: string) => {
    if (!refreshing) {
      const found = look(rejected);
      if ("token" in found) return found.token;
      let sent = () => {};
      const asked = new Promise<void>((resolve) => {
        sent = resolve;
      });
      const result = renew(rejected, sent)
        .catch((error: unknown) => {
          throw explained(error);
        })
        .finally(() => {
          refreshing = undefined;
        });
      // 等它的调用可能都已取消。
      result.catch(() => {});
      refreshing = { result, asked };
    }
    const answer = patient(refreshing);
    answer.catch(() => {});
    return unlessAborted(answer, signal);
  };
  return {
    async token(signal) {
      const tokens = store.get(name, serverUrl)?.tokens;
      return tokens && expiring(tokens) ? refresh(signal, tokens.accessToken) : tokens?.accessToken;
    },
    refresh,
    settled: async () => {
      await refreshing?.result.catch(() => {});
    },
  };
}

export const SIGN_IN_REQUIRED = "sign-in required";
const loginCommands = (name: string): string =>
  `Run /mcp login ${name} in Clarook, or: clarook mcp login ${name}`;
/** 给用户看的登录提示;不含任何令牌内容。 */
export const signInHint = (name: string, reason = SIGN_IN_REQUIRED): string =>
  `mcp ${name}: ${reason}. ${loginCommands(name)}`;
export const MORE_PERMISSION = "additional permission required";
export const isSignInHint = (name: string, message: string): boolean =>
  message === signInHint(name) || message === signInHint(name, MORE_PERMISSION);
/** 这条失败原因是不是在等用户登录(缺登录或缺权限);连接层可能给原文加前缀,所以按登录命令那一段认。 */
export const asksForSignIn = (name: string, error: string): boolean =>
  error.includes(loginCommands(name));
