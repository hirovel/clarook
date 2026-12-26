import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { defineTool } from "clarook";
import type { Extension, ExtensionContext } from "clarook/dist/cli/extensions.js";

export default ({ cwd }: ExtensionContext): Extension => ({
  tools: [
    defineTool({
      name: "find_todos",
      description: "List the TODO and FIXME comments in one file, with line numbers.",
      parameters: Type.Object({
        path: Type.String({ description: "File to read, relative to the project folder" }),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Most lines to return. Default: 20" }),
        ),
      }),
      concurrency: "parallel",
      async execute({ path, limit = 20 }, { signal }) {
        const text = await readFile(resolve(cwd, path), { encoding: "utf8", signal });
        const found = text
          .split("\n")
          .map((line, index) => `${index + 1}: ${line.trim()}`)
          .filter((line) => /\b(TODO|FIXME)\b/.test(line));
        if (found.length === 0) return `No TODO or FIXME in ${path}.`;
        return {
          content: [{ type: "text", text: found.slice(0, limit).join("\n") }],
          details: { total: found.length },
        };
      },
    }),
  ],
});
