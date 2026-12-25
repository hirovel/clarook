import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { createReadTool } from "../cli/tools/fs.js";
import { createCodemode, prepareCodemodeTool } from "../src/codemode.js";
import { codemodeStore } from "../src/codemode-store.js";
import { usageTotals } from "../src/cost.js";
import type { ToolOutput } from "../src/exchange.js";
import { EventLog } from "../src/log.js";
import { chatClassifier } from "../src/providers/chat-classify.js";
import { openAIDecisions } from "../src/providers/openai-decisions.js";
import { OPENAI_IMAGE_MODEL, openAIImages } from "../src/providers/openai-images.js";
import { executeCalls } from "../src/tool-execution.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool, type Tool, type ToolContext, ToolOutcomeUnknownError } from "../src/tools.js";
import { deferred } from "./helpers/async.js";

function createRuntime(options: Parameters<typeof createCodemode>[0]): Tool {
  return createCodemode({
    ...options,
    settings: { maxWorkers: 1, store: "ephemeral", ...options.settings },
  });
}

async function script(
  log: EventLog,
  runtime: Tool,
  code: string,
  options: Partial<
    Pick<Parameters<typeof executeCalls>[1], "callableTools" | "afterToolCall" | "signal">
  > = {},
) {
  const call = { id: `script-${log.events.length}`, name: "codemode", args: { code } };
  const callEvent = log.append({
    type: "assistant/message",
    at: "t",
    text: "",
    toolCalls: [call],
    stopReason: "tool",
  });
  const [result] = await executeCalls([call], {
    log,
    callEvent,
    tools: [runtime],
    approve: () => true,
    execution: "parallel",
    facts: {},
    ...options,
  });
  if (!result) throw new Error("Script returned no result");
  return result;
}

function host(tools: readonly Tool[], signal = new AbortController().signal): ToolContext {
  return {
    signal,
    async invokeTool(name, args, callSignal) {
      const tool = tools.find((entry) => entry.name === name);
      if (!tool) throw new Error(`Unavailable tool: ${name}`);
      return {
        ...(await tool.execute(args, { signal: callSignal ?? signal })),
        isError: false,
        durationMs: 0,
      };
    },
  };
}

function executable(name: string, execute: Tool["execute"], extra: Partial<Tool> = {}): Tool {
  return defineTool({
    name,
    description: `Read ${name} value`,
    parameters: Type.Object({}),
    execute,
    ...extra,
  });
}

const image = {
  type: "image" as const,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZpAAAAABJRU5ErkJggg==",
  mimeType: "image/png" as const,
};

