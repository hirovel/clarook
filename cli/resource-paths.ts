import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ignore from "ignore";
import { errorMessage } from "../src/providers/errors.js";
import { cancellable } from "../src/session-work.js";
import type {
  ExtensionCommand,
  LoadedResourcesDiscoverHandler,
  ResourcesDiscoverEvent,
} from "./extensions.js";
import { parseSkill, type Skill } from "./prompt.js";
import type { ResourceDiagnostic, ResourceDiscovery } from "./resource-discovery.js";
import { type PromptTemplate, parseTemplate } from "./templates.js";

type RegisteredResourcePaths = {
  source: string;
  skillPaths?: readonly string[];
  promptPaths?: readonly string[];
};

type Prepared = {
  skills: ResourceDiscovery<Skill>;
  templates: ResourceDiscovery<PromptTemplate>;
};
type NamedResource = { name: string; path: string; registeredBy?: string };
type IgnoreRules = { directory: string; matcher: ReturnType<typeof ignore> };

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function resourcePath(raw: string, cwd: string): string {
  const path = raw.trim();
  if (!path) throw new Error("Resource path is empty.");
  if (/^file:/i.test(path)) return fileURLToPath(path);
  if (!isAbsolute(path) && /^[a-z][a-z\d+.-]*:/i.test(path))
    throw new Error("Only file URLs are supported for resource paths.");
  return resolve(cwd, path);
}

function ignored(path: string, directory: boolean, rules: readonly IgnoreRules[]): boolean {
  let result = false;
  for (const rule of rules) {
    const local = relative(rule.directory, path).split(sep).join("/");
    const matched = rule.matcher.test(directory ? `${local}/` : local);
    if (matched.ignored) result = true;
    else if (matched.unignored) result = false;
  }
  return result;
}

