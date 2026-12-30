// 以前发过的话:从本目录的会话文件里现读,不另存一份。↑ 只翻本会话的,这里管更早的。
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { typedPart } from "./attachments.js";
import { summaryLine } from "./cards.js";
import { K } from "./keybindings.js";
import { isLoopRun } from "./loop.js";
import { normalizeSessionSearch } from "./session-search.js";
import { localDay } from "./session-usage.js";
import { isSessionFile, isSubagentFile } from "./sessions.js";
import { cleanPasteText } from "./tui-format.js";
import { Palette, type PaletteItem } from "./tui-palette.js";
import { shellInput } from "./tui-shell.js";
import { visibleFormatChars } from "./ui/index.js";

/** chat:以 ! 开头但当时是按文字发的,再发时不能变成命令。 */
export type PastInput = { text: string; at: string; chat: boolean };

/** 目标检查与审查写给模型的话,以这样的一句开头(cli/goal.ts、cli/review.ts)。 */
const AUTOMATED = /^(?:Automated |Goal check )[^\n.]*, not a message from the user\./;

/** 这条 user 消息是用户自己发的。日期附注与计划复述紧跟在写明原因的事实后面;循环、审查与目标的话也不是用户打的。 */
export function isTyped(events: readonly AgentEvent[], index: number): boolean {
  const event = events[index];
  const before = events[index - 1];
  return (
    event?.type === "user/message" &&
    typeof event.text === "string" &&
    !(before?.type === "decision" && (before.slot === "facts" || before.slot === "plan")) &&
    !isLoopRun(events, index) &&
    !AUTOMATED.test(event.text)
  );
}

/** 用户 shell 按 ! 或 !! 还原成打的样子。会话文件可能来自别人:藏着的终端序列在屏幕上看不见,不能进输入框。 */
export function typedInputs(events: readonly AgentEvent[]): PastInput[] {
  const out: PastInput[] = [];
  let started = false;
  let opening: AgentEvent | undefined;
  events.forEach((event, index) => {
    if (event.type === "request") started = true;
    else if (event.type === "user/message" && isTyped(events, index)) {
      // 第一次请求之前连着几条时取最后一条:前面的是 --instructions-as user 的前言。
      if (!started && opening) out.pop();
      const text = cleanPasteText(typedPart(event.text).text);
      opening = started || !text.trim() ? undefined : event;
      if (text.trim()) out.push({ text, at: event.at, chat: shellInput(text) !== undefined });
    } else if (event.type === "user/shell" && typeof event.command === "string") {
      opening = undefined;
      const text = cleanPasteText(`${event.excludeFromContext ? "!!" : "!"}${event.command}`);
      out.push({ text, at: event.at, chat: false });
    }
  });
  return out;
}

/** 只认要用的几种行:工具结果占了会话文件的大半,不解析。本程序写的行都以 type 开头。 */
const LINES =
  /^\{"type":"(user\/message|user\/shell|session\/directory|request|decision|ext\/event)".*$/gm;

function inputsOf(file: string, cwd: string): PastInput[] {
  const events: AgentEvent[] = [];
  let directory: string | undefined;
  for (const [line, type] of file.matchAll(LINES)) {
    try {
      // 请求只看有没有,不解析。
      const event = (type === "request" ? { type } : JSON.parse(line)) as AgentEvent;
      if (event.type === "session/directory") directory = event.cwd;
      events.push(event);
    } catch {
      // 写了一半的行。
    }
  }
  // 所有项目共用一个会话目录时,只要这个目录的;没记录目录的旧会话不猜,照旧列出(与 --continue 同一规则)。
  return typeof directory === "string" && resolve(directory) !== resolve(cwd)
    ? []
    : typedInputs(events);
}

/** 由新到旧,一份会话给一批。读不了的文件跳过。 */
export async function* pastInputs(
  dir: string,
  cwd: string,
  skip: readonly string[],
): AsyncGenerator<PastInput[]> {
  const skipped = new Set(skip.map((file) => resolve(file)));
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  // 链接与管道不读:会话文件都是普通文件。文件名以建立时间开头。
  const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  for (const name of names.sort().reverse()) {
    const file = resolve(join(dir, name));
    if (!isSessionFile(name) || isSubagentFile(name) || skipped.has(file)) continue;
    let inputs: PastInput[];
    try {
      inputs = inputsOf(await readFile(file, "utf8"), cwd).reverse();
    } catch {
      continue;
    }
    if (inputs.length) yield inputs;
  }
}

const LABEL_WIDTH = 60;

/** 搜索以前的输入:每个词都要出现,次序保持由新到旧。 */
export class InputHistory extends Palette {
  private readonly seen = new Set<string>();
  private readonly texts = new Map<PaletteItem, string>();
  private readonly status: { reading: boolean };

  constructor(
    private readonly pick: (input: PastInput) => void,
    onClose: () => void,
    onChange: () => void,
    height: () => number,
  ) {
    const status = { reading: true };
    super([], onClose, onChange, height, {
      get heading() {
        return `Earlier inputs in this folder${status.reading ? " · reading…" : ""}`;
      },
      action: "put in the input",
    });
    this.status = status;
    this.emptyMessage = "Reading sessions…";
  }

  add(inputs: readonly PastInput[]): void {
    for (const input of inputs) {
      const { text, at, chat } = input;
      const key = `${chat}${text}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      const plain = visibleFormatChars(text).trim();
      const label = summaryLine(plain, LABEL_WIDTH);
      const item: PaletteItem = {
        kind: "input",
        label,
        note: Number.isNaN(Date.parse(at)) ? "" : localDay(new Date(at)),
        ...(label !== plain && { details: plain }),
        run: () => this.pick(input),
      };
      this.items.push(item);
      this.texts.set(item, normalizeSessionSearch(text));
    }
  }

  done(): void {
    this.status.reading = false;
    this.emptyMessage = this.items.length
      ? `No earlier input matches · ${K.esc} back`
      : "Nothing was sent in this folder yet";
  }

  protected override matchItems(items: PaletteItem[], query: string): PaletteItem[] {
    const words = normalizeSessionSearch(query).split(" ");
    return items.filter((item) => words.every((word) => this.texts.get(item)?.includes(word)));
  }
}
