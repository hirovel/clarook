// 策略槽在会话中切换:每次切换记 session/slot,下一次 turn 起生效。
// 审批槽的三种形态与审批提示组件也在这里:它是唯一需要界面参与的槽。

import {
  APPROVE_MODES,
  type ApprovalConfig,
  type ApproveDecision,
  bashPrefixRule,
  DEFAULT_APPROVAL,
  describeApproval,
  isApproveMode,
  outsideCwd,
  policyApprove,
  readOnlyApprove,
  sessionRuleMatches,
  subjectOf,
} from "../src/approval.js";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/compaction-presets.js";
import { DEFAULT_CONFIG_PATH, type Preset, updateConfig } from "../src/config.js";
import { now, type ToolCall } from "../src/events.js";
import {
  type ApproveOrigin,
  type ApprovePolicy,
  allowAll,
  type CompactionTiming,
  queueToTurnEnd,
  steer,
} from "../src/loop.js";
import { parseSetting, settingDef } from "../src/settings.js";
import { isCompactionTrigger, parsePreservation } from "./bootstrap.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import {
  approvalTrusted,
  changeProjectApproval,
  ignoredProjectApprovalRules,
  projectApprovalRules,
} from "./project-trust.js";
import { buildCompaction } from "./strategies.js";
import { c, G, selectedText } from "./theme.js";
import {
  applyToolPrompts,
  describeToolPrompts,
  isToolPromptStyle,
  STYLE_NOTES,
  styleTokens,
  TOOL_PROMPT_STYLES,
} from "./tool-prompts.js";
import type { TuiAppDeps } from "./tui-app.js";
import type { ApprovalState, TuiContext } from "./tui-context.js";
import {
  ARG_SUMMARY_MAX,
  formatArgs,
  plainDisplayText,
  printableInput,
  toolCallDetail,
  visibleFormatChars,
} from "./tui-format.js";
import { TextEditor } from "./tui-text-editor.js";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./ui/index.js";

// ---------- 审批 ----------

/** allow-session 带上要记住的会话规则:工具名,或 bash 命令前缀 `bash:git status *`;allow-project 另存进配置。 */
type ApprovalChoice =
  | { kind: "allow" | "deny"; reason?: string }
  | { kind: "allow-session"; rule: string }
  | { kind: "allow-project"; rule: string };

/** 规则归原会话,显示归当前终端;切会话不把旧请求交给新会话的权限。 */
export type ApprovalRequest = {
  call: ToolCall;
  why: string;
  signal?: AbortSignal;
  rules: ApprovalState;
  cwd: string;
  origin?: string;
};
export type ApprovalPresentation = {
  completion: Promise<ApproveDecision | undefined>;
  /** 换视图只撤下呈现,undefined要求宿主在新视图继续同一请求。 */
  detach(): void;
};

/**
 * 审批选项,顺序固定:允许一次、按命令前缀记住本会话与本项目(仅 bash 且命令能给出前缀时)、按工具记住、拒绝并说明、拒绝。
 * 记住的作用域写在文案里。
 */
type ApprovalOption = { kind: ApprovalChoice["kind"] | "reason"; label: string; rule?: string };

function approvalOptions(call: ToolCall): ApprovalOption[] {
  const command = subjectOf(call);
  const prefix =
    call.name === "bash" && command !== undefined ? bashPrefixRule(command) : undefined;
  return [
    { kind: "allow", label: "Allow once" },
    ...(prefix
      ? [
          {
            kind: "allow-session" as const,
            label: `Allow \`${prefix.slice("bash:".length)}\` for this session`,
            rule: prefix,
          },
          {
            kind: "allow-project" as const,
            label: `Always allow \`${prefix.slice("bash:".length)}\` in this project`,
            rule: prefix,
          },
        ]
      : []),
    { kind: "allow-session", label: "Allow this tool for this session", rule: call.name },
    { kind: "reason", label: "Deny and tell the model why" },
    { kind: "deny", label: "Deny" },
  ];
}

/**
 * 审批提示的原始参数回显:摘要行已经写出整条命令,参数只有 command 时再铺一份 JSON 只是重复。
 * 摘要截断的长命令仍在详情里补全原文;带其他参数(如 timeout)时整体回显,审批人才能核对完整调用。
 */
