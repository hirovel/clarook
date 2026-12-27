// MCP 各层共用的错误类别:服务器明确答了错误、执行结果不明、此刻用不了。

/** 服务器用 JSON-RPC 错误回答了这次请求。status 是带着它的 HTTP 状态,不是 HTTP 或状态正常时没有。 */
export class McpProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** 请求已经交给传输层,但没有收到可确认结果的协议应答。 */
export class McpOutcomeUnknownError extends Error {}

/** 对方此刻用不了(过载、重启、连不上、没有应答),过一会儿再试可能就好。 */
export class McpUnavailableError extends Error {}

const temporaryStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

/** HTTP 错误状态对应的错误:暂时的状态单独一类。 */
export const httpFailure = (status: number, message: string): Error =>
  temporaryStatus(status) ? new McpUnavailableError(message) : new Error(message);

/** 失败是不是暂时的。fetch 把连不上与读到一半断开都报成 TypeError,只能按它固定的两句话认。 */
export function isUnavailable(error: unknown): boolean {
  if (error instanceof McpProtocolError)
    return error.status !== undefined && temporaryStatus(error.status);
  return (
    error instanceof McpUnavailableError ||
    (error instanceof TypeError && /^(fetch failed|terminated)$/.test(error.message))
  );
}
