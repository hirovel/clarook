import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { applyPreset } from "../cli/args.js";
import { extensionOptionsHelp, resolveExtensionArgs } from "../cli/extension-options.js";
import { importExtensionModules, loadExtensions } from "../cli/extensions.js";
import type { KernelConfig } from "../src/config.js";
import { EventLog } from "../src/log.js";
import { parseExtensionOptions } from "../src/settings.js";
import { testDirectory } from "./helpers/setup.js";

it("静态flag按CLI、预设、配置、声明解析，boolean不吞任务且根子实例复用同次声明", async () => {
  const cwd = testDirectory("extension-options-");
  const source = join(cwd, "options.mjs");
  const marker = join(cwd, "factory.json");
  const declarations = join(cwd, "declarations.json");
  writeFileSync(
    source,
    `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const declarations = ${JSON.stringify(declarations)};
    let reads = 0;
    writeFileSync(declarations, JSON.stringify({ imports: 1, reads }));
    export const flags = {
      enabled: { type: "boolean", default: false },
      label: { type: "string", default: "declared" },
      get fallback() {
        reads++;
        writeFileSync(declarations, JSON.stringify({ imports: 1, reads }));
        return { type: "string", default: reads === 1 ? "fallback" : "changed declaration" };
      },
      tag: { type: "string", default: "declared" },
    };
    export default (ctx) => {
      const marker = ${JSON.stringify(marker)};
      const count = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")).count + 1 : 1;
      writeFileSync(marker, JSON.stringify({ count, enabled: ctx.getFlag("enabled"), label: ctx.getFlag("label"), fallback: ctx.getFlag("fallback"), tag: ctx.getFlag("tag") }));
      return {};
    };
  `,
  );
  const config: KernelConfig = {
    default: "fake",
    providers: {},
    defaults: {
      extensions: ["./options.mjs"],
      extensionOptions: {
        "./options.mjs": { enabled: false, label: "configured", tag: "configured" },
      },
    },
    presets: {
      review: { extensionOptions: { "./options.mjs": { tag: "preset value" } } },
    },
  };
  const prepared = await importExtensionModules([source], cwd);
  const automatic = join(cwd, "automatic.mjs");
  writeFileSync(
    automatic,
    `export const flags = { automatic: { type: "boolean" } }; export default () => ({});`,
  );
  const modules = await importExtensionModules([automatic, source], cwd, prepared);
  const args = resolveExtensionArgs(
    ["--preset", "review", "--enabled", "task", "--label", "CLI label", "--", "--label=literal"],
    (values) => applyPreset(values, config, cwd),
    cwd,
    modules,
  );
  expect(args.rest).toEqual(["task", "--label=literal"]);
  expect(args.extensions).toEqual([source]);
  expect(args.extensionOptions?.[source]).toEqual({
    enabled: true,
    label: "CLI label",
    fallback: "fallback",
    tag: "preset value",
  });
  expect(existsSync(marker)).toBe(false);
  expect(extensionOptionsHelp(modules)).toContain("--enabled[=true|false]");
  expect(existsSync(marker)).toBe(false);
  const loaded = await loadExtensions(
    modules,
    { cwd, log: new EventLog() },
    {
      ...(args.extensionOptions && { extensionOptions: args.extensionOptions }),
    },
  );
  try {
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
      count: 1,
      enabled: true,
      label: "CLI label",
      fallback: "fallback",
      tag: "preset value",
    });
  } finally {
    await loaded.dispose();
  }
  const child = await loadExtensions(modules, { cwd, log: new EventLog() });
  try {
    expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({
      count: 2,
      fallback: "fallback",
      label: "declared",
    });
    expect(JSON.parse(readFileSync(declarations, "utf8"))).toEqual({ imports: 1, reads: 1 });
  } finally {
    await child.dispose();
  }
  const falseArgs = resolveExtensionArgs(
    ["--enabled=false", "--label", "", "task"],
    (values) => applyPreset(values, config, cwd),
    cwd,
    modules,
  );
  expect(falseArgs.extensionOptions?.[source]?.enabled).toBe(false);
  expect(falseArgs.extensionOptions?.[source]?.label).toBe("");
  expect(falseArgs.rest).toEqual(["task"]);
});

