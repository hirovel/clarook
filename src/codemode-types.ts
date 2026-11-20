// 改编自 pi-codemode 1.5.0 (7d073328), packages/codemode/src/types.ts。
// Copyright (c) 2025 Mario Zechner. MIT; 见 licenses/pi-MIT.txt。

export type CodemodeJsonSchema = Record<string, unknown> | boolean;

export interface CodemodeToolContext {
  signal: AbortSignal;
}

/** 宿主函数仅接收 JSON 值与本轮取消信号。spread 供发现函数接收完整参数数组。 */
export interface CodemodeTool {
  name: string;
  description?: string;
  inputSchema?: CodemodeJsonSchema;
  outputSchema?: CodemodeJsonSchema;
  spread?: boolean;
  execute(args: unknown, context: CodemodeToolContext): Promise<unknown> | unknown;
}

/** 保留脚本产生的原图文顺序，失败也返回已产生的输出。 */
export type CodemodeOutputItem =
  | { type: "text"; text: string; console?: true }
  | { type: "image"; data: string; mimeType: string };

export type CodemodeCallStatus = "ok" | "error" | "cancelled";
export interface CodemodeCall {
  name: string;
  status: CodemodeCallStatus;
  durationMs: number;
}

export type CodemodeErrorKind = "script" | "timeout" | "aborted" | "sandbox";
export interface CodemodeError {
  kind: CodemodeErrorKind;
  name?: string;
  message: string;
  stack?: string;
}

/** 只有成功执行形成写集，持久化仍由会话事件负责。 */
export interface CodemodeStoreWrites {
  set: Record<string, unknown>;
  delete: string[];
}

export type CodemodeResult =
  | {
      ok: true;
      value: unknown;
      output: CodemodeOutputItem[];
      calls: CodemodeCall[];
      storeWrites: CodemodeStoreWrites;
    }
  | {
      ok: false;
      error: CodemodeError;
      output: CodemodeOutputItem[];
      calls: CodemodeCall[];
    };
