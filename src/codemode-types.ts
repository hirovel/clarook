// 代码模式各文件共用的数据:交给脚本的函数,与脚本产生的输出。

export type CodemodeJsonSchema = Record<string, unknown> | boolean;

/** 脚本可以调用的宿主函数:一个工具,或一个全局。参数与返回值都经过 JSON。 */
export interface CodemodeTool {
  name: string;
  description?: string;
  inputSchema?: CodemodeJsonSchema;
  outputSchema?: CodemodeJsonSchema;
  /** 把全部实参作为一个数组传入;缺省只传第一个。 */
  spread?: boolean;
  /** signal 在脚本结束时触发,不管是怎么结束的。 */
  execute(input: unknown, context: { signal: AbortSignal }): unknown;
}

/** 按脚本产生的先后排列。console 标出来自 console.log 等的文字。 */
export type CodemodeOutputItem =
  | { type: "text"; text: string; console?: true }
  | { type: "image"; data: string; mimeType: string };
