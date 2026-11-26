// 只读历史附件。失败是可见的证据缺口,不退回当前配置冒充旧请求。
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import type { PreparedInput, ToolDef } from "../src/provider.js";
import { type ContentRef, Recording } from "../src/recording.js";
import { collectRequests } from "./inspector-requests.js";

export type RecordedBody = { bytes?: number | undefined; read(): string };
export type RequestRecording = {
  bodies: string[];
  error?: string | undefined;
  unsaved?: boolean;
  input?: PreparedInput & { tools: ToolDef[] };
  attempts?: { n: number; status?: number; state: string; response: string; body?: RecordedBody }[];
  outputs?: {
    callId: string;
    name: string;
    original: string;
    state: string;
    source: string;
    body?: RecordedBody;
  }[];
};

export type RecordingSection = "input" | "received" | "wire" | "summary";

// 缓存只属于当前查看器;流式写入的 revision 不依赖是否新增内核事件。
export function recordingReader() {
  const cache = new Map<
    string,
    {
      events: readonly AgentEvent[];
      count: number;
      revision: number;
      value: RequestRecording | undefined;
    }
  >();
  return (log: EventLog, file: string, request: number, section?: RecordingSection) => {
    const key = `${file}:${request}:${section ?? "all"}`;
    const revision = log.recording?.revision ?? 0;
    const hit = cache.get(key);
    if (
      hit?.events === log.events &&
      hit.count === log.events.length &&
      hit.revision === revision &&
      !hit.value?.error
    )
      return hit.value;
    const value = readRequestRecording(file, log.events, request, section, log.recording);
    if (cache.size >= 4) cache.delete(cache.keys().next().value as string);
    cache.set(key, { events: log.events, count: log.events.length, revision, value });
    return value;
  };
}

