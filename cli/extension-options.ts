import { resolve } from "node:path";
import { type CommonArgs, parseCommonArgs, USAGE } from "./args.js";
import {
  extensionFlagDefinitions,
  importExtensionModules,
  type LoadedExtensionModule,
  resolveExtensionOptions,
} from "./extensions.js";

/** 两遍只解析明确选择;自动项可贡献flag,但不写回明确选择清单。 */
export function resolveExtensionArgs(
  argv: readonly string[],
  resolveArgs: (args: CommonArgs) => CommonArgs,
  cwd: string,
  modules: readonly LoadedExtensionModule[],
): CommonArgs {
  const discovery = resolveArgs(parseCommonArgs([...argv], { deferUnknown: true, cwd }));
  const sources = discovery.extensions.map((source) => resolve(cwd, source));
  const flags = extensionFlagDefinitions(modules);
  const args = resolveArgs(parseCommonArgs([...argv], { flags, cwd }));
  const selected = args.extensions.map((source) => resolve(cwd, source));
  if (args.resume !== discovery.resume || args.continue !== discovery.continue)
    throw new Error(
      "Session selection changed while resolving flags; use --name=value for flag values starting with --.",
    );
  if (
    selected.length !== sources.length ||
    selected.some((source, index) => source !== sources[index]) ||
    (args.extensionDiscovery ?? "all") !== (discovery.extensionDiscovery ?? "all")
  )
    throw new Error(
      "Extension selection changed while resolving flags; use --name=value for flag values starting with --.",
    );
  for (const source of sources)
    if (!modules.some((module) => module.source === source))
      throw new Error(`Extension module ${source} was not prepared.`);
  const options = resolveExtensionOptions(
    modules.map((module) => module.source),
    cwd,
    flags,
    args.extensionOptions,
  );
  return { ...args, extensions: sources, extensionOptions: options };
}

/** 帮助只投影已准备的声明,不导入模块或初始化实例。 */
export function extensionOptionsHelp(modules: readonly LoadedExtensionModule[]): string {
  const flags = extensionFlagDefinitions(modules);
  if (flags.length === 0) return "";
  return [
    "Extension flags",
    ...flags.map((flag) => {
      const value = flag.type === "boolean" ? "[=true|false]" : " VALUE";
      const fallback =
        flag.default === undefined ? "" : `; default ${JSON.stringify(flag.default)}`;
      return `  --${flag.name}${value}  ${flag.type}${fallback}${flag.description ? `; ${flag.description}` : ""}\n    Source: ${flag.source}`;
    }),
  ].join("\n");
}

/**
 * 界面与无界面启动共用的第二步:按配置补全参数,不离线就刷新模型目录;--help 时导入扩展、
 * 带上扩展选项再解析一遍,返回帮助全文。打印、退出码与出错处理留给调用方。
 */
export async function resolveStartupArgs(
  argv: readonly string[],
  parsed: CommonArgs,
  boot: { resolve: (args: CommonArgs) => CommonArgs; refreshCatalog: () => void },
): Promise<{
  args: CommonArgs;
  preparedExtensions?: readonly LoadedExtensionModule[];
  help?: string;
}> {
  const args = boot.resolve(parsed);
  if (!args.offline) boot.refreshCatalog();
  if (!args.help) return { args };
  const preparedExtensions = await importExtensionModules(args.extensions, process.cwd());
  const resolved = resolveExtensionArgs(argv, boot.resolve, process.cwd(), preparedExtensions);
  return {
    args: resolved,
    preparedExtensions,
    ...(resolved.help && { help: `${USAGE}${extensionOptionsHelp(preparedExtensions)}` }),
  };
}
