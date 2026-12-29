import { resolve } from "node:path";
import { errorMessage } from "../src/providers/errors.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import { pathKey } from "./resource-paths.js";
import { parseSessionSearch, scoreSessionSearch } from "./session-search.js";
import { type SessionSummary, sessionTitle } from "./sessions.js";
import { c } from "./theme.js";
import { localMinute, plainDisplayText } from "./tui-format.js";
import { ListPicker } from "./tui-list-picker.js";
import { Palette, type PaletteItem } from "./tui-palette.js";
import { Input, truncateToWidth } from "./ui/index.js";

type SessionItem = PaletteItem & { session: SessionSummary };
const ORDERS = ["Recent", "Created", "Relevance", "Threaded"] as const;

const sessionKey = (file: string): string => pathKey(resolve(file));

// 输入按最近活动降序。每次把尚未展示的祖先链加入已有父节点，兄弟自然按整棵子树的最新活动排序。
function threadedItems(recent: SessionItem[]): SessionItem[] {
  type Node = { item: SessionItem; children: Node[] };
  const nodes = new Map<string, Node>();
  for (const item of recent) nodes.set(sessionKey(item.session.file), { item, children: [] });
  const roots: Node[] = [];
  const placed = new Set<Node>();
  for (const node of nodes.values()) {
    if (placed.has(node)) continue;
    const chain: Node[] = [];
    let ancestor: Node | undefined = node;
    while (ancestor && !placed.has(ancestor)) {
      placed.add(ancestor);
      chain.push(ancestor);
      const parent: string | undefined = ancestor.item.session.parentSession;
      ancestor = parent ? nodes.get(sessionKey(parent)) : undefined;
    }
    // 文件被手工替换时可能形成环，从本次链上断开一次以保留所有可选文件。
    let siblings = ancestor && !chain.includes(ancestor) ? ancestor.children : roots;
    for (const entry of chain.reverse()) {
      siblings.push(entry);
      siblings = entry.children;
    }
  }

  const result: SessionItem[] = [];
  const stack = roots.reverse().map((node) => ({ node, depth: 0 }));
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { node, depth } = next;
    const prefix = depth ? `${"  ".repeat(Math.min(depth - 1, 8))}↳ ` : "";
    result.push(prefix ? { ...node.item, label: prefix + node.item.label } : node.item);
    for (const child of node.children.reverse()) stack.push({ node: child, depth: depth + 1 });
  }
  return result;
}

/** 说明里的用户消息:有显示名时写第一条;最后一条与第一条不同时写最后一条。 */
function messageLines({ displayName, firstUser, lastUser }: SessionSummary): string[] {
  return [
    ...(displayName?.trim() && firstUser ? [`First message: ${firstUser}`] : []),
    ...(lastUser && lastUser !== firstUser ? [`Last message: ${lastUser}`] : []),
  ];
}