export function readRequestRecording(
  file: string,
  events: readonly AgentEvent[],
  request: number,
  section?: RecordingSection,
  liveStore?: Recording,
): RequestRecording | undefined {
  const store = liveStore ?? new Recording(file);
  const errors: string[] = [];
  const gaps = new Map<string, number>();
  const withGap = (ref: ContentRef): ContentRef => {
    const missingFrom = ref.missingFrom ?? gaps.get(ref.file);
    return missingFrom === undefined ? ref : { ...ref, missingFrom };
  };
  const read = (value: unknown): string => {
    try {
      const ref = withGap(value as ContentRef);
      if (ref.missingFrom !== undefined)
        errors.push(
          `Recording gap: ${ref.label}; bytes from ${ref.missingFrom} were not captured. Available prefix shown.`,
        );
      return store.read(ref);
    } catch (error) {
      const message = `Missing or unreadable recording: ${(error as Error).message}`;
      errors.push(message);
      return message;
    }
  };
  const records = events.filter(
    (e): e is Extract<AgentEvent, { type: "ext/event" }> =>
      e.type === "ext/event" && e.source === "recording",
  );
  for (const record of records) {
    if (record.kind !== "body/gap") continue;
    const ref = record.payload.ref as ContentRef;
    if (typeof ref?.file === "string" && typeof ref.missingFrom === "number")
      gaps.set(ref.file, ref.missingFrom);
  }
  const input = records.find((e) => e.kind === "request/input" && e.payload.request === request);
  const starts = records.filter((e) => e.kind === "http/start" && e.payload.request === request);
  const next = events.findIndex((e, i) => i > request && e.type === "request");
  const end = next < 0 ? events.length : next;
  const requestRecords = collectRequests(events);
  const owner = requestRecords.find((record) => record.index === request);
  // 文件与原调用一起决定归属;固定请求可跨时间窗口,独立回答仍只认原窗口。
  const executions = new Map<
    string,
    {
      index: number;
      event: Extract<AgentEvent, { type: "tool/executed" }>;
      request: number;
      linked: boolean;
    }
  >();
  for (const record of requestRecords)
    for (const execution of record.executions ?? [])
      if (execution.event.output)
        executions.set(execution.event.output.file, {
          ...execution,
          request: record.index,
          linked: record.response?.request !== undefined,
        });
  const startedOutputs = new Map<string, { request: number; linked: boolean; name: string }>();
  const responseOwners = new Map(requestRecords.map((record) => [record.responseIndex, record]));
  events.forEach((event, index) => {
    if (event.type !== "ext/event" || event.source !== "recording" || event.kind !== "tool/start")
      return;
    const output = events[index - 1];
    const argumentIndex = event.payload.argumentsEvent;
    const prepared = typeof argumentIndex === "number" ? events[argumentIndex] : undefined;
    if (
      output?.type !== "ext/event" ||
      output.source !== "recording" ||
      output.kind !== "tool/output" ||
      output.payload.callId !== event.payload.callId ||
      prepared?.type !== "tool/arguments" ||
      typeof argumentIndex !== "number" ||
      argumentIndex >= index - 1 ||
      prepared.callEvent >= argumentIndex ||
      prepared.callId !== event.payload.callId ||
      prepared.name !== event.payload.name
    )
      return;
    const origin = responseOwners.get(prepared.callEvent);
    if (
      !origin?.response?.toolCalls.some(
        (call) => call.id === prepared.callId && call.name === prepared.name,
      )
    )
      return;
    startedOutputs.set((output.payload.output as ContentRef).file, {
      request: origin.index,
      linked: origin.response.request !== undefined,
      name: prepared.name,
    });
  });
  const outputs = events.filter((e, index): e is Extract<AgentEvent, { type: "ext/event" }> => {
    if (e.type !== "ext/event" || e.source !== "recording" || e.kind !== "tool/output")
      return false;
    const file = (e.payload.output as ContentRef).file;
    const execution = executions.get(file);
    const started = startedOutputs.get(file);
    const inWindow = index > request && index < end;
    return execution
      ? execution.request === request &&
          execution.event.callId === e.payload.callId &&
          (execution.linked || inWindow)
      : started
        ? started.request === request && (started.linked || inWindow)
        : inWindow && (!owner || isConversationRequest(owner.request));
  });
  if (!input && !starts.length && !outputs.length) return undefined;
  const result: RequestRecording = {
    bodies: [],
    attempts: [],
    outputs: [],
    get error() {
      return errors.length ? [...new Set(errors)].join("\n") : undefined;
    },
  };
  const body = (ref: ContentRef): RecordedBody => {
    ref = withGap(ref);
    if (ref.missingFrom !== undefined)
      errors.push(
        `Recording gap: ${ref.label}; bytes from ${ref.missingFrom} were not captured. Available prefix shown.`,
      );
    let content: string | undefined;
    return { bytes: ref.missingFrom ?? ref.bytes, read: () => (content ??= read(ref)) };
  };
  if (liveStore?.error) {
    result.unsaved = true;
    errors.push(
      `Recording not saved: ${liveStore.error}. Available in-memory content shown; work continues.`,
    );
  }
  if (input && section !== "received") {
    try {
      const parsed = JSON.parse(read(input.payload.input));
      if (!Array.isArray(parsed?.messages) || !Array.isArray(parsed?.tools))
        throw new Error("Invalid input");
      result.input = parsed;
    } catch {
      errors.push("Recorded adapter input is not readable JSON");
    }
  }
  for (const start of section === "input" ? [] : starts) {
    const n = start.payload.attempt as number;
    const matching = records.filter(
      (e) => e.payload.request === request && e.payload.attempt === n,
    );
    const status = matching.find((e) => e.kind === "http/response")?.payload.status as
      | number
      | undefined;
    const end = matching.find((e) => e.kind === "http/end");
    const state = end?.payload.state as string | undefined;
    if (!section || section === "wire") result.bodies.push(read(start.payload.sent));
    // 收完的响应有压缩副本时读副本;明文只在收取途中或压缩失败时存在。
    const stored = end?.payload.stored as ContentRef | undefined;
    const responseBody = body(
      stored ?? {
        ...(start.payload.received as ContentRef),
        ...(typeof end?.payload.bytes === "number" && { bytes: end.payload.bytes }),
        ...(typeof end?.payload.missingFrom === "number" && {
          missingFrom: end.payload.missingFrom,
        }),
      },
    );
    result.attempts?.push({
      n,
      ...(status !== undefined && { status }),
      state: state ?? "unfinished",
      response: !section ? responseBody.read() : "",
      ...(section === "received" && { body: responseBody }),
    });
  }
  const response = owner?.response;
  const responseIndex = owner?.responseIndex;
  for (const e of outputs) {
    const callId = e.payload.callId;
    const ref = e.payload.output as ContentRef;
    const captured = executions.get(ref.file);
    const execution =
      captured?.request === request && captured.event.callId === callId ? captured : undefined;
    const call =
      response?.type === "assistant/message"
        ? response.toolCalls.find((call) => call.id === callId)
        : undefined;
    const returned = events.find(
      (r, index) =>
        r.type === "tool/result" &&
        r.callId === callId &&
        (execution
          ? index > execution.index &&
            r.name === execution.event.name &&
            r.executionEvent === execution.index
          : r.executionEvent === undefined &&
            call?.name === r.name &&
            responseIndex !== undefined &&
            index > responseIndex &&
            index < end),
    );
    const source = records.find(
      (r) =>
        r.type === "ext/event" &&
        r.source === "recording" &&
        r.kind === "tool/output-source" &&
        r.payload.file === ref.file,
    );
    const originalBody = body({
      ...ref,
      ...execution?.event.output,
    });
    result.outputs?.push({
      callId: String(callId),
      name:
        execution?.event.name ??
        startedOutputs.get(ref.file)?.name ??
        (returned?.type === "tool/result" ? returned.name : String(callId)),
      original: !section ? originalBody.read() : "",
      ...(section === "received" && { body: originalBody }),
      state: returned
        ? `model result recorded${execution ? "" : "; execution result not recorded"}`
        : execution
          ? "execution recorded; model result pending"
          : "unfinished; execution result not recorded",
      source: source?.type === "ext/event" ? String(source.payload.source) : "original output",
    });
  }
  return result;
}
