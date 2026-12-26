import { createDefaultSessionHost } from "clarook";

const task = process.argv.slice(2).join(" ") || "Summarize the README.";
const { host, model, sessionFile } = await createDefaultSessionHost();
host.subscribe((event) => {
  if (event.type === "tool/executed") console.error(`[${event.name}]`);
  if (event.type === "assistant/message" && event.text) console.log(event.text);
});
try {
  await host.prompt(task);
} finally {
  await host.close();
}
console.error(`${model}, saved in ${sessionFile}`);
