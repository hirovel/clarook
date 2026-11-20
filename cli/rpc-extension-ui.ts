// RPC 下的扩展界面:对话类方法发请求并等客户端答复,展示类方法只发不等。字段与 pi 的 extension UI 子协议相同。
import { randomUUID } from "node:crypto";
import { type DialogOptions, type ExtensionUI, noUI } from "./extension-ui-types.js";

type Answer = { value?: unknown; confirmed?: unknown; cancelled?: unknown };

export function rpcExtensionUI(emit: (record: object) => void) {
  const pending = new Map<string, { owner: object; settle(answer: Answer): void }>();
  const request = (method: string, fields: object) =>
    emit({ type: "extension_ui_request", id: randomUUID(), method, ...fields });
  return {
    /** 客户端的答复;未知或已结算的 id 忽略。 */
    respond(record: Record<string, unknown>): void {
      const waiting = typeof record.id === "string" ? pending.get(record.id) : undefined;
      if (!waiting) return;
      pending.delete(record.id as string);
      waiting.settle(record);
    },
    bind(): { ui: ExtensionUI; dispose(): void } {
      const owner = {};
      let alive = true;
      // 超时、中止、解绑都按取消结算并移出待答表,迟到的答复不再交付。
      const ask = <T>(
        method: string,
        fields: object,
        read: (answer: Answer) => T | undefined,
        opts: DialogOptions = {},
      ) =>
        new Promise<T | undefined>((resolve) => {
          if (!alive || opts.signal?.aborted) return resolve(undefined);
          const id = randomUUID();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const cancel = () => settle({ cancelled: true });
          const settle = (answer: Answer) => {
            pending.delete(id);
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", cancel);
            resolve(answer.cancelled === true ? undefined : read(answer));
          };
          pending.set(id, { owner, settle });
          opts.signal?.addEventListener("abort", cancel, { once: true });
          if (opts.timeout !== undefined) timer = setTimeout(cancel, opts.timeout);
          emit({
            type: "extension_ui_request",
            id,
            method,
            ...fields,
            ...(opts.timeout !== undefined && { timeout: opts.timeout }),
          });
        });
      const text = (answer: Answer) =>
        typeof answer.value === "string" ? answer.value : undefined;
      const ui: ExtensionUI = {
        ...noUI,
        select: (title, options, opts) =>
          ask(
            "select",
            { title, options: [...options] },
            (answer) => (options.includes(answer.value as string) ? text(answer) : undefined),
            opts,
          ),
        confirm: async (title, message, opts) =>
          (await ask(
            "confirm",
            { title, message },
            (answer) => answer.confirmed === true,
            opts,
          )) === true,
        input: (title, placeholder, opts) =>
          ask("input", { title, ...(placeholder !== undefined && { placeholder }) }, text, opts),
        editor: (title, prefill) =>
          ask("editor", { title, ...(prefill !== undefined && { prefill }) }, text),
        notify: (message, level) =>
          request("notify", { message, ...(level && { notifyType: level }) }),
        setStatus: (key, value) =>
          request("setStatus", {
            statusKey: key,
            ...(value !== undefined && { statusText: value }),
          }),
        setWidget: (key, content, options) => {
          // 组件工厂需要终端;只有字符串行能交给客户端。
          if (typeof content === "function") return;
          request("setWidget", {
            widgetKey: key,
            ...(content && { widgetLines: [...content] }),
            ...(options?.placement && { widgetPlacement: options.placement }),
          });
        },
        setTitle: (title) => request("setTitle", { title }),
        setEditorText: (value) => request("set_editor_text", { text: value }),
        pasteToEditor: (value) => request("set_editor_text", { text: value }),
      };
      return {
        ui,
        dispose() {
          alive = false;
          for (const waiting of [...pending.values()])
            if (waiting.owner === owner) waiting.settle({ cancelled: true });
        },
      };
    },
  };
}
