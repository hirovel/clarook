// JSON 文本只在宿主和 VM 内解析，Worker 不重建工具参数或返回值。
import type { CodemodeOutputItem } from "./codemode-types.js";

export type ScriptWorkerData = {
  code: string;
  tools: { name: string; description: string }[];
  globals: { name: string; spread: boolean }[];
  store: Record<string, string>;
  memoryLimitBytes: number | undefined;
  wasm: object;
  interrupt: SharedArrayBuffer;
};

export type ScriptReply = {
  type: "result";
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
  | { type: "done"; ok: true; value: string | undefined; writes: string }
  | { type: "done"; ok: false; error: string }
  | { type: "crash"; message: string };
