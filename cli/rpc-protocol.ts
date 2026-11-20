import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { type ImageInput, imageMimeType } from "../src/images.js";
import type { TurnOutcome } from "../src/loop.js";
import { errorMessage } from "../src/providers/errors.js";
import type { InputAdmission } from "../src/session-work.js";
import type { RpcCommands } from "./rpc-session.js";

type RpcInput = "prompt" | "steer" | "follow_up";

type RpcConnection = {
  input: Readable;
  output: Writable;
  signal: AbortSignal;
  subscribe(emit: (record: object) => void): () => void;
  submit(
    type: RpcInput,
    message: string,
    streamingBehavior?: "steer" | "followUp",
    images?: ImageInput[],
  ): Promise<InputAdmission>;
  abort(): Promise<void>;
  /** 不启动活动的会话命令；返回值即 response.data。 */
  commands: RpcCommands;
  /** 扩展对话的答复；不是命令，不产生回执。 */
  uiResponse(record: Record<string, unknown>): void;
  settled(completion: Promise<TurnOutcome>): Promise<TurnOutcome>;
  close(): Promise<void>;
};

function inputImages(value: unknown): ImageInput[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error("images must be an array.");
  return value.map((image) => {
    if (image?.type !== "image" || typeof image.data !== "string")
      throw new Error("Expected an image with base64 data and a mimeType.");
    const mimeType = imageMimeType(Buffer.from(image.data.slice(0, 24), "base64"));
    if (!mimeType || mimeType !== image.mimeType)
      throw new Error("Invalid image MIME or signature.");
    return { mimeType, data: image.data };
  });
}

// 只在 LF 处分帧，setEncoding 会保留跨数据块的 UTF-8 字符；JSON 可含 U+2028 和 U+2029。
async function* inputLines(input: Readable) {
  input.setEncoding("utf8");
  const prefix: string[] = [];
  for await (const data of input) {
    const chunk = String(data);
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      prefix.push(chunk.slice(start, end));
      yield prefix.join("");
      prefix.length = 0;
      start = end + 1;
    }
    if (start < chunk.length) prefix.push(chunk.slice(start));
  }
  if (prefix.length) yield prefix.join("");
}

export async function runRpcProtocol(connection: RpcConnection): Promise<void> {
  const { input, output, signal } = connection;
  const stopped = new AbortController();
  const pending = new Set<Promise<void>>();
  let outputError: Error | undefined;
  const stop = () => {
    stopped.abort();
    input.destroy();
  };
  const failed = (error: Error) => {
    outputError ??= error;
    stop();
  };
  const disconnected = () => failed(new Error("RPC output closed."));
  const emit = (record: object) => {
    if (!outputError) output.write(`${JSON.stringify(record)}\n`);
  };
  const handle = async (line: string) => {
    let id: string | undefined;
    let command = "parse";
    try {
      const record = JSON.parse(line) as Record<string, unknown> | null;
      if (!record || typeof record !== "object" || Array.isArray(record))
        throw new Error("Expected a JSON command object.");
      if (record.type === "extension_ui_response") return connection.uiResponse(record);
      if (record.id !== undefined && typeof record.id !== "string")
        throw new Error("Command id must be a string.");
      id = record.id;
      if (typeof record.type !== "string") throw new Error("Command type must be a string.");
      command = record.type;
      const response = (data?: object) =>
        emit({ type: "response", id, command, success: true, data });
      switch (command) {
        case "abort":
          await connection.abort();
          return response();
        case "prompt":
        case "steer":
        case "follow_up": {
          if (typeof record.message !== "string") throw new Error("message must be a string.");
          const mode = record.streamingBehavior;
          if (
            mode !== undefined &&
            (command !== "prompt" || (mode !== "steer" && mode !== "followUp"))
          )
            throw new Error("streamingBehavior may be steer or followUp on a prompt.");
          const receipt = await connection.submit(
            command,
            record.message,
            mode,
            inputImages(record.images),
          );
          if (receipt.status === "cancelled") throw new Error("Input preparation cancelled.");
          if (receipt.status === "handled") return response({ disposition: "handled" });
          if (receipt.queued) return response({ disposition: "queued" });
          response({ disposition: "started" });
          try {
            const outcome = await connection.settled(receipt.completion);
            if (typeof outcome === "object")
              emit({ type: "agent_settled", status: "stopped", reason: outcome.stopped });
            else
              emit({ type: "agent_settled", status: outcome === "idle" ? "completed" : "aborted" });
          } catch (error) {
            emit({ type: "agent_settled", status: "error", error: errorMessage(error) });
          }
          return;
        }
        default: {
          const run = Object.hasOwn(connection.commands, command) && connection.commands[command];
          if (!run) throw new Error(`Unknown RPC command: ${command}`);
          return response(await run(record));
        }
      }
    } catch (error) {
      emit({ type: "response", id, command, success: false, error: errorMessage(error) });
    }
  };

  output.on("error", failed).on("close", disconnected);
  signal.addEventListener("abort", stop, { once: true });
  const off = connection.subscribe(emit);
  try {
    if (signal.aborted) stop();
    try {
      for await (const line of inputLines(input)) {
        if (output.writableNeedDrain) await once(output, "drain", { signal: stopped.signal });
        if (stopped.signal.aborted) break;
        const work = handle(line);
        pending.add(work);
        void work.then(
          () => pending.delete(work),
          (error: Error) => {
            pending.delete(work);
            failed(error);
          },
        );
      }
    } catch (error) {
      if (!stopped.signal.aborted) throw error;
    } finally {
      // 关闭先取消前置回调与活动，随后才等已接纳命令交付结果。
      try {
        await connection.close();
      } finally {
        await Promise.allSettled(pending);
        if (!outputError)
          await new Promise<void>((resolve, reject) =>
            output.write("", (error) => (error ? reject(error) : resolve())),
          );
      }
    }
    if (outputError) throw outputError;
  } finally {
    off();
    signal.removeEventListener("abort", stop);
    output.off("error", failed).off("close", disconnected);
  }
}
