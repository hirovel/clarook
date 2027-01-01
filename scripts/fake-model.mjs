// 本机假模型:OpenAI 兼容协议的最小服务器,不联网、不要 key。
// 用途:没有 key 也能把 内核 → 工具 → 日志 → 界面 → 检视器 整条链路跑起来看。
// 行为是脚本化的"像 agent":先 ls 看目录,再 read 一个文件,最后用工具结果写一段回答;
// 用户消息含 "长" 时故意输出一段长文,方便看压缩;含 "错" 时先发一次 429 让重试可见。
// 含 "(写)" 时先 write 新建 fake-notes.md、再 edit 改它一行,让 /diff 与 /files 有内容(只动这一个文件);
// 含 "(改)" 时用 bash 改一个文件,让 /diff 有一行 shell 改动;
// 含 "(派)" 时调一次子 agent 工具 task,让 /tasks 有一条记录。
// 含 "(派慢)" 时派一个先等 8 秒的子 agent,够在 /tasks 里给它写一句话;
// 含 "(问)" 时调 slow 服务器的 ask 工具,它会向用户要输入;
// 含 "(久)" 时先写 long-turn.md,再用 bash 起一个留在后台的进程再等 11 秒,让工具用时、回合结束行与 /tasks 的进程行有内容。
// 用法:node scripts/fake-model.mjs [端口]   缺省 4111
// FAKE_FIRST_MS=300 让每个回答的第一块晚 300 毫秒出来,用来对照时间线页的等首字一段。
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 4111);
const firstMs = Number(process.env.FAKE_FIRST_MS ?? 0);
let rateLimited = false;

const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let i = 0;
  const tick = () => {
    if (i < events.length) {
      res.write(`data: ${JSON.stringify(events[i++])}\n\n`);
      setTimeout(tick, 12);
    } else res.end("data: [DONE]\n\n");
  };
  setTimeout(tick, firstMs);
};
// 短文按 6 字一块流(看得清逐字);长文按 400 字一块,否则两万字要流四十秒。
const textChunks = (s) =>
  [...s.matchAll(s.length > 2000 ? /.{1,400}/gs : /.{1,6}/gs)].map((m) => ({
    choices: [{ delta: { content: m[0] } }],
  }));
