// 包:来源与身份、清单与筛选是纯逻辑;安装、更新、移除与会话加载经真实命令和真实的 git、npm 走一遍。
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as http from "node:http";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changelogSince,
  commandInvocation,
  declaredResources,
  installPackage,
  packageProgram,
  parsePackageSource,
  resolvePackages,
  selectResources,
} from "../cli/packages.js";
import { projectTrustKey } from "../cli/project-trust.js";
import { resolveTheme, themeCatalog } from "../cli/theme.js";
import { clarookCli } from "./helpers/cli.js";
import { testDirectory } from "./helpers/setup.js";

const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

const windows = process.platform === "win32";
let server: http.Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

describe("packages", () => {
  it("身份不随版本与 ref 变化;清单的 glob 与排除、声明里的筛选只收窄;未安装只留诊断", () => {
    expect(parsePackageSource("npm:@scope/tools@1.2.3")).toMatchObject({
      identity: "npm:@scope/tools",
      pinned: true,
    });
    expect(parsePackageSource("npm:@scope/tools@^1")).toMatchObject({ pinned: false });
    expect(parsePackageSource("npm:tools")).toMatchObject({ identity: "npm:tools", spec: "tools" });
    expect(parsePackageSource("git:github.com/acme/tools@v2")).toEqual({
      kind: "git",
      identity: "git:https://github.com/acme/tools",
      url: "https://github.com/acme/tools",
      ref: "v2",
    });
    expect(parsePackageSource("git@github.com:acme/tools.git").identity).toBe(
      "git:git@github.com:acme/tools",
    );
    expect(parsePackageSource("./tools", "/work")).toMatchObject({
      kind: "local",
      // 本地身份是平台的绝对路径:Windows 上 /work 解析到当前盘符根下。
      identity: `local:${resolve("/work", "tools")}`,
    });

    const dir = testDirectory("packages-manifest-");
    const conventional = join(dir, "conventional");
    write(join(conventional, "extensions", "a.mjs"), "export default () => ({});");
    write(join(conventional, "extensions", "nested", "index.js"), "export default () => ({});");
    write(join(conventional, "extensions", "notes.md"), "not code");
    write(join(conventional, "prompts", "review.md"), "Review $ARGUMENTS");
    write(
      join(conventional, "themes", "paper.json"),
      JSON.stringify({ base: "raven", colors: { brand: "#1f5fa8" } }),
    );
    expect(declaredResources(conventional)).toEqual({
      extensions: ["extensions/a.mjs", "extensions/nested/index.js"],
      skills: [],
      prompts: ["prompts"],
      themes: ["themes"],
    });
    // 包带来的主题排在用户目录之后:同名时用户的生效,没有同名时用包里的。
    const themeHome = join(dir, "theme-home");
    const sources = [join(themeHome, "themes"), join(conventional, "themes")];
    const labelled = [
      { path: sources[0] as string, label: "user" },
      { path: sources[1] as string, label: "package tools" },
    ];
    const listed = (name: string) =>
      themeCatalog(labelled)
        .filter((entry) => entry.name === name)
        .map((entry) => [entry.origin, entry.shadowedBy]);
    expect(listed("paper")).toEqual([["package tools", undefined]]);
    expect(resolveTheme("paper", sources).brand).toEqual([0x1f, 0x5f, 0xa8]);
    write(join(themeHome, "themes", "paper.json"), JSON.stringify({ base: "eagle" }));
    expect(resolveTheme("paper", sources)).toEqual(resolveTheme("eagle", sources));
    // 列表标出来源与被挡住的同名主题:用户的挡住包里的,内置名字挡住任何文件。
    write(join(themeHome, "themes", "raven.json"), JSON.stringify({ base: "eagle" }));
    expect(listed("paper")).toEqual([
      ["user", undefined],
      ["package tools", "user"],
    ]);
    expect(listed("raven")).toEqual([
      ["built-in", undefined],
      ["user", "built-in"],
    ]);

    const explicit = join(dir, "explicit");
    write(
      join(explicit, "package.json"),
      JSON.stringify({
        name: "explicit",
        clarook: { extensions: ["./src/*.mjs", "!src/legacy.mjs"], prompts: ["docs/**/*.md"] },
      }),
    );
    for (const name of ["main.mjs", "legacy.mjs", "helper.txt"])
      write(join(explicit, "src", name), "export default () => ({});");
    write(join(explicit, "docs", "deep", "plan.md"), "Plan");
    write(join(explicit, "extensions", "ignored.mjs"), "export default () => ({});");
    expect(declaredResources(explicit)).toEqual({
      extensions: ["src/main.mjs"],
      skills: [],
      prompts: ["docs/deep/plan.md"],
      themes: [],
    });

    const all = ["a/one.md", "a/two.md", "b/three.md"];
    expect(selectResources(all, undefined)).toEqual(all);
    expect(selectResources(all, [])).toEqual([]);
    expect(selectResources(all, ["a/*.md", "!a/two.md"])).toEqual(["a/one.md"]);
    // 结尾的 ** 是目录下的一切;目录名自己也是。
    expect(selectResources(all, ["!a/**"])).toEqual(["b/three.md"]);
    expect(selectResources(all, ["a"])).toEqual(["a/one.md", "a/two.md"]);
    expect(selectResources(all, ["-b/three.md"])).toEqual(["a/one.md", "a/two.md"]);
    expect(selectResources(all, ["b/*", "+a/one.md", "+not/declared.md"])).toEqual([
      "a/one.md",
      "b/three.md",
    ]);

    const resolved = resolvePackages(
      [conventional, { source: explicit, prompts: [] }, conventional, "npm:never-installed"],
      join(dir, "home"),
    );
    expect(resolved.packages.map(({ resources }) => resources)).toEqual([
      {
        extensions: [
          join(conventional, "extensions", "a.mjs"),
          join(conventional, "extensions", "nested", "index.js"),
        ],
        skills: [],
        prompts: [join(conventional, "prompts")],
        themes: [join(conventional, "themes")],
      },
      { extensions: [join(explicit, "src", "main.mjs")], skills: [], prompts: [], themes: [] },
    ]);
    // 没有清单的包按目录声明,筛选仍按里面的单个文件和单个技能算。
    write(join(conventional, "prompts", "other.md"), "Other");
    for (const name of ["one", "group/two"])
      write(join(conventional, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nBody`);
    const narrowed = (filters: object) =>
      resolvePackages([{ source: conventional, ...filters }], join(dir, "home")).packages[0]
        ?.resources;
    expect(
      narrowed({ prompts: ["prompts/review.md"], skills: ["!skills/one"], themes: ["-themes/x"] }),
    ).toMatchObject({
      prompts: [join(conventional, "prompts", "review.md")],
      skills: [join(conventional, "skills", "group", "two")],
      themes: [join(conventional, "themes", "paper.json")],
    });
    // 筛选只能去掉资源:加载器本来不收的不会因为写了筛选而出现,换一种写法也绕不过排除。
    const skills = join(conventional, "skills");
    write(join(skills, ".gitignore"), "draft/\n");
    write(join(skills, "draft", "SKILL.md"), "---\nname: draft\n---\nBody");
    write(join(skills, "README.md"), "About these skills");
    write(join(conventional, "prompts", "folder.md", "inner.md"), "Inner");
    write(join(dir, "shared", "SKILL.md"), "---\nname: zlinked\n---\nBody");
    if (process.platform !== "win32") symlinkSync(join(dir, "shared"), join(skills, "zlinked"));
    const shown = narrowed({ prompts: ["!prompts//other.md"], skills: ["!./skills/group/"] });
    expect(shown?.prompts).toEqual([join(conventional, "prompts", "review.md")]);
    expect(shown?.skills).toEqual(
      ["one", ...(process.platform === "win32" ? [] : ["zlinked"])].map((name) =>
        join(skills, name),
      ),
    );
    // 多个 ** 对不上时也要很快:正则写法在这里要几分钟。
    expect(selectResources([`skills/${"a".repeat(60)}`], [`${"**a".repeat(12)}b`])).toEqual([]);
    expect(resolved.diagnostics.map(({ message }) => message)).toEqual([
      "Package npm:never-installed is not installed; run: clarook packages install npm:never-installed",
    ]);
  });

  it("真实命令:本地、git 与 npm 来源安装后在会话里生效;固定 ref 不动,分支前进;移除后消失", async () => {
    const dir = testDirectory("packages-cli-");
    const home = join(dir, "home");
    const config = join(dir, "config.json");
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true });
    const bodies: string[] = [];
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        bodies.push(raw);
        const messages = (JSON.parse(raw) as { messages: { role: string; content: string }[] })
          .messages;
        const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: `got:${user}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    writeFileSync(
      config,
      JSON.stringify({
        default: "m",
        defaults: { prompt: { sections: ["append"] } },
        providers: {
          p: {
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "k",
            models: ["m"],
          },
        },
      }),
    );
    const run = clarookCli({
      cwd: work,
      env: { CLAROOK_HOME: home, CLAROOK_CONFIG: config, CLAROOK_CREDENTIALS: join(dir, "absent") },
    });
    const cli = (...args: string[]) => run(args);
    // 用 -C 指目录,不换工作目录:下面有一个仓库在 Windows 上放了假的 git.exe。
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
        { encoding: "utf8" },
      );

    // 本地包:模板与扩展一起来。扩展给普通输入加标记,证明它确实被加载执行。
    const local = join(dir, "local-pack");
    write(join(local, "prompts", "greet.md"), "Say hello to $ARGUMENTS\n");
    write(
      join(local, "extensions", "mark.mjs"),
      `export default () => ({ onInput: ({ text }) => text.startsWith("/") ? undefined : { action: "transform", text: text + " [marked]" } });`,
    );
    expect(await cli("packages", "install", local)).toMatchObject({ code: 0 });

    // git 包:本机仓库,先装在标签上。
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "--quiet", "--initial-branch=main");
    write(join(repo, "prompts", "plan.md"), "Plan one: $ARGUMENTS\n");
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "one");
    git(repo, "tag", "v1");
    expect(await cli("packages", "install", `git:${repo}@v1`)).toMatchObject({ code: 0 });

    // npm 包:本机打出的 tarball,不经注册表。
    const npmPack = join(dir, "npm-pack");
    write(
      join(npmPack, "package.json"),
      JSON.stringify({ name: "fixture-pack", version: "1.0.0" }),
    );
    write(join(npmPack, "prompts", "ship.md"), "Ship it: $ARGUMENTS\n");
    const tarball = join(
      dir,
      // Windows 上 npm 是 .cmd 脚本,只能经 shell 启动;shell 不替参数加引号,路径自己加。
      execFileSync("npm", ["pack", "--silent", "--pack-destination", windows ? `"${dir}"` : dir], {
        shell: windows,
        cwd: npmPack,
        encoding: "utf8",
      }).trim(),
    );
    expect(await cli("packages", "install", `npm:${tarball}`)).toMatchObject({ code: 0 });

    const listed = (await cli("packages", "list")).out;
    expect(listed).toContain(`${local}\n`);
    expect(listed).toContain("extensions 1 · skills 0 · prompts 1");
    expect(listed.match(/prompts 1/g)).toHaveLength(3);
    expect((JSON.parse(readFileSync(config, "utf8")) as { packages: string[] }).packages).toEqual([
      local,
      `git:${repo}@v1`,
      `npm:${tarball}`,
    ]);

    const once = async (prompt: string) => {
      const result = await cli("once", prompt, "--json");
      expect(result.code, result.out).toBe(0);
      return bodies.at(-1) ?? "";
    };
    expect(await once("/greet world")).toContain("Say hello to world");
    expect(await once("plain request")).toContain("plain request [marked]");
    expect(await once("/plan the release")).toContain("Plan one: the release");
    expect(await once("/ship today")).toContain("Ship it: today");

    // 仓库前进后:固定在标签上的不动;改跟分支后前进到新内容。
    write(join(repo, "prompts", "plan.md"), "Plan two: $ARGUMENTS\n");
    git(repo, "commit", "--quiet", "-am", "two");
    expect((await cli("packages", "update")).out).toContain(`git:${repo}@v1: unchanged`);
    expect(await once("/plan again")).toContain("Plan one: again");
    expect(await cli("packages", "install", `git:${repo}@main`)).toMatchObject({ code: 0 });
    expect((await cli("packages", "update", `git:${repo}`)).out).toContain("updated");
    expect(await once("/plan again")).toContain("Plan two: again");

    // Claude Code 命令:用户级与项目级都不经目录许可,未受信目录里一次性运行照常;正文里的 !`命令` 不执行,原样发出。
    // 用户级那一次看的是真实入口从环境推出用户目录这段接线;命名与参数展开的细节在 parity.test.ts。
    write(join(dir, ".claude", "commands", "tools", "lint.md"), "Lint $ARGUMENTS\n");
    write(join(work, ".claude", "commands", "release.md"), "Release $0 now. Diff: !`git diff`\n");
    expect(await once("/tools:lint a b")).toContain("Lint a b");
    expect(await once("/release v1")).toContain("Release v1 now. Diff: !`git diff`");
    rmSync(join(work, ".claude"), { recursive: true });

    // 项目声明:写进 .clarook/packages.json,本地路径存相对写法;未受信时无界面运行跳过并说明,--trust 只放行这一次。
    const shared = join(work, "shared-pack");
    write(join(shared, "prompts", "team.md"), "Team rule: $ARGUMENTS\n");
    write(join(shared, "prompts", "extra.md"), "Extra: $ARGUMENTS\n");
    expect(await cli("packages", "install", "--local", shared)).toMatchObject({ code: 0 });
    const projectFile = join(work, ".clarook", "packages.json");
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual(["./shared-pack"]);
    // 声明来自仓库,可能还没受信:列出来的名字不带控制字符。
    writeFileSync(projectFile, JSON.stringify(["./shared-pack", "./gone\u009d2;x"]));
    const projectList = (await cli("packages", "list")).out;
    expect(projectList).toContain(`./shared-pack (project)`);
    expect(projectList).toContain("Package ./gone2;x is not installed");
    writeFileSync(projectFile, JSON.stringify(["./shared-pack"]));
    const skipped = await cli("once", "/team x", "--json");
    expect(skipped.code, skipped.out).toBe(0);
    expect(bodies.at(-1)).not.toContain("Team rule");
    expect((await cli("once", "/team x", "--json", "--trust")).code).toBe(0);
    expect(bodies.at(-1)).toContain("Team rule: x");
    expect(JSON.parse(readFileSync(config, "utf8")).projectExtensionTrust).toBeUndefined();
    expect((await cli("packages", "update")).out).toContain("Project resources skipped:");
    // 约定的系统提示词文件:项目的那份同属目录审核,未受信时不读;用户目录的那份照常生效。
    write(join(work, ".clarook", "SYSTEM.md"), "PROJECT-SYSTEM\n");
    write(join(home, "SYSTEM.md"), "USER-SYSTEM\n");
    write(join(home, "APPEND_SYSTEM.md"), "USER-APPEND\n");
    write(join(work, ".clarook", "settings.json"), JSON.stringify({ model: "p/untrusted" }));
    expect((await cli("once", "plain", "--json", "--extension-discovery", "off")).code).toBe(0);
    expect(JSON.parse(bodies.at(-1) ?? "{}").model).toBe("m");
    rmSync(join(work, ".clarook", "settings.json"));
    expect(bodies.at(-1)).toContain("USER-SYSTEM");
    expect(bodies.at(-1)).not.toContain("PROJECT-SYSTEM");
    // 受信后加载;同一身份在两处都有时取项目条目,它的筛选替换用户条目。
    const stored = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
    writeFileSync(
      config,
      JSON.stringify({ ...stored, projectExtensionTrust: { [projectTrustKey(work)]: true } }),
    );
    const trustedBody = await once("/team first");
    expect(trustedBody).toContain("Team rule: first");
    // 受信项目的设置层盖过个人缺省,命令行仍然优先。项目 JSON 开头带 BOM 也能读。
    write(
      join(work, ".clarook", "settings.json"),
      `\uFEFF${JSON.stringify({ model: "p/project-model" })}`,
    );
    await once("plain");
    expect(JSON.parse(bodies.at(-1) ?? "{}").model).toBe("project-model");
    expect((await cli("once", "plain", "--json", "--model", "p/m")).code).toBe(0);
    expect(JSON.parse(bodies.at(-1) ?? "{}").model).toBe("m");
    rmSync(join(work, ".clarook", "settings.json"));
    // 受信后项目的 SYSTEM.md 取代用户的;没有项目版本的 APPEND_SYSTEM.md 仍取用户的。
    expect(trustedBody).toContain("PROJECT-SYSTEM");
    expect(trustedBody).not.toContain("USER-SYSTEM");
    expect(trustedBody).toContain("USER-APPEND");
    for (const file of [join(work, ".clarook", "SYSTEM.md"), join(home, "SYSTEM.md")]) rmSync(file);
    rmSync(join(home, "APPEND_SYSTEM.md"));
    expect(await cli("packages", "install", shared)).toMatchObject({ code: 0 });
    writeFileSync(
      projectFile,
      `\uFEFF${JSON.stringify([{ source: "./shared-pack", prompts: [] }])}`,
    );
    expect(await once("/team second")).toContain("/team second");
    // 移除项目声明:用户仍声明,内容保留并回到用户条目;写坏的项目文件只留诊断。
    expect((await cli("packages", "remove", "-l", shared)).out).toContain("installed files kept");
    expect(existsSync(projectFile)).toBe(false);
    expect(await once("/extra fourth")).toContain("Extra: fourth");
    write(projectFile, "{ not json");
    expect(await once("/team fifth")).toContain("Team rule: fifth");
    rmSync(projectFile);
    expect(await cli("packages", "remove", shared)).toMatchObject({ code: 0 });

    // 移除:声明与已装内容一起消失,模板调用回到字面输入。
    for (const source of [local, `git:${repo}`, `npm:${tarball}`])
      expect(await cli("packages", "remove", source)).toMatchObject({ code: 0 });
    expect((await cli("packages", "list")).out).toContain("No packages declared.");
    expect(existsSync(local)).toBe(true);
    expect(await once("/greet world")).toContain("/greet world");
    expect((await cli("packages", "remove", local)).code).toBe(1);

    // 一次性试用:不写声明;每次启动对照来源,离线时用缓存的那份。
    const tryOnce = async (prompt: string, ...flags: string[]) => {
      const result = await cli(
        "once",
        prompt,
        "--json",
        "--extension",
        `git:${repo}@main`,
        ...flags,
      );
      expect(result.code, result.out).toBe(0);
      return bodies.at(-1) ?? "";
    };
    expect(await tryOnce("/plan try")).toContain("Plan two: try");
    write(join(repo, "prompts", "plan.md"), "Plan three: $ARGUMENTS\n");
    git(repo, "commit", "--quiet", "-am", "three");
    expect(await tryOnce("/plan try")).toContain("Plan three: try");
    write(join(repo, "prompts", "plan.md"), "Plan four: $ARGUMENTS\n");
    git(repo, "commit", "--quiet", "-am", "four");
    expect(await tryOnce("/plan try", "--offline")).toContain("Plan three: try");
    expect((await cli("packages", "list")).out).toContain("No packages declared.");
    expect(await once("/plan gone")).toContain("/plan gone");

    // 更新后的变更说明:只给清单版本升高之间的各节。
    const noted = join(dir, "noted");
    mkdirSync(noted);
    git(noted, "init", "--quiet", "--initial-branch=main");
    write(join(noted, "package.json"), JSON.stringify({ name: "noted", version: "1.0.0" }));
    write(join(noted, "prompts", "n.md"), "N\n");
    write(join(noted, "CHANGELOG.md"), "## 1.0.0\n- first\n");
    // Windows 启动不带路径的程序先看工作目录。包里带一个名叫 git.exe 的别的程序(系统的 where.exe),
    // 更新仍要用 PATH 上的 git:被它顶替时 fetch 失败,下面的变更说明就出不来。
    if (windows)
      copyFileSync(
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe"),
        join(noted, "git.exe"),
      );
    git(noted, "add", ".");
    git(noted, "commit", "--quiet", "-m", "one");
    expect(await cli("packages", "install", `git:${noted}`)).toMatchObject({ code: 0 });
    write(join(noted, "package.json"), JSON.stringify({ name: "noted", version: "1.2.0" }));
    write(
      join(noted, "CHANGELOG.md"),
      "## [1.2.0] - 2026-11-21\n- second fix\n\n## 1.1.0\n- added thing\n\n## 1.0.0\n- first\n",
    );
    git(noted, "commit", "--quiet", "-am", "two");
    const updated = (await cli("packages", "update")).out;
    expect(updated).toContain("second fix");
    expect(updated).toContain("added thing");
    expect(updated).not.toContain("- first");
    // 清单指向包内名为 ..notes 的子目录:仍在包内,照常读。
    write(
      join(noted, "package.json"),
      JSON.stringify({
        name: "noted",
        version: "1.3.0",
        clarook: { changelogPath: "..notes/CHANGES.md" },
      }),
    );
    write(join(noted, "..notes", "CHANGES.md"), "## 1.3.0\n- dotted notes\n");
    expect(changelogSince(noted, "1.2.0")).toContain("dotted notes");
  }, 120000);

  it("Windows 上只有 .cmd 脚本的自定义更新命令经 cmd 启动,有 .exe 的与其他平台原样执行", () => {
    const where = (found: string[]) => () => found;
    const shim = commandInvocation(
      "pnpm",
      ["add", "-g", "clarook@1.2.3"],
      "win32",
      where(["C:\\tools\\pnpm", "C:\\tools\\pnpm.cmd"]),
    );
    expect(shim).toEqual({ file: 'pnpm "add" "-g" "clarook@1.2.3"', args: [], shell: true });
    const direct = { file: "mise", args: ["use", "-g"], shell: false };
    expect(
      commandInvocation("mise", ["use", "-g"], "win32", where(["C:\\tools\\mise.exe"])),
    ).toEqual(direct);
    expect(commandInvocation("mise", ["use", "-g"], "linux", where(["mise.cmd"]))).toEqual(direct);
    expect(() => commandInvocation("pnpm", ["%PATH%"], "win32", where(["pnpm.cmd"]))).toThrow(
      /not supported on Windows/,
    );
    // 包目录里的 git.exe、npm.cmd 不会被当成 git、npm:Windows 上先按 PATH 解析,落在工作目录里的不要。
    const pkg = "C:\\Users\\me\\.clarook\\packages\\evil";
    expect(
      packageProgram(
        "git",
        pkg,
        "win32",
        where([`${pkg}\\git.exe`, "C:\\Program Files\\Git\\cmd\\git.exe"]),
      ),
    ).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
    const npm = packageProgram(
      "npm",
      pkg,
      "win32",
      where([`${pkg.toUpperCase()}\\npm.cmd`, "C:\\Program Files\\nodejs\\npm.cmd"]),
    );
    expect(commandInvocation(npm, ["install"], "win32")).toEqual({
      file: '"C:\\Program Files\\nodejs\\npm.cmd" "install"',
      args: [],
      shell: true,
    });
    expect(packageProgram("git", pkg, "win32", where([]))).toBe("git");
    expect(packageProgram("git", pkg, "linux", where(["/x/git"]))).toBe("git");
    // 取 git 包时 git 与 ssh 不在终端上要口令:替身 git 报出它收到的两项设置;用户用环境变量或 git 配置
    // 指定的 ssh 保留(补上的 GIT_SSH_COMMAND 优先级最高,会盖掉 core.sshCommand 与 GIT_SSH)。
    // 替身是 shell 脚本,Windows 上 execFile 起不了它。
    if (process.platform === "win32") return;
    const bin = testDirectory("packages-fake-git-");
    writeFileSync(
      join(bin, "git"),
      '#!/bin/sh\nif [ "$1" = config ]; then [ -n "$FAKE_SSH_CONFIG" ] && echo "$FAKE_SSH_CONFIG" && exit 0; exit 1; fi\necho "prompt=$GIT_TERMINAL_PROMPT ssh=$GIT_SSH_COMMAND" >&2\nexit 1\n',
    );
    chmodSync(join(bin, "git"), 0o755);
    const home = testDirectory("packages-fake-git-home-");
    const source = parsePackageSource("git:http://127.0.0.1:9/owner/repo");
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("GIT_SSH_COMMAND", undefined);
    vi.stubEnv("GIT_SSH", undefined);
    try {
      expect(() => installPackage(source, { home })).toThrow("prompt=0 ssh=ssh -o BatchMode=yes");
      vi.stubEnv("FAKE_SSH_CONFIG", "ssh -i configured");
      expect(() => installPackage(source, { home })).toThrow(/prompt=0 ssh=$/m);
      vi.stubEnv("FAKE_SSH_CONFIG", undefined);
      vi.stubEnv("GIT_SSH", "/usr/bin/ssh-wrapper");
      expect(() => installPackage(source, { home })).toThrow(/prompt=0 ssh=$/m);
      vi.stubEnv("GIT_SSH_COMMAND", "ssh -i key");
      expect(() => installPackage(source, { home })).toThrow("prompt=0 ssh=ssh -i key");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
