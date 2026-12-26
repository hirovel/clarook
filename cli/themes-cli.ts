// clarook themes:列出主题、在终端里看样张、把样张导出成网页。
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { labelledThemeSources } from "./packages.js";
import {
  applyTheme,
  queryTerminalBackground,
  resolveTheme,
  setColorDepth,
  setTerminalLook,
  terminalLook,
  themeCatalog,
} from "./theme.js";
import { specimenHtml, themeSpecimen } from "./theme-specimen.js";
import { getCapabilities } from "./ui/capabilities.js";
import { wrongUsage } from "./usage-error.js";

const USAGE = `Usage:
  clarook themes                    list themes with where each comes from; shadowed duplicates are marked
  clarook themes show [NAME]        print a specimen screen in this terminal; all themes when NAME is omitted
  clarook themes --html FILE [NAME] write the specimens as a self-contained web page

A specimen shows a typical screen and every color role with its use.
The system theme draws with your terminal's own 16 colors; in a web page it uses a fixed stand-in table.
Custom themes are JSON files in ~/.clarook/themes, in a trusted project's .clarook/themes, or in packages.
Built-in names win over files; among files the earlier source wins: user, project, then packages.`;

const argv = process.argv.slice(2);
try {
  const htmlAt = argv.indexOf("--html");
  const html = htmlAt >= 0 ? argv.splice(htmlAt, 2)[1] : undefined;
  const [command, name, ...extra] = html !== undefined ? ["show", ...argv] : argv;
  if (
    command === "--help" ||
    extra.length ||
    (htmlAt >= 0 && !html) ||
    (command !== undefined && command !== "show") ||
    (command === undefined && name !== undefined)
  ) {
    const help = command === "--help";
    if (help) console.log(USAGE);
    else console.error(wrongUsage("themes", command, USAGE));
    process.exit(help ? 0 : 2);
  }
  const { config } = loadConfig();
  const labelled = labelledThemeSources(config.packages, undefined, process.cwd(), {
    projectTrust: config.defaults?.projectTrust,
  });
  const sources = labelled.map((source) => source.path);
  const catalog = themeCatalog(labelled);
  const names = catalog.filter((entry) => !entry.shadowedBy).map((entry) => entry.name);
  if (command === undefined) {
    const nameWidth = Math.max(...catalog.map((entry) => entry.name.length));
    for (const entry of catalog)
      console.log(
        [
          entry.name.padEnd(nameWidth),
          // 包的来源名可能很长,不拿它对齐。
          entry.origin.padEnd("built-in".length),
          entry.file,
          entry.shadowedBy && `(shadowed by ${entry.shadowedBy})`,
        ]
          .filter(Boolean)
          .join("  ")
          .trimEnd(),
      );
  } else if (html) {
    // 网页里每个主题给深浅两种终端各画一份;不按当前终端的底色调整,看到的是色板原值。
    const specimens = (name ? [name] : names).flatMap((entry) =>
      (["dark", "light"] as const).map((appearance) => {
        const theme = resolveTheme(entry, sources, { appearance });
        applyTheme(theme);
        return { name: `${entry} · ${appearance} terminal`, theme, lines: themeSpecimen(entry) };
      }),
    );
    const file = resolve(html);
    writeFileSync(file, specimenHtml(specimens));
    console.log(`Wrote ${specimens.length} specimens to ${file}`);
  } else {
    // 终端里看:按这个终端的底色选深浅并核对对比度,与界面实际用的一致。
    setTerminalLook(terminalLook(await queryTerminalBackground()));
    // 与界面同一判定:终端不认 24 位色时样张也画 256 色;网页导出不走这里,保持原值。
    setColorDepth(getCapabilities().trueColor);
    for (const entry of name ? [name] : names) {
      applyTheme(resolveTheme(entry, sources));
      console.log(`\n${themeSpecimen(entry).join("\n")}\n`);
    }
  }
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
