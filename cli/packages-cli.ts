// clarook packages:安装、移除、列出与更新包。声明写入用户配置,内容放在 ~/.clarook/packages。
import { loadConfig, updateConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import {
  installPackage,
  parsePackageSource,
  removePackage,
  resolvePackages,
  withoutPackage,
  withPackage,
} from "./packages.js";

const USAGE = `Usage:
  clarook packages install SOURCE     add a package and fetch it
  clarook packages remove SOURCE      remove a package and its installed files
  clarook packages list               show declared packages and what they provide
  clarook packages update [SOURCE]    fetch newer contents; pinned versions and refs stay put

SOURCE is npm:name[@version], git:host/path[@ref], a git URL, or a local directory.
Packages can run extension code. Review a package before installing it.`;

const [command, ...rest] = process.argv.slice(2);
const cwd = process.cwd();
const sourceText = (declared: string | { source: string }) =>
  typeof declared === "string" ? declared : declared.source;

try {
  if (command === "install" && rest.length === 1) {
    const text = rest[0] as string;
    const { root } = installPackage(parsePackageSource(text, cwd));
    updateConfig((config) => ({ ...config, packages: withPackage(config.packages, text, cwd) }));
    console.log(`Installed ${text}\nPackage root: ${root}\nLoaded from the next session start.`);
  } else if (command === "remove" && rest.length === 1) {
    const text = rest[0] as string;
    const { removed } = withoutPackage(loadConfig().config.packages, text, cwd);
    if (!removed.length) throw new Error(`Package ${text} is not declared.`);
    updateConfig((config) => ({
      ...config,
      packages: withoutPackage(config.packages, text, cwd).kept,
    }));
    removePackage(parsePackageSource(text, cwd));
    console.log(`Removed ${text}`);
  } else if (command === "list" && rest.length === 0) {
    const declared = loadConfig().config.packages ?? [];
    const { packages, diagnostics } = resolvePackages(declared);
    if (!declared.length) console.log("No packages declared.");
    for (const { source, root, resources } of packages)
      console.log(
        `${source}\n  root: ${root}\n  extensions ${resources.extensions.length} · skills ${resources.skills.length} · prompts ${resources.prompts.length}`,
      );
    for (const { message } of diagnostics) console.log(message);
  } else if (command === "update" && rest.length <= 1) {
    const declared = (loadConfig().config.packages ?? []).map(sourceText);
    const targets = rest[0]
      ? declared.filter(
          (text) =>
            parsePackageSource(text, cwd).identity ===
            parsePackageSource(rest[0] as string, cwd).identity,
        )
      : declared;
    if (rest[0] && !targets.length) throw new Error(`Package ${rest[0]} is not declared.`);
    let failed = false;
    for (const text of targets) {
      try {
        const { changed } = installPackage(parsePackageSource(text, cwd), { update: true });
        console.log(`${text}: ${changed ? "updated" : "unchanged"}`);
      } catch (error) {
        failed = true;
        console.error(`${text}: ${errorMessage(error)}`);
      }
    }
    if (failed) process.exit(1);
  } else {
    console.log(USAGE);
    process.exit(command === undefined || command === "--help" ? 0 : 2);
  }
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
