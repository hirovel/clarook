// 状态栏配置词汇：设置登记、渲染和预览使用同一份名单。
export const STATUS_STYLES = [
  {
    label: "rail",
    name: "Signal rail",
    note: "Plain spacing, readings at the right edge.",
  },
  { label: "capsules", name: "Capsules", note: "Compact groups with clear edges." },
  { label: "tiles", name: "Instrument tiles", note: "Each reading has its own label." },
  { label: "classic", name: "Classic", note: "Plain text with minimal decoration." },
] as const;
export type StatusStyle = (typeof STATUS_STYLES)[number]["label"];

export const STATUS_WIDGETS = [
  {
    id: "context",
    name: "Context",
    note: "Estimated messages; tools are separate until API measurement.",
  },
  {
    id: "cache",
    name: "Cache",
    note: "Last API-reported cache hit rate; never guessed. After a sharp drop, also why.",
  },
  { id: "model", name: "Model", note: "The model used for the next request." },
  { id: "effort", name: "Effort", note: "Shown once an effort level is set." },
  { id: "compaction", name: "Compaction", note: "Current trigger and its threshold." },
  { id: "tokens", name: "Session tokens", note: "API-reported input and output totals." },
  {
    id: "cost",
    name: "Estimated cost",
    note: "Main session plus child sessions, the sum maxCost checks; from reported tokens and known prices, not a bill. Hidden when a price or usage is missing.",
  },
  {
    id: "trend",
    name: "Context trend",
    note: "Recent context-size trend; available after several requests.",
  },
  { id: "queue", name: "Input queue", note: "Queued and paused messages." },
  { id: "elapsed", name: "Elapsed", note: "Time spent in the current turn." },
  { id: "children", name: "Sub-agents", note: "Number of running child tasks." },
  { id: "position", name: "Reading position", note: "Selected request or history-reading state." },
  {
    id: "branch",
    name: "Git branch",
    note: "Read from .git/HEAD without running git; shown inside a repository.",
  },
] as const;
export type StatusWidget = (typeof STATUS_WIDGETS)[number]["id"];
/** 模型与分支写在页头,缺省的状态行不再写一遍;选上它们仍会显示。 */
export const DEFAULT_STATUS_WIDGETS: StatusWidget[] = [
  "context",
  "cache",
  "effort",
  "compaction",
  "cost",
  "queue",
  "position",
];
