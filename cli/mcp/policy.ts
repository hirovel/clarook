// 只编辑原服务器声明。运行目录、审核和连接仍归会话资源所有者。
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { lockFile } from "../../src/file-lock.js";
import {
  type McpExposure,
  type McpSettingField,
  type McpSettingValues,
  parseMcpSetting,
} from "../../src/settings.js";

export type McpPolicyEntry = McpSettingValues & {
  name: string;
  source: string;
  editable: boolean;
  /** 来自未受信目录的 .mcp.json:本次会话不用它,也不替它改文件。 */
  untrusted?: true;
  enabled?: boolean;
  overriddenFields?: McpSettingField[];
};

export type McpPolicyAccess = {
  entries(): McpPolicyEntry[];
  /** 本次会话是否使用项目的 .mcp.json(目录受信)。 */
  projectInUse(): boolean;
  update(name: string, field: McpSettingField, value: unknown): Promise<void>;
};

/** 项目配置保留其他字段；保存后的完整摘要仍须由原准备流程重新审核。 */
export function saveProjectMcpSetting(
  cwd: string,
  server: string,
  field: McpSettingField,
  value: McpExposure | Record<string, McpExposure>,
): void {
  const parsed = parseMcpSetting(field, value);
  const lock = lockFile(join(cwd, ".mcp.json"));
  const temporary = `${lock.path}.${randomUUID()}.tmp`;
  try {
    const project = JSON.parse(readFileSync(lock.path, "utf8"));
    const current = project?.mcpServers;
    if (
      !current ||
      typeof current !== "object" ||
      Array.isArray(current) ||
      !Object.hasOwn(current, server) ||
      !current[server] ||
      typeof current[server] !== "object" ||
      Array.isArray(current[server])
    )
      throw new Error(`Project MCP server ${server} is no longer configured.`);
    const next = {
      ...project,
      mcpServers: { ...current, [server]: { ...current[server], [field]: parsed } },
    };
    const fd = openSync(temporary, "wx", statSync(lock.path).mode & 0o777);
    try {
      writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    lock.assertHeld();
    renameSync(temporary, lock.path);
  } finally {
    rmSync(temporary, { force: true });
    lock.release();
  }
}