function argsEcho(args: unknown): string {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const a = args as Record<string, unknown>;
    const keys = Object.keys(a);
    if (
      keys.length === 1 &&
      keys[0] === "command" &&
      typeof a.command === "string" &&
      a.command !== ""
    ) {
      const command = visibleFormatChars(plainDisplayText(a.command));
      // 显示用的清理会去掉控制字符、把格式字符写成转义;命令里有这类字符时照旧回显 JSON,审批人能看到转义后的原文。
      if (command !== a.command) return visibleFormatChars(JSON.stringify(args, null, 2));
      return command.length > ARG_SUMMARY_MAX ? command : "";
    }
  }
  return visibleFormatChars(JSON.stringify(args, null, 2) ?? "");
}

/**
 * 审批提示:一行问题(工具、参数、为什么要问),edit/write 的 diff,四个纵向选项,一行淡色提示。
 * ↑↓ 或数字 1–4 移动,Enter 执行;Esc 视为拒绝。
 * 第三项进入输入理由,理由原样进工具结果喂回模型。
 */
export class ApprovalPrompt implements Component {
  private mode: "choose" | "reason" = "choose";
  private reason = "";
  private index = 0;
  private offset = 0;
  private reasonOffset = 0;
  private page = 1;
  private contentRows = 0;
  private contentWidth = -1;
  private content: string[] = [];
  private readonly options: ApprovalOption[];

  constructor(
    private readonly call: ToolCall,
    private readonly why: string,
    private readonly onDecide: (d: ApprovalChoice) => void,
    private readonly onChange: () => void = () => {},
    private readonly height: () => number = () => 30,
    private readonly cwd?: string,
    private readonly extraHint?: string,
  ) {
    this.options = approvalOptions(call);
  }

  render(width = 120): string[] {
    const inner = Math.max(1, width - 2);
    if (this.mode === "choose" && this.contentWidth !== inner) {
      const detail =
        toolCallDetail(this.call.name, this.call.args, "full") || argsEcho(this.call.args);
      this.content = [
        c.subtle(this.why),
        ...(visibleWidth(this.call.name) > inner - 2 ? [c.muted(this.call.name)] : []),
        c.muted(formatArgs(this.call.args, { cwd: this.cwd })),
        ...(detail ? detail.split("\n") : []),
      ].flatMap((line) => wrapTextWithAnsi(line, inner));
      this.contentWidth = inner;
    }
    const all =
      this.mode === "reason"
        ? wrapTextWithAnsi(`${c.muted("reason:")} ${c.text(this.reason)}${c.subtle("▏")}`, inner)
        : this.content;
    const layout = (actions: string[]) => {
      const rows = actions.flatMap((line) => wrapTextWithAnsi(line, inner));
      this.contentRows = all.length;
      // 身份、分隔与操作先占预算;内容超长时再为分页读数留一行。
      const room = Math.max(1, this.height() - rows.length - 2);
      this.page = Math.max(1, room - Number(all.length > room));
      const offset = Math.min(
        this.mode === "reason" ? this.reasonOffset : this.offset,
        Math.max(0, all.length - this.page),
      );
      if (this.mode === "reason") this.reasonOffset = offset;
      else this.offset = offset;
      return [
        truncateToWidth(`${c.danger("?")} ${c.bold(c.text(this.call.name))}`, inner, "…"),
        ...all.slice(offset, offset + this.page),
        ...(all.length > this.page
          ? [
              truncateToWidth(
                c.subtle(
                  `${K.page} ${this.mode === "reason" ? "reason" : "details"} · ${offset + 1}-${Math.min(all.length, offset + this.page)}/${all.length}`,
                ),
                inner,
                "…",
              ),
            ]
          : []),
        "",
        ...rows,
      ].map((line) => ` ${line}`);
    };
    if (this.mode === "reason") {
      return layout([c.subtle(`  ${K.submit} deny with this reason · ${K.esc} back`)]);
    }
    const options = this.options;
    const labelWidth = Math.max(...options.map((o) => o.label.length));
    // 窄屏不补齐短选项;尾部空格会把按键提示挤到下一行,耗尽详情和操作区域。
    const aligned = labelWidth + 16 <= inner;
    const rows = options.map((o, i) => {
      const cursor = i === this.index ? selectedText(G.cursor) : " ";
      const label = aligned ? o.label.padEnd(labelWidth) : o.label;
      const text = i === this.index ? selectedText(label) : c.text(label);
      return `  ${cursor} ${c.subtle(`${i + 1}.`)} ${text}${o.kind === "deny" ? c.subtle(`  ${K.esc}`) : ""}`;
    });
    return layout([
      ...rows,
      c.subtle(`  ${K.move} or 1–${options.length} choose · ${K.enter} confirm · ${K.esc} deny`),
      ...(this.extraHint ? [c.subtle(`  ${this.extraHint}`)] : []),
    ]);
  }

