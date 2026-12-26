// 在 Hugging Face 上找 GGUF 模型。只读公开接口;下载由 llama.cpp 服务端自己做。
// 令牌位置照 huggingface_hub db026174 的 constants.py,档位的认法照 llama.cpp 26d4e030 的 common/download.cpp。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sendableHeaders } from "../../src/providers/http.js";
import { jsonObject } from "../../src/providers/model-operation-http.js";

/** 环境变量优先,其次登录时写下的令牌文件。只用于请求头,不打印。 */
function hubToken(): string | undefined {
  const { HF_TOKEN, HF_TOKEN_PATH, HF_HOME, XDG_CACHE_HOME } = process.env;
  if (HF_TOKEN?.trim()) return HF_TOKEN.trim();
  const home = HF_HOME || join(XDG_CACHE_HOME || join(homedir(), ".cache"), "huggingface");
  try {
    return readFileSync(HF_TOKEN_PATH || join(home, "token"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function hub(path: string, signal: AbortSignal | undefined): Promise<unknown> {
  const root = (process.env.HF_ENDPOINT || "https://huggingface.co").replace(/\/+$/, "");
  const token = hubToken();
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`${root}/api/models${path}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(token && { headers: sendableHeaders({ authorization: `Bearer ${token}` }) }),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) return body;
  if (response.status === 429) {
    // 等待秒数在 Retry-After 里,或在 RateLimit 头的 t= 里。
    const wait =
      Number(response.headers.get("retry-after")) ||
      Number(response.headers.get("ratelimit")?.match(/\bt=(\d+)/)?.[1]);
    throw new Error(`Hugging Face rate limit reached${wait ? `; retry in ${wait}s` : ""}`);
  }
  const reason = jsonObject(body)?.error;
  throw new Error(
    typeof reason === "string" && reason ? reason : `Hugging Face returned HTTP ${response.status}`,
  );
}

/** 含 GGUF 文件的仓库,下载多的在前。 */
export async function searchHub(
  query: string,
  signal?: AbortSignal,
): Promise<{ id: string; downloads: number }[]> {
  const params = { search: query, filter: "gguf", sort: "downloads", direction: "-1", limit: "20" };
  const found = await hub(`?${new URLSearchParams(params)}`, signal);
  if (!Array.isArray(found)) throw new Error("Hugging Face returned invalid search results");
  return found.flatMap((entry) => {
    const { id, downloads } = jsonObject(entry) ?? {};
    return typeof id === "string" ? [{ id, downloads: Number(downloads) || 0 }] : [];
  });
}

/** 文件名里的量化档位,例如 model-Q4_K_M-00001-of-00002.gguf 是 Q4_K_M;UD- 开头的是另一组文件,单独算一档。随模型附带的投影与草稿文件不算。 */
function quantization(path: string): string | undefined {
  const file = path.split("/").at(-1) ?? "";
  if (/mmproj|^(mtp|dflash|eagle3|dspark)[-.]/i.test(file)) return undefined;
  const name = file.match(/^(.+?)(-\d{5}-of-\d{5})?\.gguf$/i)?.[1];
  const tag = name?.match(/(?:^|[-.])((?:UD-)?\w+)$/i)?.[1]?.toUpperCase();
  return tag && /^(UD-)?(I?Q\d|B?F\d\d$|MXFP\d)/.test(tag) ? tag : undefined;
}

export interface HubDetails {
  id: string;
  /** 要先在网页上申请访问的仓库。 */
  gated: boolean;
  /** Q4_K_M 在最前(llama.cpp 不写档位时也先选它),其余从小到大。有文件没报大小时没有 size。 */
  quantizations: { name: string; size?: number }[];
}

export async function hubDetails(id: string, signal?: AbortSignal): Promise<HubDetails> {
  const path = id.split("/").map(encodeURIComponent).join("/");
  const repository = jsonObject(await hub(`/${path}?blobs=true`, signal));
  if (!repository) throw new Error("Hugging Face returned invalid model details");
  // 分片合成一档;任何一片大小不明,合计就是 NaN。
  const sizes = new Map<string, number>();
  for (const entry of Array.isArray(repository.siblings) ? repository.siblings : []) {
    const { rfilename, size } = jsonObject(entry) ?? {};
    const name = typeof rfilename === "string" ? quantization(rfilename) : undefined;
    if (name) sizes.set(name, (sizes.get(name) ?? 0) + (typeof size === "number" ? size : NaN));
  }
  const rank = ([name, size]: [string, number]) =>
    name === "Q4_K_M" ? -1 : Number.isNaN(size) ? Infinity : size;
  const quantizations = [...sizes]
    .sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : a[0] < b[0] ? -1 : 1))
    .map(([name, size]) => (Number.isNaN(size) ? { name } : { name, size }));
  return {
    id: typeof repository.id === "string" ? repository.id : id,
    gated: Boolean(repository.gated),
    quantizations,
  };
}
