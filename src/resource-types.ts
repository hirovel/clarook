/**
 * 技能:一个目录一个 SKILL.md。frontmatter 读取 name、description、
 * disable-model-invocation(只许用户 /名 触发,不进系统提示词)、
 * argument-hint(补全提示)。正文按需进入上下文,不预先占 token。
 */
export type Skill = {
  name: string;
  description: string;
  /** SKILL.md 的路径。 */
  path: string;
  /** 技能目录;正文里的相对路径相对于它。 */
  dir: string;
  /** frontmatter 之后的正文。 */
  body: string;
  disableModelInvocation: boolean;
  argumentHint?: string;
  /** 明确注册该资源的扩展模块;默认发现不填。 */
  registeredBy?: string;
};

export type PromptTemplate = {
  name: string;
  description: string;
  body: string;
  path: string;
  /** 明确注册该资源的扩展模块;默认发现不填。 */
  registeredBy?: string;
};

export type SdkExtensionOptions = {
  cwd: string;
  paths: readonly string[];
  startupSignal?: AbortSignal;
};
export type SdkResources = Readonly<{
  skills: readonly Readonly<Skill>[];
  templates: readonly Readonly<PromptTemplate>[];
}>;