it("扩展flag的未知项、类型和内置或跨来源重名在工厂运行前报错", async () => {
  const cwd = testDirectory("extension-options-errors-");
  const source = join(cwd, "valid.mjs");
  writeFileSync(
    source,
    `export const flags = { enabled: { type: "boolean" }, label: { type: "string" } }; export default () => { throw new Error("factory must not run"); };`,
  );
  const modules = await importExtensionModules([source], cwd);
  const config = (options: unknown = {}): KernelConfig => ({
    default: "fake",
    providers: {},
    defaults: { extensions: [source], extensionOptions: parseExtensionOptions(options) },
  });
  for (const [argv, options, error] of [
    [["--missing"], {}, "unknown option"],
    [["--label"], {}, "requires a value"],
    [["--enabled=off"], {}, "takes true or false"],
  ] as const)
    expect(() =>
      resolveExtensionArgs(argv, (values) => applyPreset(values, config(options)), cwd, modules),
    ).toThrow(error);
  for (const [values, error] of [
    [{ enabled: "wrong type" }, "boolean"],
    [{ unknown: true }, "Unknown extension option"],
  ] as const)
    await expect(
      loadExtensions(
        modules,
        { cwd, log: new EventLog() },
        {
          extensionOptions: { [source]: values },
        },
      ),
    ).rejects.toThrow(error);

  const reserved = join(cwd, "reserved.mjs");
  writeFileSync(
    reserved,
    `export const flags = { model: { type: "string" } }; export default () => ({});`,
  );
  await expect(importExtensionModules([reserved], cwd)).rejects.toThrow(
    "conflicts with a built-in option",
  );
  const duplicate = join(cwd, "duplicate.mjs");
  writeFileSync(
    duplicate,
    `export const flags = { enabled: { type: "boolean" } }; export default () => ({});`,
  );
  await expect(importExtensionModules([source, duplicate], cwd, modules)).rejects.toThrow(
    "duplicate extension flag",
  );
  await expect(importExtensionModules([source, source], cwd, modules)).rejects.toThrow(
    "Duplicate extension module",
  );
  expect(() => parseExtensionOptions({ [source]: { enabled: 1 } })).toThrow(
    "must be boolean or string",
  );
  // 坏掉的扩展:报错写明是哪个文件,以及怎样先不带它启动。
  for (const [name, code] of [
    ["throws.mjs", `throw new Error("boom");`],
    ["syntax.mjs", "export default ( =>"],
    ["factory.mjs", `export default () => { throw new Error("boom"); };`],
    ["empty.mjs", "export default 1;"],
  ] as const) {
    const broken = join(cwd, name);
    writeFileSync(broken, code);
    const error = await importExtensionModules([broken], cwd)
      .then((loaded) => loadExtensions(loaded, { cwd, log: new EventLog() }))
      .catch(String);
    expect(error, name).toContain(broken);
    expect(error, name).toContain("--extension-discovery off");
  }
});

it("自动扩展可贡献flag但不进入显式选择", async () => {
  const cwd = testDirectory("extension-options-automatic-");
  const automatic = join(cwd, "automatic.mjs");
  writeFileSync(
    automatic,
    `export const flags = { channel: { type: "string", default: "stable" } }; export default () => ({});`,
  );
  const modules = await importExtensionModules([automatic], cwd);
  const args = resolveExtensionArgs(
    ["--channel", "canary", "task"],
    (values) => values,
    cwd,
    modules,
  );
  expect(args.extensions).toEqual([]);
  expect(args.extensionOptions?.[automatic]).toEqual({ channel: "canary" });
  expect(args.rest).toEqual(["task"]);
});

