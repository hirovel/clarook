// clarook themes:列出主题、在终端里看样张、把样张导出成网页。
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { themeSources } from "./packages.js";
import {
  applyTheme,
  BUILTIN_THEMES,
  queryTerminalBackground,
  resolveTheme,
  setTerminalLook,
  terminalLook,
  themeNames,
} from "./theme.js";
import { specimenHtml, themeSpecimen } from "./theme-specimen.js";

const USAGE = `Usage:
  clarook themes                    list built-in and custom themes
  clarook themes show [NAME]        print a specimen screen in this terminal; all themes when NAME is omitted
  clarook themes --html FILE [NAME] write the specimens as a self-contained web page

A specimen shows a typical screen and every color role with its use.
Custom themes are JSON files in ~/.clarook/themes, in a trusted project's .clarook/themes, or in packages.`;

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
    console.log(USAGE);
    process.exit(command === "--help" ? 0 : 2);
  }
  const sources = themeSources(loadConfig().config.packages, undefined, process.cwd());
  const names = [...BUILTIN_THEMES, ...themeNames(sources)];
  if (command === undefined) {
    for (const entry of names)
      console.log(BUILTIN_THEMES.includes(entry as never) ? `${entry}  built-in` : entry);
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
    for (const entry of name ? [name] : names) {
      applyTheme(resolveTheme(entry, sources));
      console.log(`\n${themeSpecimen(entry).join("\n")}\n`);
    }
  }
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
