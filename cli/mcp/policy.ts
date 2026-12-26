// 只编辑原服务器声明。运行目录、审核和连接仍归会话资源所有者。
import { statSync } from "node:fs";
import { join } from "node:path";
import { parseJsonText, writeFileAtomic } from "../../src/config.js";
import { lockFile } from "../../src/file-lock.js";
import {
  type McpExposure,
  type McpSettingField,
  type McpSettingValues,
  parseMcpSetting,
} from "../../src/settings.js";
import { readProjectMcpFile } from "./config.js";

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

/**
 * 在锁内读最新的 .mcp.json,只换 mcpServers,其余字段原样保留;没有文件时新建。
 * 保存后的完整摘要仍须由原准备流程重新审核。
 */
export function updateProjectMcpServers(
  cwd: string,
  change: (servers: Record<string, unknown>) => Record<string, unknown>,
): void {
  const lock = lockFile(join(cwd, ".mcp.json"));
  try {
    const current = readProjectMcpFile(cwd);
    const next = {
      ...(current && (parseJsonText(current.raw) as object)),
      mcpServers: change(current?.servers ?? {}),
    };
    // 改名前确认锁仍归本进程;新文件沿用原文件的权限位,没有原文件时照普通项目文件。
    writeFileAtomic(
      lock.path,
      `${JSON.stringify(next, null, 2)}\n`,
      current ? statSync(lock.path).mode & 0o777 : 0o666,
      true,
      () => lock.assertHeld(),
    );
  } finally {
    lock.release();
  }
}

export function saveProjectMcpSetting(
  cwd: string,
  server: string,
  field: McpSettingField,
  value: McpExposure | Record<string, McpExposure>,
): void {
  const parsed = parseMcpSetting(field, value);
  updateProjectMcpServers(cwd, (servers) => {
    if (!Object.hasOwn(servers, server))
      throw new Error(`Project MCP server ${server} is no longer configured.`);
    return { ...servers, [server]: { ...(servers[server] as object), [field]: parsed } };
  });
}
