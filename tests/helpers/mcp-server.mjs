// 假 MCP 服务器(测试用):一行一条 JSON-RPC。
//   --era modern|legacy   modern 认 server/discover 并要求 _meta;legacy 只认 initialize
//   --tools N             生成 N 个工具 t1..tN(外加 echo、image、boom、proto)
//   --page N              tools/list 每页 N 个(分页)
//   --stderr-noise        启动时往 stderr 写两行
//   --slow MS             每次 tools/call 延迟
//   --list-changed        legacy:第一次 tools/call 后推送 notifications/tools/list_changed,之后多一个工具 t_new
//   --crash-after N       第 N 次 tools/call 后退出进程
//   --resources           声明资源,提供列表、模板、图文与错误结果
//   --no-tools            不声明工具,tools/list 返回 method-not-found
//   --interactive         多两个工具:crawl 边跑边报进度,ask 向用户要输入(新旧协议各用自己的送法)
// 同一套逻辑也给 HTTP 测试用:import { createLogic } 后自己挂 node:http。
import { createInterface } from "node:readline";

export const MODERN = "2026-07-28";
export const LEGACY = "2025-06-18";

export function createLogic(opts = {}) {
  const era = opts.era ?? "modern";
  const n = opts.tools ?? 2;
  const page = opts.page ?? 0;
  let calls = 0;
  let extra = false;
  /** 旧协议:发给客户端的请求编号 → 收到回答后做什么。 */
  const asked = new Map();
  const tools = () => [
    ...Array.from({ length: n }, (_, i) => ({
      name: `t${i + 1}`,
      description: `tool ${i + 1}`,
      inputSchema: { type: "object", properties: { x: { type: "number" } } },
    })),
    {
      name: "echo",
      description: "Echo text",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      annotations: { title: "Echo", readOnlyHint: true, openWorldHint: "yes" },
    },
    { name: "image", description: "A picture", inputSchema: { type: "object", properties: {} } },
    { name: "boom", description: "Always fails", inputSchema: { type: "object", properties: {} } },
    {
      name: "proto",
      description: "Protocol error",
      inputSchema: { type: "object", properties: {} },
    },
    ...(opts.interactive
      ? ["crawl", "ask"].map((name) => ({ name, inputSchema: { type: "object" } }))
      : []),
    ...(opts.resources
      ? ["read", "resources_read"].map((name) => ({
          name,
          description: `Remote ${name}`,
          inputSchema: { type: "object" },
        }))
      : []),
    ...(extra
      ? [
          {
            name: "t_new",
            description: "arrived later",
            inputSchema: { type: "object", properties: {} },
          },
        ]
      : []),
  ];
  const meta = (params) => params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  const err = (id, code, message, data) => ({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data && { data }) },
  });
  const ok = (id, result) => ({ jsonrpc: "2.0", id, result });

  /** 报进度:编号不对、倒退、数值不合法的混在里面,结果之后再补一条迟到的。 */
  const crawl = (id, params, push) => {
    const progressToken = params?._meta?.progressToken;
    const report = (values) =>
      push({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken, ...values },
      });
    const flood = params.arguments?.flood ?? 0;
    if (progressToken !== undefined) {
      report({ progressToken: 9999, progress: 1, message: "wrong token" });
      report({ progress: 34, total: 120, message: "Fetching\n/guide\u001b[31m/install" });
      report({ progress: 10, total: 120, message: "went backwards" });
      report({ progress: "50", total: 120, message: "not a number" });
      report({ progress: 60, total: "many", message: "bad total" });
      for (let i = 1; i <= flood; i++) report({ progress: 34 + i / flood, message: `page ${i}` });
    }
    setTimeout(() => {
      report({ progress: 119.5, total: 120 });
      setTimeout(() => {
        push(
          ok(id, {
            content: [
              {
                type: "text",
                text: `crawled, token ${progressToken === undefined ? "no" : "yes"}`,
              },
            ],
          }),
        );
        report({ progress: 120, total: 120, message: "too late" });
      }, 250);
    }, 250);
  };

  /** 要输入。forms 是一次问几份;mode、schema 换掉请求的一部分;exit 在问完以后退出进程。 */
  const ask = (id, params, push) => {
    const { forms = 1, exit, state, again, withdraw, ...request } = params.arguments ?? {};
    const elicit = (n) => ({
      method: "elicitation/create",
      params: {
        message: `Question ${n}`,
        requestedSchema: {
          type: "object",
          properties: { project: { type: "string", minLength: 2 } },
          required: ["project"],
        },
        ...request,
      },
    });
    const finish = (answers) =>
      push(
        ok(id, {
          content: [
            {
              type: "text",
              // 倒着写:证明服务器收到了内容,又不让原文出现在结果里。
              text: answers
                .map(
                  (a) => `${a.action} ${[...JSON.stringify(a.content ?? "")].reverse().join("")}`,
                )
                .join(" | "),
            },
          ],
        }),
      );
    if (exit) setTimeout(() => process.exit(3), 300);
    const numbers = Array.from({ length: forms }, (_, i) => i + 1);
    if (era === "modern") {
      const answers = params.inputResponses;
      const count = Number(params.requestState?.split(":")[1] ?? 0);
      // state:先只给状态不给表单;客户端要带着它原样再来。
      if (state && !params.requestState)
        return push(ok(id, { resultType: "input_required", requestState: "state:0" }));
      if (answers && (!again || count > 1)) return finish(Object.values(answers));
      return push(
        ok(id, {
          resultType: "input_required",
          inputRequests: Object.fromEntries(numbers.map((n) => [`q${n}`, elicit(n)])),
          requestState: `state:${count + 1}`,
        }),
      );
    }
    const answers = [];
    for (const n of numbers) {
      const request = `srv-${id}-${n}`;
      asked.set(request, (message) => {
        answers[n - 1] = message.result ?? { action: `error ${message.error.code}` };
        if (answers.filter(Boolean).length === forms) finish(answers);
      });
      push({ jsonrpc: "2.0", id: request, ...elicit(n) });
      if (withdraw)
        setTimeout(() => {
          push({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: request },
          });
          finish([{ action: "withdrawn" }]);
        }, 100);
    }
  };

  /** 返回要发回的消息数组(可能为空:通知)。after(cb) 用于延后推送。 */
  return function handle(msg, push = () => {}) {
    const { id, method, params } = msg;
    if (method === undefined) {
      asked.get(id)?.(msg);
      asked.delete(id);
      return [];
    }
    if (method === "server/discover") {
      if (era !== "modern") return [err(id, -32601, "method not found")];
      if (meta(params) !== MODERN)
        return [err(id, -32022, "unsupported protocol version", { supported: [MODERN] })];
      return [
        ok(id, {
          supportedVersions: [MODERN],
          capabilities: {
            ...(!opts.noTools && { tools: {} }),
            ...(opts.resources && { resources: {} }),
          },
          instructions: "fake server",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake", version: "1.0" } },
        }),
      ];
    }
    if (method === "initialize") {
      if (era !== "legacy") return [err(id, -32601, "use server/discover")];
      return [
        ok(id, {
          protocolVersion: LEGACY,
          capabilities: {
            ...(!opts.noTools && { tools: { listChanged: true } }),
            ...(opts.resources && { resources: {} }),
          },
          serverInfo: { name: "fake-legacy", version: "0.9" },
        }),
      ];
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") return [];
    if (era === "modern" && meta(params) !== MODERN)
      return [err(id, -32602, "missing or wrong _meta protocolVersion")];
    if (method === "tools/list") {
      if (opts.noTools) return [err(id, -32601, "tools not supported")];
      const all = tools();
      if (!page) return [ok(id, { tools: all })];
      const start = Number(params?.cursor ?? 0);
      const slice = all.slice(start, start + page);
      const next = start + page < all.length ? String(start + page) : undefined;
      return [ok(id, { tools: slice, ...(next !== undefined && { nextCursor: next }) })];
    }
    if (opts.resources && method === "resources/list") {
      const cursor = params?.cursor;
      if (cursor !== undefined && cursor !== "" && cursor !== " padded ")
        return [err(id, -32602, "cursor was changed")];
      const pageName = cursor === undefined ? "first" : cursor === "" ? "second" : "last";
      return [
        ok(id, {
          resources: [{ uri: `fixture://${pageName}`, name: pageName }],
          ...(cursor === undefined
            ? { nextCursor: "" }
            : cursor === ""
              ? { nextCursor: " padded " }
              : {}),
        }),
      ];
    }
    if (opts.resources && method === "resources/templates/list")
      return [
        ok(id, { resourceTemplates: [{ uriTemplate: "fixture://{name}", name: "By name" }] }),
      ];
    if (opts.resources && method === "resources/read") {
      const uri = params?.uri;
      if (uri === "fixture://missing") return [err(id, -32602, "resource not found")];
      if (uri === "fixture://interaction")
        return [ok(id, { resultType: "input_required", inputRequests: [] })];
      if (uri === "fixture://invalid") return [ok(id, { contents: [{ uri, text: 42 }] })];
      return [
        ok(id, {
          contents: [
            { uri, text: "Resource text before image" },
            {
              uri: `${uri}/image`,
              mimeType: "image/png",
              blob: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGk0AAAAASUVORK5CYII=",
            },
            { uri: `${uri}/pdf`, mimeType: "application/pdf", blob: "JVBERg==" },
            { uri, text: "Resource text after image" },
          ],
        }),
      ];
    }
    if (method === "tools/call") {
      calls++;
      const name = params?.name;
      const args = params?.arguments ?? {};
      const respond = (result) => {
        const out = [ok(id, result)];
        if (opts.listChanged && calls === 1 && era === "legacy") {
          extra = true;
          push({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
        if (opts.crashAfter && calls >= opts.crashAfter) setTimeout(() => process.exit(3), 20);
        return out;
      };
      if (opts.interactive && (name === "crawl" || name === "ask")) {
        (name === "crawl" ? crawl : ask)(id, params, push);
        return [];
      }
      if (name === "proto") return [err(id, -32602, "bad params for proto")];
      if (name === "boom")
        return respond({
          content: [{ type: "text", text: "boom failed on purpose" }],
          isError: true,
        });
      if (name === "image")
        return respond({
          content: [
            { type: "text", text: "here is a picture" },
            { type: "image", data: Buffer.from("PNG").toString("base64"), mimeType: "image/png" },
          ],
        });
      if (name === "echo")
        return respond({ content: [{ type: "text", text: `echo: ${args.text}` }] });
      if (opts.resources && (name === "read" || name === "resources_read"))
        return respond({ content: [{ type: "text", text: `remote ${name}` }] });
      if (/^t\d+$|^t_new$/.test(name))
        return respond({
          content: [{ type: "text", text: `${name} got ${JSON.stringify(args)}` }],
        });
      return [err(id, -32602, `unknown tool ${name}`)];
    }
    if (id !== undefined) return [err(id, -32601, `method not found: ${method}`)];
    return [];
  };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--era") o.era = argv[++i];
    else if (a === "--tools") o.tools = Number(argv[++i]);
    else if (a === "--page") o.page = Number(argv[++i]);
    else if (a === "--stderr-noise") o.stderr = true;
    else if (a === "--slow") o.slow = Number(argv[++i]);
    else if (a === "--list-changed") o.listChanged = true;
    else if (a === "--crash-after") o.crashAfter = Number(argv[++i]);
    else if (a === "--resources") o.resources = true;
    else if (a === "--no-tools") o.noTools = true;
    else if (a === "--interactive") o.interactive = true;
  }
  return o;
}

if (process.argv[1] && /mcp-server\.mjs$/.test(process.argv[1])) {
  const opts = parseArgs(process.argv.slice(2));
  const handle = createLogic(opts);
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  if (opts.stderr) {
    process.stderr.write("fake mcp server starting\n");
    process.stderr.write("this is not an error\n");
  }
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const reply = () => {
      for (const m of handle(msg, send)) send(m);
    };
    if (opts.slow && (msg.method === "tools/call" || msg.method === "resources/read"))
      setTimeout(reply, opts.slow);
    else reply();
  });
  rl.on("close", () => process.exit(0));
}