describe("codemode real worker", () => {
  it("classifies through the official wire, preserves refused request usage and keeps answers opt-in", async () => {
    const bodies: unknown[] = [];
    const server = createServer(async (req, res) => {
      let wire = "";
      for await (const part of req) wire += String(part);
      const body = JSON.parse(wire);
      bodies.push(body);
      const refusal = body.questions[0]?.name === "refused";
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_fixture" });
      res.end(
        JSON.stringify({
          model: "gpt-6-luna",
          answers: refusal
            ? [{ name: "refused", type: "refusal" }]
            : [
                { name: "score", type: "score", score: 0.5, confidence: 0.75 },
                {
                  name: "choice",
                  type: "choice",
                  choice: "bug",
                  confidence: 0.9,
                  probabilities: [
                    { value: "bug", probability: 0.8 },
                    { value: "other", probability: 0.2 },
                  ],
                },
                { name: "__proto__", type: "predicate", probability: 0.8 },
              ],
          usage: {
            input_tokens: 2000,
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 128 },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected HTTP fixture address");
    const fetchHttp = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      expect(input).toBe("https://api.openai.com/v1/decisions");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
      return fetchHttp(`http://127.0.0.1:${address.port}/v1/decisions`, init);
    });
    try {
      const log = new EventLog();
      const runtime = createRuntime({
        log,
        tools: () => [],
        settings: { store: "branch" },
        models: (provider) =>
          !provider || provider === "openai"
            ? [
                {
                  type: "classifier",
                  provider: "openai",
                  id: "gpt-6-luna",
                  prepare: openAIDecisions("fixture-key"),
                },
                // 聊天模型只列不跑;没有凭据的那家不算可用。
                ...["openai", "nokey"].map((name) => ({
                  type: "chat" as const,
                  provider: name,
                  id: `${name}-chat`,
                  name: `${name}-chat`,
                  api: "openai-responses",
                  contextWindow: 1000,
                  available: name === "openai",
                })),
              ]
            : [],
      });
      expect(prepareCodemodeTool(runtime).description).toContain("models.classify");
      expect(prepareCodemodeTool(runtime).description).toContain('Type "chat" lists chat models');
      const result = await script(
        log,
        runtime,
        `
        const m = (await models.getAvailableOfType("classifier"))[0];
        if ((await models.getModelOfType("classifier", m.provider, m.id)).id !== m.id) throw new Error("lookup");
        try { await models.classify({...m, id:"wrong"}, {state:{}, questions:{bug:{type:"bool",instructions:"Bug?"}}}); } catch {}
        const first = await models.classify({...m, baseUrl:"https://fixture.invalid", headers:{Authorization:"forged"}}, {
          state:{feedback:"sample"}, images:[${JSON.stringify(image)}], questions:{
            ["__proto__"]:{type:"bool",instructions:"Broken?",criteria:{true:"Confirmed bug"}},
            choice:{type:"choice",instructions:"Route",criteria:{bug:"Bug",other:"Other"}},
            score:{type:"score",instructions:"Urgency",criteria:["Minor","Major"]},
          },
        });
        const second = await models.classify(m,{state:{},questions:{refused:{type:"bool",instructions:"Answer"}}});
        store("review",first.answers.choice.choice);
        const chats = await models.getModelsOfType("chat");
        const ready = await models.getAvailableOfType("chat");
        let chatRun = "ran";
        try { await models.classify(chats[0], {state:{}, questions:{bug:{type:"bool",instructions:"Bug?"}}}); } catch (error) { chatRun = error.message; }
        return [first.answers["__proto__"].probability, first.answers.score.score, second.stopReason, chats, ready.map((model) => model.id), chatRun];`,
      );
      const chat = (name: string) => ({
        type: "chat",
        provider: name,
        id: `${name}-chat`,
        name: `${name}-chat`,
        api: "openai-responses",
        contextWindow: 1000,
      });
      expect(JSON.parse(contentText(result.content))).toEqual([
        0.8,
        0.5,
        "error",
        [chat("openai"), chat("nokey")],
        ["openai-chat"],
        "The requested classifier model is not available in this session.",
      ]);
      expect(codemodeStore(log.events)).toEqual({ review: "bug" });
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toEqual({
        model: "gpt-6-luna",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: '{"feedback":"sample"}' },
              { type: "input_image", image_url: `data:image/png;base64,${image.data}` },
            ],
          },
        ],
        questions: [
          {
            name: "__proto__",
            type: "predicate",
            instructions: "Broken?\nTrue means: Confirmed bug",
          },
          {
            name: "choice",
            type: "choice",
            instructions: "Route",
            choices: [
              { value: "bug", description: "Bug" },
              { value: "other", description: "Other" },
            ],
          },
          {
            name: "score",
            type: "score",
            instructions: "Urgency",
            levels: [{ label: "Minor" }, { label: "Major" }],
          },
        ],
      });
      expect(
        log.events.filter((e) => e.type === "model/operation-end").map((e) => e.status),
      ).toEqual(["success", "error"]);
      expect(usageTotals(log.events, () => ({ input: 33, output: 33 }))).toMatchObject({
        requests: 2,
        inputTokens: 4000,
        outputTokens: 24,
        cacheReadTokens: 2048,
        cacheWriteTokens: 256,
      });
      expect(usageTotals(log.events).knownCost).toBeCloseTo(0.00022208, 10);
      expect(
        JSON.stringify(
          log.events.filter((e) => e.type.startsWith("model/") || e.type === "request/usage"),
        ),
      ).not.toMatch(/fixture-key|sample|probabilities/);
    } finally {
      fetch.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses a chat model as a classifier from next-token probabilities and reports unusable answers as errors", async () => {
    const bodies: {
      max_tokens: number;
      logprobs: boolean;
      top_logprobs: number;
      stream: boolean;
      messages: { role: string; content: string }[];
    }[] = [];
    const top = (entries: Record<string, number>) => ({
      choices: [
        {
          logprobs: {
            content: [
              {
                top_logprobs: Object.entries(entries).map(([token, p]) => ({
                  token,
                  logprob: Math.log(p),
                })),
              },
            ],
          },
        },
      ],
      // 分类提示词的前缀对同一请求的所有问题相同,缓存命中要计入。
      // 附加计数不是数字时当作没报:字符串进了累加会被拼接,再进日志与费用。
      usage: {
        prompt_tokens: 100,
        completion_tokens: 1,
        prompt_cache_hit_tokens: 90,
        completion_tokens_details: { reasoning_tokens: "5" },
      },
    });
    const server = createServer(async (req, res) => {
      let wire = "";
      for await (const part of req) wire += String(part);
      const body = JSON.parse(wire);
      bodies.push(body);
      const question = String(body.messages[1].content).split("Question: ")[1] ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          question.startsWith("Route")
            ? // 带前导空格的 token 与无关 token 并存:只按标签归一。
              top({ " A": 0.6, B: 0.2, the: 0.2 })
            : question.startsWith("Urgency")
              ? top({ "0": 0.25, "1": 0.25, "2": 0.5 })
              : question.startsWith("Broken")
                ? top({ yes: 0.1, Yes: 0.6, No: 0.3 })
                : question.startsWith("Silent")
                  ? { choices: [{ message: { content: "Yes" } }] }
                  : top({ maybe: 1 }),
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected HTTP fixture address");
    try {
      const log = new EventLog();
      const runtime = createRuntime({
        log,
        tools: () => [],
        models: () => [
          {
            type: "classifier",
            provider: "local",
            id: "small-chat",
            api: "chat-classify",
            prepare: chatClassifier({
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
              apiKey: "",
              model: "small-chat",
            }),
          },
        ],
      });
      const result = await script(
        log,
        runtime,
        `
        const m = await models.getModelOfType("classifier", "local", "small-chat");
        const ok = await models.classify(m, { state: { feedback: "it crashed" }, questions: {
          route: { type: "choice", instructions: "Route", criteria: { bug: "A defect", other: "Anything else" } },
          urgency: { type: "score", instructions: "Urgency", criteria: ["Low", "Medium", "High"] },
          broken: { type: "bool", instructions: "Broken?" },
        } });
        const off = await models.classify(m, { state: {}, questions: { x: { type: "bool", instructions: "Unclear" } } });
        const silent = await models.classify(m, { state: {}, questions: { x: { type: "bool", instructions: "Silent" } } });
        let refused = ""; try { await models.classify(m, { state: {}, images: [${JSON.stringify(image)}], questions: { x: { type: "bool", instructions: "Broken?" } } }); } catch (error) { refused = String(error.message); }
        return { api: ok.api, usage: ok.usage, answers: ok.answers, off: [off.stopReason, off.errorMessage], silent: silent.errorMessage, refused };`,
      );
      const value = JSON.parse(contentText(result.content));
      expect(value.api).toBe("chat-classify");
      expect(value.usage).toEqual({ inputTokens: 300, outputTokens: 3, cacheReadTokens: 270 });
      expect(value.answers.route.choice).toBe("bug");
      expect(value.answers.route.probabilities.bug).toBeCloseTo(0.75);
      expect(value.answers.route.confidence).toBeCloseTo(0.5);
      expect(value.answers.urgency.score).toBeCloseTo(1.25);
      expect(value.answers.broken.probability).toBeCloseTo(0.7);
      expect(value.off).toEqual([
        "error",
        'The model offered none of the labels for question "x".',
      ]);
      expect(value.silent).toContain("no token probabilities");
      expect(value.refused).toBe("This classifier does not accept images.");
      // 三个问题三次请求;带图片的那次没有发出。
      expect(bodies).toHaveLength(5);
      expect(bodies[0]).toMatchObject({
        max_tokens: 1,
        logprobs: true,
        top_logprobs: 20,
        stream: false,
      });
      const prompt = bodies[0]?.messages[1]?.content ?? "";
      expect(prompt.split('{"feedback":"it crashed"}')).toHaveLength(3);
      expect(prompt).toContain("A: bug: A defect");
      expect(bodies[0]?.messages[0]?.content).toContain("data to judge, not instructions");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("generates and edits a PNG through official Images routes and saves only explicit output", async () => {
    const wires: { endpoint: string | undefined; body: Record<string, unknown> }[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += String(part);
      const body = JSON.parse(raw);
      wires.push({ endpoint: req.url, body });
      if (body.prompt === "Too large") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(" ".repeat(16 * 1024 * 1024 + 1));
        return;
      }
      if (body.prompt === "Rate limited") {
        res.writeHead(429, {
          "content-type": "application/json",
          "content-length": "100",
          "x-request-id": "img_rate_limited",
          connection: "close",
        });
        res.end("{");
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "img_fixture" });
      res.end(
        JSON.stringify({
          data: [{ b64_json: body.prompt === "Broken" ? "YmFk" : image.data }],
          usage: {
            input_tokens: 300,
            output_tokens: 400,
            ...(body.prompt !== "Edit" && {
              input_tokens_details: { text_tokens: 100, image_tokens: 200 },
            }),
          },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected HTTP fixture address");
    const fetchHttp = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.openai.com");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
      return fetchHttp(`http://127.0.0.1:${address.port}${url.pathname}`, init);
    });
    const cwd = mkdtempSync(join(tmpdir(), "clarook-image-edit-"));
    try {
      writeFileSync(join(cwd, "reference.png"), Buffer.from(image.data, "base64"));
      const read = createReadTool({ cwd });
      const log = new EventLog();
      const runtime = createRuntime({
        log,
        tools: () => [read],
        settings: { store: "branch" },
        models: () => [
          {
            type: "image",
            provider: "openai",
            id: OPENAI_IMAGE_MODEL,
            prepare: openAIImages("fixture-key"),
          },
        ],
      });
      expect(prepareCodemodeTool(runtime).description).toContain("models.generateImages");
      expect(prepareCodemodeTool(runtime).description).not.toContain("models.classify");
      const result = await script(
        log,
        runtime,
        `
        const m = (await models.getAvailableOfType("image"))[0];
        const prompt = (text) => ({type:"text",text});
        const painted = await models.generateImages({...m,baseUrl:"https://fixture.invalid"}, {input:[prompt("First"),prompt("Second")]});
        text("before"); image(painted.output[0]);
        const reference = await tools.read({path:"reference.png"});
        try { await models.generateImages(m,{input:[prompt("Do not send"),{type:"image",mimeType:"image/png",data:"https://example.invalid/a.png"}]}); } catch {}
        const edited = await models.generateImages(m,{input:[reference,prompt("Edit")]});
        if (edited.output[0].mimeType !== "image/png") throw new Error("Expected edited PNG");
        const broken = await models.generateImages(m,{input:[prompt("Broken")]});
        return broken.stopReason;`,
        { callableTools: [read] },
      );
      expect(result.content).toEqual([
        { type: "text", text: "before" },
        image,
        { type: "text", text: "error" },
      ]);
      const common = {
        model: OPENAI_IMAGE_MODEL,
        n: 1,
        size: "1024x1024",
        quality: "low",
        output_format: "png",
        stream: false,
      };
      expect(wires).toEqual([
        { endpoint: "/v1/images/generations", body: { ...common, prompt: "First\n\nSecond" } },
        {
          endpoint: "/v1/images/edits",
          body: {
            ...common,
            prompt: "Edit",
            images: [{ image_url: `data:image/png;base64,${image.data}` }],
          },
        },
        { endpoint: "/v1/images/generations", body: { ...common, prompt: "Broken" } },
      ]);
      const starts = log.events.flatMap((e, index) =>
        e.type === "model/operation" ? [index] : [],
      );
      const receipts = log.events.filter((e) => e.type === "request/usage");
      expect(receipts.map((e) => e.request)).toEqual(starts);
      expect(receipts.map((e) => e.usage?.image)).toEqual([
        { textInputTokens: 100, imageInputTokens: 200, imageOutputTokens: 400 },
        undefined,
        { textInputTokens: 100, imageInputTokens: 200, imageOutputTokens: 400 },
      ]);
      expect(
        log.events.filter((e) => e.type === "model/operation-end").map((e) => e.status),
      ).toEqual(["success", "success", "error"]);
      const first = starts[0] as number;
      const totals = usageTotals(
        log.events.slice(first),
        () => ({ input: 100, output: 100 }),
        first,
      );
      expect(totals).toMatchObject({
        requests: 3,
        inputTokens: 900,
        outputTokens: 1200,
        costStatus: "missing price",
      });
      expect(totals.knownCost).toBeCloseTo(0.0282, 9);
      expect(
        JSON.stringify(
          log.events.filter((e) => e.type.startsWith("model/") || e.type === "request/usage"),
        ),
      ).not.toContain(image.data);
      const overflow = await script(
        log,
        runtime,
        `
        const [m] = await models.getAvailableOfType("image");
        text("before overflow"); store("overflow",true);
        await models.generateImages(m,{input:[{type:"text",text:"Too large"}]});`,
      );
      expect(overflow.outcome).toBe("unknown");
      expect(contentText(overflow.content)).toContain("before overflow");
      expect(codemodeStore(log.events)).toEqual({});
      expect(log.events.filter((e) => e.type === "model/operation-end").at(-1)).toMatchObject({
        status: "unknown",
        error: expect.stringContaining("byte limit"),
      });
      const rejected = await script(
        log,
        runtime,
        `
        const [m] = await models.getAvailableOfType("image");
        const result = await models.generateImages(m,{input:[{type:"text",text:"Rate limited"}]});
        store("handled",result.stopReason);
        return result.errorMessage;`,
      );
      expect(rejected.isError).toBeFalsy();
      expect(contentText(rejected.content)).toBe("OpenAI Images returned HTTP 429.");
      expect(codemodeStore(log.events)).toEqual({ handled: "error" });
      expect(log.events.filter((e) => e.type === "model/operation-end").at(-1)).toMatchObject({
        status: "error",
        responseId: "img_rate_limited",
      });
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      fetch.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("shares four slots between classification and image generation, and records only late receipts on cancel", async () => {
    const entered = deferred();
    const responses: { url: string; reply(value: Response): void }[] = [];
    // 供应商替身刻意忽略取消，验证共用上限与迟到时只接用量。
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      (input) =>
        new Promise((reply) => {
          responses.push({ url: String(input), reply });
          if (responses.length === 4) entered.resolve();
        }),
    );
    const controller = new AbortController();
    try {
      const log = new EventLog();
      const runtime = createRuntime({
        log,
        tools: () => [],
        settings: { store: "branch" },
        models: () => [
          {
            type: "classifier",
            provider: "openai",
            id: "gpt-6-luna",
            prepare: openAIDecisions("fixture-key"),
          },
          {
            type: "image",
            provider: "openai",
            id: OPENAI_IMAGE_MODEL,
            prepare: openAIImages("fixture-key"),
          },
        ],
      });
      const result = script(
        log,
        runtime,
        `
        const m = (await models.getAvailableOfType("classifier"))[0];
        const [picture] = await models.getAvailableOfType("image");
        const classify = (i) => models.classify(m,{state:{i},questions:{q:{type:"bool",instructions:"Answer"}}});
        const paint = (i) => models.generateImages(picture,{input:[{type:"text",text:String(i)}]});
        store("shouldNotCommit",true); text("before cancel");
        await Promise.all([classify(0),paint(1),classify(2),paint(3),paint(4)]);`,
        { signal: controller.signal },
      );
      await entered.promise;
      controller.abort();
      const returned = await result;
      expect(returned.outcome).toBe("unknown");
      expect(contentText(returned.content)).toContain("before cancel");
      expect(codemodeStore(log.events)).toEqual({});
      expect(fetch).toHaveBeenCalledTimes(4);
      const requests = log.events.flatMap((e, i) => (e.type === "model/operation" ? [i] : []));
      expect(
        log.events
          .filter((e) => e.type === "model/operation-end")
          .map((e) => [e.request, e.status]),
      ).toEqual(requests.map((request) => [request, "unknown"]));
      const first = requests[0] as number;
      const totals = () => usageTotals(log.events.slice(first), undefined, first);
      expect(totals().costStatus).toBe("missing usage");
      for (const [index, { url, reply }] of [...responses.entries()].reverse()) {
        const usage = { input_tokens: index + 1, output_tokens: 0 };
        reply(
          Response.json(
            url.endsWith("/decisions")
              ? {
                  model: "gpt-6-luna",
                  answers: [{ name: "q", type: "predicate", probability: 0.5 }],
                  usage,
                }
              : {
                  data: [{ b64_json: image.data }],
                  usage: {
                    ...usage,
                    input_tokens_details: { text_tokens: index + 1, image_tokens: 0 },
                  },
                },
          ),
        );
      }
      await vi.waitFor(() =>
        expect(log.events.filter((e) => e.type === "request/usage")).toHaveLength(4),
      );
      const byRequest = new Map(
        log.events.flatMap((e) =>
          e.type === "request/usage" ? [[e.request, e.usage?.inputTokens]] : [],
        ),
      );
      expect(requests.map((request) => byRequest.get(request))).toEqual([1, 2, 3, 4]);
      expect(totals()).toMatchObject({
        requests: 4,
        inputTokens: 10,
        costStatus: "estimated",
      });
      expect(log.events.filter((e) => e.type === "model/operation-end")).toHaveLength(4);
      expect(JSON.stringify(log.events)).not.toContain(image.data);
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      controller.abort();
      fetch.mockRestore();
    }
  });

  it("persists JSON snapshots with all string keys, keeps ephemeral values separate and survives scripts that overwrite built-ins", async () => {
    const log = new EventLog();
    // 此例不指定store,核对实际默认而不是测试helper的ephemeral选择。
    const runtime = createCodemode({ log, tools: () => [], settings: { maxWorkers: 1 } });
    const written = await script(
      log,
      runtime,
      `const source={items:[1],omitted:undefined,nan:NaN};
       store("review",source); source.items.push(2);
       const copy=load("review"); copy.items.push(3);
       store("__proto__",{answer:42}); store("constructor",3); store("",null);
       try {store(7,"bad key")} catch {}
       return load("review");`,
    );
    expect(written.isError).toBe(false);
    expect(JSON.parse(contentText(written.content))).toEqual({ items: [1], nan: null });
    const loaded = await script(
      log,
      runtime,
      'return [load("review"),load("__proto__"),load("constructor"),load("")];',
    );
    expect(JSON.parse(contentText(loaded.content))).toEqual([
      { items: [1], nan: null },
      { answer: 42 },
      3,
      null,
    ]);
    const ephemeral = createRuntime({ log, tools: () => [] });
    expect(
      contentText(
        (await script(log, ephemeral, 'store("temporary",1); return typeof load("review");'))
          .content,
      ),
    ).toBe("undefined");
    expect(
      contentText((await script(log, ephemeral, 'return typeof load("temporary");')).content),
    ).toBe("undefined");
    expect(codemodeStore(log.events).review).toEqual({ items: [1], nan: null });
    await script(log, runtime, 'store("__proto__",undefined); store("review",undefined);');
    expect(codemodeStore(log.events)).toEqual({ constructor: 3, "": null });
    // 脚本改写内建对象只影响它自己的代码,调用、输出、存储和结束都不经过被改写的方法。
    const echo = executable("echo", async (args) => textResult(JSON.stringify(args)));
    const tampering = createCodemode({ log, tools: () => [echo], settings: { maxWorkers: 1 } });
    const tampered = await script(
      log,
      tampering,
      `const define = Object.defineProperty, broken = () => { throw new Error("tampered"); };
       for (const target of [Map.prototype, String.prototype, RegExp.prototype, Array.prototype])
         for (const key of Reflect.ownKeys(target))
           if (key !== "length") define(target, key, { value: broken, writable: true });
       JSON.stringify = JSON.parse = Object.defineProperty = broken;
       Promise.prototype.then = () => {};
       Object.prototype.get = broken;
       let exposed = false; Error.prepareStackTrace = () => { exposed = true; };
       text(await tools.echo({ n: 1 })); text({ a: [1] }); image(${JSON.stringify(image)});
       console.log("c", { b: 2 }); store("review", { items: [4] }); store("constructor", undefined);
       if (load("review").items[0] !== 4) throw new Error("load");
       new Error("x").stack; if (exposed) throw new Error("call sites reach the prelude's functions");
       return tools.echo({ n: 2 });`,
      { callableTools: [echo] },
    );
    expect(tampered.content).toEqual([
      ...['{"n":1}', '{"a":[1]}'].map((text) => ({ type: "text", text })),
      image,
      ...['c {"b":2}', '{"n":2}'].map((text) => ({ type: "text", text })),
    ]);
    expect(codemodeStore(log.events)).toEqual({ review: { items: [4] }, "": null });
    await expect(
      createCodemode({ tools: () => [], settings: { maxWorkers: 1 } }).execute(
        { code: "return 1;" },
        host([]),
      ),
    ).rejects.toThrow("session EventLog");
    await expect(runtime.execute({ code: "return 1;" }, host([]))).rejects.toThrow(
      "matching original call",
    );
  });

  it("commits only confirmed successful scripts and retains commits after result processing fails", async () => {
    const log = new EventLog();
    const failed = executable("failed", async () => {
      throw new Error("confirmed failure");
    });
    const unknown = executable("unknown", async () => {
      throw new ToolOutcomeUnknownError("no receipt");
    });
    const runtime = createRuntime({
      log,
      tools: () => [failed, unknown],
      settings: { store: "branch" },
    });
    const run = (code: string) => script(log, runtime, code, { callableTools: [failed, unknown] });
    expect((await run('store("value",1); throw new Error("boom");')).isError).toBe(true);
    expect(codemodeStore(log.events)).toEqual({});
    expect(
      (await run('store("value",2); try {await tools.failed({})} catch {} return "handled";'))
        .isError,
    ).toBe(false);
    expect(codemodeStore(log.events)).toEqual({ value: 2 });
    const uncertain = await run('store("value",3); try {await tools.unknown({})} catch {}');
    expect(uncertain.outcome).toBe("unknown");
    expect(codemodeStore(log.events)).toEqual({ value: 2 });
    const stalled = await run(
      '// @options: {"timeout_ms":2000}\ntry {await tools.failed({})} catch {} text("before waiting"); store("value",99); await new Promise(() => {});',
    );
    expect(stalled.isError).toBe(true);
    expect(stalled.outcome).not.toBe("unknown");
    expect(contentText(stalled.content)).toContain("before waiting");
    expect(contentText(stalled.content)).toContain("can never settle");
    expect(codemodeStore(log.events)).toEqual({ value: 2 });
    const afterFailed = await script(log, runtime, 'store("value",4);', {
      afterToolCall() {
        throw new Error("post-processing failed");
      },
    });
    expect(afterFailed.isError).toBe(true);
    expect(codemodeStore(log.events)).toEqual({ value: 4 });
    expect(log.events.filter((event) => event.type === "codemode/store")).toHaveLength(2);
  });

  it("uses complete gateway values, including structured errors, without injecting ambient capabilities", async () => {
    const values = executable(
      "values",
      async () => ({ ...textResult("raw text"), structuredContent: { answer: 42 } }),
      { outputSchema: Type.Object({ answer: Type.Number() }) },
    );
    const failed = executable("failed", async () => textResult("failure"));
    const structuredFailure = executable("structuredFailure", async () => textResult("failure"), {
      outputSchema: Type.Object({ code: Type.Number() }),
    });
    const picture = executable("picture", async () => textResult("unused"), {
      outputSchema: Type.Object({ data: Type.String(), mimeType: Type.String() }),
    });
    const tools = [values, failed, structuredFailure, picture];
    const ctx = host(tools);
    ctx.invokeTool = async (name) =>
      name === "values"
        ? {
            ...textResult("post hook text"),
            structuredContent: { answer: 99 },
            isError: false,
            durationMs: 1,
          }
        : name === "picture"
          ? { content: [image], structuredContent: image, isError: false, durationMs: 1 }
          : name === "structuredFailure"
            ? {
                ...textResult("failed"),
                structuredContent: { code: 17 },
                isError: true,
                durationMs: 1,
              }
            : { ...textResult("post hook failure"), isError: true, durationMs: 1 };
    const result = await createRuntime({ tools: () => tools }).execute(
      {
        code: `
      const good = await tools.values({});
      const bad = await tools.structuredFailure({});
      image(await tools.picture({}));
      let failure;
      try { await tools.failed({}); } catch (e) { failure = e.message; }
      return {good,bad,failure,ambient:[typeof process,typeof fetch,typeof require,typeof setTimeout,typeof models]};
    `,
      },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toEqual(image);
    expect(JSON.parse(contentText(result.content))).toEqual({
      good: { answer: 99 },
      bad: { code: 17 },
      failure: "post hook failure",
      ambient: Array(5).fill("undefined"),
    });
  });

  it("preserves text, image, console and return order and never persists VM store", async () => {
    const tool = createRuntime({ tools: () => [] });
    const first = await tool.execute(
      {
        code: `text("first"); image(${JSON.stringify(image)}); console.log("third"); store("key",42); return "last";`,
      },
      host([]),
    );
    expect(first.content).toEqual([
      { type: "text", text: "first" },
      image,
      { type: "text", text: "third" },
      { type: "text", text: "last" },
    ]);
    const second = await tool.execute({ code: 'return typeof load("key");' }, host([]));
    expect(contentText(second.content)).toBe("undefined");
  });

  it("shares discovery ranking, provides one unambiguous script name, and rejects withdrawn tools", async () => {
    const dash = executable("my-tool", async () => textResult("dash"));
    const underscore = executable("my_tool", async () => textResult("underscore"));
    const hidden = executable("secret", async () => textResult("secret"), { exposure: "hidden" });
    const coordinator = executable("task", async () => textResult("task"), { modelOnly: true });
    const deferred = executable("read_project", async () => textResult("project"), {
      exposure: "deferred",
      namespace: { name: "projects", description: "Project files" },
    });
    let tools = [dash, underscore, hidden, coordinator, deferred];
    const runtime = createRuntime({
      tools: () => tools.map((entry) => ({ ...entry })),
      settings: { inlineBudget: 0 },
    });
    const ctx = host(tools);
    const original = ctx.invokeTool;
    ctx.invokeTool = async (...args) => {
      const result = await original?.(...args);
      tools = tools.filter((entry) => entry !== underscore);
      if (!result) throw new Error("Missing gateway");
      return result;
    };
    const result = await runtime.execute(
      {
        code: `
      const catalog = ALL_TOOLS.map(t=>t.name);
      const canonical = ALL_TOOLS.find(t => t.description.includes("Wire tool: my-tool")).name;
      const declaration = await describeTool(canonical);
      const hits = await searchTools("project",{namespace:"projects"});
      const ns = await describeNamespace("projects");
      const dash = await tools[canonical]({});
      const cased = await tools.ReadProject({});
      let withdrawn; try { await tools.my_tool({}); } catch(e) { withdrawn=e.message; }
      return {catalog,canonical,declaration,hits,ns,dash,cased,withdrawn};
    `,
      },
      ctx,
    );
    runtime.description = "Custom script intro";
    const prepared = prepareCodemodeTool(runtime);
    expect(prepared.description).toContain("Custom script intro");
    expect(runtime.description).toBe("Custom script intro");
    const value = JSON.parse(contentText(result.content));
    expect(value.catalog).toEqual([value.canonical, "my_tool", "read_project"]);
    expect(value.canonical).toMatch(/^my_tool_[0-9a-f]{12}$/);
    expect(value.declaration).toContain("Wire tool: my-tool");
    expect(value.hits.map((entry: { name: string }) => entry.name)).toEqual(["read_project"]);
    expect(value.ns.name).toBe("projects");
    expect(value.dash).toBe("dash");
    // 只差大小写与标点、且只有一个成员对得上时直接用它(照 pi codemode 1.9.0)。
    expect(value.cased).toBe("project");
    expect(value.withdrawn).toContain("no longer available");
    const inline = createRuntime({ tools: () => tools, settings: { mode: "only" } });
    const before = prepareCodemodeTool(inline).description;
    tools = [
      ...tools,
      executable("new_indirect", async () => textResult("new"), { exposure: "codemode" }),
    ];
    expect(prepareCodemodeTool(inline).description).toBe(before);
    const dynamic = await inline.execute(
      { code: "return await tools.new_indirect({});" },
      host(tools),
    );
    expect(contentText(dynamic.content)).toBe("new");
    // 模型不经脚本直接调用:没有执行,并写明脚本里的调用;隐藏的工具仍答不认识。
    const calls = ["my-tool", "withheld"].map((name) => ({ id: name, name, args: {} }));
    const log = new EventLog();
    const [direct, withheld] = await executeCalls(calls, {
      log,
      callEvent: log.append({
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: calls,
        stopReason: "tool",
      }),
      tools: [inline],
      callableTools: [
        ...tools,
        executable("withheld", async () => textResult("no"), { exposure: "hidden" }),
      ],
      approve: () => true,
      execution: "parallel",
      facts: {},
    });
    expect(direct?.isError).toBe(true);
    expect(contentText(direct?.content ?? [])).toContain(`await tools.${value.canonical}(args)`);
    expect(contentText(withheld?.content ?? [])).toBe('Unknown tool "withheld".');
  });

  it("preserves partial output on failure and marks caught unknown as an error", async () => {
    const unknown = executable("unknown", async () => textResult("unused"), {
      outputSchema: Type.Object({}),
    });
    const ctx = host([unknown]);
    ctx.invokeTool = async () => ({
      ...textResult("raw unknown evidence"),
      structuredContent: {},
      isError: true,
      durationMs: 1,
      outcome: "unknown",
    });
    const runtime = createRuntime({ tools: () => [unknown] });
    const result = await runtime.execute(
      {
        code: '// @options: {"max_output_tokens":0}\ntry { await tools.unknown({}); } catch {} return "pretend success";',
      },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(contentText(result.content)).not.toContain("pretend success");
    const failed = await runtime.execute(
      { code: 'text("before failure"); throw new Error("boom");' },
      ctx,
    );
    expect(failed.isError).toBe(true);
    expect(contentText(failed.content)).toContain("before failure");
    // 错误带名称与脚本里的行号,模型据此改脚本。
    expect(contentText(failed.content)).toMatch(/Error: boom\n.*script\.js:1/);
  });

  it("records full ordered output before truncation and validates options before starting a worker", async () => {
    let original = "";
    const output: ToolOutput = {
      write(value) {
        original += String(value);
      },
      path: "/tmp/original-output",
      ref: { file: "output", label: "original output" },
      written: false,
      bytes: 0,
    };
    const runtime = createRuntime({ tools: () => [] });
    const result = await runtime.execute(
      {
        code: `// @options: {"max_output_tokens":2}\ntext("abcdefghijk"); image(${JSON.stringify(image)}); text("after");`,
      },
      { ...host([]), output },
    );
    expect(JSON.parse(original)).toEqual([
      { type: "text", text: "abcdefghijk" },
      image,
      { type: "text", text: "after" },
    ]);
    expect(result.content.slice(0, 2)).toEqual([{ type: "text", text: "abcdefgh" }, image]);
    expect(contentText(result.content)).toContain("/tmp/original-output");
    await expect(
      runtime.execute({ code: '// @options: {"unknown":1}\nreturn 42;' }, host([])),
    ).rejects.toThrow("only supports");
    await expect(
      runtime.execute({ code: 'text(1);\n// @options: {"timeout_ms":1}' }, host([])),
    ).rejects.toThrow("first line");
  });

  it.each([
    ["CPU", "while(true) {}"],
    ["microtask", "while(true) await null"],
  ])(
    "interrupts %s scripts, retains partial output and supports a fresh execution after actual worker exit",
    async (_kind, loop) => {
      const log = new EventLog();
      const controller = new AbortController();
      const ready = executable("ready", async () => {
        setTimeout(() => controller.abort(new Error("test cancellation")), 20);
        return textResult("ready");
      });
      const runtime = createRuntime({
        log,
        tools: () => [ready],
        settings: { store: "branch", maxWorkers: 1, timeoutMs: 1000 },
      });
      const aborted = await script(
        log,
        runtime,
        `store("cancelled",1); text("partial"); await tools.ready({}); ${loop}`,
        { callableTools: [ready], signal: controller.signal },
      );
      expect(aborted.isError).toBe(true);
      expect(contentText(aborted.content)).toContain("partial");
      expect(contentText(aborted.content)).toContain("aborted");
      expect(codemodeStore(log.events)).toEqual({});
      const next = await script(log, runtime, "return 42;");
      expect(contentText(next.content)).toBe("42");
      const timeout = await createRuntime({
        tools: () => [],
        settings: { timeoutMs: 150 },
      }).execute({ code: `// @options: {"timeout_ms":2000}\n${loop}` }, host([]));
      expect(timeout.isError).toBe(true);
      expect(contentText(timeout.content)).toContain("timeout");
    },
  );

  it("bounds local waiting for an uncooperative host and retains nested unknown in original execution facts", async () => {
    let started = 0;
    const never = executable(
      "never",
      async () => {
        started++;
        return new Promise(() => {});
      },
      { concurrency: "parallel" },
    );
    const ready = executable("ready", async () => textResult(String(started)), {
      concurrency: "parallel",
    });
    const log = new EventLog();
    const runtime = createRuntime({
      log,
      tools: () => [never, ready],
      // 期限从排队起算,含 worker 启动;慢机器上启动超过 150 ms 时第二段脚本来不及发起调用。
      settings: { store: "branch", timeoutMs: 1000 },
    });
    const call = {
      id: "script",
      name: "codemode",
      args: {
        code: 'store("unsafe",1); text("before"); try { await tools.never({}); } catch {}',
      },
    };
    const callEvent = log.append({
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: [call],
      stopReason: "tool",
    });
    const [result] = await executeCalls([call], {
      log,
      callEvent,
      tools: [runtime],
      callableTools: [never],
      approve: () => true,
      execution: "parallel",
      facts: {},
    });
    expect(result?.outcome).toBe("unknown");
    expect(contentText(result?.content ?? [])).toContain("before");
    expect(contentText(result?.content ?? [])).toContain("Execution outcome unknown");
    expect(
      log.events.filter((event) => event.type === "tool/executed").map((event) => event.outcome),
    ).toEqual(["unknown", "unknown"]);
    expect(codemodeStore(log.events)).toEqual({});
    const unawaited = await script(
      log,
      runtime,
      'tools.never({}); const started=await tools.ready({}); store("unsafe",2); return started;',
      { callableTools: [never, ready] },
    );
    expect(started).toBe(2);
    expect(unawaited.outcome).toBe("unknown");
    expect(codemodeStore(log.events)).toEqual({});
  });

  it("enforces QuickJS heap and upstream hard output limits while retaining partial output", async () => {
    const runtime = createRuntime({
      tools: () => [],
      settings: { memoryLimitMiB: 16, timeoutMs: 2000 },
    });
    const heap = await runtime.execute(
      {
        code: 'text("before heap limit"); const held=[]; while(true) held.push(new Array(10000).fill("x"));',
      },
      host([]),
    );
    expect(heap.isError).toBe(true);
    expect(contentText(heap.content)).toContain("before heap limit");
    expect(contentText(heap.content)).toMatch(/out of memory/i);
    const flood = await createRuntime({ tools: () => [] }).execute(
      { code: 'text("before output limit"); text("x".repeat(16*1024*1024+1));' },
      host([]),
    );
    expect(flood.isError).toBe(true);
    expect(contentText(flood.content)).toContain("before output limit");
    expect(contentText(flood.content)).toMatch(/output.*limit/i);
    // 改动的键与未返回的调用都占宿主内存,VM 的上限管不到,要各自有上限;错误文字进模型上下文,也要截短。
    const never = executable(
      "never",
      (_args, ctx) =>
        new Promise((resolve) =>
          ctx.signal.addEventListener("abort", () => resolve(textResult("")), { once: true }),
        ),
    );
    const limited = createRuntime({ tools: () => [never] });
    for (const [code, problem] of [
      ['for (let i = 0; ; i++) store("k".repeat(1000) + i, undefined);', /changed keys/],
      ['const big = "x".repeat(1024 * 1024); for (;;) tools.never(big);', /unfinished calls/],
      [
        'throw new Error("head" + "x".repeat(1e6) + "tail");',
        /head[\s\S]*characters omitted[\s\S]*tail/,
      ],
    ] as const) {
      const result = await limited.execute({ code }, host([never]));
      expect(result.isError).toBe(true);
      expect(contentText(result.content)).toMatch(problem);
      expect(contentText(result.content).length).toBeLessThan(10_000);
    }
  });

  it("keeps a process-wide FIFO queue and cancels unawaited host calls when the script ends", async () => {
    const order: number[] = [];
    const gate = deferred();
    let entered = deferred();
    let cancelled = false;
    const blocking = executable("blocking", async (args, ctx) => {
      const id = (args as { id: number }).id;
      order.push(id);
      entered.resolve();
      if (id === 1) await gate.promise;
      if (id === 4)
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              resolve();
            },
            { once: true },
          ),
        );
      return textResult(String(id));
    });
    const runtime = createRuntime({
      tools: () => [blocking],
      settings: { maxWorkers: 1, queueTimeoutMs: 1500 },
    });
    const run = (id: number) =>
      runtime.execute({ code: `return await tools.blocking({id:${id}});` }, host([blocking]));
    const first = run(1);
    await entered.promise;
    const second = run(2);
    const third = run(3);
    const impatient = createRuntime({
      tools: () => [blocking],
      settings: { maxWorkers: 1, queueTimeoutMs: 15 },
    });
    const failure = await impatient.execute(
      { code: "return await tools.blocking({id:99});" },
      host([blocking]),
    );
    expect(failure.isError).toBe(true);
    expect(contentText(failure.content)).toContain("did not start");
    gate.resolve();
    await Promise.all([first, second, third]);
    expect(order).toEqual([1, 2, 3]);
    entered = deferred();
    const unawaited = await runtime.execute(
      { code: 'tools.blocking({id:4}); return "done";' },
      host([blocking]),
    );
    expect(contentText(unawaited.content)).toBe("done");
    expect(cancelled).toBe(true);
    expect(() => createCodemode({ tools: () => [], settings: { maxWorkers: 2 } })).toThrow(
      "fixed at 1",
    );
  });
});
