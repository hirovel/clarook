// /llama 与 clarook llama 共用的操作:列出、加载、卸载、下载。界面只负责选择与显示。
import { formatBytes, type LlamaClient, type LlamaModel, type LlamaProgress } from "./client.js";

export const stateLabel = (model: LlamaModel): string =>
  model.status.failed ? "failed" : model.status.value;

export const modelLine = (model: LlamaModel): string =>
  [
    stateLabel(model),
    model.status.value === "incomplete" ? "download it again to continue" : "",
    // 目录来自服务端,大小不一定是数字。
    typeof model.meta?.size === "number" && model.meta.size ? formatBytes(model.meta.size) : "",
  ]
    .filter(Boolean)
    .join(" · ");

export const progressLine = (progress: LlamaProgress): string =>
  [
    progress.message,
    progress.ratio !== undefined ? `${Math.round(progress.ratio * 100)}%` : "",
    progress.detail ?? "",
  ]
    .filter(Boolean)
    .join(" · ");

/** 除目标外当前占着内存的模型。 */
export const othersLoaded = (models: readonly LlamaModel[], target: string): string[] =>
  models
    .filter(({ id, status }) => id !== target && ["loaded", "loading"].includes(status.value))
    .map(({ id }) => id);

/** owner/repository[:quant]:路由器下载接口接受的写法。 */
export const hubReference = (text: string): boolean =>
  /^[\w.-]+\/[\w.-]+(:[\w.-]+)?$/.test(text.trim());

/**
 * 加载或下载,可取消。取消时请求路由器停掉这项操作;返回 false。
 * 其余模型是否先卸载由调用者决定:这里不替用户腾内存,也从不删除模型文件。
 */
export async function runLlama(
  client: LlamaClient,
  action: "load" | "download",
  model: string,
  options: {
    unloadFirst?: readonly string[];
    onProgress?: (line: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  const report = (progress: LlamaProgress) => options.onProgress?.(progressLine(progress));
  try {
    for (const other of options.unloadFirst ?? []) await client.unload(other, options.signal);
    if (action === "load") await client.load(model, report, options.signal);
    else await client.download(model, report, options.signal);
    return true;
  } catch (error) {
    if (!options.signal?.aborted) throw error;
    await client.cancel(model).catch(() => {});
    return false;
  }
}
