// clarook update:更新 Clarook 自身、已声明的包,或两者。自更新只在注册表确有新稳定版时运行命令。
import { spawnSync } from "node:child_process";
import { loadConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { commandInvocation, npmInvocation, updateDeclaredPackages } from "./packages.js";
import { refreshRegistry } from "./registry.js";
import { plainDisplayText } from "./tui-format.js";
import { selfUpdate } from "./update-check.js";

const USAGE = `Usage:
  clarook update [--force]          update Clarook itself when npm has a newer stable release
  clarook update --packages         update every declared package
  clarook update SOURCE             update one declared package
  clarook update --models           refresh the model catalog from models.dev now
  clarook update --all [--force]    Clarook, every declared package and the model catalog

--force runs the update command even when the installed version is current.
Clarook is updated with: npm install -g clarook@VERSION
Set selfUpdateCommand in the config to an argv array for another package manager,
for example ["mise", "use", "-g", "npm:{packageName}@{version}"].
Placeholders: {packageName}, {version}, {installSpec}.`;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith("-")));
const sources = argv.filter((arg) => !arg.startsWith("-"));
const known = ["--force", "--packages", "--all", "--models"];

try {
  if (flags.has("--help") || flags.has("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const unknown = [...flags].find((flag) => !known.includes(flag));
  if (
    unknown ||
    sources.length > 1 ||
    (sources.length === 1 &&
      (flags.has("--packages") || flags.has("--all") || flags.has("--models")))
  ) {
    const reason = unknown
      ? `unknown option ${plainDisplayText(unknown)}`
      : "wrong arguments for clarook update";
    console.error(`${reason}\n${USAGE}`);
    process.exit(2);
  }
  let ok = true;
  if (flags.has("--models") || flags.has("--all")) {
    // 目录取不到时旧缓存保持原样。
    const refreshed = await refreshRegistry({ timeoutMs: 15000 });
    if (refreshed)
      console.log(`Model catalog refreshed: ${Object.keys(refreshed).length} providers.`);
    else
      console.error(
        "Could not refresh the model catalog from models.dev. The cached catalog is unchanged.",
      );
    ok = Boolean(refreshed);
  }
  if (
    !sources.length &&
    !flags.has("--packages") &&
    !(flags.has("--models") && !flags.has("--all"))
  ) {
    const command = loadConfig().config.selfUpdateCommand;
    const result = await selfUpdate({
      force: flags.has("--force"),
      ...(command && { command }),
      // 用户配置的 argv 不经 shell,只有 Windows 上解析为 .cmd 脚本的命令例外;内置的 npm 命令同理。
      // 输出原样给用户看。
      run: (program, args) => {
        const invocation = command
          ? commandInvocation(program, args)
          : npmInvocation(args, program);
        return spawnSync(invocation.file, invocation.args, {
          stdio: "inherit",
          shell: invocation.shell,
        }).status;
      },
    });
    (result.ok ? console.log : console.error)(result.message);
    if (result.notes) console.log(`\n${result.notes}`);
    ok = result.ok && ok;
  }
  if (sources.length || flags.has("--packages") || flags.has("--all"))
    ok = updateDeclaredPackages(process.cwd(), sources[0]) && ok;
  process.exit(ok ? 0 : 1);
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
