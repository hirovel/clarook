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
    for (const { name } of this.connecting()) void this.follow(name, kept);
  }

  /** 等待期间服务器可能换了定义,所以每次按名字重新找。连上后要立刻关,第一次请求紧接着就发。 */
  private async follow(name: string, kept: ReadonlySet<string>): Promise<void> {
    let waited: Promise<void> | undefined;
    // 先看点名还算不算数:会话已经换掉时,它的来源与工具都不能再读。
    while (this.kept === kept) {
      const source = this.sources().find((entry) => entry.name === name);
      if (!source) return;
      if (source.state !== "connecting") {
        const off = this.tools()
          .map((tool) => tool.name)
          .filter((tool) => ownsTool(source, tool) && !kept.has(tool));
        if (off.length) this.switchOff(off);
        return;
      }
      if (waited === source.settled) await new Promise((resolve) => setImmediate(resolve));
      waited = source.settled;
      await waited;
    }
  }

  allow(name: string): void {
    this.kept?.add(name);
  }

  /** 全部打开、名单由设置重写或会话结束之后,点名不再算数。 */
  forget(): void {
    this.kept = undefined;
  }

  /** 重载后的会话接着用同一份点名。 */
  names(): string[] | undefined {
    return this.kept && [...this.kept];
  }
}
