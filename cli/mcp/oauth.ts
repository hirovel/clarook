// MCP 的 OAuth 登录:按受保护资源元数据找到授权服务器,注册或使用配置的客户端,
// 授权码加 PKCE 换取令牌,到期或被拒时刷新。令牌只写进 mcp-auth.json,不进日志、事件与报错文字。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { clarookHome, readJsonFile, writeFileAtomic } from "../../src/config.js";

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
  private write(data: Record<string, StoredAuth>): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // 原子替换:写到一半中断不会留下读不了的半份;新文件按 0600 建,不沿用旧文件的权限位。
    writeFileAtomic(this.path, `${JSON.stringify(data, null, 2)}\n`);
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
    this.write({ ...this.read(), [this.key(name, auth.url)]: auth });
  }
  delete(name: string, url: string): boolean {
    const data = this.read();
    if (!(this.key(name, url) in data)) return false;
    delete data[this.key(name, url)];
    this.write(data);
    return true;
  }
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
    if (
      typeof metadata.issuer !== "string" ||
      metadata.issuer.replace(/\/+$/, "") !== expectedIssuer.replace(/\/+$/, "")
    )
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
  if (!response.ok) {
    // 只取标准错误码,不把响应正文原样带进报错。
    const detail = await response
      .json()
      .then((data) => (typeof data?.error === "string" ? `: ${data.error}` : ""))
      .catch(() => "");
    throw new Error(`Token request failed: HTTP ${response.status}${detail}`);
  }
  return json(response, "Token request");
}

export type LoginOptions = {
  store?: McpAuthStore;
  fetchImpl?: typeof fetch;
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
  const fetchImpl = options.fetchImpl ?? fetch;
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
        if (!accept(new URL(text.trim())))
          fail(new Error("The pasted URL has no authorization code."));
      } catch {
        fail(new Error("The pasted text is not a URL."));
      }
    });
    const answer = await answered;
    if (answer.state !== state) throw new Error("Sign-in response does not match this request.");
    // 授权服务器给了 iss 就必须是我们找的那个(RFC 9207),防止把授权码交给别的服务器。
    if (
      answer.iss !== null &&
      answer.iss.replace(/\/+$/, "") !== found.server.issuer.replace(/\/+$/, "")
    )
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
      ),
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
   * 服务器拒绝了令牌:刷新并返回新的;刷新不了返回 undefined。
   * rejected 是被拒的那个令牌:它已经不是当前令牌时(另一个调用刚刷新过),直接返回当前的,不再刷新一次。
   */
  refresh(signal?: AbortSignal, rejected?: string): Promise<string | undefined>;
};

/** 一台服务器的令牌来源。同时到来的刷新合并成一次,因为刷新令牌多半只能用一次。 */
export function mcpBearer(
  name: string,
  serverUrl: string,
  options: { store?: McpAuthStore; fetchImpl?: typeof fetch } = {},
): McpBearer {
  const store = options.store ?? new McpAuthStore();
  let refreshing: Promise<string | undefined> | undefined;
  const refresh = (signal?: AbortSignal, rejected?: string) => {
    const current = store.get(name, serverUrl)?.tokens?.accessToken;
    if (!refreshing && rejected !== undefined && current !== undefined && current !== rejected)
      return Promise.resolve(current);
    refreshing ??= (async () => {
      const auth = store.get(name, serverUrl);
      if (!auth?.tokens?.refreshToken) return undefined;
      try {
        const tokens = tokensFrom(
          await tokenRequest(
            auth,
            {
              grant_type: "refresh_token",
              refresh_token: auth.tokens.refreshToken,
              resource: auth.resource,
            },
            options.fetchImpl ?? fetch,
            signal,
          ),
          auth.tokens,
        );
        store.set(name, { ...auth, tokens });
        return tokens.accessToken;
      } catch (error) {
        if (signal?.aborted) throw error;
        // 刷新令牌已失效:留下客户端登记,清掉令牌,等用户重新登录。
        const { tokens: _tokens, ...rest } = auth;
        store.set(name, rest);
        return undefined;
      }
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
  return {
    async token(signal) {
      const tokens = store.get(name, serverUrl)?.tokens;
      if (!tokens) return undefined;
      // 留一分钟余量,不把马上到期的令牌发出去。
      if (tokens.expiresAt !== undefined && tokens.expiresAt - Date.now() < 60_000)
        return (await refresh(signal)) ?? undefined;
      return tokens.accessToken;
    },
    refresh,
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
