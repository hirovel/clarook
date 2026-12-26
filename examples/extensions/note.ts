import type { Extension } from "clarook/dist/cli/extensions.js";

export default (): Extension => ({
  commands: [
    {
      name: "note",
      description: "Save a note in this session, or list the saved notes",
      handler(args, { log, ui, appendEntry }) {
        const text = args.trim();
        if (text) {
          // 记在会话文件里:恢复会话后还在,也不进入模型的上下文。
          appendEntry("note", { text });
          ui.notify("Note saved.");
          return;
        }
        const notes = log.events.flatMap((event) =>
          event.type === "ext/event" && event.kind === "note" ? [`- ${event.payload.text}`] : [],
        );
        ui.notify(notes.join("\n") || "No notes yet. Type /note and some text.");
      },
    },
  ],
});