it("显式重载更新本地ESM与TypeScript依赖,候选未提交保原代且旧lazy依赖随租用存活", async () => {
  const cwd = testDirectory("extension-code-");
  // Node原生hook必须在真实Node中验证,Vite的动态导入缓存不是生产加载器。
  const code = `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { Type } from "@sinclair/typebox";
    import { acquireExtensionCode } from ${JSON.stringify(pathToFileURL(resolve("cli/extension-code.ts")).href)};
    import { importExtensionModules } from ${JSON.stringify(pathToFileURL(resolve("cli/extensions.ts")).href)};
    const cwd = process.argv[1], source = join(cwd, "entry.mjs"), helper = join(cwd, "helper.ts");
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(helper, 'export const value: string = "helper-v1";');
    writeFileSync(join(cwd, "bridge.js"), 'export { value } from "./helper.ts";');
    writeFileSync(join(cwd, "lazy.ts"), "let count: number = 0; export const next = () => ++count;");
    const entry = version => 'import { value } from "./bridge.js"; export const flags = { version: { type: "string", default: "entry-v' + version + '/" + value } }; export default () => ({ readLazy: async () => (await import("./lazy.ts")).next() });';
    writeFileSync(source, entry(1));
    // TypeScript 扩展走 jiti:enum、不带扩展名与写成 .js 的相对导入、按包名导入宿主模块与它用的 TypeBox。
    const typed = join(cwd, "typed.ts");
    const typedEntry = version => 'import { value } from "./helper"; import { value as same } from "./helper.js"; import { importExtensionModules as host } from "clarook/dist/cli/extensions.js"; import { Type } from "@sinclair/typebox"; enum Mode { V = "typed-v' + version + '" } export const flags = { typed: { type: "string", default: Mode.V + "/" + value + "/" + (value === same) } }; export default () => [host, Type];';
    writeFileSync(typed, typedEntry(1));
    const baseline = acquireExtensionCode(), candidate = acquireExtensionCode(true);
    const next = acquireExtensionCode(true), failed = acquireExtensionCode(true);
    let old;
    try {
      const original = await importExtensionModules([source, typed], cwd, [], baseline);
      assert.equal(original[0].flags[0].default, "entry-v1/helper-v1");
      assert.equal(original[1].flags[0].default, "typed-v1/helper-v1/true");
      const [sameHost, sameType] = original[1].factory();
      assert.equal(sameHost, importExtensionModules);
      assert.equal(sameType, Type);
      writeFileSync(helper, 'export const value: string = "helper-v2";');
      const changed = await importExtensionModules([source, typed], cwd, [], candidate);
      assert.equal(changed[0].flags[0].default, "entry-v1/helper-v2");
      assert.equal(changed[1].flags[0].default, "typed-v1/helper-v2/true");
      const unchanged = await importExtensionModules([source, typed], cwd);
      assert.equal(unchanged[0].factory, original[0].factory);
      assert.equal(unchanged[1].factory, original[1].factory);
      candidate.activate();
      baseline.activate();
      assert.equal((await importExtensionModules([source], cwd))[0].factory, changed[0].factory);
      const readOld = changed[0].factory().readLazy;
      assert.equal(await readOld(), 1);
      old = acquireExtensionCode();
      writeFileSync(source, entry(2));
      writeFileSync(typed, typedEntry(2));
      const replacement = await importExtensionModules([source, typed], cwd, [], next);
      assert.equal(replacement[0].flags[0].default, "entry-v2/helper-v2");
      assert.equal(replacement[1].flags[0].default, "typed-v2/helper-v2/true");
      next.activate();
      candidate.activate();
      old.activate();
      assert.equal((await importExtensionModules([source], cwd))[0].factory, replacement[0].factory);
      candidate.dispose();
      const oldLazy = await readOld(), newLazy = await replacement[0].factory().readLazy();
      assert.equal(oldLazy, 2);
      assert.equal(newLazy, 1);
      old.dispose();
      await assert.rejects(old.import(source), /no longer available/);
      const broken = join(cwd, "broken.mjs");
      writeFileSync(broken, 'throw new Error("candidate code failed");');
      await assert.rejects(importExtensionModules([broken], cwd, [], failed), /candidate code failed/);
      const brokenTyped = join(cwd, "broken.ts");
      writeFileSync(brokenTyped, "export const = 1;");
      await assert.rejects(importExtensionModules([brokenTyped], cwd, [], failed), /Unexpected token[\\s\\S]*broken\\.ts:1:/);
      failed.dispose();
      assert.equal((await importExtensionModules([source], cwd))[0].factory, replacement[0].factory);
      process.stdout.write(JSON.stringify({ dependency: changed[0].flags[0].default, entry: replacement[0].flags[0].default, oldLazy, newLazy }));
    } finally {
      for (const lease of [candidate, old, next, failed, baseline]) lease?.dispose();
    }
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", code, cwd],
    {
      env: { ...process.env, CLAROOK_CREDENTIALS: join(cwd, "no-credentials.json") },
      timeout: 10000,
    },
  );
  expect(JSON.parse(stdout)).toEqual({
    dependency: "entry-v1/helper-v2",
    entry: "entry-v2/helper-v2",
    oldLazy: 2,
    newLazy: 1,
  });
});
