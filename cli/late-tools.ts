// “只留这些工具”对还没到的工具也要算数:服务器在后台连接,连上之后多出来的、没点名的也关掉。
import { ownsTool, type ToolSource } from "../src/tool-sources.js";
import type { Tool } from "../src/tools.js";

export class LateTools {
  /** 最近一次点名;之后单独打开的也加进来。 */
  private kept: Set<string> | undefined;

  constructor(
    private readonly sources: () => readonly ToolSource[],
    private readonly tools: () => readonly Tool[],
    private readonly switchOff: (names: string[]) => void,
  ) {}

  private connecting(): ToolSource[] {
    return this.sources().filter((source) => source.state === "connecting");
  }

  /** 名字属于正在连接的服务器:现在没有这个工具,不等于写错了。 */
  expects(name: string): boolean {
    return this.connecting().some((source) => ownsTool(source, name));
  }

  only(names: readonly string[]): void {
    const kept = new Set(names);
    this.kept = kept;
    for (const source of this.connecting())
      void source.settled.then(() => {
        if (this.kept !== kept) return;
        const off = this.tools()
          .map((tool) => tool.name)
          .filter((name) => ownsTool(source, name) && !kept.has(name));
        if (off.length) this.switchOff(off);
      });
  }

  allow(name: string): void {
    this.kept?.add(name);
  }
}
