// clarook llama …:不开会话就能连接路由器、查看和管理模型。
import { loadConfig, updateConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { LLAMA_ROUTER, llamaRouters } from "./llama/catalog.js";
import { DEFAULT_LLAMA_URL, formatBytes, LlamaClient, llamaServerUrl } from "./llama/client.js";
import { hubDetails, searchHub } from "./llama/huggingface.js";
import { hubReference, modelLine, othersLoaded, runLlama } from "./llama/manage.js";
import { plainDisplayText } from "./tui-format.js";
import { wrongUsage } from "./usage-error.js";

const USAGE = `Usage:
  clarook llama connect [URL]            add the router as provider "llama.cpp" (default ${DEFAULT_LLAMA_URL})
  clarook llama list                     models and their state, as the router reports them
  clarook llama load MODEL [--unload-others]
  clarook llama unload MODEL
  clarook llama search QUERY             GGUF repositories on Hugging Face, most downloaded first
  clarook llama quants OWNER/REPO        quantizations of a repository
  clarook llama download OWNER/REPO[:QUANT]

The router is a llama.cpp server started without a model. Loaded and sleeping models appear in /model.
Use --provider NAME when more than one provider has "router": "llama.cpp".
The server performs downloads itself; it needs HF_TOKEN in its own environment for gated repositories.
Set LLAMA_API_KEY when the server was started with --api-key.`;

/** 模型名、搜索结果与报错都来自服务端:去掉控制序列再写到终端。 */
const print = (text: string, write = console.log) => write(plainDisplayText(text));

const argv = process.argv.slice(2);
const take = (flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv.splice(index, 2)[1];
};
const has = (flag: string): boolean => {
  const index = argv.indexOf(flag);
  if (index >= 0) argv.splice(index, 1);
  return index >= 0;
};

try {
  const providerName = take("--provider");
  const unloadOthers = has("--unload-others");
  const [command, target, ...extra] = argv;
  const needsTarget = ["load", "unload", "search", "quants", "download"].includes(command ?? "");
  if (
    !command ||
    command === "--help" ||
    extra.length ||
    (needsTarget ? !target : command !== "connect" && (command !== "list" || target))
  ) {
    const help = !command || command === "--help";
    if (help) console.log(USAGE);
    else console.error(wrongUsage("llama", command, USAGE));
    process.exit(help ? 0 : 2);
  }
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  const router = (): LlamaClient => {
    const routers = llamaRouters(loadConfig().config);
    const found = providerName ? routers.filter(({ name }) => name === providerName) : routers;
    if (!found.length)
      throw new Error(
        providerName
          ? `Provider ${providerName} is not a llama.cpp router.`
          : "No llama.cpp router configured; run: clarook llama connect [URL]",
      );
    if (found.length > 1)
      throw new Error(`Several routers configured; add --provider ${found[0]?.name}`);
    return (found[0] as { client: LlamaClient }).client;
  };
  if (command === "connect") {
    const server = llamaServerUrl(target ?? process.env.LLAMA_BASE_URL ?? DEFAULT_LLAMA_URL);
    const name = providerName ?? LLAMA_ROUTER;
    // 先确认对面是路由器,再写配置。
    const models = await new LlamaClient(server, process.env.LLAMA_API_KEY).list({
      signal: abort.signal,
    });
    updateConfig((current) => ({
      ...current,
      providers: {
        ...current.providers,
        [name]: {
          ...current.providers[name],
          protocol: "openai",
          baseUrl: `${server}/v1`,
          router: LLAMA_ROUTER,
          requiresApiKey: false,
          apiKeyEnv: "LLAMA_API_KEY",
          models: [],
        },
      },
    }));
    print(
      `Connected ${name} to ${server} · ${models.length} models. Load one with: clarook llama load MODEL`,
    );
  } else if (command === "list") {
    const models = await router().list({ signal: abort.signal });
    if (!models.length)
      print("The router reports no models. Check its --models-dir and restart it.");
    for (const model of models) print(`${model.id}  ${modelLine(model)}`);
  } else if (command === "unload") {
    await router().unload(target as string, abort.signal);
    print(`${target}: unloaded`);
  } else if (command === "search") {
    const found = await searchHub(target as string, abort.signal);
    if (!found.length) print("No GGUF repositories found.");
    for (const model of found) print(`${model.id}  ${model.downloads} downloads`);
  } else if (command === "quants") {
    const details = await hubDetails(target as string, abort.signal);
    if (details.gated)
      print(
        `Gated repository: request access at https://huggingface.co/${details.id} and give the server HF_TOKEN.`,
      );
    for (const quant of details.quantizations)
      print(
        `${details.id}:${quant.name}${quant.size !== undefined ? `  ${formatBytes(quant.size)}` : ""}`,
      );
  } else {
    const client = router();
    const model = target as string;
    if (command === "download" && !hubReference(model))
      throw new Error("Write the model as OWNER/REPOSITORY or OWNER/REPOSITORY:QUANT.");
    const others =
      command === "load" ? othersLoaded(await client.list({ signal: abort.signal }), model) : [];
    if (others.length && !unloadOthers)
      print(`Kept loaded: ${others.join(", ")} (add --unload-others to unload them first)`);
    let last = "";
    const done = await runLlama(client, command as "load" | "download", model, {
      unloadFirst: unloadOthers ? others : [],
      signal: abort.signal,
      onProgress: (line) => {
        if (line !== last) print(line);
        last = line;
      },
    });
    print(
      done ? `${model}: ${command === "load" ? "loaded" : "downloaded"}` : `${model}: cancelled`,
    );
    if (!done) process.exit(130);
  }
} catch (error) {
  print(errorMessage(error), console.error);
  process.exit(1);
}