  private choose(o: ApprovalOption): void {
    if (o.kind === "reason") {
      this.mode = "reason";
      this.onChange();
      return;
    }
    if (o.kind === "allow-session" || o.kind === "allow-project")
      this.onDecide({ kind: o.kind, rule: o.rule ?? this.call.name });
    else this.onDecide({ kind: o.kind });
  }

  handleInput(data: string): void {
    if (pressed(data, "tui.select.pageUp") || pressed(data, "tui.select.pageDown")) {
      const offset = Math.max(
        0,
        Math.min(
          Math.max(0, this.contentRows - this.page),
          (this.mode === "reason" ? this.reasonOffset : this.offset) +
            (pressed(data, "tui.select.pageUp") ? -this.page : this.page),
        ),
      );
      if (this.mode === "reason") this.reasonOffset = offset;
      else this.offset = offset;
      this.onChange();
      return;
    }
    if (this.mode === "reason") {
      const before = this.reason;
      if (pressed(data, "tui.input.submit")) {
        const reason = this.reason.trim();
        this.onDecide({ kind: "deny", ...(reason && { reason }) });
      } else if (pressed(data, "tui.select.cancel")) {
        this.mode = "choose";
        this.reason = "";
        this.reasonOffset = 0;
      } else if (pressed(data, "tui.editor.deleteCharBackward") || data === "\b")
        this.reason = Array.from(this.reason).slice(0, -1).join("");
      else if (!data.startsWith("\x1b") || data.startsWith("\x1b[200~"))
        this.reason += printableInput(data);
      // 编辑仍发生在末尾;分页查看不会改文本,继续输入时才回到末尾。
      if (this.mode === "reason" && this.reason !== before)
        this.reasonOffset = Number.POSITIVE_INFINITY;
      this.onChange();
      return;
    }
    const options = this.options;
    const count = options.length;
    if (pressed(data, "tui.select.up")) this.index = (this.index + count - 1) % count;
    else if (pressed(data, "tui.select.down")) this.index = (this.index + 1) % count;
    else if (/^[1-9]$/.test(data) && Number(data) <= count) this.index = Number(data) - 1;
    else if (pressed(data, "tui.select.confirm")) {
      this.choose(options[this.index] as ApprovalOption);
      return;
    } else if (pressed(data, "tui.select.cancel")) {
      this.onDecide({ kind: "deny" });
      return;
    }
    this.onChange();
  }

  invalidate(): void {}
}

/** 审批状态的启动形态:deps.approve 是 all / ask / readonly / 规则对象;不是规则对象时规则取 rules(配置里的那份)。 */
export function initialApproval(
  approve: TuiAppDeps["approve"],
  rules: ApprovalConfig = DEFAULT_APPROVAL,
): ApprovalState {
  return {
    cfg: structuredClone(typeof approve === "object" ? approve : rules),
    mode: approve === undefined ? "all" : typeof approve === "string" ? approve : "policy",
    alwaysAllow: new Set(),
    overlay: undefined,
    prompt: undefined,
  };
}

/**
 * 记住的放行:本会话名单,以及本项目保存的前缀规则(会话名单没中才读配置)。两者同走 sessionRuleMatches 的复合命令检查;
 * 策略模式下 cwd 之外的路径仍按路径问,不被按工具记住的规则盖过。
 */
export function rememberedAllow(rules: ApprovalState, call: ToolCall, cwd: string): boolean {
  if (rules.mode === "policy" && (rules.cfg.outsideCwd ?? "ask") === "ask" && outsideCwd(call, cwd))
    return false;
  const matches = (rule: string) => sessionRuleMatches(rule, call, cwd);
  return [...rules.alwaysAllow].some(matches) || projectApprovalRules(cwd).some(matches);
}

/** 问一次就是一次;选择本会话放行才把工具加进临时名单。拒绝以错误结果回喂模型。 */
export function askApproval(
  ctx: TuiContext,
  call: ToolCall,
  why = "asked for every call",
  signal?: AbortSignal,
  request?: ApprovalRequest,
  origin?: string,
): Promise<ApproveDecision> {
  const a = ctx.approval;
  const rules = request?.rules ?? a;
  if (signal?.aborted) return Promise.resolve(false);
  if (rememberedAllow(rules, call, ctx.cwd)) return Promise.resolve(true);
  if (!request && ctx.deps.requestApproval)
    return ctx.deps.requestApproval({
      call,
      why,
      rules,
      cwd: ctx.cwd,
      ...(signal && { signal }),
      ...(origin && { origin }),
    });
  return presentApproval(
    ctx,
    request ?? {
      call,
      why,
      rules,
      cwd: ctx.cwd,
      ...(signal && { signal }),
      ...(origin && { origin }),
    },
  ).completion.then((decision) => decision ?? false);
}

