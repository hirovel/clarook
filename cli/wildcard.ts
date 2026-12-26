/** 只认 * 与 ? 的通配符,整串匹配。MCP 工具名区分大小写;模型名不区分,传 "i"。 */
export function wildcard(pattern: string, flags = ""): RegExp {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
    flags,
  );
}
