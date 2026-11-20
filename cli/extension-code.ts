import { randomUUID } from "node:crypto";
import { type ModuleHooks, registerHooks } from "node:module";
import { extname, isAbsolute, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type ExtensionCode = {
  import(source: string): Promise<unknown>;
  activate(): void;
  dispose(): void;
};

type Generation = {
  references: number;
  version?: string;
  hook?: ModuleHooks;
};

const versionKey = "__clarook_reload";
// 当前代本身持一份引用,供后续会话准备与延迟import继续采用。
let current: Generation = { references: 1 };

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
  const generation: Generation = fresh ? { references: 1, version: randomUUID() } : current;
  if (!fresh) generation.references++;
  let disposed = false;
  let published = false;
  const available = () => {
    if (disposed) throw new Error("Extension code is no longer available.");
  };
  return {
    async import(source) {
      available();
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