export function presentApproval(ctx: TuiContext, request: ApprovalRequest): ApprovalPresentation {
  const { call, why, signal, rules } = request;
  const a = ctx.approval;
  let detach = () => {};
  const completion = new Promise<ApproveDecision | undefined>((resolve) => {
    let settled = false;
    const finish = (decision?: ApprovalChoice, transfer = false) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (a.prompt === prompt) {
        a.overlay?.hide();
        a.overlay = undefined;
        a.prompt = undefined;
        delete a.origin;
        ctx.updateStatus();
        if (ctx.dialog.overlay) ctx.dialog.overlay.focus();
        else if (ctx.inspector.overlay) ctx.inspector.overlay.focus();
        else ctx.tui.setFocus(ctx.editor);
      }
      if (transfer) {
        resolve(undefined);
        return;
      }
      if (!decision) {
        ctx.note(c.subtle(`· approve: cancelled ${call.name}; not executed`));
        resolve(false);
        return;
      }
      // 会话规则只记在会话名单里,不进 cfg.allow:前缀规则要经 sessionRuleMatches 的复合命令检查,
      // 放进 cfg.allow 就会被普通通配符放过 `git status; rm -rf x`。/set approve 单列这份名单。
      if (decision.kind === "allow-session") {
        rules.alwaysAllow.add(decision.rule);
        const what = decision.rule === call.name ? "" : `${decision.rule} `;
        ctx.note(c.subtle(`· approve: allowed ${call.name} (${what}not asked again this session)`));
        resolve(true);
        return;
      }
      // 存进配置后由 rememberedAllow 现读,不在会话名单里留第二份;写不了(只读、没有用户目录)才退回会话名单,本会话照样不再问。
      if (decision.kind === "allow-project") {
        try {
          changeProjectApproval(request.cwd, decision.rule, "add");
          ctx.note(
            c.subtle(`· approve: allowed ${call.name} (${decision.rule} saved for this project)`),
          );
        } catch (error) {
          rules.alwaysAllow.add(decision.rule);
          ctx.note(
            c.danger(
              `· approve: allowed ${call.name} (${decision.rule} for this session only; not saved: ${(error as Error).message})`,
            ),
          );
        }
        resolve(true);
        return;
      }
      if (decision.kind === "allow") {
        ctx.note(c.subtle(`· approve: allowed ${call.name}`));
        resolve(true);
        return;
      }
      ctx.note(
        c.danger(`· approve: denied ${call.name}${decision.reason ? `: ${decision.reason}` : ""}`),
      );
      resolve({ allowed: false, ...(decision.reason && { reason: decision.reason }) });
    };
    const onAbort = () => finish();
    const prompt = new ApprovalPrompt(
      call,
      why,
      finish,
      () => ctx.tui.requestRender(),
      () => ctx.deps.terminal.rows,
      request.cwd,
      request.origin
        ? `${keyLabel("app.palette")} tasks / sessions; this approval stays pending`
        : undefined,
    );
    a.prompt = prompt;
    if (request.origin) a.origin = request.origin;
    else delete a.origin;
    a.overlay = ctx.tui.showOverlay(prompt, { width: "100%", anchor: "bottom-left" });
    signal?.addEventListener("abort", onAbort, { once: true });
    ctx.updateStatus();
    ctx.notify(`approval needed: ${call.name}`);
    detach = () => finish(undefined, true);
  });
  return { completion, detach: () => detach() };
}

/** 审批槽的四种形态:all 不问;ask 每个调用都问;policy 按规则裁决,ask 的才问;readonly 只读工具与只读命令放行、其余拒绝。 */
export function approveImpl(ctx: TuiContext): ApprovePolicy {
  const a = ctx.approval;
  if (a.mode === "all") return allowAll;
  // 项目许可在会话准备阶段(视图建好之前)给出,这里读到的就是本视图的状态;子 agent 沿用父的审批槽,也沿用它。
  const trusted = approvalTrusted(ctx.cwd);
  if (a.mode === "readonly") return readOnlyApprove(a.cfg, ctx.cwd, trusted);
  const label = (why: string, origin?: ApproveOrigin) =>
    [origin?.agent, origin?.parent ? `via ${origin.parent.name}` : undefined, why]
      .filter(Boolean)
      .join(" · ");
  if (a.mode === "ask")
    return (call, origin, signal) =>
      askApproval(
        ctx,
        call,
        label("asked for every call", origin),
        signal,
        undefined,
        origin?.agent,
      );
  return policyApprove(
    a.cfg,
    (call, why, origin, signal) =>
      askApproval(ctx, call, label(why, origin), signal, undefined, origin?.agent),
    ctx.cwd,
    undefined,
    trusted,
  );
}