function sessionItems(
  sessions: readonly SessionSummary[],
  select: (file: string) => void,
): SessionItem[] {
  const listed = new Set(sessions.map((session) => sessionKey(session.file)));
  return sessions.map((session) => ({
    kind: "session",
    session,
    label: plainDisplayText(sessionTitle(session) ?? "No user message")
      .replace(/\s+/g, " ")
      .trim(),
    note: plainDisplayText(
      [
        `Last activity ${localMinute(session.modifiedAt)} · ${session.model ?? "Unknown model"} · ${session.requests} requests${session.fork ? " · copy" : ""}`,
        `Directory: ${session.cwd ?? "Unknown"}`,
        ...messageLines(session),
        session.file,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    details: plainDisplayText(
      [
        session.parentSession &&
          `Parent${listed.has(sessionKey(session.parentSession)) ? "" : " (not in list)"}: ${session.parentSession}`,
        session.sessionId && `Session ID: ${session.sessionId}`,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    run: () => select(session.file),
  }));
}

/** 一次查询的视图;不保存筛选偏好,不复制日志或模型上下文。 */
export class SessionSelector extends Palette {
  private readonly view: { current: boolean; named: boolean; order: number };
  private confirmation: ListPicker | undefined;
  private renaming: { file: string; input: Input; error?: string } | undefined;

  constructor(
    sessions: readonly SessionSummary[],
    private readonly cwd: string,
    /** chooseSetup:先问用哪一份设置;缺省沿用会话记录里的。 */
    private readonly select: (file: string, chooseSetup?: boolean) => void,
    private readonly dismiss: () => void,
    private readonly changed: () => void,
    private readonly dialogHeight: () => number,
    private readonly remove?: (file: string) => void,
    /** 给选中的会话改显示名;空串清除。文件名不变。 */
    private readonly rename?: (file: string, name: string) => void,
  ) {
    const view = { current: false, named: false, order: 0 };
    super(sessionItems(sessions, select), dismiss, changed, dialogHeight, {
      get heading() {
        return `Resume · ${view.current ? "Current folder" : "All folders"} · ${view.named ? "Named only" : "All names"} · ${ORDERS[view.order]}`;
      },
      action: "open",
      hint: `${keyLabel("app.session.setup")} setup · ${keyLabel("app.session.toggleCwdFilter")} folder · ${keyLabel("app.session.toggleNamedFilter")} named · ${keyLabel("app.session.toggleSort")} sort${rename ? ` · ${keyLabel("app.session.rename")} rename` : ""}${remove ? ` · ${keyLabel("app.session.delete")} delete` : ""}\nOriginal user/assistant text · "phrase" · re:<pattern>`,
    });
    this.view = view;
  }

  /** 删除尝试后读取磁盘实际状态;搜索与视图仍属于同一个选择器。 */
  setSessions(sessions: readonly SessionSummary[]): void {
    this.items.splice(0, this.items.length, ...sessionItems(sessions, this.select));
    this.resetSelection();
  }

  override render(width = 80): string[] {
    if (this.renaming) {
      const { file, input, error } = this.renaming;
      return [
        truncateToWidth(` ${c.bold("Rename session")}  ${c.subtle(plainDisplayText(file))}`, width),
        ...input.render(Math.max(1, width - 1)).map((line) => ` ${line}`),
        ...(error ? [truncateToWidth(` ${c.danger(`✗ ${error}`)}`, width)] : []),
        truncateToWidth(
          ` ${c.subtle(`${K.submit} save · ${K.esc} back · an empty name clears it`)}`,
          width,
        ),
      ];
    }
    return this.confirmation?.render(width) ?? super.render(width);
  }

  private startRename(session: SessionSummary): void {
    const input = new Input();
    input.focused = true;
    input.setValue(plainDisplayText(session.displayName ?? ""));
    const back = () => {
      this.renaming = undefined;
      this.changed();
    };
    input.onEscape = back;
    input.onSubmit = (value) => {
      try {
        this.rename?.(session.file, value);
        back();
      } catch (error) {
        if (this.renaming) this.renaming.error = plainDisplayText(errorMessage(error));
        this.changed();
      }
    };
    this.renaming = { file: session.file, input };
    this.changed();
  }

  private confirmDeletion(file: string): void {
    const back = () => {
      this.confirmation = undefined;
      this.changed();
    };
    const path = plainDisplayText(file);
    const picker = new ListPicker(
      "Delete session permanently?",
      [
        { label: "Keep session", note: path, current: true },
        {
          label: "Delete permanently",
          note: `${path}\nDeletes this session's log, its trace, MCP, recording and input files, and the sessions of its sub-agents.\nProject files stay. This cannot be undone.`,
        },
      ],
      `${K.move} choose · ${K.enter} select · ${K.esc} back`,
      (row) => {
        if (row.label === "Keep session") {
          back();
          return;
        }
        try {
          this.remove?.(file);
          back();
        } catch (error) {
          picker.showError(plainDisplayText(errorMessage(error)));
        }
      },
      back,
      this.changed,
      this.dialogHeight,
      false, // 删除不可撤销:上下键到首尾就停。
    );
    this.confirmation = picker;
    this.changed();
  }

  protected override matchItems(items: PaletteItem[], query: string): SessionItem[] {
    const parsed = parseSessionSearch(query);
    if ("error" in parsed) {
      this.emptyMessage = plainDisplayText(parsed.error);
      return [];
    }
    this.emptyMessage = "no match";
    const rows = (items as SessionItem[]).filter(
      ({ session }) =>
        (!this.view.named || Boolean(session.displayName?.trim())) &&
        (!this.view.current ||
          (session.cwd !== undefined && resolve(session.cwd) === resolve(this.cwd))),
    );
    const scored = rows.flatMap((item) => {
      const score = scoreSessionSearch(item.session, parsed);
      return score === undefined ? [] : [{ item, score }];
    });
    const order = ORDERS[this.view.order];
    const field = order === "Created" ? "startedAt" : "modifiedAt";
    scored.sort(
      (a, b) =>
        (order === "Relevance" || order === "Threaded" ? a.score - b.score : 0) ||
        (Date.parse(b.item.session[field]) || 0) - (Date.parse(a.item.session[field]) || 0) ||
        a.item.session.file.localeCompare(b.item.session.file),
    );
    const sorted = scored.map(({ item }) => item);
    return order === "Threaded" && !query.trim() ? threadedItems(sorted) : sorted;
  }

  override handleInput(data: string): void {
    if (this.renaming) {
      this.renaming.input.handleInput(data);
      this.changed();
      return;
    }
    if (this.confirmation) {
      this.confirmation.handleInput(data);
      return;
    }
    if (this.rename && pressed(data, "app.session.rename")) {
      const selected = this.matches()[this.index] as SessionItem | undefined;
      if (selected) this.startRename(selected.session);
      return;
    }
    if (pressed(data, "app.session.setup")) {
      const selected = this.matches()[this.index] as SessionItem | undefined;
      if (!selected) return;
      this.dismiss();
      this.select(selected.session.file, true);
      return;
    }
    if (this.remove && pressed(data, "app.session.delete")) {
      const selected = this.matches()[this.index] as SessionItem | undefined;
      if (selected) this.confirmDeletion(selected.session.file);
      return;
    }
    if (pressed(data, "app.session.toggleCwdFilter")) this.view.current = !this.view.current;
    else if (pressed(data, "app.session.toggleNamedFilter")) this.view.named = !this.view.named;
    else if (pressed(data, "app.session.toggleSort"))
      this.view.order = (this.view.order + 1) % ORDERS.length;
    else {
      super.handleInput(data);
      return;
    }
    this.resetSelection();
    this.changed();
  }
}
