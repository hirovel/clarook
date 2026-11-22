// 从 models.dev 生成内置快照 cli/models.snapshot.ts:只留我们直连的三家与用到的字段,编译进包里。
// 运行:pnpm models:update。快照保证离线与首次启动有数据;运行时每天再刷新一次(cli/registry.ts)。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { REGISTRY_URL, type Registry, slimRegistry } from "../cli/registry.js";

const KEEP = ["deepseek", "openai", "anthropic"];

const res = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(20000) });
if (!res.ok) throw new Error(`models.dev ${res.status}`);
const full = (await res.json()) as Registry;
const out: Registry = slimRegistry(full, KEEP);
for (const id of KEEP) if (out[id]) out[id] = { id, ...out[id] };
const target = join(import.meta.dirname, "..", "cli", "models.snapshot.ts");
const fetchedAt = new Date().toISOString().slice(0, 10);
writeFileSync(
  target,
  `// 由 scripts/update-models.ts 从 models.dev 生成(${fetchedAt}),不要手改;pnpm models:update 重取。\n` +
    `import type { Registry } from "./registry.js";\n\n` +
    `export const SNAPSHOT_DATE = "${fetchedAt}";\n\n` +
    `export const SNAPSHOT: Registry = ${JSON.stringify(out, null, 1)};\n`,
  "utf8",
);
console.log(
  `wrote ${target}: ${KEEP.map((k) => `${k} ${Object.keys(out[k]?.models ?? {}).length}`).join(", ")}`,
);