export function approveValue(a: ApprovalState): string {
  const session =
    a.alwaysAllow.size > 0 ? ` · this session [${[...a.alwaysAllow].join(", ")}]` : "";
  return a.mode === "policy" ? `policy: ${describeApproval(a.cfg)}${session}` : a.mode;
}

// ---------- 槽的当前形态与切换 ----------

/** 槽的原始配置值;展示说明不参与保存和恢复。 */
export function initialSlotState(
  deps: TuiAppDeps,
  approval: ApprovalState,
): Record<string, string> {
  return {
    compaction: deps.compactionName ?? DEFAULT_COMPACTION_SETTINGS.compaction,
    preservation: deps.preservationSpec ?? "",
    execution: deps.slots?.execution ?? "sequential",
    steering:
      deps.slots?.steering === queueToTurnEnd ? "turn" : deps.slots?.steering ? "custom" : "step",
    approve: approveValue(approval),
    toolPrompts: describeToolPrompts(deps.toolPrompts),
  };
}

export function recordSlot(ctx: TuiContext, slot: string, value: string): void {
  // 触发模式与时机由 compaction 持有,不另存一份运行值。
  if (slot !== "compactionTrigger" && slot !== "compactionTiming") ctx.slots.state[slot] = value;
  ctx.log.append({ type: "session/slot", at: now(), slot, value });
}

/** 组合名称由这些实际值匹配;不另存一份会影响运行的预设状态。 */
export function currentCompactionSettings(ctx: TuiContext): Preset {
  const initial = { ...DEFAULT_COMPACTION_SETTINGS, ...ctx.setupBase };
  return {
    compaction: ctx.slots.state.compaction ?? initial.compaction,
    compactionTrigger: ctx.compaction.trigger ?? initial.compactionTrigger,
    compactionTiming: ctx.compaction.timing ?? initial.compactionTiming,
    compactionReserve: ctx.compaction.reserveTokens ?? initial.compactionReserve,
    compactionRatio: ctx.compaction.ratio ?? initial.compactionRatio,
    preservation:
      ctx.slots.state.preservation ||
      initial.preservation ||
      DEFAULT_COMPACTION_SETTINGS.preservation,
    compactionPrompt: ctx.slots.state.compactionPrompt ?? initial.compactionPrompt,
    compactionMaxTokens:
      ctx.slots.state.compactionMaxTokens === undefined
        ? initial.compactionMaxTokens
        : Number(ctx.slots.state.compactionMaxTokens),
    compactionAcceptance: ctx.compaction.acceptance ?? initial.compactionAcceptance,
    compactionAppendCallPaths:
      ctx.slots.state.compactionAppendCallPaths === undefined
        ? initial.compactionAppendCallPaths
        : ctx.slots.state.compactionAppendCallPaths === "true",
    compactionLogPointer: ctx.compaction.logPointer ?? initial.compactionLogPointer,
  };
}

