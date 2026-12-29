// 画第一行之前定下的外观:终端底色、主题、按键、图片与色深。主界面与独立的检视器共用。

import type { CommonArgs } from "./args.js";
import type { Bootstrap } from "./bootstrap.js";
import { applyKeybindings, resolveKeybindings } from "./keybindings.js";
import { themeSources } from "./packages.js";
import {
  applyTheme,
  queryTerminalBackground,
  resolveTheme,
  setColorDepth,
  setTerminalLook,
  terminalLook,
} from "./theme.js";
import { getCapabilities, setCapabilityOverrides } from "./ui/index.js";

/** 配置有错时抛出,调用方在进入界面前报错。 */
export async function setupAppearance(boot: Bootstrap, args: CommonArgs): Promise<void> {
  // 先问终端的底色:主题按它选深浅两组里的一组,并核对每个颜色的对比度。问不到就看环境变量。
  setTerminalLook(terminalLook(await queryTerminalBackground()));
  applyTheme(
    resolveTheme(
      args.theme ?? "eagle",
      themeSources(boot.config.packages, undefined, process.cwd(), args),
    ),
  );
  applyKeybindings(resolveKeybindings(boot.config.keybindings));
  // auto 按环境探测;其余三种覆盖探测结果。
  if (args.inlineImages && args.inlineImages !== "auto")
    setCapabilityOverrides({ images: args.inlineImages === "off" ? null : args.inlineImages });
  // 终端不认 24 位色(探测结果)时,颜色画成最近的 256 色序号。
  setColorDepth(getCapabilities().trueColor);
}
