import type { Extension, ExtensionContext } from "clarook/dist/cli/extensions.js";

export default ({ ui }: ExtensionContext): Extension => {
  let calls = 0;
  let failed = 0;
  return {
    onEvent(event) {
      if (event.type !== "tool/executed") return;
      calls++;
      if (event.isError) failed++;
      ui.setStatus("tool-count", `tools ${calls}${failed ? `, ${failed} failed` : ""}`);
    },
  };
};