/** 设置与命令共用实际修改;失败抛异常,不把显示文案当作结果协议。 */
export async function applySlotValue(ctx: TuiContext, slot: string, value: string): Promise<void> {
  if (ctx.work.busy) throw new Error("Cannot change this while running; press Esc first.");
  switch (slot) {
    case "compaction":
    case "compactionPrompt":
    case "compactionMaxTokens":
    case "compactionAcceptance":
    case "compactionAppendCallPaths":
    case "compactionLogPointer": {
      const def = settingDef(slot);
      if (!def) throw new Error(`Unknown compaction setting: ${slot}`);
      const next = await buildCompaction(
        {
          ...currentCompactionSettings(ctx),
          [slot]: def.type === "text" ? value : parseSetting(def, value),
        },
        ctx.compaction.window,
        ctx.cwd,
      );
      if (ctx.work.busy) throw new Error("Cannot change this while running; press Esc first.");
      delete ctx.compaction.preservation;
      Object.assign(ctx.compaction, next);
      break;
    }
    case "compactionTrigger":
      if (!isCompactionTrigger(value)) throw new Error("Unknown compaction trigger");
      ctx.compaction.trigger = value;
      break;
    case "compactionTiming": {
      const def = settingDef("compactionTiming");
      if (!def) throw new Error("Compaction timing setting is missing");
      ctx.compaction.timing = parseSetting(def, value) as CompactionTiming;
      break;
    }
    case "preservation":
      ctx.compaction.preservation = parsePreservation(
        value,
        currentCompactionSettings(ctx).compaction,
      ).policy;
      break;
    case "execution":
      if (value !== "sequential" && value !== "parallel")
        throw new Error("Unknown execution strategy");
      ctx.agent.setSlot("execution", value);
      break;
    case "steering":
      if (value !== "step" && value !== "turn") throw new Error("Unknown steering strategy");
      ctx.agent.setSlot("steering", value === "step" ? steer : queueToTurnEnd);
      break;
    case "approve":
      if (!isApproveMode(value)) throw new Error("Unknown approval mode");
      ctx.approval.mode = value;
      ctx.agent.setSlot("approve", approveImpl(ctx));
      value = approveValue(ctx.approval);
      break;
    case "toolPrompts":
      setToolPromptStyle(ctx, value);
      return;
    default:
      throw new Error(`Unknown setting ${slot}`);
  }
  recordSlot(ctx, slot, value);
}

function setToolPromptStyle(ctx: TuiContext, value: string): string[] {
  if (!isToolPromptStyle(value)) throw new Error("Unknown tool prompt style");
  ctx.slots.toolPrompts.style = value;
  const changed = applyToolPrompts(ctx.tools, ctx.slots.toolPrompts);
  recordSlot(ctx, "toolPrompts", describeToolPrompts(ctx.slots.toolPrompts));
  return changed;
}

function slotDescription(ctx: TuiContext, slot: string, value: string): string {
  if (slot === "compaction") return `${value} · trigger ${ctx.compaction.trigger ?? "threshold"}`;
  if (slot === "preservation")
    return parsePreservation(
      value || DEFAULT_COMPACTION_SETTINGS.preservation,
      currentCompactionSettings(ctx).compaction,
    ).label;
  return value;
}

/** /inspect slots:当前每个槽的实现。全部是可切换的;切换记事件。 */
export function slotsList(ctx: TuiContext): string {
  const rows = Object.entries(ctx.slots.state).map(
    ([k, val]) => `  ${c.text(k.padEnd(13))} ${c.text(slotDescription(ctx, k, val))}`,
  );
  return [
    `${c.muted("Quick switches")}  ${c.subtle("change with /set <name>; each change is recorded in the session")}`,
    ...rows,
    `  ${c.text("termination".padEnd(13))} ${c.text(ctx.deps.slots?.termination ? "custom" : "untilIdle")}  ${c.subtle("(--max-steps N at startup)")}`,
  ].join("\n");
}

const done = (slot: string, value: string, when = "takes effect from the next turn") =>
  `${c.muted(`· ${slot} → ${value}`)}  ${c.subtle(when)}`;

async function compactionSlot(ctx: TuiContext, v: string): Promise<string> {
  if (!v)
    return c.subtle(
      `compaction is ${ctx.slots.state.compaction}. Usage: /set compaction ${settingDef(
        "compaction",
      )
        ?.values?.map((choice) => choice.label)
        .join("|")}|./strategy.mjs (strategy) · /set compaction threshold|manual|remind (trigger)`,
    );
  if (isCompactionTrigger(v)) {
    await applySlotValue(ctx, "compactionTrigger", v);
    return done(
      "compaction",
      `trigger ${v}`,
      v === "threshold"
        ? "compacts automatically when usage passes the threshold"
        : v === "manual"
          ? "no automatic compaction; /compact when you decide (overflow still compacts once)"
          : "no automatic compaction; the status bar says when you are past the threshold",
    );
  }
  await applySlotValue(ctx, "compaction", v);
  return done("compaction", v, "used by the next auto or manual compaction");
}

async function preservationSlot(ctx: TuiContext, v: string): Promise<string> {
  const usage = c.subtle(
    `preservation is ${ctx.slots.state.preservation}. Usage: /set preservation tokens 20000 | ratio 0.3`,
  );
  if (!v) return usage;
  try {
    await applySlotValue(ctx, "preservation", v);
  } catch (err) {
    const msg = (err as Error).message;
    return msg.startsWith("preservation must be")
      ? usage
      : c.danger(msg.replace(/^preservation /, ""));
  }
  return done("preservation", v, "used by the next compaction");
}

