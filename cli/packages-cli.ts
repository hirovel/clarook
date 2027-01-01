// clarook packages:安装、移除、列出与更新包。声明写入用户配置,或经 --local 写入项目的 .clarook/packages.json;
// 内容都放在 ~/.clarook/packages。
import { loadConfig, type PackageDeclaration, updateConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import {
  installPackage,
  parsePackageSource,
  projectPackagesFile,
  readProjectPackages,
  removePackage,
  resolvePackages,
  updateDeclaredPackages,
  withoutPackage,
  withPackage,
  writeProjectPackages,
} from "./packages.js";
import { plainDisplayText } from "./tui-format.js";
import { wrongUsage } from "./usage-error.js";

const USAGE = `Usage:
  clarook packages install [--local] SOURCE   add a package and fetch it
  clarook packages remove [--local] SOURCE    remove a package declaration and its unused files
  clarook packages list                       show declared packages and what they provide
  clarook packages update [SOURCE]            fetch newer contents; pinned versions and refs stay put

SOURCE is npm:name[@version], git:host/path[@ref], a git URL, or a local directory.
--local (-l) writes the declaration to ./.clarook/packages.json for everyone using this project;
project packages load only after the project directory is trusted (in the interface, with --trust, or with projectTrust set to always).
Packages can run extension code. Review a package before installing it.`;

const [command, ...given] = process.argv.slice(2);
const local = given.some((arg) => arg === "--local" || arg === "-l");
const rest = given.filter((arg) => arg !== "--local" && arg !== "-l");
const cwd = process.cwd();
const declares = (declarations: readonly PackageDeclaration[] | undefined, text: string) =>
  withoutPackage(declarations, text, cwd).removed.length > 0;

try {
  if (command === "install" && rest.length === 1) {
    const text = rest[0] as string;
    const source = parsePackageSource(text, cwd);
    // 网络不通时 npm 会自己重试一分多钟,期间没有别的输出。
    if (source.kind !== "local") console.error(`Installing ${text} with ${source.kind} …`);
    const { root } = installPackage(source);
    if (local) writeProjectPackages(cwd, withPackage(readProjectPackages(cwd), text, cwd, true));
    else
      updateConfig((config) => ({ ...config, packages: withPackage(config.packages, text, cwd) }));
    console.log(
      `Installed ${text}\nPackage root: ${root}\n${local ? `Declared in ${projectPackagesFile(cwd)}; loads once this directory is trusted.` : "Loaded from the next session start."}`,
    );
  } else if (command === "remove" && rest.length === 1) {
    const text = rest[0] as string;
    const project = readProjectPackages(cwd);
    const user = loadConfig().config.packages;
    if (!declares(local ? project : user, text))
      throw new Error(`Package ${text} is not declared${local ? " in this project" : ""}.`);
    if (local) writeProjectPackages(cwd, withoutPackage(project, text, cwd).kept);
    else
      updateConfig((config) => ({
        ...config,
        packages: withoutPackage(config.packages, text, cwd).kept,
      }));
    // 另一处仍声明同一个包时,已装内容留着。
    const stillDeclared = declares(local ? user : project, text);
    if (!stillDeclared) removePackage(parsePackageSource(text, cwd));
    console.log(
      `Removed ${text}${stillDeclared ? ` (installed files kept: still declared ${local ? "in your config" : "in this project"})` : ""}`,
    );
  } else if (command === "list" && rest.length === 0) {
    const declared = loadConfig().config.packages ?? [];
    const project = readProjectPackages(cwd);
    const { packages, diagnostics } = resolvePackages(declared, undefined, {
      declarations: project,
      base: cwd,
    });
    if (!declared.length && !project.length) console.log("No packages declared.");
    for (const { source, root, resources, scope } of packages)
      console.log(
        plainDisplayText(
          `${source}${scope === "project" ? " (project)" : ""}\n  root: ${root}\n  extensions ${resources.extensions.length} · skills ${resources.skills.length} · prompts ${resources.prompts.length} · themes ${resources.themes.length}`,
        ),
      );
    for (const { message } of diagnostics) console.log(plainDisplayText(message));
  } else if (command === "update" && rest.length <= 1) {
    if (!updateDeclaredPackages(cwd, rest[0])) process.exit(1);
  } else {
    const help = command === undefined || command === "--help";
    if (help) console.log(USAGE);
    else console.error(wrongUsage("packages", command, USAGE));
    process.exit(help ? 0 : 2);
  }
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
