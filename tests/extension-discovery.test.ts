import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { discoverExtensions } from "../cli/extension-discovery.js";
import { themeSources } from "../cli/packages.js";
import {
  projectExtensionReview,
  projectExtensionsTrusted,
  trustProjectExtensions,
} from "../cli/project-trust.js";
import { loadConfig, updateConfig } from "../src/config.js";
import { testDirectory } from "./helpers/setup.js";

afterEach(() => vi.unstubAllEnvs());

const file = (path: string) =>
  writeFileSync(path, 'throw new Error("Discovery must not import modules");');

it("自动目录只发现支持入口,按来源排序并去掉物理重复,显式选择不受模式影响", () => {
  const base = testDirectory("extension-discovery-");
  const personal = join(base, "user", "extensions");
  const cwd = join(base, "project");
  const project = join(cwd, ".clarook", "extensions");
  vi.stubEnv("CLAROOK_HOME", join(base, "user"));
  for (const path of [
    personal,
    join(personal, "group"),
    join(personal, "deep", "nested"),
    join(personal, ".hidden"),
    join(personal, "node_modules"),
    project,
    join(project, "chosen"),
    join(project, "shared"),
    join(base, ".clarook", "extensions"),
  ])
    mkdirSync(path, { recursive: true });
  for (const path of [
    join(personal, "b.mjs"),
    join(personal, "a.js"),
    join(personal, "group", "index.ts"),
    join(personal, "group", "index.js"),
    join(personal, "group.js"),
    join(personal, "deep", "nested", "index.js"),
    join(personal, ".hidden", "index.js"),
    join(personal, "node_modules", "index.js"),
    join(personal, "ignored.txt"),
    join(project, "c.ts"),
    join(project, "chosen", "index.mjs"),
    join(project, "shared", "index.mjs"),
    join(base, ".clarook", "extensions", "ancestor.mjs"),
  ])
    file(path);
  symlinkSync(join(project, "chosen"), join(personal, "chosen"), "junction");
  symlinkSync(join(project, "shared"), join(personal, "shared"), "junction");
  const selected = join(project, "chosen", "index.mjs");
  const explicit = ["./.clarook/extensions/chosen/index.mjs", selected];
  const all = discoverExtensions(cwd, { explicit, entryCwd: cwd });
  expect(all.items).toEqual([
    { path: join(personal, "a.js"), source: "user" },
    { path: join(personal, "b.mjs"), source: "user" },
    { path: join(personal, "group.js"), source: "user" },
    { path: join(personal, "group", "index.ts"), source: "user" },
    { path: join(personal, "shared", "index.mjs"), source: "user" },
    { path: join(project, "c.ts"), source: "project" },
    { path: selected, source: "explicit" },
    { path: selected, source: "explicit" },
  ]);
  expect(all.diagnostics.map(({ path }) => path)).toEqual([
    join(personal, "chosen", "index.mjs"),
    selected,
    join(project, "shared", "index.mjs"),
  ]);
  expect(discoverExtensions(cwd, { mode: "user", explicit }).items).toEqual(
    all.items.filter(({ source }) => source !== "project"),
  );
  expect(discoverExtensions(cwd, { mode: "off", explicit }).items).toEqual(
    all.items.filter(({ source }) => source === "explicit"),
  );
});

it("目录许可持久保存精确canonical根,不继承祖先且不替代MCP审核", () => {
  const base = testDirectory("extension-trust-");
  const cwd = join(base, "project");
  const child = join(cwd, "child");
  const other = join(base, "other");
  const alias = join(base, "alias");
  for (const path of [cwd, child, other]) mkdirSync(path, { recursive: true });
  vi.stubEnv("CLAROOK_CREDENTIALS", join(base, "absent-credentials.json"));
  const before = loadConfig().config;
  const review = projectExtensionReview(cwd, [
    { path: join(cwd, "plugin.mjs"), source: "project" },
  ]);
  if (!review) throw new Error("Expected a project review");
  try {
    expect(projectExtensionsTrusted(review)).toBe(false);
    // 项目主题目录只在目录受信后进入主题的查找来源。
    const projectThemes = join(cwd, ".clarook", "themes");
    expect(themeSources([], base, cwd)).not.toContain(projectThemes);
    expect(
      projectExtensionReview(cwd, [{ path: "explicit.mjs", source: "explicit" }]),
    ).toBeUndefined();
    trustProjectExtensions(review);
    file(join(cwd, "plugin.mjs"));
    expect(projectExtensionsTrusted(review)).toBe(true);
    expect(themeSources([], base, cwd)).toContain(projectThemes);
    expect(loadConfig().config.projectExtensionTrust?.[review.root]).toBe(true);
    expect(loadConfig().config.mcp).toEqual(before.mcp);
    const nested = projectExtensionReview(child, [
      { path: join(child, "plugin.mjs"), source: "project" },
    ]);
    if (!nested) throw new Error("Expected a nested project review");
    expect(projectExtensionsTrusted(nested)).toBe(false);
    symlinkSync(cwd, alias, "junction");
    const linked = projectExtensionReview(alias, [
      { path: join(alias, "plugin.mjs"), source: "project" },
    ]);
    if (!linked) throw new Error("Expected a linked project review");
    expect(projectExtensionsTrusted(linked)).toBe(true);
    rmSync(alias);
    symlinkSync(other, alias, "junction");
    expect(() => projectExtensionsTrusted(linked)).toThrow("directory changed during review");
    expect(() => trustProjectExtensions(linked)).toThrow("directory changed during review");
    expect(loadConfig().config.projectExtensionTrust).toEqual({
      ...before.projectExtensionTrust,
      [review.root]: true,
    });
  } finally {
    updateConfig(() => before);
  }
});

it("缺失自动目录为空,非缺失IO故障保留来源诊断", () => {
  const base = testDirectory("extension-discovery-errors-");
  const cwd = join(base, "project");
  const home = join(base, "user");
  mkdirSync(cwd);
  mkdirSync(home);
  vi.stubEnv("CLAROOK_HOME", home);
  expect(discoverExtensions(cwd, { explicit: [] })).toEqual({ items: [], diagnostics: [] });
  const invalid = join(home, "extensions");
  file(invalid);
  const result = discoverExtensions(cwd, { explicit: [] });
  expect(result.items).toEqual([]);
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toMatchObject({ kind: "extension", path: invalid });
});
