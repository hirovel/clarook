// 连接失败的原因来自服务器的 stderr 或响应正文,会进会话文件、stderr、界面,也会随脚本报错发给模型。
// 在连接失败的那一处清理一次,后面各处用同一份文字。
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { errorMessage } from "../../src/providers/errors.js";
import { crashReason } from "../crash-log.js";
import { plainDisplayText } from "../tui-format.js";
import { McpOutcomeUnknownError } from "./client.js";
import type { ResolvedServer } from "./config.js";
import { isSignInHint, McpAuthStore } from "./oauth.js";

const MAX_REASON = 300;
const CREDENTIAL_NAME = /key|token|secret|passw|auth|credential/i;
/** 字母数字混排、没有分隔符的长串:包名、路径、地址里都有分隔符,密钥多半没有。 */
const opaque = (text: string) =>
  /^[A-Za-z0-9_+=~]{12,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text);

/** 名字不像凭据时,短的小写单词(error、read)与本机上真有的路径不算:遮掉只会弄坏报错。 */
const ordinary = (name: string, value: string) =>
  !CREDENTIAL_NAME.test(name) &&
  (/^[a-z]{1,10}$/.test(value) || (isAbsolute(value) && existsSync(value)));

/** 一个参数里的凭据:--flag=值、名=值、"头: 值" 逐层拆开,地址按地址拆;named 是前面的名字像凭据。 */
function credentialsIn(text: string, named: boolean): string[] {
  if (text.includes("://") && URL.canParse(text)) return urlSecrets(text);
  const [, name, value] = /^-{0,2}([\w.-]+)\s*[=:]\s*(.+)$/s.exec(text) ?? [];
  return [
    ...(named || opaque(text) ? [text, ...text.trim().split(/\s+/).slice(-1)] : []),
    ...(name && value ? credentialsIn(value, named || CREDENTIAL_NAME.test(name)) : []),
  ];
}

function argumentSecrets(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => {
    const before = args[index - 1] ?? "";
    return credentialsIn(
      arg,
      /^-[^=]*$/.test(before) && CREDENTIAL_NAME.test(before) && !arg.startsWith("-"),
    );
  });
}

/** 没有等号时整段当作值。 */
const pair = (part: string): [name: string, value: string] => {
  const at = part.indexOf("=");
  return [part.slice(0, Math.max(0, at)), part.slice(at + 1)];
};

/** 服务器可能照原样回显地址,也可能回显解码后的值,两种写法都要认。 */
function urlSecrets(address: string): string[] {
  // 解析不了的地址会被整段写进报错。
  if (!URL.canParse(address)) return [address];
  const url = new URL(address);
  const raw = [
    url.username,
    url.password,
    ...url.search
      .slice(1)
      .split("&")
      .filter((part) => !ordinary(...pair(part)))
      .map((part) => pair(part)[1]),
    ...url.pathname.split("/").filter(opaque),
  ];
  return [
    ...raw,
    ...[...url.searchParams].flatMap(([name, value]) => (ordinary(name, value) ? [] : [value])),
    ...raw.flatMap((value) => {
      try {
        return [decodeURIComponent(value)];
      } catch {
        return [];
      }
    }),
  ];
}

/** 这台服务器的配置与登录里不能打出来的值。三个字符以内的(1、on)当不成凭据,遮掉只会弄坏原因。 */
function secretsOf({ name, config }: ResolvedServer): string[] {
  const named = (map: Record<string, string> = {}) =>
    Object.entries(map).flatMap(([key, value]) => (ordinary(key, value) ? [] : [value]));
  const headers = named(config.headers);
  const values = [
    ...named(config.env),
    ...argumentSecrets(config.args ?? []),
    ...headers,
    // "Bearer xxx" 里服务器可能只回显后一段。
    ...headers.map((value) => value.trim().split(/\s+/).at(-1)),
    config.oauth?.clientSecret,
  ];
  if (config.url) {
    values.push(...urlSecrets(config.url));
    try {
      const stored = new McpAuthStore().get(name, config.url);
      values.push(stored?.tokens?.accessToken, stored?.tokens?.refreshToken, stored?.client.secret);
    } catch {
      // 凭据文件写坏时连接本身已经报错。
    }
  }
  return (
    values
      // 多行的值(证书)可能只回显其中一行。
      .flatMap((value) => (value === undefined ? [] : [value, ...value.split(/\r?\n/)]))
      .filter((value) => value.trim().length > 3)
      .sort((a, b) => b.length - a.length)
  );
}

/** 去控制字符,再遮配置里的值。开头自己写的 "mcp 名字: " 不参与遮盖,单独交回。 */
function withoutSecrets(server: ResolvedServer, message: string): [prefix: string, text: string] {
  const prefix = `mcp ${server.name}: `;
  const prefixed = message.startsWith(prefix);
  let text = plainDisplayText(prefixed ? message.slice(prefix.length) : message).trim();
  for (const raw of secretsOf(server)) {
    const secret = plainDisplayText(raw);
    text = text.replaceAll(secret, "[redacted]");
    // 客户端只留服务器输出的前几百个字符,值可能正好断在末尾。
    for (let length = secret.length - 1; length > 3; length--)
      if (text.endsWith(secret.slice(0, length))) {
        text = `${text.slice(0, -length)}[redacted]`;
        break;
      }
  }
  return [prefixed ? prefix : "", text];
}

/** 连接失败的原因:遮过配置里的值以后,按形状再遮一遍、只留一行并限长。 */
export function connectionFailure(server: ResolvedServer, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // 登录提示是自己写的固定文字,后面按整句认它。
  if (isSignInHint(server.name, message)) return message;
  const [prefix, text] = withoutSecrets(server, message);
  return prefix + crashReason(text, MAX_REASON);
}

/**
 * 单次调用的报错会发给模型并写进会话:遮掉配置里的值,多行与长度照旧,模型要靠它改参数。
 * 结果未知的类别保留;原错误不挂在 cause 上,只留它的错误码。
 */
export function callFailure(server: ResolvedServer, error: unknown): Error {
  const message = errorMessage(error);
  const text = isSignInHint(server.name, message)
    ? message
    : withoutSecrets(server, message).join("");
  return error instanceof McpOutcomeUnknownError
    ? new McpOutcomeUnknownError(text)
    : new Error(text);
}
