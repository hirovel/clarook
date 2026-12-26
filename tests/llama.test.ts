// llama.cpp 路由器:对着本机假路由器走真实命令。目录按路由器状态登记;加载、卸载、下载、搜索与决策端点各走一遍。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { llamaCatalog } from "../cli/llama/catalog.js";
import { LlamaClient, type LlamaModel } from "../cli/llama/client.js";
import { hubReference, runLlama } from "../cli/llama/manage.js";
import { systemOneClassifier } from "../src/providers/system-one.js";
import { clarookCli } from "./helpers/cli.js";
import { testDirectory } from "./helpers/setup.js";

let server: http.Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

it("路由器:连接后目录跟随加载状态;加载、卸载、下载、搜索经真实命令;决策模型走原生端点", async () => {
  const dir = testDirectory("llama-");
  const config = join(dir, "config.json");
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  const models: LlamaModel[] = [
    { id: "a", status: { value: "unloaded" }, meta: { n_ctx_train: 4096 } },
    { id: "b", status: { value: "loaded" }, meta: { n_ctx: 8192, size: 2048 } },
    {
      id: "d",
      status: { value: "unloaded" },
      architecture: { output_modalities: ["decisions"] },
    },
  ];
  const find = (id: string) => models.find((model) => model.id === id);
  const chatModels: string[] = [];
  const systemOne: unknown[] = [];
  const unloads: string[] = [];
  let reloads = 0;
  let progressSeen = false;
  let validating: (() => void) | undefined;
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      const json = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const body = raw ? (JSON.parse(raw) as { model: string }) : { model: "" };
      if (url.pathname === "/models" && req.method === "GET") {
        // 加载与下载在下一次查询时完成,命令必须靠轮询看到结果。
        if (url.searchParams.has("reload")) reloads += 1;
        for (const model of models)
          if (model.status.value === "downloaded") model.status = { value: "incomplete" };
        const snapshot = structuredClone(models);
        for (const model of models) {
          // 名字带 watched 的加载等测试看到进度才完成。
          if (model.status.value === "loading" && (model.id !== "watched" || progressSeen))
            model.status = model.id.includes("broken")
              ? { value: "unloaded", failed: true, exit_code: 1 }
              : { value: "loaded" };
          // 名字带 slow 的下载一直不完成,留给取消。
          if (model.status.value === "downloading" && !model.id.includes("slow")) {
            model.status = { value: "unloaded" };
            // 与真实路由器一样:下完后按缓存里的文件列名,档位是大写,请求里的写法不保留。
            const [repository, tag = "Q4_K_M"] = model.id.split(":");
            model.id = `${repository}:${tag.toUpperCase()}`;
            if (model.id.includes("sidecar")) model.incomplete_sidecars = ["mmproj"];
          }
        }
        return json({ data: snapshot });
      }
      if (url.pathname === "/props") return json({ models_autoload: false });
      if (url.pathname === "/models/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: not json\n\ndata: ${JSON.stringify({ model: "watched", event: "status_change", data: { status: "loading", progress: { stages: ["weights"], current: "weights", value: 0.5 } } })}\n\n`,
        );
        return;
      }
      if (url.pathname === "/models/load") {
        const model = find(body.model);
        if (!model) return json({ error: { message: "model not found\u001b[2J" } }, 404);
        model.status = { value: "loading" };
        return json({ success: true });
      }
      if (url.pathname === "/models/unload") {
        unloads.push(body.model);
        const model = find(body.model);
        if (!model || ["unloaded", "incomplete"].includes(model.status.value))
          return json({ error: { message: "model is not running" } }, 400);
        // 下载中的停下后先叫 downloaded,重读目录才列为没下完。
        model.status = {
          value: model.status.value === "downloading" ? "downloaded" : "unloaded",
        };
        return json({ success: true });
      }
      if (url.pathname === "/models" && req.method === "POST") {
        const status: LlamaModel["status"] = {
          value: "downloading",
          progress: { f: { done: 512, total: 2048 } },
        };
        const register = () => {
          const known = find(body.model);
          if (known) known.status = status;
          else models.push({ id: body.model, status });
          json({ success: true });
        };
        // 真实路由器先向 Hugging Face 核对文件,之后才登记;客户端断开也照样登记。
        if (!body.model.includes("checked")) return register();
        validating = register;
        return;
      }
      if (url.pathname === "/v1/systemone") {
        systemOne.push(JSON.parse(raw));
        return json({
          answers: {
            safe: { type: "noul", noul: 0.9 },
            kind: {
              type: "choice",
              choice: "x",
              probabilities: { x: 0.8, y: 0.2 },
              confidence: 0.6,
            },
          },
          usage: { input_tokens: 12, output_tokens: 2 },
        });
      }
      if (url.pathname === "/v1/chat/completions") {
        chatModels.push(body.model);
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      }
      if (url.pathname === "/hf/api/models")
        return json([
          { id: "owner/repo", downloads: 42 },
          { id: "other/\u001b]0;title\u0007thing", downloads: 7 },
        ]);
      if (url.pathname === "/hf/api/models/owner/repo")
        return json({
          id: "owner/repo",
          gated: "auto",
          siblings: [
            { rfilename: "repo-Q8_0.gguf", size: 4096 },
            { rfilename: "repo-Q4_K_M-00001-of-00002.gguf", size: 3000 },
            { rfilename: "repo-Q4_K_M-00002-of-00002.gguf", size: 3000 },
            { rfilename: "mmproj-F16.gguf", size: 10 },
            { rfilename: "repo-UD-Q8_0.gguf", size: 2048 },
            { rfilename: "README.md", size: 1 },
            { rfilename: "gguf/repo.IQ2_XS.gguf" },
            { rfilename: "mtp-repo-Q2_K.gguf", size: 5 },
          ],
        });
      json({ error: { message: "not found" } }, 404);
    });
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;
  writeFileSync(
    config,
    JSON.stringify({
      default: "m",
      providers: { p: { protocol: "openai", baseUrl: origin, apiKey: "k", models: ["m"] } },
    }),
  );
  const cli = (...args: string[]) => run(args);
  /** 会话实际看到的该供应商的模型:经 RPC 入口问一次。 */
  const available = async () => {
    const { out } = await run(
      ["rpc"],
      `${JSON.stringify({ id: "1", type: "get_available_models" })}\n`,
    );
    const line = out.split("\n").find((text) => text.includes('"id":"1"')) ?? "{}";
    const { data } = JSON.parse(line) as { data?: { models: { provider: string; id: string }[] } };
    return (data?.models ?? []).filter((m) => m.provider === "llama.cpp").map((m) => m.id);
  };
  const run = clarookCli({
    cwd: work,
    env: {
      CLAROOK_HOME: join(dir, "home"),
      CLAROOK_CONFIG: config,
      CLAROOK_CREDENTIALS: join(dir, "absent"),
      HF_ENDPOINT: `${origin}/hf`,
      HF_TOKEN: "",
      HF_HOME: join(dir, "no-hf"),
    },
  });

  // 没有连接时指出入口;连接接受带 /v1 的地址,写进配置的是推理地址。
  const before = await cli("llama", "list");
  expect(before.code).toBe(1);
  expect(before.out).toContain("clarook llama connect");
  expect(await cli("llama", "connect", `${origin}/v1/`)).toMatchObject({ code: 0 });
  const stored = JSON.parse(readFileSync(config, "utf8")) as {
    providers: Record<string, { baseUrl: string; router?: string }>;
  };
  expect(stored.providers["llama.cpp"]).toMatchObject({
    baseUrl: `${origin}/v1`,
    router: "llama.cpp",
  });
  const listed = (await cli("llama", "list")).out;
  expect(listed).toContain("a  unloaded");
  expect(listed).toContain("b  loaded");

  // 会话目录跟随路由器:已加载的在目录里,未加载的不在。
  expect(await available()).toEqual(["b"]);
  expect((await cli("once", "hi", "--model", "llama.cpp/b", "--json")).code).toBe(0);
  expect(chatModels).toEqual(["b"]);

  // 加载:不替用户卸载别的模型,只提示;加载完成靠轮询确认,之后可用于会话。
  const loaded = await cli("llama", "load", "a");
  expect(loaded.out).toContain("Kept loaded: b");
  expect(loaded.out).toContain("a: loaded");
  expect((await cli("llama", "unload", "b")).out).toContain("b: unloaded");
  expect(await available()).toEqual(["a"]);
  expect(find("b")?.status.value).toBe("unloaded");
  // 出错退出 1 的接线只起这一次子进程;下载写法的校验在下面进程内看。
  // 服务端的文字进终端前去掉控制序列:这里是报错,下面的搜索结果是正常输出。
  const missing = await cli("llama", "load", "missing");
  expect(missing.code).toBe(1);
  expect(missing.out).toContain("model not found");
  expect(missing.out).not.toContain("\u001b");

  // 搜索与量化档位:分片合并,投影文件跳过,Q4_K_M 排最前,受限仓库给出提示。
  const search = (await cli("llama", "search", "repo")).out;
  expect(search).toContain("owner/repo  42 downloads");
  expect(search).toContain("7 downloads");
  expect(search).not.toContain("\u001b");
  const quants = (await cli("llama", "quants", "owner/repo")).out;
  expect(quants).toContain("Gated repository");
  expect(quants.indexOf("owner/repo:Q4_K_M  5.86 KiB")).toBeGreaterThan(-1);
  expect(quants.indexOf("owner/repo:Q4_K_M")).toBeLessThan(quants.indexOf("owner/repo:Q8_0"));
  expect(quants).not.toMatch(/F16|Q2_K/);
  // UD- 是另一组文件,不并进同名的普通档位。
  expect(quants).toContain("owner/repo:Q8_0  4.00 KiB");
  expect(quants).toContain("owner/repo:UD-Q8_0  2.00 KiB");
  // 大小不明的档位照样列出,排在最后。
  expect(quants.trimEnd().endsWith("owner/repo:IQ2_XS")).toBe(true);
  const downloaded = await cli("llama", "download", "owner/repo:Q4_K_M");
  expect(downloaded.out).toContain("25%");
  expect(downloaded.out).toContain("owner/repo:Q4_K_M: downloaded");
  expect(hubReference("not a reference")).toBe(false);
  expect(hubReference("owner/repo")).toBe(true);

  // 下载中取消:结果是取消而不是完成;路由器收到对这个模型的卸载请求;不做完成后才有的目录重读。
  const abort = new AbortController();
  const reloadsBefore = reloads;
  const cancelled = await runLlama(
    new LlamaClient(origin, undefined, 5),
    "download",
    "owner/slow:Q8_0",
    {
      signal: abort.signal,
      onProgress: (line) => {
        if (line.includes("%")) abort.abort();
      },
    },
  );
  expect(cancelled).toBe(false);
  expect(unloads.at(-1)).toBe("owner/slow:Q8_0");
  expect(reloads).toBe(reloadsBefore);
  expect((await cli("llama", "list")).out).toContain("owner/slow:Q8_0  incomplete");
  // 别的客户端停掉这次下载:不能报成下完,也不能一直等;停下的一方同样要能返回。
  const client = new LlamaClient(origin, undefined, 5);
  const paused = client.download("owner/slow:Q8_0");
  const outcome = expect(paused).rejects.toThrow("stopped before it finished");
  await expect.poll(() => find("owner/slow:Q8_0")?.status.value).toBe("downloading");
  await client.unload("owner/slow:Q8_0");
  await outcome;
  // 下完后列出的名字与请求的写法不同,仍是下完;附带文件没下完则不是。
  await client.download("owner/plain");
  await client.download("owner/lower:q8_0");
  await expect(client.download("owner/sidecar:Q8_0")).rejects.toThrow("stopped before it finished");
  // 路由器还在核对文件时取消:这时它不认识这个模型。等它登记之后再停,不能留下一个继续跑的下载。
  const early = new AbortController();
  const stopping: string[] = [];
  const stopped = runLlama(client, "download", "owner/checked-slow:Q8_0", {
    signal: early.signal,
    onProgress: (line) => stopping.push(line),
  });
  await expect.poll(() => validating).toBeDefined();
  early.abort();
  expect(stopping.at(-1)).toContain("Stopping");
  validating?.();
  expect(await stopped).toBe(false);
  expect(find("owner/checked-slow:Q8_0")?.status.value).toBe("downloaded");
  for (const name of ["plain:Q4_K_M", "lower:Q8_0", "sidecar:Q8_0", "checked-slow:Q8_0"])
    models.splice(models.indexOf(find(`owner/${name}`) as LlamaModel), 1);
  // 事件流里有一帧不是 JSON:后面的进度照常显示。
  models.push({ id: "watched", status: { value: "unloaded" } });
  await client.load("watched", ({ ratio }) => {
    if (ratio === 0.5) progressSeen = true;
  });
  models.pop();
  // 密钥中间夹着换行:报错里不能有它的内容。
  const refusal = await new LlamaClient(origin, "fake\nINNER").list().catch(String);
  expect(refusal).toContain("authorization");
  expect(refusal).not.toMatch(/fake|INNER/);
  // 加载时进程退出:报出退出码。
  models.push({ id: "broken", aliases: ["bad"], status: { value: "unloaded" } });
  await expect(client.load("bad-name")).rejects.toThrow("model not found");
  await expect(client.load("broken")).rejects.toThrow("exited with code 1");
  models.pop();

  // 目录规则:决策模型只作分类器;自动加载开着时未加载的聊天模型也可选。
  const current = await new LlamaClient(origin).list();
  const manual = llamaCatalog(current, false);
  expect(manual.models.map(({ name }) => name)).toEqual(["a"]);
  expect(manual.decisionModels).toEqual(["d"]);
  expect(manual.models[0]).toMatchObject({ contextWindow: 4096, classifier: true });
  expect(llamaCatalog(current, true).models.map(({ name }) => name)).toEqual([
    "a",
    "b",
    "owner/repo:Q4_K_M",
  ]);

  // 决策端点:bool 在线路上是 noul,一次请求答完全部问题。
  const result = await systemOneClassifier({ baseUrl: `${origin}/v1`, apiKey: "", model: "d" })({
    state: { text: "hello" },
    questions: {
      safe: { type: "bool", instructions: "Is it safe?" },
      kind: { type: "choice", instructions: "Which?", criteria: { x: "x", y: "y" } },
    },
  })(new AbortController().signal);
  expect(result).toMatchObject({
    status: "success",
    value: { answers: { safe: { type: "bool", probability: 0.9 }, kind: { choice: "x" } } },
    usage: { inputTokens: 12, outputTokens: 2 },
  });
  expect(systemOne).toHaveLength(1);
  expect(systemOne[0]).toMatchObject({ model: "d", questions: { safe: { type: "noul" } } });
}, 120000);
