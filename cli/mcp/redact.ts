// 连接失败的原因来自服务器的 stderr 或响应正文,会进会话文件、stderr、界面,也会随脚本报错发给模型。
// 在连接失败的那一处清理一次,后面各处用同一份文字。
import { crashReason } from "../crash-log.js";
import { plainDisplayText } from "../tui-format.js";
import type { ResolvedServer } from "./config.js";
import { isSignInHint, McpAuthStore } from "./oauth.js";

const MAX_REASON = 300;
const CREDENTIAL_FLAG = /^-.*(key|token|secret|passw|auth)/i;
/** 字母数字混排、没有分隔符的长串:包名、路径、地址里都有分隔符,密钥多半没有。 */
const opaque = (text: string) =>
  /^[A-Za-z0-9_+=~]{12,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text);

function argumentSecrets(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => {
    const [, flag = "", value = arg] = /^(-[^=]*)=(.*)$/s.exec(arg) ?? [];
    const before = flag || (args[index - 1] ?? "");
    const named = CREDENTIAL_FLAG.test(before) && (flag !== "" || !arg.startsWith("-"));
    return named || opaque(value) ? [value] : [];
  });
}

/** 服务器可能照原样回显地址,也可能回显解码后的值,两种写法都要认。 */
function urlSecrets(address: string): string[] {
  if (!URL.canParse(address)) return [];
  const url = new URL(address);
  const raw = [
    url.username,
    url.password,
    ...url.search
      .slice(1)
      .split("&")
      .map((part) => part.slice(part.indexOf("=") + 1)),
    ...url.pathname.split("/").filter(opaque),
  ];
  return [
    ...raw,
    ...url.searchParams.values(),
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
  const headers = Object.values(config.headers ?? {});
  const values = [
    ...Object.values(config.env ?? {}),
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

/** 先去控制字符,再遮配置里的值,最后按形状再遮一遍、只留一行并限长。 */
export function connectionFailure(server: ResolvedServer, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // 登录提示是自己写的固定文字,后面按整句认它。
  if (isSignInHint(server.name, message)) return message;
  const prefix = `mcp ${server.name}: `;
  const prefixed = message.startsWith(prefix);
  let text = plainDisplayText(prefixed ? message.slice(prefix.length) : message);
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
  return (prefixed ? prefix : "") + crashReason(text, MAX_REASON);
}
