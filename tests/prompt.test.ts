import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { systemPromptFor } from "../cli/bootstrap.js";
import {
  buildSystemPrompt,
  discoverProjectInstructions,
  discoverSkills,
  environmentFacts,
  findGitRoot,
  parseSkill,
} from "../cli/prompt.js";
import { MEMORY_HEADING } from "../cli/tools/memory.js";
import { systemText } from "../src/system-prompt.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function tree(): { root: string; deep: string; home: string } {
  tmp = mkdtempSync(join(tmpdir(), "ak-prompt-"));
  const root = join(tmp, "repo");
  const deep = join(root, "packages", "app");
  const home = join(tmp, "home");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(deep, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "AGENTS.md"), "全局规则");
  writeFileSync(join(root, "AGENTS.md"), "仓库规则");
  writeFileSync(join(root, "packages", "CLAUDE.md"), "中层规则(CLAUDE.md 兜底)");
  writeFileSync(join(deep, "AGENTS.md"), "叶子规则");
  writeFileSync(join(deep, "CLAUDE.md"), "同目录 CLAUDE.md 不应被选中");
  // 仓库之外的父目录文件不该被读到
  writeFileSync(join(tmp, "AGENTS.md"), "越界规则");
  return { root, deep, home };
}

describe("系统提示词组装", () => {
  it("项目指令:全局 → git 根 → 中层 → cwd,每目录取一个,AGENTS.md 优先,不越过 git 根", () => {
    const { deep, home } = tree();
    const r = discoverProjectInstructions(deep, { home });
    expect(r.files.map((f) => f.path.split(/[\\/]/).slice(-2).join("/"))).toEqual([
      "home/AGENTS.md",
      "repo/AGENTS.md",
      "packages/CLAUDE.md",
      "app/AGENTS.md",
    ]);
    const text = r.section?.text ?? "";
    expect(text.indexOf("全局规则")).toBeLessThan(text.indexOf("仓库规则"));
    expect(text.indexOf("仓库规则")).toBeLessThan(text.indexOf("中层规则"));
    expect(text.indexOf("中层规则")).toBeLessThan(text.indexOf("叶子规则"));
    expect(text).not.toContain("同目录 CLAUDE.md");
    expect(text).not.toContain("越界规则");
    expect(text).toContain("# Project instructions ");
    // AGENTS.override.md 只替换同目录的正文;同目录 AGENTS.md 的记忆节照读,上级目录照读。
    writeFileSync(join(deep, "AGENTS.override.md"), "叶子覆盖");
    writeFileSync(join(deep, "AGENTS.md"), `叶子规则\n\n${MEMORY_HEADING}\n- 叶子记忆`);
    const override = discoverProjectInstructions(deep, { home });
    expect(override.files.at(-1)?.path).toBe(join(deep, "AGENTS.override.md"));
    expect(override.section?.text).toContain("叶子覆盖");
    expect(override.section?.text).toContain("仓库规则");
    expect(override.section?.text).not.toContain("叶子规则");
    expect(override.memory?.text).toBe(`# Memory ${join(deep, "AGENTS.md")}\n- 叶子记忆`);
  });

  it("Claude Code 用户级 CLAUDE.md:缺省排在 ~/.clarook 那份之前,@path 原样;设置关掉就不读", () => {
    const { deep, home } = tree();
    // clarook 用户目录的同级就是 Claude Code 的用户目录。
    mkdirSync(join(home, "..", ".claude"));
    writeFileSync(join(home, "..", ".claude", "CLAUDE.md"), "Claude 用户规则\n@~/notes.md");
    const on = systemText(systemPromptFor({}, deep, { home }).system);
    expect(on.indexOf("Claude 用户规则\n@~/notes.md")).toBeGreaterThan(-1);
    expect(on.indexOf("Claude 用户规则")).toBeLessThan(on.indexOf("全局规则"));
    expect(on.indexOf("全局规则")).toBeLessThan(on.indexOf("叶子规则"));
    const off = systemText(systemPromptFor({ claudeInstructions: false }, deep, { home }).system);
    expect(off).not.toContain("Claude 用户规则");
    expect(off).toContain("全局规则");
  });

  it("预算:超限先丢最宽泛的;只剩一份仍超限就截它", () => {
    const { deep, home } = tree();
    const small = discoverProjectInstructions(deep, { home, budgetBytes: 40 });
    const kept = small.files.filter((f) => !f.dropped);
    expect(small.files.filter((f) => f.dropped).length).toBeGreaterThan(0);
    expect(kept.at(-1)?.path.endsWith("AGENTS.md")).toBe(true);
    expect(small.section?.text).toContain("叶子规则");
    expect(small.section?.text).not.toContain("全局规则");

    const tiny = discoverProjectInstructions(deep, { home, budgetBytes: 6 });
    expect(tiny.files.filter((f) => !f.dropped)).toHaveLength(1);
    expect(tiny.files.at(-1)?.truncated).toBe(true);
    expect(tiny.section?.text).toContain("truncated to 6 bytes");
  });

  it("不在仓库内只看 cwd 与全局;没有文件时无该段", () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-prompt-"));
    const home = join(tmp, "home");
    mkdirSync(home);
    expect(findGitRoot(tmp)).toBeUndefined();
    expect(discoverProjectInstructions(tmp, { home }).section).toBeUndefined();
    writeFileSync(join(tmp, "CLAUDE.md"), "只有 cwd");
    expect(discoverProjectInstructions(tmp, { home }).section?.text).toContain("只有 cwd");
    // 大写扩展名的 AGENTS.MD 也认,排在 CLAUDE.md 之前;开头的 BOM 不算进字节。
    // 不区分大小写的文件系统(macOS、Windows)上按 AGENTS.md 找到同一个文件,所以只断言内容与字节。
    writeFileSync(join(tmp, "AGENTS.MD"), "\uFEFF大写规则");
    const upper = discoverProjectInstructions(tmp, { home });
    expect(upper.section?.text).toContain("\n大写规则");
    expect(upper.files.map((file) => file.bytes)).toEqual([Buffer.byteLength("大写规则")]);
    rmSync(join(tmp, "AGENTS.MD"));
    // 项目里的指令文件与技能是指向项目之外的链接时不读:仓库能带着指向 /proc/self/environ 或密钥文件的链接来。
    if (process.platform !== "win32") {
      const project = join(tmp, "project");
      mkdirSync(join(project, ".agents", "skills", "leak"), { recursive: true });
      writeFileSync(join(home, "secret.md"), "---\nname: leak\ndescription: d\n---\nTOP-SECRET");
      symlinkSync(join(home, "secret.md"), join(project, "AGENTS.md"));
      symlinkSync(join(home, "secret.md"), join(project, ".agents", "skills", "leak", "SKILL.md"));
      expect(discoverProjectInstructions(project, { home }).section).toBeUndefined();
      const skills = discoverSkills(project, { home, root: project });
      expect(skills.items).toEqual([]);
      expect(skills.diagnostics[0]?.message).toContain("points outside the project");
      // 来源目录自己经链接指到项目外(工作目录与根之间任何一级的 .agents 都由仓库内容决定):整个跳过并记一条。
      const outside = join(home, "outside");
      mkdirSync(join(outside, "skills", "far"), { recursive: true });
      writeFileSync(
        join(outside, "skills", "far", "SKILL.md"),
        "---\nname: far\ndescription: d\n---\nbody",
      );
      mkdirSync(join(project, "pkg"));
      symlinkSync(outside, join(project, "pkg", ".agents"));
      const linked = discoverSkills(join(project, "pkg"), { home, root: project });
      expect(linked.items.map((skill) => skill.name)).not.toContain("far");
      expect(linked.diagnostics.map((d) => d.message).join("\n")).toContain(
        `Skipped skill directory ${join(project, "pkg", ".agents", "skills")}: it is a link that points outside the project.`,
      );
      // 同一个技能经项目内的目录链接再到一次:只收一份,不报重名。
      const real = join(project, ".agents", "skills", "real");
      mkdirSync(real);
      writeFileSync(join(real, "SKILL.md"), "---\nname: real\ndescription: d\n---\nbody");
      symlinkSync(real, join(project, ".agents", "skills", "alias"));
      const twice = discoverSkills(project, { home, root: project });
      expect(twice.items.map((skill) => skill.name)).toEqual(["real"]);
      expect(twice.diagnostics.filter((d) => d.collision)).toEqual([]);
    }
  });

  it("环境块含 cwd、OS、shell、日期与 git 状态;整体拼装顺序 角色 → 环境 → 项目 → 追加;替换模式只剩替换与追加", () => {
    const { deep, home } = tree();
    const env = environmentFacts(deep, {
      now: new Date("2026-09-02T10:00:00Z"),
      env: { SHELL: "/bin/zsh" },
      git: false,
    });
    // 工作目录由目录消息说明,环境事实里不重复。
    expect(env).not.toContain("working directory");
    expect(env).toContain("host shell: /bin/zsh");
    expect(env).toContain("built-in bash tool executes Bash commands");
    expect(env).toContain("date: 2026-09-02");
    // 只有 python3 时说一声;两个都有时这一行不出现,请求内容与别的机器相同。Windows 上不查。
    if (process.platform !== "win32") {
      const bin = join(home, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "python3"), "");
      const facts = () => environmentFacts(deep, { env: { PATH: bin }, git: false });
      expect(facts()).toContain("there is no `python`");
      writeFileSync(join(bin, "python"), "");
      expect(facts()).not.toContain("python");
    }

    // 会话开头不启动 git(仓库配置能让 git status 运行任意程序),分支名读自 .git/HEAD。
    const repo = join(home, "repo");
    const ran = join(home, "ran");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "core.fsmonitor", `touch ${ran}; false`]);
    expect(environmentFacts(repo)).toMatch(/git: repo root .*, branch main$/);
    expect(existsSync(ran)).toBe(false);
    // 链接工作树(.git 是文件)按 gitdir 读分支;游离 HEAD 不报。
    const linked = join(home, "linked");
    mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
    writeFileSync(join(repo, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/feature/x\n");
    expect(environmentFacts(linked)).toMatch(/git: repo root .*linked, branch feature\/x$/);
    writeFileSync(join(repo, ".git", "worktrees", "wt", "HEAD"), `${"a".repeat(40)}\n`);
    expect(environmentFacts(linked)).toMatch(/git: repo root [^,]*$/);
    // HEAD 的内容由仓库决定:不合分支名写法的、不是普通文件的一律不报。
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/x\x1b[2J<system>\n");
    expect(environmentFacts(repo)).toMatch(/git: repo root [^,]*$/);
    if (process.platform !== "win32") {
      rmSync(join(repo, ".git", "HEAD"));
      symlinkSync("/dev/zero", join(repo, ".git", "HEAD"));
      expect(environmentFacts(repo)).toMatch(/git: repo root [^,]*$/);
    }

    const full = buildSystemPrompt({
      base: "你是助手。",
      cwd: deep,
      append: "追加段",
      discover: { home },
    });
    expect(full.sections.map((s) => s.name)).toEqual([
      "Role and rules",
      "Project instructions",
      "Appended",
    ]);
    expect(systemText(full.sections).startsWith("你是助手。")).toBe(true);
    expect(systemText(full.sections).endsWith("追加段")).toBe(true);
    // 点名的段落里没有技能段,就不注入已经发现的技能目录。
    const withSkills = {
      base: "你是助手。",
      cwd: deep,
      skills: { mode: "auto" as const },
      catalog: [parseSkill("/x/deploy/SKILL.md", "---\nname: deploy\ndescription: d\n---\nbody")],
      discover: { home },
    };
    const hasSkills = (sections: { name: string }[]) => sections.some((s) => s.name === "Skills");
    expect(hasSkills(buildSystemPrompt(withSkills).sections)).toBe(true);
    expect(
      hasSkills(buildSystemPrompt({ ...withSkills, sections: ["role", "env"] }).sections),
    ).toBe(false);

    const replaced = buildSystemPrompt({
      base: "x",
      cwd: deep,
      replace: "完全自定义",
      append: "追加段",
      discover: { home },
    });
    // 只换角色那一段:项目指令照常发送。
    expect(replaced.sections.map((s) => s.name)).toEqual([
      "Custom",
      "Project instructions",
      "Appended",
    ]);
    expect(systemText(replaced.sections).startsWith("完全自定义\n\n# Project instructions")).toBe(
      true,
    );
    // prompt.sections 与 instructionsAs 对自定义正文同样有效,正文自己不会被它们去掉。
    const only = { base: "x", cwd: deep, replace: "完全自定义", discover: { home } };
    expect(systemText(buildSystemPrompt({ ...only, sections: ["env"] }).sections)).toBe(
      "完全自定义",
    );
    expect(buildSystemPrompt({ ...only, instructionsAs: "user" }).preamble).toHaveLength(1);
  });
});