const toolCall = (id, name, args) => ({
  choices: [
    {
      delta: {
        tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }],
      },
    },
  ],
});
const finish = (reason, prompt, completion) => ({
  choices: [{ delta: {}, finish_reason: reason }],
  usage: {
    prompt_tokens: prompt,
    completion_tokens: completion,
    prompt_cache_hit_tokens: Math.floor(prompt * 0.6),
  },
});

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "fake-agent" }, { id: "fake-agent-mini" }] }));
    return;
  }
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const messages = body.messages ?? [];
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const toolResults = messages.filter((m) => m.role === "tool");
    const promptTokens = Math.ceil(JSON.stringify(messages).length / 4);
    // 只认用户输入里的 "(错)",别把摘要提示词里的"报错"当信号。
    const wantError = lastUser.includes("(错)");
    if (wantError && !rateLimited) {
      rateLimited = true;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { message: "rate limited (fake)" } }));
      return;
    }
    rateLimited = false;
    // 摘要请求(压缩策略发的)直接给一段摘要。
    if (
      /Summarize only the conversation before this instruction\.|Create a structured context checkpoint summary|# Instructions\nThe messages above are earlier context|NEW conversation messages to incorporate/.test(
        lastUser,
      )
    ) {
      sse(res, [
        ...textChunks(
          "## Goal\nInspect the directory and summarize the README.\n## Next Steps\nContinue answering the user.",
        ),
        finish("stop", promptTokens, 30),
      ]);
      return;
    }
    // 目标评估(/goal):只按对话判断,回一个"已达成"的结论。
    if (String(lastUser).startsWith("Goal check from the harness")) {
      const verdict = JSON.stringify({
        met: true,
        impossible: false,
        reason: "the answer above quotes the README",
      });
      sse(res, [
        ...textChunks(verdict),
        finish("stop", promptTokens, Math.ceil(verdict.length / 4)),
      ]);
      return;
    }
    // /review 的审查者:不调工具,直接给一条发现。
    if (String(lastUser).startsWith("Review the code changes below")) {
      const findings = JSON.stringify({
        findings: [
          {
            file: "README.md",
            line: 1,
            severity: "low",
            title: "README has only a greeting",
            detail: "The file says hello and nothing about how to run the project.",
          },
        ],
        summary: "One small documentation gap.",
      });
      sse(res, [
        ...textChunks(findings),
        finish("stop", promptTokens, Math.ceil(findings.length / 4)),
      ]);
      return;
    }
    // 这两条按本轮(最后一条用户消息之后)的工具结果数走步骤,不受前几轮影响。
    const afterUser = messages
      .slice(messages.map((m) => m.role).lastIndexOf("user") + 1)
      .filter((m) => m.role === "tool").length;
    const step = (name, args) =>
      sse(res, [
        toolCall(`call_${name}_${Date.now()}`, name, args),
        finish("tool_calls", promptTokens, 15),
      ]);
    const say = (text) =>
      sse(res, [...textChunks(text), finish("stop", promptTokens, Math.ceil(text.length / 4))]);
    if (String(lastUser).includes("(写)")) {
      if (afterUser === 0)
        return step("write", { path: "fake-notes.md", content: "# Notes\n\nline one\nline two\n" });
      if (afterUser === 1)
        return step("edit", {
          path: "fake-notes.md",
          edits: [{ oldText: "line two", newText: "line two, edited" }],
        });
      return say("改好了:新建 fake-notes.md,又改了其中一行。");
    }
    if (String(lastUser).includes("(改)")) {
      if (afterUser === 0) return step("bash", { command: "echo more >> README.md" });
      return say("用命令改好了。");
    }
    if (String(lastUser).includes("(派慢)")) {
      if (afterUser === 0) return step("task", { task: "(等) wait, then report" });
      return say("慢的子任务回来了。");
    }
    if (String(lastUser).includes("(等)") && afterUser === 0)
      return step("bash", { command: "sleep 8" });
    if (String(lastUser).includes("(问)")) {
      if (afterUser === 0) return step("mcp__slow__ask", {});
      return say("服务器拿到了回答。");
    }
    if (String(lastUser).includes("(派)")) {
      if (afterUser === 0)
        return step("task", {
          task: "List the files in the current folder and report the first line of README.md.",
        });
      return say("子任务已经交出去了,结果见上。");
    }
    if (String(lastUser).includes("(久)")) {
      if (afterUser === 0) return step("write", { path: "long-turn.md", content: "one\n" });
      if (afterUser === 1)
        return step("bash", { command: "sleep 600 > /dev/null 2>&1 & sleep 11" });
      return say("服务已经在后台运行。");
    }
    if (toolResults.length === 0) {
      sse(res, [
        ...textChunks("先看一下目录。"),
        toolCall("call_1", "read", { path: "." }),
        finish("tool_calls", promptTokens, 20),
      ]);
      return;
    }
    if (toolResults.length === 1) {
      sse(res, [
        toolCall("call_2", "read", { path: "README.md", limit: 8 }),
        finish("tool_calls", promptTokens, 15),
      ]);
      return;
    }
    const last = toolResults.at(-1)?.content ?? "";
    const firstLine = last.split("\n")[0]?.replace(/^\d+\t/, "") ?? "";
    // "长":约 2 万字填充(≈5000 tok),小窗口下一步就越过压缩阈值。
    const long = /长/.test(lastUser)
      ? `\n\n${"这是一段用来撑大上下文的填充文字。".repeat(1200)}`
      : "";
    const answer = `## 结论\n\n目录里有 ${messages.find((m) => m.role === "tool")?.content.split("\n").length ?? 0} 项,README 第一行是:\n\n> ${firstLine}\n\n这是本机假模型生成的回答,全部内容来自工具结果。${long}`;
    sse(res, [...textChunks(answer), finish("stop", promptTokens, Math.ceil(answer.length / 4))]);
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`假模型已启动 http://127.0.0.1:${port}  (GET /models, POST /chat/completions)`);
});
