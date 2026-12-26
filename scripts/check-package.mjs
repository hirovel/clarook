import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// 只接受 npm script 提供的 npm CLI,避免 Windows 的 .cmd 再解释参数。
const npmCli = process.env.npm_execpath;
assert(
  npmCli && basename(realpathSync(npmCli)) === "npm-cli.js",
  "Run npm run check:package with npm.",
);
const repository = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const temporary = realpathSync(tmpdir());
const fromRepository = relative(repository, temporary);
assert(
  isAbsolute(fromRepository) || fromRepository === ".." || fromRepository.startsWith(`..${sep}`),
  "Package consumer must be outside the repository.",
);
const root = realpathSync(mkdtempSync(join(temporary, "clarook-package-")));
let server;
let summary;
try {
  const consumer = join(root, "consumer");
  const projectA = join(consumer, "project-a");
  const projectB = join(consumer, "project-b");
  const home = join(root, "home");
  for (const directory of [consumer, projectA, projectB, home])
    mkdirSync(directory, { recursive: true });
  const env = {};
  for (const key of [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const name of ["user", "global"]) writeFileSync(join(root, `${name}.npmrc`), "");
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    CLAROOK_HOME: join(home, ".clarook"),
    CLAROOK_CONFIG: join(root, "config.json"),
    CLAROOK_CREDENTIALS: join(root, "missing-credentials.json"),
    CLAROOK_SESSIONS: join(root, "sessions"),
    npm_config_userconfig: join(root, "user.npmrc"),
    npm_config_globalconfig: join(root, "global.npmrc"),
    npm_config_cache: join(root, "npm-cache"),
    npm_config_update_notifier: "false",
    NO_COLOR: "1",
  });
  // 本轮只验本机模型,新鲜的空登记簿缓存避免启动时访问无关的公开清单。
  mkdirSync(env.CLAROOK_HOME, { recursive: true });
  writeFileSync(join(env.CLAROOK_HOME, "models.dev.json"), "{}");
  const execute = promisify(execFile);
  async function npm(args, cwd = consumer) {
    try {
      return (
        await execute(process.execPath, [npmCli, ...args], {
          cwd,
          env,
          windowsHide: true,
          timeout: 180_000,
          maxBuffer: 8 * 1024 * 1024,
        })
      ).stdout;
    } catch (error) {
      throw new Error(
        `npm ${args.join(" ")} failed:\n${error.message}\n${error.stdout ?? ""}${error.stderr ?? ""}`,
      );
    }
  }
  const cli = (args, cwd = projectA) => npm(["exec", "--offline", "--", "clarook", ...args], cwd);
  const [packed] = JSON.parse(
    await npm(["pack", "--json", "--pack-destination", root], repository),
  );
  assert(
    !packed.files.some(({ path }) => /^(docs|\.preview|src|cli|tests)\//.test(path)),
    "Package contains internal files.",
  );
  assert(
    !packed.files.some(({ path }) => path.startsWith("patches/")),
    "Package contains obsolete runtime patches.",
  );
  // 打包器把依赖的路径写进注释:node_modules 是链接时,它指到的那个仓库的绝对路径(含用户名)会进产物。
  // 路径可能带盘符、反斜杠或转义过的反斜杠,统一成斜杠再比。
  const slashes = (text) => text.replace(/\\+/g, "/");
  const checkouts = [repository, join(realpathSync(join(repository, "node_modules")), "..")].map(
    (path) => `${slashes(path).replace(/^[A-Za-z]:/, "")}/`,
  );
  const leaking = packed.files.filter(({ path }) => {
    const text = slashes(readFileSync(join(repository, path), "utf8"));
    return checkouts.some((checkout) => text.includes(checkout));
  });
  assert(
    leaking.length === 0,
    `Package contains the absolute path of this checkout in: ${leaking.map(({ path }) => path).join(", ")}. Build it in a directory whose dependencies were installed there (pnpm install), not one with a linked node_modules.`,
  );
  const compiled = packed.files.filter(({ path }) => path.startsWith("dist/"));
  assert(compiled.length > 0, "Package has no compiled files.");
  const built = readdirSync(join(repository, "dist"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(repository, join(entry.parentPath, entry.name)).split(sep).join("/"));
  assert.deepEqual(
    compiled.map(({ path }) => path).sort(),
    built.sort(),
    "Package omitted compiled files.",
  );
  const compiledBytes = compiled.map(({ path }) => readFileSync(join(repository, path)));
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ name: "clarook-package-consumer", private: true }),
  );
  await npm(["install", "--omit=dev", "--no-audit", "--no-fund", join(root, packed.filename)]);
  for (const [index, { path }] of compiled.entries()) {
    assert(
      readFileSync(join(consumer, "node_modules", "clarook", path)).equals(compiledBytes[index]),
      `Installed file differs: ${path}`,
    );
  }
  const installedDependencies = join(consumer, "node_modules", "clarook", "node_modules");
  const installedPackage = JSON.parse(
    readFileSync(join(consumer, "node_modules", "clarook", "package.json"), "utf8"),
  );
  assert(
    !installedPackage.dependencies["@earendil-works/pi-codemode"],
    "Package still depends on the upstream runtime.",
  );
  assert(
    !installedPackage.dependencies["@earendil-works/pi-tui"],
    "Package still depends on the upstream terminal interface library.",
  );
  // 固定依赖:随包的 npm-shrinkwrap.json 与清单、与测试用的版本一致,装出来的每个依赖就是它记录的版本。
  await execute(process.execPath, [join(repository, "scripts", "make-shrinkwrap.mjs"), "--check"], {
    cwd: repository,
    windowsHide: true,
  });
  assert(
    packed.files.some(({ path }) => path === "npm-shrinkwrap.json"),
    "Package omitted npm-shrinkwrap.json.",
  );
  // 系统提示词把模型指向 README 目录与 manual/ 下的主题页,两份语言都要随包发布。
  assert(
    packed.files.some(({ path }) => path === "manual/extensions.md") &&
      packed.files.some(({ path }) => path === "manual/zh-CN/extensions.md"),
    "Package omitted the manual.",
  );
  const installedExamples = join(consumer, "node_modules", "clarook", "examples");
  const extensionExamples = readdirSync(join(repository, "examples", "extensions"));
  assert.deepEqual(
    readdirSync(join(installedExamples, "extensions")).sort(),
    extensionExamples.sort(),
    "Package omitted example extensions.",
  );
  // npm 只对来自注册表的包执行随包的固定文件(注册表在包信息里标出 _hasShrinkwrap),本地 tarball 不执行。
  // 所以起一个本机注册表只提供 clarook,其余包转给公共注册表,再按名字安装一次。
  const pinned = JSON.parse(readFileSync(join(repository, "npm-shrinkwrap.json"), "utf8")).packages;
  const tarball = readFileSync(join(root, packed.filename));
  const registry = createServer((request, response) => {
    const origin = `http://127.0.0.1:${registry.address().port}`;
    if (request.url === "/clarook") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: "clarook",
          "dist-tags": { latest: installedPackage.version },
          versions: {
            [installedPackage.version]: {
              ...installedPackage,
              _hasShrinkwrap: true,
              dist: {
                tarball: `${origin}/clarook/-/${packed.filename}`,
                integrity: packed.integrity,
                shasum: packed.shasum,
              },
            },
          },
        }),
      );
    } else if (request.url === `/clarook/-/${packed.filename}`) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(tarball);
    } else {
      response.writeHead(302, { location: `https://registry.npmjs.org${request.url}` });
      response.end();
    }
  });
  await new Promise((resolve) => registry.listen(0, "127.0.0.1", resolve));
  const pinnedConsumer = join(root, "pinned-consumer");
  mkdirSync(pinnedConsumer);
  writeFileSync(
    join(pinnedConsumer, "package.json"),
    JSON.stringify({ name: "clarook-pinned-consumer", private: true }),
  );
  try {
    await npm(
      [
        "install",
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        "--registry",
        `http://127.0.0.1:${registry.address().port}`,
        `clarook@${installedPackage.version}`,
      ],
      pinnedConsumer,
    );
  } finally {
    registry.close();
  }
  for (const [path, entry] of Object.entries(pinned)) {
    if (path === "") continue;
    const manifestPath = [
      join(pinnedConsumer, "node_modules", "clarook", path),
      join(pinnedConsumer, path),
    ]
      .map((directory) => join(directory, "package.json"))
      .find((file) => existsSync(file));
    if (!manifestPath) {
      assert(entry.optional, `Pinned dependency was not installed: ${path}`);
      continue;
    }
    assert.equal(
      JSON.parse(readFileSync(manifestPath, "utf8")).version,
      entry.version,
      `Installed version differs from the pinned one: ${path}`,
    );
  }
  assert(
    ["codemode-worker", "image-decode"].every((worker) =>
      compiled.some(({ path }) => path === `dist/bundle/${worker}.js`),
    ),
    "Package omitted one of its owned Workers.",
  );
  assert(
    readFileSync(join(installedDependencies, "quickjs-wasi", "quickjs.wasm")).equals(
      readFileSync(join(repository, "node_modules", "quickjs-wasi", "quickjs.wasm")),
    ),
    "Installed WASM differs from the fixed engine.",
  );
  assert((await cli(["--help"])).includes("Usage"), "Installed TUI help failed.");
  assert((await cli(["once", "--help"])).includes("Usage"), "Installed once help failed.");
  assert(
    (await cli(["--version"])).trim() === installedPackage.version,
    "Installed version output differs from the package version.",
  );

  const skillRoot = join(projectA, "release-check");
  mkdirSync(skillRoot);
  writeFileSync(
    join(skillRoot, "SKILL.md"),
    "---\nname: release-check\ndescription: Release checks\n---\nRun all checks.\n",
  );
  writeFileSync(join(projectA, "release-review.md"), "Review the current release.");
  writeFileSync(
    join(projectA, "sdk-extension.mjs"),
    `
import { Type } from "@sinclair/typebox";

export default ({ log }) => {
  let firstSelection = true;
  const note = (kind) => log.append({ type: "ext/event", at: "t", source: "package-check", kind, payload: {} });
  return {
    tools: [{
      name: "release_check", description: "Check the release.", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text", text: "Release verified" }] }; },
    }],
    onLifecycle(event) {
      if (event.type === "session_start" || event.type === "session_shutdown") note(event.type);
    },
    onResourcesDiscover() {
      note("discover");
      return { skillPaths: ["release-check"], promptPaths: ["release-review.md"] };
    },
    onBeforeOperation(event) {
      if (event.action === "select" && firstSelection) {
        firstSelection = false;
        return { action: "veto" };
      }
    },
    dispose() { note("dispose"); },
  };
};
`,
  );
  // 编译器来自构建工具链；模块和声明只能从仓外 consumer 的安装目录解析。
  writeFileSync(
    join(consumer, "sdk.mts"),
    `
import { createSessionHost, EventLog, type Provider, TaskSessions } from "clarook";

const provider: Provider = {
  model: "local",
  async complete(input, tools, options) {
    options?.onStream?.({ type: "text/delta", delta: "SDK" });
    if (!input.messages.some(m => m.role === "user" && m.content === "Run the SDK")) {
      throw new Error("SDK prompt missing");
    }
    if (!input.messages.some(m => m.role === "system" && m.content === "Keep my saved instructions.")) throw new Error("Project startup overwrote the saved system");
    if (!tools.some(tool => tool.name === "release_check")) throw new Error("Missing project tool");
    const result = input.messages.find(m => m.role === "tool");
    if (!result) return { text: "", stopReason: "tool", toolCalls: [{ id: "release-check", name: "release_check", args: {} }] };
    if (!JSON.stringify(result.content).includes("Release verified")) throw new Error("Project tool failed");
    return { text: "SDK complete", stopReason: "end", toolCalls: [] };
  },
};
const log = new EventLog();
const initial = log.append({ type: "session/start", at: "t", model: "local", system: "Initial instructions" });
log.append({ type: "context/edit", at: "t", target: initial, field: "system", value: "Keep my saved instructions." });
const notices: string[] = [];
const host = await createSessionHost({
  log, tasks: new TaskSessions(log), provider, tools: [], onContinuationError(error) { throw error; },
  extensions: { cwd: ${JSON.stringify(projectA)}, paths: ["./sdk-extension.mjs"] },
  compaction: { window: 100000, strategy: async () => { throw new Error("Vetoed strategy ran"); } },
  beforeOperationHandlers: [{ source: "review", handler(event) {
    if (event.action === "summarize") return { action: "replace", summary: { text: "SDK review complete." } };
  } }],
  beforeCompaction(input) { return input.boundary === "manual" ? { action: "veto" } : undefined; },
  onCompaction(notice) { if (notice.phase === "end") notices.push(notice.status); },
  onRun(notice) { if (notice.phase === "end") notices.push(notice.purpose); },
  onStream(update) { if (update.type === "text/delta") notices.push(update.delta); },
});
let reply: string | undefined;
const unsubscribe = host.subscribe(event => {
  if (event.type === "assistant/message") reply = event.text;
});
try {
  if (!host.resources.skills.some(skill => skill.name === "release-check") || !host.resources.templates.some(template => template.name === "release-review")) throw new Error("Startup returned before resource discovery finished");
  await host.prompt("Run the SDK");
  if (reply !== "SDK complete") throw new Error("SDK response missing");
  await host.compact("Keep the decision");
  if (!["SDK", "turn", "compact", "vetoed"].every(value => notices.includes(value))) throw new Error("Missing SDK lifecycle notification: " + notices.join(", "));
  const position = host.historyPositions().find(node => node.current);
  if (!position) throw new Error("SDK history position missing");
  host.setHistoryLabel(position.event, "Verified reply");
  const start = host.historyPositions()[0];
  if (!start) throw new Error("SDK route origin missing");
  const { input } = host.previewHistory(start.event);
  if (input.messages.some(message => message.role === "assistant")) throw new Error("Wrong SDK preview");
  const summary = await host.summarizeHistory(start.event);
  const saved = host.events.at(-1);
  if (summary.status !== "accepted" || saved?.type !== "context/branch" || saved.extensionSource !== "review" || saved.summary !== "SDK review complete.") throw new Error("SDK extension summary missing");
  const veto = await host.selectHistory(start.event);
  if (veto.status !== "vetoed" || !veto.source.endsWith("sdk-extension.mjs")) throw new Error("Project navigation veto missing");
  const selected = await host.selectHistory(start.event);
  if (selected.status !== "accepted") throw new Error("SDK selection was not accepted");
  if (!host.historyPositions().some(node => node.current && node.event === start.event)) throw new Error("SDK route selection missing");
  const nextFile = ${JSON.stringify(join(projectB, "sdk-target.jsonl"))};
  const targetLog = EventLog.create([{ type: "session/start", at: "t", model: "second", system: "Use project B" }], { filePath: nextFile });
  await targetLog.checkpoint();
  targetLog.recording?.dispose();
  const switched = await host.switchSession(nextFile, (opened, signal) => {
    if (opened.path !== nextFile || signal.aborted) throw new Error("Wrong destination");
    return {
      tools: [], onContinuationError(error) { throw error; },
      provider: {model:"second", async complete(input, tools) {
        if (tools.length || !input.messages.some(m => m.role === "system" && m.content === "Use project B"))
          throw new Error("Wrong target tools or system");
        return {text:"Destination reply",stopReason:"end",toolCalls:[]};
      }},
    };
  });
  if (switched.status !== "accepted" || host.resources.skills.length) throw new Error("SDK switch failed");
  await host.prompt("Check project B");
  if (String(reply) !== "Destination reply") throw new Error("SDK subscription did not move");
} finally {
  unsubscribe();
  await host.close();
}
await host.close();
const lifecycle = log.events.flatMap(event => event.type === "ext/event" && event.source === "package-check" ? [event.kind] : []);
if (lifecycle.join(",") !== "session_start,discover,session_shutdown,dispose") throw new Error("Incorrect project lifecycle: " + lifecycle.join(","));
`,
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, module: "NodeNext", target: "ES2022", types: [] },
      files: ["sdk.mts"],
    }),
  );
  await execute(
    process.execPath,
    [join(repository, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
    { cwd: consumer, env },
  );
  await execute(process.execPath, ["sdk.mjs"], { cwd: consumer, env });
  // 示例按手册给作者的那条命令检查类型:复制到包外,只有安装目录里的声明可用;@types/node 取自构建工具链。
  const authored = join(consumer, "authored");
  mkdirSync(authored);
  for (const name of extensionExamples)
    copyFileSync(join(installedExamples, "extensions", name), join(authored, name));
  copyFileSync(join(installedExamples, "sdk", "run-turn.mts"), join(consumer, "run-turn.mts"));
  await execute(
    process.execPath,
    [
      join(repository, "node_modules/typescript/bin/tsc"),
      ...["--noEmit", "--strict", "--target", "es2022", "--module", "preserve", "--types", "node"],
      ...["--typeRoots", join(repository, "node_modules/@types")],
      ...extensionExamples.map((name) => join(authored, name)),
      join(consumer, "run-turn.mts"),
    ],
    { cwd: consumer, env },
  ).catch((error) => {
    throw new Error(`Examples do not type-check against the package:\n${error.stdout}`);
  });
  // 缺省宿主:包外十行脚本只用包的公开入口,按配置与凭据文件选本机假模型,用内置 read 走完一轮,不手写工具。
  const defaultProject = join(consumer, "default-project");
  mkdirSync(defaultProject);
  writeFileSync(join(defaultProject, "README.md"), "DEFAULT_SESSION_README\n");
  writeFileSync(
    join(consumer, "default-session.mjs"),
    `import { createDefaultSessionHost } from "clarook";
const { host, model, tools, sessionFile } = await createDefaultSessionHost();
let reply = "";
host.subscribe((event) => { if (event.type === "assistant/message") reply = event.text; });
try { await host.prompt("Summarize the README."); } finally { await host.close(); }
const reads = host.events.filter((e) => e.type === "tool/executed" && e.name === "read" && !e.isError).length;
if (model !== "fake/fake-agent" || !tools.includes("bash") || reads !== 2 || !reply.includes("DEFAULT_SESSION_README"))
  throw new Error(\`default session failed: \${JSON.stringify({ model, tools, reads, reply })}\`);
console.log(JSON.stringify({ model, tools, reads, sessionFile }));
`,
  );
  const fakePort = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  const fakeKey = "sk-fake-package-default-0000";
  const defaultEnv = {
    ...env,
    CLAROOK_CONFIG: join(root, "default-config.json"),
    CLAROOK_CREDENTIALS: join(root, "default-credentials.json"),
  };
  writeFileSync(defaultEnv.CLAROOK_CREDENTIALS, JSON.stringify({ fake: { apiKey: fakeKey } }));
  writeFileSync(
    defaultEnv.CLAROOK_CONFIG,
    JSON.stringify({
      default: "fake/fake-agent",
      providers: {
        fake: {
          protocol: "openai",
          baseUrl: `http://127.0.0.1:${fakePort}`,
          models: [{ name: "fake-agent", contextWindow: 128000, maxTokens: 1000 }],
          retry: { maxRetries: 0 },
        },
      },
      defaults: { checkUpdates: false, prompt: { sections: [] } },
    }),
  );
  const fake = spawn(
    process.execPath,
    [join(repository, "scripts", "fake-model.mjs"), String(fakePort)],
    { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
  );
  try {
    await new Promise((resolve, reject) => {
      fake.once("error", reject);
      fake.once("exit", (code) => reject(new Error(`Fake model exited with ${code}.`)));
      fake.stdout.on("data", (chunk) => {
        if (String(chunk).includes("127.0.0.1")) resolve();
      });
    });
    const ran = await execute(process.execPath, ["../default-session.mjs"], {
      cwd: defaultProject,
      env: defaultEnv,
      timeout: 60_000,
    });
    const opened = JSON.parse(ran.stdout.trim().split("\n").at(-1));
    assert(
      opened.sessionFile?.startsWith(env.CLAROOK_SESSIONS),
      "Default session file is outside the sessions directory.",
    );
    assert(
      !readFileSync(opened.sessionFile, "utf8").includes(fakeKey) &&
        !ran.stdout.includes(fakeKey) &&
        !ran.stderr.includes(fakeKey),
      "The API key reached the session file or the output.",
    );
    // SDK 示例照手册的用法:复制进装了包的项目,由 Node 直接运行。
    const example = await execute(process.execPath, ["../run-turn.mts"], {
      cwd: defaultProject,
      env: defaultEnv,
      timeout: 60_000,
    });
    assert(example.stdout.includes("DEFAULT_SESSION_README"), "SDK example run failed.");
  } finally {
    fake.kill();
  }
  // 已有低层集成通过原子路径加载，新增根入口后仍可按原方式使用。
  await execute(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { commandContext } from "clarook/dist/cli/extensions.js";
    import { Agent } from "clarook/dist/src/agent.js";
    import { EventLog } from "clarook/dist/src/log.js";
    import { prepareModel } from "clarook/dist/src/model.js";
    import { inProcessRunner, TaskSessions } from "clarook/dist/src/subagent.js";
  `,
    ],
    { cwd: consumer, env },
  );

  const markerA = "PACKAGE_ROOT_A_MARKER";
  const markerB = "PACKAGE_ATTACHMENT_B_MARKER";
  writeFileSync(join(projectA, "a.txt"), `${markerA}\n`);
  writeFileSync(join(projectA, "b.txt"), `${markerB}\n`);
  writeFileSync(join(projectB, "a.txt"), "WRONG_PROJECT_B\n");
  const requests = [];
  server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      const step = requests.length;
      const calls =
        step === 1
          ? [
              { name: "read", args: { path: "a.txt" } },
              { name: "grep", args: { pattern: markerB } },
              { name: "find_todos", args: { path: "a.txt", limit: "1" } },
            ]
          : step === 3
            ? [{ name: "read", args: { path: "a.txt" } }]
            : step === 5
              ? [
                  {
                    name: "codemode",
                    args: {
                      code: 'const value = await tools.read({path:"a.txt"}); store("__proto__",{selected:value.includes("PACKAGE_ROOT_A_MARKER"),phase:1}); text(load("__proto__"));',
                    },
                  },
                ]
              : step === 7
                ? [
                    {
                      name: "codemode",
                      args: {
                        code: 'const prior=load("__proto__"); if(prior?.phase!==1||prior.selected!==true)throw new Error("Saved store missing"); store("__proto__",{...prior,phase:2}); text(load("__proto__"));',
                      },
                    },
                  ]
                : step === 9
                  ? [
                      {
                        name: "codemode",
                        args: {
                          code: 'const prior=load("__proto__"); store("__proto__",undefined); text({deleted:load("__proto__")===undefined,prior});',
                        },
                      },
                    ]
                  : step === 11
                    ? [
                        {
                          name: "codemode",
                          args: { code: 'text({missing:load("__proto__")===undefined});' },
                        },
                      ]
                    : [];
      assert(step <= 12, "Unexpected extra model request.");
      const delta = calls.length
        ? {
            tool_calls: calls.map((call, index) => ({
              index,
              id: `package-${step}-${index}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          }
        : {
            content:
              step === 2
                ? "PACKAGE_FIRST_DONE"
                : step === 4
                  ? "PACKAGE_RESUME_DONE"
                  : "PACKAGE_CODEMODE_DONE",
          };
      const frames = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        {
          choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
      );
    } catch (error) {
      response.writeHead(500);
      response.end(error.message);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  writeFileSync(
    env.CLAROOK_CONFIG,
    JSON.stringify({
      default: "package-local/smoke",
      providers: {
        "package-local": {
          protocol: "openai",
          baseUrl: `http://127.0.0.1:${server.address().port}`,
          apiKey: "package-local-fixture",
          models: [{ name: "smoke", contextWindow: 128000, maxTokens: 1000 }],
          retry: { maxRetries: 0 },
        },
      },
      defaults: {
        prompt: { sections: [] },
        checkUpdates: false,
        plan: false,
        searchTools: true,
        subagent: false,
        compaction: "clear",
        compactionTrigger: "manual",
        facts: { date: false },
        tools: { disable: ["write", "edit", "bash", "glob", "fetch"] },
      },
    }),
  );
  // 打包后的 undici 只有 default 导出,从源码跑的测试碰不到:用安装好的命令行确认请求进了代理。代理一律拒绝,不出网。
  const tunnels = [];
  server.on("connect", (request, socket) => {
    tunnels.push(request.url);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  const proxied = await execute(
    process.execPath,
    [join(consumer, "node_modules", "clarook", "bin", "clarook.js"), "update", "--models"],
    {
      cwd: consumer,
      env: { ...env, HTTPS_PROXY: `http://127.0.0.1:${server.address().port}`, NO_PROXY: "" },
    },
  ).catch((error) => error);
  assert(tunnels.includes("models.dev:443"), `Packaged CLI ignored its proxy: ${proxied.stderr}`);
  const rpc = execute(
    process.execPath,
    [join(consumer, "node_modules", "clarook", "bin", "clarook.js"), "rpc"],
    {
      cwd: projectA,
      env,
      timeout: 30_000,
    },
  );
  rpc.child.stdin.end('{"type":"get_state","id":"installed"}\n');
  const rpcLines = (await rpc).stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const state = rpcLines.find((line) => line.type === "response" && line.id === "installed");
  assert(
    state?.success && state.data.model.id === "smoke" && !state.data.isStreaming,
    "Installed RPC state query failed.",
  );
  // 命令行是打包产物:扩展按包名导入的模块必须与命令行共用一份实例,否则类与模块状态各有两份。
  writeFileSync(
    join(projectA, "identity-extension.mjs"),
    `
import { EventLog } from "clarook";
export default ({ log }) => {
  if (!(log instanceof EventLog)) throw new Error("Extension loaded a second copy of Clarook");
  return {};
};
`,
  );
  const first = JSON.parse(
    await cli([
      "once",
      "Read and search @a.txt @b.txt",
      "--extension",
      "./identity-extension.mjs",
      // 示例直接从安装目录装载:TypeBox 与 defineTool 取自打包产物。
      ...extensionExamples.flatMap((name) => [
        "--extension",
        join(installedExamples, "extensions", name),
      ]),
      "--json",
    ]),
  );
  assert(
    first.ok &&
      first.text === "PACKAGE_FIRST_DONE" &&
      first.requests === 2 &&
      first.toolCalls === 3,
    "Installed read/grep turn failed.",
  );
  const prefix = readFileSync(first.sessionFile);
  const resumed = JSON.parse(
    await cli(
      ["once", "Read a.txt again from the saved root.", "--resume", first.sessionFile, "--json"],
      projectB,
    ),
  );
  assert(
    resumed.ok &&
      resumed.text === "PACKAGE_RESUME_DONE" &&
      resumed.sessionFile === first.sessionFile,
    "Second-process resume failed.",
  );
  const saved = readFileSync(first.sessionFile);
  assert(
    saved.subarray(0, prefix.length).equals(prefix) && saved.length > prefix.length,
    "Resume changed the saved event prefix.",
  );
  const directories = saved
    .toString("utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((event) => event.type === "session/directory");
  assert(
    directories.length > 0 && directories.every((event) => event.cwd === projectA),
    "Resume changed the session root.",
  );
  assert(requests.length === 4, "Expected four local model requests.");
  const initial = requests[0];
  const attached = initial.messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join("\n");
  assert(
    attached.includes(`<file name="a.txt">\n${markerA}`) &&
      attached.includes(`<file name="b.txt">\n${markerB}`),
    "Both attachments must reach the installed provider.",
  );
  assert.deepEqual(initial.tools.map((tool) => tool.function.name).sort(), [
    "find_todos",
    "grep",
    "read",
  ]);
  const results = requests[1].messages.filter((message) => message.role === "tool");
  assert(
    results.length === 3 &&
      results.some((message) => message.content === "No TODO or FIXME in a.txt.") &&
      results.some((message) => message.content.includes(markerA)) &&
      results.some((message) => message.content.includes(`b.txt:1:${markerB}`)),
    "Real read and native grep results did not return to the model.",
  );
  const restoredRead = requests[3].messages
    .filter((message) => message.role === "tool")
    .at(-1).content;
  assert(
    restoredRead.includes(markerA) && !restoredRead.includes("WRONG_PROJECT_B"),
    "Resumed read used the invoking directory.",
  );
  assert(
    requests[2].messages.some((message) => message.content === "PACKAGE_FIRST_DONE"),
    "Saved model history was not restored.",
  );
  const replay = await cli(["replay", first.sessionFile, "--messages"], projectB);
  assert(
    replay.includes(markerA) &&
      replay.includes(`b.txt:1:${markerB}`) &&
      replay.includes("PACKAGE_RESUME_DONE"),
    "Installed replay omitted saved results.",
  );
  // 只有安装后的真实执行能证明依赖Worker与WASM随发布制品可定位。
  const scripted = JSON.parse(
    await cli([
      "once",
      "Select the recorded marker using code.",
      "--codemode-availability",
      "on",
      "--json",
    ]),
  );
  assert(
    scripted.ok && scripted.text === "PACKAGE_CODEMODE_DONE",
    "Installed codemode turn failed.",
  );
  assert(requests.length === 6, "Expected two further local codemode requests.");
  const codeDefinition = requests[4].tools.find(
    (tool) => tool.function.name === "codemode",
  )?.function;
  assert(
    codeDefinition?.parameters?.properties?.code &&
      codeDefinition.description.includes("tools.<name>"),
    "Installed provider did not receive code instructions.",
  );
  const codeResults = requests[5].messages.filter((message) => message.role === "tool");
  assert(
    codeResults.length === 1 && JSON.parse(codeResults[0].content).selected === true,
    "Nested output leaked as extra provider tool messages.",
  );
  const scriptedEvents = readFileSync(scripted.sessionFile, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert(
    scriptedEvents.some((event) => event.type === "tool/call" && event.call.name === "read"),
    "Installed nested origin missing.",
  );
  assert(
    scriptedEvents.filter((event) => event.type === "tool/executed").length === 2,
    "Installed nested execution evidence missing.",
  );
  // 分进程续聊同时验证snapshot输入和成功写集输出的特殊键,而非只检查打包字节。
  for (const [expectedRequests, expectedValue] of [
    [8, { selected: true, phase: 2 }],
    [10, { deleted: true, prior: { selected: true, phase: 2 } }],
    [12, { missing: true }],
  ]) {
    const continued = JSON.parse(
      await cli(
        [
          "once",
          "Continue the saved code store check.",
          "--resume",
          scripted.sessionFile,
          "--codemode-availability",
          "on",
          "--json",
        ],
        projectB,
      ),
    );
    assert(
      continued.ok &&
        continued.text === "PACKAGE_CODEMODE_DONE" &&
        continued.sessionFile === scripted.sessionFile,
      "Installed code store resume failed.",
    );
    assert(requests.length === expectedRequests, "Unexpected code store request count.");
    const lastResult = requests
      .at(-1)
      .messages.filter((message) => message.role === "tool")
      .at(-1);
    assert.deepEqual(
      JSON.parse(lastResult.content),
      expectedValue,
      "Installed code store did not survive the expected set/load/delete transition.",
    );
  }
  const storeWrites = readFileSync(scripted.sessionFile, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((event) => event.type === "codemode/store");
  assert(
    storeWrites.length === 3 &&
      Object.hasOwn(storeWrites[0].set, "__proto__") &&
      Object.hasOwn(storeWrites[1].set, "__proto__"),
    "Installed store write facts lost a special key.",
  );
  assert.deepEqual(storeWrites[2].delete, ["__proto__"], "Installed store delete was not saved.");
  summary = {
    pass: true,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    packageFileCount: packed.files.length,
    packageBytes: packed.size,
    compiledFiles: compiled.length,
    localHttpRequests: requests.length,
    externalModelRequests: 0,
    costUsd: 0,
    results: [
      "installed-sdk-nodenext",
      "installed-sdk-esm-turn",
      "installed-sdk-navigation",
      "installed-sdk-lifecycle",
      "installed-sdk-project-resources",
      "installed-sdk-switch-session",
      "installed-default-session",
      "installed-core-imports",
      "installed-help",
      "pinned-registry-install",
      "installed-rpc-state",
      "installed-extension-identity",
      "installed-examples",
      "installed-dist-bytes",
      "installed-owned-runtime",
      "installed-fixed-wasm",
      "two-attachments",
      "read-native-grep",
      "saved-prefix",
      "resume-saved-root",
      "compiled-replay",
      "installed-worker-wasm",
      "nested-execution-evidence",
      "outer-only-model-result",
      "special-key-store-resume",
      "store-set-load-delete",
    ],
  };
} finally {
  try {
    if (server)
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
console.log(JSON.stringify(summary, null, 2));
