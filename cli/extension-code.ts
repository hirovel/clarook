import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { type ModuleHooks, registerHooks } from "node:module";
import { extname, isAbsolute, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Jiti } from "jiti";

export type ExtensionCode = {
  import(source: string): Promise<unknown>;
  activate(): void;
  dispose(): void;
};

type Generation = {
  references: number;
  version?: string;
  hook?: ModuleHooks;
  // jiti 不跨导入缓存;同一代内同一文件只执行一次,与原生导入的模块缓存一致。
  typescript: Map<string, Promise<unknown>>;
};

const versionKey = "__clarook_reload";
// 当前代本身持一份引用,供后续会话准备与延迟import继续采用。
let current: Generation = { references: 1, typescript: new Map() };

// Node 原生只去类型:enum、不带扩展名的相对导入、写成 .js 的 .ts 导入都不认,TypeScript 交给 jiti。
const typescriptFiles = [".ts", ".mts", ".cts"];
let typescriptLoader: Promise<Jiti> | undefined;

/**
 * 扩展按包名导入 Clarook 时拿到本进程已加载的那一份模块,类与注册表才相同。
 * 随包类型里的 schema 来自 @sinclair/typebox,所以这个名字也给同一份;只认这一个:
 * typebox 是另一个包(1.x),类型与这里不通;/value、/compiler 工具用不到,内核在执行前已校验参数。
 */
async function hostModules(): Promise<{
  alias?: Record<string, string>;
  virtualModules: Record<string, unknown>;
}> {
  // 不走 alias:它按前缀替换,会把扩展自己装的 @sinclair/typebox/value 改成不存在的路径。
  const virtualModules: Record<string, unknown> = {
    "@sinclair/typebox": await import("@sinclair/typebox"),
  };
  // 源码运行时本文件在 cli/,打包后所有块平铺在 dist/bundle/。
  const fromSource = import.meta.url.endsWith(".ts");
  const root = new URL(fromSource ? "../" : "../../", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
    name: string;
    exports: Record<string, { types: string; import: string }>;
  };
  const entries = Object.entries(manifest.exports).map(
    ([path, target]) => [manifest.name + path.slice(1), target] as const,
  );
  // 打包产物是 type:module 的 .js,jiti 原生导入,与命令行共享同一实例。
  if (!fromSource)
    return {
      alias: Object.fromEntries(
        entries.map(([name, target]) => [name, fileURLToPath(new URL(target.import, root))]),
      ),
      virtualModules,
    };
  // 源码的 .ts 会被 jiti 再转译出第二份实例;改为交出已由宿主装载器导入的模块。
  for (const [name, target] of entries)
    virtualModules[name] = await import(
      new URL(target.types.replace(/^\.\/dist\//, "./").replace(/\.d\.ts$/, ".ts"), root).href
    );
  return { virtualModules };
}

/** 首个 TypeScript 扩展才加载 jiti;没有扩展或只有 JavaScript 扩展的启动不付这份代价。 */
function loadTypeScript(generation: Generation, source: string): Promise<unknown> {
  let loaded = generation.typescript.get(source);
  if (loaded) return loaded;
  typescriptLoader ??= Promise.all([import("jiti"), hostModules()]).then(([{ createJiti }, host]) =>
    createJiti(import.meta.url, {
      // 每次导入都重读文件,/reload 的新代因此看到修改。
      moduleCache: false,
      // 不写转译缓存:缺省位置是共享临时目录或宿主目录旁的 node_modules/.cache。
      fsCache: false,
      // 交回原样的模块命名空间,flags 与 default 的读法与原生导入相同。
      interopDefault: false,
      ...host,
    }),
  );
  // 与原生导入一样按真实路径定位,符号链接扩展的相对导入从目标所在目录解析。
  let path = source;
  try {
    path = realpathSync.native(source);
  } catch {}
  loaded = typescriptLoader.then((jiti) => jiti.import(path));
  generation.typescript.set(source, loaded);
  loaded.catch(() => generation.typescript.delete(source));
  return loaded;
}

function reloadable(url: URL): boolean {
  const path = fileURLToPath(url);
  return !path.split(sep).includes("node_modules") && ![".cjs", ".cts"].includes(extname(path));
}

function withVersion(url: URL, version: string): string {
  url.searchParams.set(versionKey, version);
  return url.href;
}

function installHook(generation: Generation): void {
  const { version } = generation;
  if (!version || generation.hook) return;
  generation.hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (
        !context.parentURL ||
        new URL(context.parentURL).searchParams.get(versionKey) !== version ||
        !(
          specifier.startsWith("./") ||
          specifier.startsWith("../") ||
          specifier.startsWith("file:") ||
          isAbsolute(specifier)
        ) ||
        !resolved.url.startsWith("file:")
      )
        return resolved;
      const url = new URL(resolved.url);
      return reloadable(url) ? { ...resolved, url: withVersion(url, version) } : resolved;
    },
  });
}

function release(generation: Generation): void {
  if (--generation.references === 0) generation.hook?.deregister();
}

/** 只有明确reload创建新代;普通准备复用当前代,各runtime独立持有其生命周期。 */
export function acquireExtensionCode(fresh = false): ExtensionCode {
  const generation: Generation = fresh
    ? { references: 1, version: randomUUID(), typescript: new Map() }
    : current;
  if (!fresh) generation.references++;
  let disposed = false;
  let published = false;
  const available = () => {
    if (disposed) throw new Error("Extension code is no longer available.");
  };
  return {
    async import(source) {
      available();
      if (typescriptFiles.includes(extname(source))) return loadTypeScript(generation, source);
      const url = pathToFileURL(source);
      let specifier = url.href;
      if (generation.version && reloadable(url)) {
        installHook(generation);
        specifier = withVersion(url, generation.version);
      }
      return import(specifier);
    },
    activate() {
      available();
      if (!fresh || published) return;
      published = true;
      const old = current;
      generation.references++;
      current = generation;
      release(old);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      release(generation);
    },
  };
}
