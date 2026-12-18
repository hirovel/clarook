// 可选装模块的事件如何画:内核只有一种 ext/event,来源自己决定哪些值得在主屏与检视器露一行。
// 新模块在这里登记一个渲染函数;没登记的来源画成 "source/kind"。
import type { AgentEvent } from "../src/events.js";
import { settingDef } from "../src/settings.js";
import { setupGuide, setupValue } from "../src/setup.js";
import { goalLine } from "./goal.js";
import { loopLine } from "./loop.js";
import { renderMcpEvent } from "./mcp/bridge.js";
import { reviewCard } from "./review.js";

export type ExtLine = { tone: "notice" | "danger" | "subtle"; text: string };

type Renderer = (e: Extract<AgentEvent, { type: "ext/event" }>) => ExtLine | undefined;

const renderers: Record<string, Renderer> = {
  "model-router": () => undefined,
  shell: (event) =>
    event.kind === "start"
      ? {
          tone: "subtle",
          text: `User shell · ${event.payload.excludeFromContext ? "Local only" : "Included in next context"}: ${String(event.payload.command)}`,
        }
      : undefined,
  recording: (event) =>
    event.kind === "buffer/full"
      ? {
          tone: "danger",
          text: "· Work stopped: recording buffer full. Check unknown tool results.",
        }
      : undefined,
  skills: (event) =>
    event.kind === "load-error"
      ? { tone: "danger", text: String(event.payload.message) }
      : undefined,
  mcp: renderMcpEvent,
  review: (event) => {
    const card = reviewCard(event);
    return card && { tone: card.ok ? "subtle" : "notice", text: `· ${card.title}` };
  },
  // 每次写入一条 change,只进日志;恢复画一行。
  files: (event) =>
    event.kind === "restore" && Array.isArray(event.payload.files)
      ? {
          tone: "subtle",
          text: `· ${event.payload.undoes ? "Undid a file restore" : "Files restored"}: ${(event.payload.files as { action: string }[]).filter((file) => file.action !== "skipped").length} changed`,
        }
      : undefined,
  // 目标的设定、每次评估、暂停与结束各一行。
  goal: goalLine,
  // 循环的开始与停止各一行;触发那一次由自定义消息画。
  loop: loopLine,
  // 旁问的问与答只进日志;对话里留一行,告诉人在哪里重开。
  btw: () => ({ tone: "subtle", text: "· side question asked · /btw to reopen" }),
  setup: (event) =>
    event.kind === "snapshot"
      ? undefined
      : event.kind === "setting"
        ? { tone: "subtle", text: settingLine(event.payload) }
        : { tone: "subtle", text: `· setup/${event.kind}` },
};

/** 改了一项设置:用设置页的名字和取值说改了什么、改在哪一层。 */
function settingLine(payload: Record<string, unknown>): string {
  const key = String(payload.key);
  const def = settingDef(key);
  const value = payload.value;
  // 件的选择是槽到件名的表;逐槽写出来,不写成“2 chosen”。
  const shown =
    key === "parts" && value && typeof value === "object"
      ? Object.entries(value as Record<string, unknown>)
          .map(([slot, name]) => `${slot} ${String(name)}`)
          .join(", ") || "last loaded parts"
      : def
        ? setupValue(def, value)
        : JSON.stringify(value);
  // 会话层的事实不写范围:同一次改动可能同时存进了配置,那句话由命令的回执说。
  return `· ${def ? setupGuide(def).title : key} → ${shown}${payload.scope === "defaults" ? " · saved for future starts" : ""}`;
}

/** 值得给人看的一行;undefined = 这条只进日志,不上屏(如每次 RPC 往返)。 */
export function renderExtEvent(e: AgentEvent): ExtLine | undefined {
  if (e.type !== "ext/event") return undefined;
  if (e.kind === "lifecycle-error" && typeof e.payload.message === "string")
    return { tone: "danger", text: e.payload.message };
  const r = renderers[e.source];
  if (r) return r(e);
  return { tone: "subtle", text: `· ${e.source}/${e.kind}` };
}
