// 以前发过的话:从本目录的会话文件里现读,不另存一份。↑ 只翻本会话的,这里管更早的。
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { withoutAttachments } from "./attachments.js";
import { summaryLine } from "./cards.js";
import { K } from "./keybindings.js";
import { normalizeSessionSearch } from "./session-search.js";
import { localDay } from "./session-usage.js";
import { isSessionFile, isSubagentFile } from "./sessions.js";
import { plainDisplayText } from "./tui-format.js";
import { Palette, type PaletteItem } from "./tui-palette.js";

export type PastInput = { text: string; at: string };

/**
 * 会话里用户输入过的文字,由旧到新。消息去掉发送时拼上的 @文件 附件块,
 * 用户 shell 按 ! 或 !! 还原成打的样子。
 */
export function typedInputs(events: readonly AgentEvent[]): PastInput[] {
  const out: PastInput[] = [];
  for (const event of events) {
    if (event.type === "user/message") {
      const text = withoutAttachments(event.text);
      if (text.trim()) out.push({ text, at: event.at });
    } else if (event.type === "user/shell")
      out.push({ text: `${event.excludeFromContext ? "!!" : "!"}${event.command}`, at: event.at });
  }
  return out;
}

/** 只认要用的几种行:工具结果占了会话文件的大半,不解析。本程序写的行都以 type 开头。 */
const LINES = /^\{"type":"(user\/message|user\/shell|session\/directory|request)".*$/gm;

function inputsOf(file: string, cwd: string): PastInput[] {
  const events: AgentEvent[] = [];
  let started = false;
  let directory: string | undefined;
  for (const [line, type] of file.matchAll(LINES)) {
    if (type === "request") {
      started = true;
      continue;
    }
    let event: AgentEvent;
    try {
      event = JSON.parse(line) as AgentEvent;
    } catch {
      continue;
    }
    if (event.type === "session/directory") directory = event.cwd;
    // 第一次请求之前连着几条消息时取最后一条:前面的是 --instructions-as user 的前言,不是用户打的。
    else if (
      event.type === "user/message" &&
      !started &&
      events.length === 1 &&
      events[0]?.type === "user/message"
    )
      events[0] = event;
    else events.push(event);
  }
  // 所有项目共用一个会话目录时,只要这个目录的;没记录目录的旧会话不猜,照旧列出(与 --continue 同一规则)。
  return directory !== undefined && resolve(directory) !== resolve(cwd) ? [] : typedInputs(events);
}

/** 由新到旧,一份会话给一批。读不了的文件跳过。 */
export async function* pastInputs(
  dir: string,
  cwd: string,
  skip: readonly string[],
): AsyncGenerator<PastInput[]> {
  const skipped = new Set(skip.map((file) => resolve(file)));
  const names = await readdir(dir).catch(() => []);
  // 文件名以建立时间开头。
  for (const name of names.sort().reverse()) {
    const file = resolve(join(dir, name));
    if (!isSessionFile(name) || isSubagentFile(name) || skipped.has(file)) continue;
    const text = await readFile(file, "utf8").catch(() => "");
    const inputs = inputsOf(text, cwd).reverse();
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
    private readonly pick: (text: string) => void,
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
    for (const { text, at } of inputs) {
      if (this.seen.has(text)) continue;
      this.seen.add(text);
      const plain = plainDisplayText(text).trim();
      const label = summaryLine(text, LABEL_WIDTH);
      const item: PaletteItem = {
        kind: "input",
        label,
        note: Number.isNaN(Date.parse(at)) ? "" : localDay(new Date(at)),
        ...(label !== plain && { details: plain }),
        run: () => this.pick(text),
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
