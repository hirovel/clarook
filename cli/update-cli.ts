// clarook update:更新 Clarook 自身、已声明的包,或两者。自更新只在注册表确有新稳定版时运行命令。
import { spawnSync } from "node:child_process";
import { loadConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { updateDeclaredPackages } from "./packages.js";
import { selfUpdate } from "./update-check.js";

const USAGE = `Usage:
  clarook update [--force]          update Clarook itself when npm has a newer stable release
  clarook update --packages         update every declared package
  clarook update SOURCE             update one declared package
  clarook update --all [--force]    Clarook, then every declared package

--force runs the update command even when the installed version is current.
Clarook is updated with: npm install -g clarook@VERSION
Set selfUpdateCommand in the config to an argv array for another package manager,
for example ["mise", "use", "-g", "npm:{packageName}@{version}"].
Placeholders: {packageName}, {version}, {installSpec}.`;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith("-")));
const sources = argv.filter((arg) => !arg.startsWith("-"));
const known = ["--force", "--packages", "--all"];

try {
  if (
    flags.has("--help") ||
    flags.has("-h") ||
    [...flags].some((flag) => !known.includes(flag)) ||
    sources.length > 1 ||
    (sources.length === 1 && (flags.has("--packages") || flags.has("--all")))
  ) {
    console.log(USAGE);
    process.exit(flags.has("--help") || flags.has("-h") ? 0 : 2);
  }
  let ok = true;
  if (!sources.length && !flags.has("--packages")) {
    const command = loadConfig().config.selfUpdateCommand;
    const result = await selfUpdate({
      force: flags.has("--force"),
      ...(command && { command }),
      // argv 数组直接执行,不经 shell;输出原样给用户看。
      run: (program, args) => spawnSync(program, args, { stdio: "inherit" }).status,
    });
    (result.ok ? console.log : console.error)(result.message);
    ok = result.ok;
  }
  if (sources.length || flags.has("--packages") || flags.has("--all"))
    ok = updateDeclaredPackages(process.cwd(), sources[0]) && ok;
  process.exit(ok ? 0 : 1);
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