async function executionSlot(ctx: TuiContext, v: string): Promise<string> {
  if (v !== "sequential" && v !== "parallel")
    return c.subtle(
      `execution is ${ctx.slots.state.execution}. Usage: /set execution sequential|parallel`,
    );
  await applySlotValue(ctx, "execution", v);
  return done("execution", v);
}

async function steeringSlot(ctx: TuiContext, v: string): Promise<string> {
  if (v !== "step" && v !== "turn")
    return c.subtle(
      `steering is ${ctx.slots.state.steering}. Usage: /set steering step|turn  (step = inject queued messages at the next step; turn = only when the model stops calling tools)`,
    );
  await applySlotValue(ctx, "steering", v);
  return done("steering", v);
}

async function approveSlot(ctx: TuiContext, v: string): Promise<string> {
  const a = ctx.approval;
  const sub = v.match(/^\S+/)?.[0] ?? "";
  const rule = v.slice(sub.length).trim();
  const show = () => {
    const saved = projectApprovalRules(ctx.cwd);
    const ignored = ignoredProjectApprovalRules(ctx.cwd);
    return [
      `${c.muted("approve")} ${c.text(a.mode)}${a.mode === "policy" ? `  ${c.subtle(describeApproval(a.cfg))}` : ""}`,
      ...(a.alwaysAllow.size > 0
        ? [`${c.muted("this session")} ${c.text([...a.alwaysAllow].join(", "))}`]
        : []),
      ...(saved.length > 0
        ? [`${c.muted("this project (saved)")} ${c.text(saved.join(", "))}`]
        : []),
      ...(ignored.length > 0
        ? [
            c.notice(
              `ignored project rules ${ignored.join(", ")}: the approval prompt no longer offers these prefixes; /set approve forget <rule> removes them`,
            ),
          ]
        : []),
      c.subtle(
        `Usage: /set approve ${APPROVE_MODES.join("|")} · /set approve allow <rule> · /set approve deny <rule> · /set approve forget <rule> · /set approve outside ask|allow|deny`,
      ),
      c.subtle(
        "rule = tool or tool:pattern; bash patterns match the command (bash:git *), path tools match the path (edit:src/**)",
      ),
    ].join("\n");
  };
  const apply = async (label: string) => {
    await applySlotValue(ctx, "approve", a.mode);
    return done("approve", label, "applies to the next tool call");
  };
  if (!sub) return show();
  if (isApproveMode(sub)) {
    a.mode = sub;
    return apply(sub);
  }
  if (sub === "allow" || sub === "deny") {
    if (!rule) return c.danger(`Usage: /set approve ${sub} <rule>`);
    const list = a.cfg[sub] ?? [];
    a.cfg[sub] = list;
    if (!list.includes(rule)) list.push(rule);
    // 只读模式不因加规则悄悄换成 policy:deny 在只读下照样生效,allow 要等用户自己切到 policy。
    if (a.mode === "readonly") {
      await applySlotValue(ctx, "approve", a.mode);
      return done(
        "approve",
        `${sub} ${rule}`,
        sub === "allow"
          ? "rule added; still read-only, /set approve policy to use it"
          : "applies to the next tool call; still read-only",
      );
    }
    a.mode = "policy";
    return apply(`${sub} ${rule}`);
  }
  if (sub === "forget") {
    if (!rule) return c.danger("Usage: /set approve forget <rule>");
    a.cfg.allow = (a.cfg.allow ?? []).filter((r) => r !== rule);
    a.cfg.deny = (a.cfg.deny ?? []).filter((r) => r !== rule);
    a.alwaysAllow.delete(rule);
    recordSlot(ctx, "approve", approveValue(a));
    if ([...projectApprovalRules(ctx.cwd), ...ignoredProjectApprovalRules(ctx.cwd)].includes(rule))
      try {
        changeProjectApproval(ctx.cwd, rule, "remove");
      } catch (error) {
        return c.danger(
          `· approve: forgot ${rule} for this session; the saved project rule stays: ${(error as Error).message}`,
        );
      }
    return done("approve", `forget ${rule}`, "applies to the next tool call");
  }
  if (sub === "outside") {
    if (rule !== "ask" && rule !== "allow" && rule !== "deny")
      return c.danger("Usage: /set approve outside ask|allow|deny");
    a.cfg.outsideCwd = rule;
    if (a.mode === "readonly") {
      await applySlotValue(ctx, "approve", a.mode);
      return done(
        "approve",
        `outside cwd ${rule}`,
        rule === "allow"
          ? "applies to the next tool call; still read-only"
          : "applies to the next tool call; still read-only, which denies paths outside the working directory",
      );
    }
    a.mode = "policy";
    return apply(`outside cwd ${rule}`);
  }
  return show();
}