function extend<T extends NamedResource>(
  base: ResourceDiscovery<T>,
  entries: readonly RegisteredResourcePaths[],
  cwd: string,
  kind: "skill" | "template",
  parse: (path: string, text: string, requireDeclaration: boolean) => T | undefined,
  signal?: AbortSignal,
): ResourceDiscovery<T> {
  const items = [...base.items];
  const diagnostics = [...base.diagnostics];
  const names = new Map(items.map((item) => [item.name, item]));
  const files = new Set(
    items.map(({ path }) => {
      try {
        return pathKey(realpathSync(path));
      } catch {
        // 已准备正文即使来源文件已删仍有效;不为了归并重读它。
        return pathKey(resolve(cwd, path));
      }
    }),
  );
  const roots = new Set<string>();
  const report = (path: string, source: string, error: unknown) => {
    signal?.throwIfAborted();
    diagnostics.push({ kind, path, message: `Registered by ${source}: ${errorMessage(error)}` });
  };
  const file = (path: string, source: string, requireDeclaration = false) => {
    signal?.throwIfAborted();
    try {
      const key = pathKey(realpathSync(path));
      if (files.has(key)) return;
      const parsed = parse(path, readFileSync(path, "utf8"), requireDeclaration);
      if (!parsed) return;
      files.add(key);
      const resource = { ...parsed, registeredBy: source };
      const winner = names.get(resource.name);
      if (winner) {
        diagnostics.push({
          kind,
          path,
          message: `Skipped duplicate ${kind} "${resource.name}"; using ${winner.path}.`,
          collision: {
            name: resource.name,
            winnerPath: winner.path,
            loserPath: path,
            ...(winner.registeredBy && { winnerSource: winner.registeredBy }),
            loserSource: source,
          },
        });
      } else {
        items.push(resource);
        names.set(resource.name, resource);
      }
    } catch (error) {
      report(path, source, error);
    }
  };
  const skillDirectory = (
    directory: string,
    source: string,
    includeFiles: boolean,
    inherited: readonly IgnoreRules[],
    visited: Set<string>,
  ) => {
    signal?.throwIfAborted();
    try {
      const key = pathKey(realpathSync(directory));
      if (visited.has(key)) return;
      visited.add(key);
      const matcher = ignore();
      for (const name of [".gitignore", ".ignore", ".fdignore"]) {
        const path = join(directory, name);
        try {
          matcher.add(readFileSync(path, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(path, source, error);
        }
      }
      const rules = [...inherited, { directory, matcher }];
      const children = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      const root = children.find((entry) => entry.name === "SKILL.md");
      if (root) {
        const path = join(directory, root.name);
        try {
          const stat = root.isSymbolicLink() ? statSync(path) : root;
          if (stat.isFile() && !ignored(path, false, rules)) {
            file(path, source);
            return;
          }
        } catch (error) {
          report(path, source, error);
          children.splice(children.indexOf(root), 1);
        }
      }
      for (const entry of children) {
        signal?.throwIfAborted();
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const path = join(directory, entry.name);
        try {
          const stat = entry.isSymbolicLink() ? statSync(path) : entry;
          if (ignored(path, stat.isDirectory(), rules)) continue;
          if (stat.isDirectory()) skillDirectory(path, source, false, rules, visited);
          else if (stat.isFile() && includeFiles && /\.md$/i.test(entry.name))
            file(path, source, true);
        } catch (error) {
          report(path, source, error);
        }
      }
    } catch (error) {
      report(directory, source, error);
    }
  };

  for (const entry of entries) {
    for (const raw of (kind === "skill" ? entry.skillPaths : entry.promptPaths) ?? []) {
      signal?.throwIfAborted();
      let path = raw;
      try {
        path = resourcePath(raw, cwd);
        const stat = statSync(path);
        if (stat.isFile()) {
          if (!/\.md$/i.test(path)) throw new Error("Expected a markdown resource file.");
          file(path, entry.source);
        } else if (stat.isDirectory()) {
          const key = pathKey(realpathSync(path));
          if (roots.has(key)) continue;
          roots.add(key);
          if (kind === "skill") skillDirectory(path, entry.source, true, [], new Set());
          else
            for (const child of readdirSync(path).sort()) {
              signal?.throwIfAborted();
              if (!/\.md$/i.test(child)) continue;
              const target = join(path, child);
              try {
                if (statSync(target).isFile()) file(target, entry.source);
              } catch (error) {
                report(target, entry.source, error);
              }
            }
        } else throw new Error("Expected a resource file or directory.");
      } catch (error) {
        report(path, entry.source, error);
      }
    }
  }
  signal?.throwIfAborted();
  return { items, diagnostics };
}

/** 只加载扩展明确注册的路径;默认资源正文和既有赢家不重新读取或覆盖。 */
export function extendResourceDiscovery(
  base: Prepared,
  entries: readonly RegisteredResourcePaths[],
  cwd: string,
  signal?: AbortSignal,
): Prepared {
  signal?.throwIfAborted();
  return {
    skills: extend(base.skills, entries, cwd, "skill", parseSkill, signal),
    templates: extend(base.templates, entries, cwd, "template", parseTemplate, signal),
  };
}

/** 回调按登记顺序提供路径；只返回新增项，宿主在最后一次取消检查后统一发布。 */
export async function discoverExtensionResources(
  base: Prepared,
  extensions: {
    resourcesDiscoverHandlers: readonly LoadedResourcesDiscoverHandler[];
    commands: readonly ExtensionCommand[];
  },
  event: ResourcesDiscoverEvent,
  onHandlerError: (diagnostic: ResourceDiagnostic) => void,
): Promise<Prepared> {
  const { cwd, signal } = event;
  const request = Object.freeze({ ...event });
  const entries: RegisteredResourcePaths[] = [];
  for (const { source, handler, context } of extensions.resourcesDiscoverHandlers) {
    signal.throwIfAborted();
    try {
      const result = await cancellable(() => handler(request, context), signal);
      signal.throwIfAborted();
      if (result === undefined) continue;
      if (
        !result ||
        typeof result !== "object" ||
        Array.isArray(result) ||
        [result.skillPaths, result.promptPaths].some(
          (paths) =>
            paths !== undefined &&
            (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")),
        )
      )
        throw new Error("Resource discovery must return skillPaths and/or promptPaths arrays");
      entries.push({
        source,
        ...(result.skillPaths && { skillPaths: [...result.skillPaths] }),
        ...(result.promptPaths && { promptPaths: [...result.promptPaths] }),
      });
    } catch (error) {
      signal.throwIfAborted();
      onHandlerError({
        kind: "extension",
        path: source,
        message: `Extension ${source} resources_discover failed: ${errorMessage(error)}`,
      });
    }
  }
  const extended = extendResourceDiscovery(base, entries, cwd, signal);
  const commands = new Map(extensions.commands.map(({ name, source }) => [name, source]));
  const additions = <T extends NamedResource>(
    kind: "skill" | "template",
    current: ResourceDiscovery<T>,
    prepared: ResourceDiscovery<T>,
  ): ResourceDiscovery<T> => {
    const diagnostics = prepared.diagnostics.slice(current.diagnostics.length);
    // extend 保留原目录前缀，只有本次新登记项需要检查命令冲突。
    const items = prepared.items.slice(current.items.length).filter((item) => {
      if (!commands.has(item.name)) return true;
      diagnostics.push({
        kind,
        path: item.path,
        message: `Resource /${item.name} conflicts with extension command from ${commands.get(item.name)}; resource skipped.`,
      });
      return false;
    });
    return { items, diagnostics };
  };
  return {
    skills: additions("skill", base.skills, extended.skills),
    templates: additions("template", base.templates, extended.templates),
  };
}
