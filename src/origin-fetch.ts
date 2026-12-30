const MAX_REDIRECTS = 5;

/** 同一来源,或同一主机从 http 换到 https(都用缺省端口)。照官方 MCP TypeScript SDK 1.32.3 的 isWithinOrigin。 */
const withinOrigin = (from: URL, to: URL) =>
  from.origin === to.origin ||
  (from.hostname === to.hostname &&
    from.protocol === "http:" &&
    to.protocol === "https:" &&
    !from.port &&
    !to.port);

/**
 * 只在同一来源内跟随重定向。fetch 跨来源时只去掉 Authorization,别的密钥头与正文照样送到新地址。
 * 301、302、303 会把 POST 变成没有正文的 GET,也不跟。refused 收到去掉凭据与查询串的目标地址。
 */
export async function fetchWithinOrigin(
  address: string,
  init: RequestInit,
  refused: (target: string, status: number) => Error,
): Promise<Response> {
  let url = new URL(address);
  const reading = (init.method ?? "GET") === "GET";
  for (let hop = 0; ; hop++) {
    const res = await fetch(url.href, { ...init, redirect: "manual" });
    const location = [301, 302, 303, 307, 308].includes(res.status)
      ? res.headers.get("location")
      : null;
    if (!location || !URL.canParse(location, url)) return res;
    await res.body?.cancel().catch(() => {});
    const target = new URL(location, url);
    if ((res.status < 307 && !reading) || hop === MAX_REDIRECTS || !withinOrigin(url, target)) {
      target.username = target.password = target.search = target.hash = "";
      throw refused(target.href, res.status);
    }
    url = target;
  }
}
