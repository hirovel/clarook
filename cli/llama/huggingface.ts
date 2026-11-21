// Hugging Face 上的 GGUF 模型搜索:只读公开接口,下载由 llama.cpp 服务端自己做。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const QUANT =
  /(?:^|[-_.])((?:UD-)?(?:IQ\d(?:_[A-Z0-9]+)+|Q\d(?:_[A-Z0-9]+)+|BF16|F16|F32|MXFP\d(?:_[A-Z0-9]+)*))$/i;
const SHARD = /-\d{5}-of-\d{5}$/;

export type HubModel = { id: string; downloads: number };
export type HubDetails = {
  id: string;
  /** 需要先在网页上申请访问的仓库。 */
  gated: boolean;
  quantizations: { name: string; size?: number }[];
};

/** 访问令牌的查找顺序与 Hugging Face 自己的工具一致。只用于请求头,不打印。 */
export function hubToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.HF_TOKEN?.trim()) return env.HF_TOKEN.trim();
  const paths = [
    env.HF_TOKEN_PATH,
    env.HF_HOME && join(env.HF_HOME, "token"),
    env.XDG_CACHE_HOME && join(env.XDG_CACHE_HOME, "huggingface", "token"),
    join(homedir(), ".cache", "huggingface", "token"),
  ];
  for (const path of paths) {
    if (!path) continue;
    try {
      const token = readFileSync(path, "utf8").trim();
      if (token) return token;
    } catch {
      // 没有这个文件就看下一个。
    }
  }
  return undefined;
}

export class HubClient {
  private readonly baseUrl: string;

  constructor(
    private readonly token = hubToken(),
    baseUrl = process.env.HF_ENDPOINT || "https://huggingface.co",
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async request(path: string, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const payload = await response.json().catch(() => undefined);
    if (response.ok) return payload;
    if (response.status === 429) {
      const delay =
        Number(response.headers.get("retry-after")) ||
        Number(/(?:^|;)t=(\d+)/.exec(response.headers.get("ratelimit") ?? "")?.[1]);
      throw new Error(`Hugging Face rate limit reached${delay ? `; retry in ${delay}s` : ""}`);
    }
    const error = (payload as { error?: unknown } | undefined)?.error;
    throw new Error(
      typeof error === "string" && error ? error : `Hugging Face returned HTTP ${response.status}`,
    );
  }

  async search(query: string, signal?: AbortSignal): Promise<HubModel[]> {
    const params = new URLSearchParams({
      search: query,
      filter: "gguf",
      sort: "downloads",
      direction: "-1",
      limit: "20",
    });
    const payload = await this.request(`/api/models?${params}`, signal);
    if (!Array.isArray(payload)) throw new Error("Hugging Face returned invalid search results");
    return payload.flatMap((value: { id?: unknown; downloads?: unknown }) =>
      typeof value?.id === "string"
        ? [{ id: value.id, downloads: typeof value.downloads === "number" ? value.downloads : 0 }]
        : [],
    );
  }

  /** 仓库里的量化档位:按文件名归并分片,跳过多模态投影文件;Q4_K_M 排最前,其余按大小。 */
  async details(id: string, signal?: AbortSignal): Promise<HubDetails> {
    const path = id.split("/").map(encodeURIComponent).join("/");
    const model = (await this.request(`/api/models/${path}?blobs=true`, signal)) as
      | { id?: unknown; gated?: unknown; siblings?: unknown }
      | undefined;
    if (!model || typeof model !== "object")
      throw new Error("Hugging Face returned invalid model details");
    const sizes = new Map<string, { total: number; complete: boolean }>();
    for (const file of Array.isArray(model.siblings) ? model.siblings : []) {
      const name = typeof file?.rfilename === "string" ? file.rfilename.split("/").at(-1) : "";
      if (!name?.toLowerCase().endsWith(".gguf") || name.toLowerCase().startsWith("mmproj"))
        continue;
      const quant = QUANT.exec(name.slice(0, -5).replace(SHARD, ""))?.[1]?.toUpperCase();
      if (!quant) continue;
      const current = sizes.get(quant) ?? { total: 0, complete: true };
      if (typeof file.size === "number") current.total += file.size;
      else current.complete = false;
      sizes.set(quant, current);
    }
    const quantizations = [...sizes]
      .map(([name, size]) => ({ name, ...(size.complete && { size: size.total }) }))
      .sort((a, b) =>
        a.name === "Q4_K_M"
          ? -1
          : b.name === "Q4_K_M"
            ? 1
            : (a.size ?? Number.MAX_SAFE_INTEGER) - (b.size ?? Number.MAX_SAFE_INTEGER) ||
              a.name.localeCompare(b.name),
      );
    return {
      id: typeof model.id === "string" ? model.id : id,
      gated: model.gated === "auto" || model.gated === "manual" || model.gated === true,
      quantizations,
    };
  }
}
