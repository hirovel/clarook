import { describe, expect, it } from "vitest";
import {
  renderDeclarations,
  renderToolOutputType,
  renderToolSample,
} from "../src/codemode-declarations.js";
import { parseCodemodeSource } from "../src/codemode-source.js";
import type { CodemodeTool } from "../src/codemode-types.js";

describe("codemode source", () => {
  it("preserves plain code and directive line numbers with both integer limits", () => {
    const code = 'text("// @options: {}")';
    expect(parseCodemodeSource(code)).toEqual({ code, options: {} });
    expect(
      parseCodemodeSource(
        '  // @options: {"max_output_tokens":0,"timeout_ms":2147483647}\r\nreturn 1;',
      ),
    ).toEqual({
      code: "\nreturn 1;",
      options: { maxOutputTokens: 0, timeoutMs: 2_147_483_647 },
    });
  });

  it("rejects missing source and options that would otherwise be silently ignored", () => {
    for (const code of ["  \n", "// @options: {}", "// @options: {}\n  "])
      expect(() => parseCodemodeSource(code)).toThrow(/source/i);
    for (const code of [
      '\n// @options: {"timeout_ms":1}\nwhile(true) {}',
      "// @options: {}\nreturn 1;\n// @options: {}",
    ])
      expect(() => parseCodemodeSource(code)).toThrow(/must be the first line/);
  });

  it("rejects invalid JSON, unknown keys and limits outside their distinct ranges", () => {
    for (const options of ["", "{timeout_ms:1}", "null", "[]", '{"__proto__":1}'])
      expect(() => parseCodemodeSource(`// @options: ${options}\nreturn 1;`)).toThrow();
    for (const max_output_tokens of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null])
      expect(() =>
        parseCodemodeSource(`// @options: ${JSON.stringify({ max_output_tokens })}\nreturn 1;`),
      ).toThrow(/max_output_tokens/);
    for (const timeout_ms of [0, -1, 1.5, 2_147_483_648, "1", null])
      expect(() =>
        parseCodemodeSource(`// @options: ${JSON.stringify({ timeout_ms })}\nreturn 1;`),
      ).toThrow(/timeout_ms/);
  });
});

describe("codemode declarations", () => {
  it("renders tool input and resolved output from the same schema rules in listings and samples", () => {
    const tool: CodemodeTool = {
      name: "inspect",
      inputSchema: {
        type: "object",
        properties: { mode: { enum: ["read", "write"] }, "max-lines": { type: "integer" } },
        required: ["mode"],
        additionalProperties: false,
      },
      outputSchema: {
        anyOf: [
          { type: "array", items: { type: ["string", "null"] } },
          { type: "array", prefixItems: [{ const: false }, { type: "number" }] },
        ],
      },
      execute: () => undefined,
    };
    for (const declaration of [renderDeclarations({ tools: [tool] }), renderToolSample(tool)]) {
      expect(declaration).toContain('mode: "read" | "write";');
      expect(declaration).toContain('"max-lines"?: number;');
      expect(declaration).toContain("Promise<Array<string | null> | [false, number]>");
    }
    expect(renderToolOutputType(undefined)).toBe("unknown");
    expect(renderToolOutputType(false)).toBe("never");
    expect(renderToolOutputType({ allOf: [{ enum: [1, 2] }, { type: "number" }] })).toBe(
      "(1 | 2) & number",
    );
  });

  it("resolves own JSON pointer keys while stopping recursive, remote and malformed references", () => {
    const schema = JSON.parse(`{
      "type":"object",
      "properties":{
        "item":{"$ref":"#/$defs/a~1b~0%20c"},
        "empty":{"$ref":"#/$defs/"},
        "proto":{"$ref":"#/$defs/__proto__"},
        "inherited":{"$ref":"#/$defs/constructor"},
        "bad":{"$ref":"#/$defs/%E0%A4%A"},
        "remote":{"$ref":"https://example.invalid/schema"}
      },
      "$defs":{
        "a/b~ c":{"type":"object","properties":{"next":{"$ref":"#/$defs/a~1b~0%20c"}}},
        "":{"type":"string"},
        "__proto__":{"type":"number"}
      }
    }`);
    const rendered = renderToolOutputType(schema);
    expect(rendered).toContain("item?: { next?: unknown; };");
    expect(rendered).toContain("empty?: string;");
    expect(rendered).toContain("proto?: number;");
    for (const key of ["inherited", "bad", "remote"])
      expect(rendered).toContain(`${key}?: unknown;`);
    const repeated = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`k${i}`, { $ref: "#/$defs/v" }]),
      ),
      $defs: { v: { type: "boolean" } },
    };
    const limited = renderToolOutputType(repeated);
    expect(limited.match(/: boolean;/g)).toHaveLength(32);
    expect(limited.match(/: unknown;/g)).toHaveLength(8);
    // MCP 服务器给的 schema 不可信:重复的类型名让耗时按层数翻倍,过深的嵌套撑爆调用栈,两者都只能降为 unknown。
    const nested = (depth: number, type: unknown) => {
      let inner: Record<string, unknown> = { type: "string" };
      for (let i = 0; i < depth; i++) inner = { type, properties: { a: inner } };
      return inner;
    };
    const started = performance.now();
    renderToolOutputType(nested(26, ["object", "object"]));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(renderToolOutputType(nested(5000, "object"))).toContain("a?: unknown;");
  });

  it("keeps constraint information until the input budget requires dropping it or the type", () => {
    const tool: CodemodeTool = {
      name: "read",
      inputSchema: {
        type: "object",
        properties: {
          limit: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }], default: 2 },
        },
      },
      execute: () => undefined,
    };
    expect(renderDeclarations({ tools: [tool] })).toContain("@integer @minimum 1 @default 2");
    const properties = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`field${i}`, { type: "integer", minimum: 0 }]),
    );
    tool.inputSchema = { type: "object", properties };
    expect(renderDeclarations({ tools: [tool] })).toContain("field399?: number;");
    expect(renderDeclarations({ tools: [tool] })).not.toContain("@minimum");
    tool.inputSchema = { type: "object", properties: { enormous: { enum: ["x".repeat(16_000)] } } };
    expect(renderDeclarations({ tools: [tool] })).toContain("read(args: unknown)");
  });
});
