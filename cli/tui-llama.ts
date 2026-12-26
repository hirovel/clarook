// /llama:llama.cpp 路由器的模型选单。操作本身在 llama/manage.ts,这里只负责选择、确认与显示。
import { errorMessage } from "../src/providers/errors.js";
import { K } from "./keybindings.js";
import { formatBytes, type LlamaClient } from "./llama/client.js";
import { hubDetails, searchHub } from "./llama/huggingface.js";
import { hubReference, modelLine, othersLoaded, runLlama } from "./llama/manage.js";
import { c } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";
import { choose, confirm, inputLine, title, waitFor } from "./tui-menu.js";

/** 跑一次加载或下载。进行中留一个只有"停止"的选单;Esc 或 Enter 先确认再取消。 */
async function llamaRun(
  ctx: TuiContext,
  client: LlamaClient,
  action: "load" | "download",
  model: string,
  unloadFirst: readonly string[],
): Promise<boolean> {
  const verb = action === "load" ? "loading" : "download";
  const abort = new AbortController();
  let finished = false;
  let last = "";
  ctx.showLoader(action === "load" ? "Loading model" : "Downloading model");
  const run = runLlama(client, action, model, {
    unloadFirst,
    signal: abort.signal,
    onProgress: (line) => {
      if (line === last || !ctx.active()) return;
      last = line;
      ctx.showLoader(line);
    },
  }).finally(() => {
    finished = true;
    ctx.hideLoader();
    if (ctx.active()) ctx.dialog.close();
  });
  // 先接住拒绝,下面的选单循环结束后再统一处理结果。
  run.catch(() => {});
  while (!finished && ctx.active()) {
    await choose(
      ctx,
      title(
        "llama.cpp",
        `${action === "load" ? "loading" : "downloading"} ${plainDisplayText(model)}`,
      ),
      [{ label: `Stop ${verb}`, note: "the router keeps files it already has" }],
      `${K.enter} or ${K.esc} stop`,
    );
    if (finished) break;
    if (await confirm(ctx, `Stop ${verb} ${plainDisplayText(model)}?`, `Stop ${verb}`)) {
      abort.abort();
      break;
    }
  }
  try {
    const done = await run;
    ctx.note(
      c.muted(
        done
          ? `· ${plainDisplayText(model)} ${action === "load" ? "loaded · choose it with /model" : "downloaded · load it from /llama"}`
          : `· ${verb} of ${plainDisplayText(model)} cancelled`,
      ),
    );
    return done;
  } catch (error) {
    ctx.note(c.danger(`✗ ${errorMessage(error)}`));
    return false;
  }
}

/** 搜索 Hugging Face,选仓库与量化档位;返回路由器下载接口用的写法。 */
async function llamaPickDownload(ctx: TuiContext, query: string): Promise<string | undefined> {
  if (hubReference(query)) return query.trim();
  const found = await searchHub(query);
  if (!found.length) {
    ctx.note(c.subtle("No GGUF repositories found."));
    return undefined;
  }
  const repo = await choose(
    ctx,
    title("Download model", "GGUF repositories, most downloaded first"),
    found.map((model) => ({ label: model.id, note: `${model.downloads} downloads` })),
  );
  if (!repo) return undefined;
  const details = await hubDetails(repo.row.label);
  if (details.gated)
    ctx.note(
      c.danger(
        `${plainDisplayText(details.id)} is gated: request access at https://huggingface.co/${plainDisplayText(details.id)}; the llama.cpp server needs HF_TOKEN in its own environment.`,
      ),
    );
  if (!details.quantizations.length) return details.id;
  const quant = await choose(
    ctx,
    title("Download model", plainDisplayText(details.id)),
    details.quantizations.map((entry) => ({
      label: entry.name,
      ...(entry.size !== undefined && { note: formatBytes(entry.size) }),
    })),
  );
  return quant ? `${details.id}:${quant.row.label}` : undefined;
}

