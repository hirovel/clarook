// clarook packages:安装、移除、列出与更新包。声明写入用户配置,或经 --local 写入项目的 .clarook/packages.json;
// 内容都放在 ~/.clarook/packages。
import { loadConfig, type PackageDeclaration, updateConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { projectExtensionReview, projectExtensionsTrusted } from "./extension-discovery.js";
import {
  installPackage,
  parsePackageSource,
  projectPackagesFile,
  readProjectPackages,
  removePackage,
  resolvePackages,
  withoutPackage,
  withPackage,
  writeProjectPackages,
} from "./packages.js";

const USAGE = `Usage:
  clarook packages install [--local] SOURCE   add a package and fetch it
  clarook packages remove [--local] SOURCE    remove a package declaration and its unused files
  clarook packages list                       show declared packages and what they provide
  clarook packages update [SOURCE]            fetch newer contents; pinned versions and refs stay put

SOURCE is npm:name[@version], git:host/path[@ref], a git URL, or a local directory.
--local (-l) writes the declaration to ./.clarook/packages.json for everyone using this project;
project packages load only after the project directory is trusted in the Clarook TUI.
Packages can run extension code. Review a package before installing it.`;

const [command, ...given] = process.argv.slice(2);
const local = given.some((arg) => arg === "--local" || arg === "-l");
const rest = given.filter((arg) => arg !== "--local" && arg !== "-l");
const cwd = process.cwd();
const sourceText = (declared: PackageDeclaration) =>
  typeof declared === "string" ? declared : declared.source;
const declares = (declarations: readonly PackageDeclaration[] | undefined, text: string) =>
  withoutPackage(declarations, text, cwd).removed.length > 0;

try {
  if (command === "install" && rest.length === 1) {
    const text = rest[0] as string;
    const { root } = installPackage(parsePackageSource(text, cwd));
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
        `${source}${scope === "project" ? " (project)" : ""}\n  root: ${root}\n  extensions ${resources.extensions.length} · skills ${resources.skills.length} · prompts ${resources.prompts.length}`,
      );
    for (const { message } of diagnostics) console.log(message);
  } else if (command === "update" && rest.length <= 1) {
    const project = readProjectPackages(cwd).map(sourceText);
    const review = projectExtensionReview(cwd, [], project);
    // 未受信的目录不替它拉取:否则在刚克隆的仓库里更新一次就会下载仓库指定的来源。
    const trusted = !review || projectExtensionsTrusted(review);
    if (!trusted)
      console.log(
        `Project packages skipped: ${cwd} is not trusted. Open Clarook TUI there to review it.`,
      );
    const identities = new Set<string>();
    const declared = [
      ...(trusted ? project : []),
      ...(loadConfig().config.packages ?? []).map(sourceText),
    ].filter((text) => {
      const { identity } = parsePackageSource(text, cwd);
      return !identities.has(identity) && identities.add(identity);
    });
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
