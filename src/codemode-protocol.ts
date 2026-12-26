// JSON 文本只在宿主和 VM 内解析，Worker 不重建工具参数或返回值。
import type { CodemodeOutputItem } from "./codemode-types.js";

export type ScriptWorkerData = {
  code: string;
  tools: { name: string; description: string }[];
  globals: { name: string; spread: boolean }[];
  missing?: string;
  store: Record<string, string>;
  memoryLimitBytes: number | undefined;
  wasm: object;
  interrupt: SharedArrayBuffer;
};

export type ScriptReply = {
  id: number;
  ok: boolean;
  payload: string | undefined;
};

export type ScriptMessage =
  | {
      type: "call";
      id: number;
      target: "tool" | "global";
      name: string;
      args: string | undefined;
    }
  | { type: "output"; item: CodemodeOutputItem }
  /** writes 按首次写入的顺序:[键, JSON] 是写入,[键] 是删除。 */
  | { type: "done"; ok: true; value: string | undefined; writes: [key: string, json?: string][] }
  | { type: "done"; ok: false; message: string }
  | { type: "crash"; message: string };