export async function llamaCommand(ctx: TuiContext, arg: string): Promise<void> {
  const llama = ctx.deps.settings?.llama;
  const routers = llama?.routers() ?? [];
  if (!llama || !routers.length) {
    ctx.note(
      c.subtle(
        "No llama.cpp router configured. Run `clarook llama connect [URL]` in a shell, then /reload.",
      ),
    );
    return;
  }
  if (ctx.work.busy) {
    ctx.note(c.danger("cannot manage models while running; press Esc first"));
    return;
  }
  let router = routers[0] as (typeof routers)[number];
  if (routers.length > 1) {
    const picked = await choose(
      ctx,
      title("llama.cpp", "which router"),
      routers.map(({ name, client }) => ({ label: name, note: client.serverUrl })),
    );
    const found = routers.find(({ name }) => name === picked?.row.label);
    if (!found) return;
    router = found;
  }
  const { client } = router;
  const heading = title("llama.cpp", `${router.name} · ${client.serverUrl}`);
  const DOWNLOAD = "Download model…";
  const [sub, ...rest] = arg.split(/\s+/).filter(Boolean);
  let pendingDownload = sub === "download" || sub === "search" ? rest.join(" ") : undefined;
  if (sub && pendingDownload === undefined) {
    ctx.note(c.danger("Usage: /llama · /llama search QUERY · /llama download OWNER/REPO[:QUANT]"));
    return;
  }
  while (ctx.active()) {
    try {
      if (pendingDownload !== undefined) {
        const query = pendingDownload;
        pendingDownload = undefined;
        const reference = query ? await llamaPickDownload(ctx, query) : undefined;
        if (reference) await llamaRun(ctx, client, "download", reference, []);
        continue;
      }
      // 路由器可能被别的客户端共用:每次都显示它当前报告的状态。
      const answer = await waitFor(ctx, heading, "Waiting for the router", async (signal) => {
        const models = await client.list({ signal });
        return { models, problems: await llama.sync(router.name) };
      });
      if (!answer) return;
      const { models, problems } = answer.value;
      for (const problem of problems) ctx.note(c.danger(problem));
      const picked = await choose(
        ctx,
        title("llama.cpp", `${router.name} · ${client.serverUrl} · pick a model to load or unload`),
        [
          ...models.map((model) => ({
            label: model.id,
            note: modelLine(model),
            current: model.status.value === "loaded",
          })),
          { label: DOWNLOAD, note: "search Hugging Face, or enter owner/repository[:quant]" },
        ],
      );
      if (!picked) return;
      if (picked.row.label === DOWNLOAD) {
        pendingDownload =
          (await inputLine(
            ctx,
            "Download model",
            "Search words, or an exact owner/repository[:quant]",
          )) ?? undefined;
        if (pendingDownload === undefined) continue;
        continue;
      }
      const model = models.find(({ id }) => id === picked.row.label);
      if (!model) continue;
      if (model.status.value === "incomplete") {
        await llamaRun(ctx, client, "download", model.id, []);
        continue;
      }
      if (model.status.value !== "unloaded") {
        const stopped = await waitFor(ctx, heading, "Waiting for the router", (signal) =>
          client.unload(model.id, signal),
        );
        if (!stopped) continue;
        const done =
          model.status.value === "downloading"
            ? "download stopped; pick it again to continue"
            : "unloaded";
        ctx.note(c.muted(`· ${plainDisplayText(model.id)} ${done}`));
        continue;
      }
      const others = othersLoaded(models, model.id);
      let unloadFirst: string[] = [];
      if (others.length) {
        const KEEP = "Keep them loaded";
        const decision = await choose(
          ctx,
          title("Other models are loaded", others.map(plainDisplayText).join(", ")),
          [
            { label: "Unload them first", note: "frees their memory before loading" },
            { label: KEEP, note: "load alongside" },
          ],
        );
        if (!decision) continue;
        if (decision.row.label !== KEEP) unloadFirst = others;
      }
      await llamaRun(ctx, client, "load", model.id, unloadFirst);
    } catch (error) {
      // 断开后不重放被打断的操作:重试只是重新连接并刷新状态。
      ctx.note(c.danger(`✗ ${errorMessage(error)}`));
      const retry = await choose(ctx, title("llama.cpp", "the router did not answer"), [
        { label: "Retry", note: "reconnect and refresh the model state" },
        { label: "Close" },
      ]);
      if (retry?.row.label !== "Retry") return;
    }
  }
  await llama.sync(router.name);
}