/** 工具描述风格槽:列表、切换、逐条编辑、写回配置。切换与编辑都原地改 tools 的描述。 */
function toolPromptsSlot(ctx: TuiContext, v: string): string {
  const cfg = ctx.slots.toolPrompts;
  const { tools } = ctx;
  const [sub, name] = v.split(/\s+/, 2);
  if (!sub) {
    const rows = TOOL_PROMPT_STYLES.map((st) => {
      const tok = styleTokens(tools, { ...cfg, style: st });
      const mark = st === cfg.style ? c.text("●") : c.subtle("○");
      return `  ${mark} ${c.text(st.padEnd(8))} ${c.muted(String(tok).padStart(5))} ${c.subtle("tok")}  ${c.subtle(STYLE_NOTES[st])}`;
    });
    const edited = Object.keys(cfg.descriptions ?? {});
    return [
      `${c.muted("Tool prompts")}  ${c.subtle("one description per tool in three layers (core, guidance, rules); the level picks how many the model sees")}`,
      ...rows,
      c.subtle(
        edited.length > 0
          ? `  edited by you: ${edited.join(" ")}  (reset <tool> to drop; save to keep across sessions)`
          : "  edit <tool> edits the description here; save writes style and edits to ~/.clarook/config.json",
      ),
    ].join("\n");
  }
  if (isToolPromptStyle(sub)) {
    const changed = setToolPromptStyle(ctx, sub);
    return done(
      "toolPrompts",
      `${sub} (${styleTokens(tools, cfg)} tok)`,
      changed.length > 0
        ? `${changed.length} descriptions changed; takes effect from the next request`
        : "no description changed",
    );
  }
  if (sub === "edit" || sub === "reset") {
    const t = tools.find((x) => x.name === name);
    if (!name || !t) return c.danger(`no tool named ${name ?? "?"}; see /tools`);
    const apply = () => {
      applyToolPrompts(tools, cfg);
      recordSlot(ctx, "toolPrompts", describeToolPrompts(cfg));
      return done(
        "toolPrompts",
        `${sub} ${name} (${Math.ceil(t.description.length / 4)} tok)`,
        `takes effect from the next request; /tools shows the first line, ${keyLabel("app.inspector")} → tool definitions the full text`,
      );
    };
    if (sub === "reset") {
      if (!cfg.descriptions || !(name in cfg.descriptions))
        return c.subtle(`· ${name} is not edited`);
      delete cfg.descriptions[name];
    } else {
      ctx.dialog.open(
        new TextEditor(
          ctx,
          `Edit tool description · ${name}`,
          "Put task-specific preferences in messages. Definition changes affect future requests and may reduce prompt cache reuse. Use save to keep as a default.",
          t.description,
          (text) => {
            cfg.descriptions = { ...cfg.descriptions, [name]: text };
            return apply();
          },
        ),
      );
      return "";
    }
    return apply();
  }
  if (sub === "save") {
    const descriptions = cfg.descriptions ?? {};
    updateConfig((current) => ({
      ...current,
      toolPrompts: {
        style: cfg.style ?? "explain",
        ...(Object.keys(descriptions).length > 0 && { descriptions }),
      },
    }));

    return done("toolPrompts", "saved", `toolPrompts written to ${DEFAULT_CONFIG_PATH}`);
  }
  return c.danger(
    "Usage: /set toolprompts brief|explain|rules | edit <tool> | reset <tool> | save",
  );
}

/** 一个槽命令:返回要打到屏幕上的文本。运行中拒绝切换。 */
export async function slotCommand(ctx: TuiContext, slot: string, arg: string): Promise<string> {
  if (ctx.work.busy) return c.danger("Cannot change this while running; press Esc first.");
  const v = arg.trim();
  switch (slot) {
    case "compaction":
      return compactionSlot(ctx, v);
    case "preservation":
      return preservationSlot(ctx, v);
    case "execution":
      return executionSlot(ctx, v);
    case "steering":
      return steeringSlot(ctx, v);
    case "approve":
      return approveSlot(ctx, v);
    case "toolPrompts":
      return toolPromptsSlot(ctx, v);
    default:
      return c.danger(`unknown setting ${slot}`);
  }
}

export type { ApprovalConfig };
