// 登录对话框:没有 key 也能进界面,在界面里选供应商、贴 key、验证、选模型。列表选择器在 tui-list-picker.ts。
// 不画框线;↑↓ 选,Enter 定,Esc 退。key 输入遮罩,只露尾四位,从不上屏、不进日志。

import { defaultConfigPath, type ModelConfig, type ProviderConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import type { ProviderSummary } from "./model-settings.js";
import {
  type CatalogListing,
  type CatalogProvider,
  describeInferred,
  type Inferred,
} from "./registry.js";
import { c } from "./theme.js";
import { cleanPasteText, printableInput } from "./tui-format.js";
import { ListPicker, type PickRow } from "./tui-list-picker.js";
import { Palette } from "./tui-palette.js";
import { type Component, truncateToWidth, wrapTextWithAnsi } from "./ui/index.js";

export const SAVE_MODEL_DEFAULT = "Use and save as default";

/**
 * 服务器上(或目录里)多出来、配置里没有的模型行:能推出配置就可选,行注写窗口与出处并记进 inferred;
 * 推不出(没有 describeModel 或 addModel)就只列出。登录对话框与 /model list 共用;行顺序按 names。
 */
export async function extraModelRows(
  provider: string,
  names: readonly string[],
  deps: {
    describeModel?(providerName: string, modelId: string): Promise<Inferred>;
    addModel?(providerName: string, model: ModelConfig): void;
  },
): Promise<{ rows: PickRow[]; inferred: Map<string, ModelConfig> }> {
  const inferred = new Map<string, ModelConfig>();
  const describe = deps.describeModel;
  if (!describe || !deps.addModel)
    return {
      rows: names.map((m) => ({ label: m, note: "not in config", disabled: true })),
      inferred,
    };
  const described = await Promise.all(names.map((m) => describe(provider, m)));
  const rows = names.map((m, i) => {
    const d = described[i] as Inferred;
    inferred.set(m, d.model);
    return { label: m, note: `not in config · ${describeInferred(d)}` };
  });
  return { rows, inferred };
}

/** 登录与模型菜单共用显式动作,切换和保存作用域不靠隐藏键区分。 */
export function modelUseRows(): PickRow[] {
  return [
    { label: "Use for this session", note: "Saved defaults stay unchanged." },
    { label: SAVE_MODEL_DEFAULT, note: "Also use this model for future starts." },
  ];
}

export type LoginDeps = {
  providers(): ProviderSummary[];
  /** 用这把 key 查供应商模型清单;失败可能来自凭据、接口或网络。返回服务器上的模型名。 */
  verifyKey(providerName: string, key: string, signal?: AbortSignal): Promise<string[]>;
  setKey(providerName: string, key: string, verified: boolean): void;
  /** 从凭据文件删掉一家的 key,只按名字;key 的值不经过界面。 */
  removeKey?(providerName: string): void;
  /** 给配置里没有的模型推出配置(带出处);有它,服务器上多出来的模型就可选。 */
  describeModel?(providerName: string, modelId: string): Promise<Inferred>;
  /** 把模型写进配置。 */
  addModel?(providerName: string, model: ModelConfig): void;
  /** models.dev 目录里能直连的供应商;和 addProvider 都有时,供应商列表末尾多一行 Other provider…。 */
  catalogProviders?(): Promise<CatalogListing>;
  /** 把目录里选中的供应商写进配置。 */
  addProvider?(name: string, provider: ProviderConfig): void;
  /** 切换到 供应商/模型;setDefault 为真时同时设为缺省。 */
  useModel(name: string, setDefault: boolean): void;
  /** 结束(成功或取消)。 */
  onDone(): void;
  onChange(): void;
  height?(): number;
};

export const OTHER_PROVIDER = "Other provider…";
export const REMOVE_KEY = "Remove a saved key…";

type Step =
  | { kind: "providers" | "models"; picker: ListPicker }
  | { kind: "catalog"; picker: Palette }
  /** 目录加载中、目录不可用或写配置失败:只有说明,Esc 回供应商列表。 */
  | { kind: "notice"; text: string }
  | {
      kind: "key";
      provider: ProviderSummary;
      buffer: string;
      error?: string | undefined;
      allowUnverified?: boolean;
    }
  | { kind: "checking"; provider: ProviderSummary; buffer: string; controller: AbortController };

/** 输入只显示遮罩与尾四位。 */
function masked(buffer: string, width: number): string {
  if (buffer.length <= 4) return "•".repeat(buffer.length);
  return `${"•".repeat(Math.min(buffer.length - 4, Math.max(0, width - 4)))}${buffer.slice(-4)}`;
}

/**
 * 登录对话框:①选供应商 ②贴 key(遮罩)③用 GET /models 验证并落盘 ④选模型,再选只用于本会话还是同时存为缺省。
 * 任一步 Esc 退回上一步;供应商列表上 Esc 关闭。
 */
export class LoginDialog implements Component {
  private step: Step;
  private closed = false;
  private errorOffset = 0;
  private errorPage = 1;
  private errorTotal = 0;

  constructor(
    private readonly deps: LoginDeps,
    opts: { intro?: string; provider?: string } = {},
  ) {
    this.intro = opts.intro;
    const list = deps.providers();
    const provider = list.find((p) => p.name === opts.provider);
    this.step = provider ? this.providerEntry(provider) : this.providerStep(undefined, list);
  }

  private readonly intro: string | undefined;
  /** 本次从目录新增的供应商 → 目录里的模型;key 未验证时作为候选。 */
  private readonly catalogModels = new Map<string, string[]>();

  invalidate(): void {}

  /** 视图关闭后,验证的迟到结果不能保存凭据或切换模型。 */
  cancel(): void {
    this.closed = true;
    if (this.step.kind === "checking") this.step.controller.abort();
  }

  render(width = 80): string[] {
    const s = this.step;
    if (s.kind === "providers" || s.kind === "models" || s.kind === "catalog")
      return s.picker.render(width);
    const height = Math.max(1, (this.deps.height?.() ?? 24) - 2);
    const wrap = (text: string) =>
      text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 2)));
    if (s.kind === "key") {
      const errors = s.error ? wrap(`✗ ${s.error}`) : [];
      this.errorTotal = errors.length;
      const footer = wrap(`${K.submit} check and save · ${K.esc} back`);
      if (s.error) footer.push(...wrap(`${K.page} error · ${errors.length} lines`));
      if (s.allowUnverified && s.buffer.trim())
        footer.push(...wrap(`${keyLabel("app.save")} save without verification`));
      const input = truncateToWidth(
        ` ${c.muted("key:")} ${c.text(masked(s.buffer, Math.max(0, width - 7)))}${c.subtle("▏")}`,
        width,
      );
      if (height < 3 + footer.length) {
        this.errorPage = Math.max(1, height - 3);
        this.errorOffset = Math.min(this.errorOffset, Math.max(0, errors.length - this.errorPage));
        const compact = s.error
          ? [
              input,
              ...errors
                .slice(this.errorOffset, this.errorOffset + this.errorPage)
                .map((line) => c.danger(line)),
              s.allowUnverified
                ? `${K.submit} retry · ${keyLabel("app.save")} save`
                : `${K.submit} retry`,
              `${K.page} · ${K.esc} back`,
            ]
          : [input, `${K.submit} check · ${K.esc} back`];
        return compact.slice(0, height).map((line) => truncateToWidth(line, width));
      }
      this.errorPage = Math.max(1, height - 2 - footer.length);
      this.errorOffset = Math.min(this.errorOffset, Math.max(0, errors.length - this.errorPage));
      return [
        truncateToWidth(
          `${c.bold(c.text(s.provider.name))}  ${c.subtle("paste the API key; input is masked and never shown or logged")}`,
          width,
        ),
        input,
        ...errors
          .slice(this.errorOffset, this.errorOffset + this.errorPage)
          .map((line) => ` ${c.danger(line)}`),
        ...footer.map((line) => ` ${c.subtle(line)}`),
      ];
    }
    if (s.kind === "notice")
      return [
        ...wrap(s.text).slice(0, Math.max(0, height - 1)),
        truncateToWidth(c.subtle(`${K.esc} back`), width),
      ];
    if (s.kind === "checking") {
      return [
        ...wrap(`${s.provider.name}  checking the key with GET /models …`).slice(
          0,
          Math.max(0, height - 1),
        ),
        truncateToWidth(c.subtle(`${K.esc} cancel verification and return`), width),
      ];
    }
    return [];
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const s = this.step;
    if (s.kind === "providers" || s.kind === "models" || s.kind === "catalog") {
      s.picker.handleInput(data);
      return;
    }
    if (s.kind === "notice") {
      if (pressed(data, "tui.select.cancel")) {
        this.step = this.providerStep();
        this.deps.onChange();
      }
      return;
    }
    if (s.kind === "key") {
      if (pressed(data, "tui.input.submit")) {
        const key = s.buffer.trim();
        if (!key) {
          s.error = "the key is empty";
        } else {
          void this.check(s.provider, key);
        }
      } else if (pressed(data, "tui.select.cancel")) {
        this.step = this.providerStep(s.provider.name);
      } else if (pressed(data, "app.save") && s.allowUnverified && s.buffer.trim()) {
        this.saveUnverified(s, s.buffer.trim());
      } else if (pressed(data, "tui.editor.deleteCharBackward") || data === "\b") {
        s.buffer = Array.from(s.buffer).slice(0, -1).join("");
        s.error = undefined;
        s.allowUnverified = false;
      } else if (pressed(data, "tui.select.pageUp")) {
        this.errorOffset = Math.max(0, this.errorOffset - this.errorPage);
      } else if (pressed(data, "tui.select.pageDown")) {
        this.errorOffset = Math.min(
          Math.max(0, this.errorTotal - this.errorPage),
          this.errorOffset + this.errorPage,
        );
      } else if (!data.startsWith("\x1b") || data.startsWith("\x1b[200~")) {
        s.buffer += printableInput(data);
        s.error = undefined;
        s.allowUnverified = false;
      }
      this.deps.onChange();
      return;
    }
    if (s.kind === "checking") {
      if (pressed(data, "tui.select.cancel")) {
        s.controller.abort();
        this.step = { kind: "key", provider: s.provider, buffer: s.buffer };
        this.deps.onChange();
      }
      return;
    }
  }

  private providerStep(current?: string, providers = this.deps.providers()): Step {
    // 按行对象认出入口,配置里即使有同名供应商也不会混淆。
    const other: PickRow | undefined =
      this.deps.catalogProviders && this.deps.addProvider
        ? { label: OTHER_PROVIDER, note: "add one from the models.dev catalogue" }
        : undefined;
    // 只列 key 当前取自凭据文件的供应商;环境变量盖住的那份不在这里删。
    const saved = providers.filter((p) => p.keySource === "credentials");
    const remove: PickRow | undefined =
      this.deps.removeKey && saved.length
        ? { label: REMOVE_KEY, note: "delete a provider's key from the credentials file" }
        : undefined;
    return {
      kind: "providers",
      picker: new ListPicker(
        `${c.bold(c.text("Set up a provider"))}${this.intro ? `  ${c.subtle(this.intro)}` : ""}`,
        [
          ...providers.map((p) => ({
            label: p.name,
            current: p.name === current,
            note: `${p.protocol}   ${p.requiresApiKey === false ? "no API key required" : p.keySource ? `key: ${p.keySource}` : "no key"}${p.env ? `   ${p.env}` : ""}`,
          })),
          ...(other ? [other] : []),
          ...(remove ? [remove] : []),
        ],
        `${K.move} choose · ${K.enter} continue · ${K.esc} close (/login opens this again)`,
        (row) => {
          if (row === other) {
            void this.openCatalog();
            return;
          }
          if (row === remove) {
            this.step = this.removeStep(saved);
            this.deps.onChange();
            return;
          }
          const provider = providers.find((p) => p.name === row.label);
          if (provider) this.step = this.providerEntry(provider);
          this.deps.onChange();
        },
        () => this.deps.onDone(),
        () => this.deps.onChange(),
        () => this.deps.height?.() ?? 24,
      ),
    };
  }

  /** 选一家,再确认;缺省停在保留。删除只传供应商名。 */
  private removeStep(saved: ProviderSummary[]): Step {
    const back = () => {
      this.step = this.providerStep();
      this.deps.onChange();
    };
    const confirm = (name: string): Step => {
      const picker: ListPicker = new ListPicker(
        `${c.bold(c.text(`Remove the saved key for ${name}?`))}`,
        [
          { label: "Keep key", current: true },
          {
            label: "Remove key",
            note: "Deletes this provider's entry from the credentials file. Requests need a key again.",
          },
        ],
        `${K.move} choose · ${K.enter} confirm · ${K.esc} keep`,
        (row) => {
          if (row.label !== "Remove key") return back();
          try {
            this.deps.removeKey?.(name);
            this.step = this.providerStep(name);
            this.deps.onChange();
          } catch (error) {
            picker.showError(cleanPasteText(errorMessage(error)));
          }
        },
        back,
        () => this.deps.onChange(),
        () => this.deps.height?.() ?? 24,
        false,
      );
      return { kind: "providers", picker };
    };
    return {
      kind: "providers",
      picker: new ListPicker(
        c.bold(c.text("Remove a saved key")),
        saved.map((p) => ({ label: p.name, note: `${p.protocol}   key: credentials file` })),
        `${K.move} choose · ${K.enter} continue · ${K.esc} back`,
        (row) => {
          this.step = confirm(row.label);
          this.deps.onChange();
        },
        back,
        () => this.deps.onChange(),
        () => this.deps.height?.() ?? 24,
      ),
    };
  }

  /** 目录可能要联网取(最多几秒);取到前显示说明,期间 Esc 回列表,迟到结果丢弃。 */
  private async openCatalog(): Promise<void> {
    const loading: Step = { kind: "notice", text: "Loading the models.dev provider catalogue …" };
    this.step = loading;
    this.deps.onChange();
    let catalog: CatalogListing | undefined;
    try {
      catalog = await this.deps.catalogProviders?.();
    } catch {
      catalog = undefined;
    }
    if (this.closed || this.step !== loading) return;
    // 已在配置里(或由扩展注册)的名字不再列出,新增只加不改。
    const taken = new Set(this.deps.providers().map((p) => p.name));
    const usable = catalog?.usable.filter((p) => !taken.has(p.id)) ?? [];
    if (!usable.length) {
      // 空列表的三种原因分开说:offline 设置挡住了下载、下载没成功、目录里能加的都已在配置里。
      const why = !catalog
        ? "The models.dev provider catalogue could not be read."
        : catalog.missing && catalog.offline
          ? "The models.dev provider catalogue is not downloaded, and the offline setting is on, so Clarook does not fetch it."
          : catalog.missing
            ? "The models.dev provider catalogue could not be downloaded; check the network and run /login again."
            : catalog.usable.length > 0
              ? "Every provider in the models.dev catalogue that Clarook can connect to is already in the config."
              : "The models.dev provider catalogue lists no provider that Clarook can connect to.";
      this.step = {
        kind: "notice",
        text: [
          why,
          `To add a provider by hand, add an entry under "providers" in ${defaultConfigPath()} with protocol, baseUrl, apiKeyEnv and models, then run /login again. The manual page models.md lists the fields.`,
        ].join("\n"),
      };
      this.deps.onChange();
      return;
    }
    const skipped = catalog?.unavailable ?? 0;
    this.step = {
      kind: "catalog",
      picker: new Palette(
        usable.map((p) => ({
          kind: "login",
          label: p.name,
          note: `${p.id} · ${p.config.protocol} · ${p.config.baseUrl}`,
          run: () => this.addCatalogProvider(p),
        })),
        () => {
          this.step = this.providerStep();
          this.deps.onChange();
        },
        () => this.deps.onChange(),
        () => this.deps.height?.() ?? 24,
        {
          heading: "Add a provider from the models.dev catalogue",
          action: "add",
          ...(skipped > 0 && {
            hint: `${skipped} catalogue providers are not listed: they need an SDK or an account-specific URL Clarook does not support.`,
          }),
        },
      ),
    };
    this.deps.onChange();
  }

  /** 写进配置后直接进该供应商的 key 输入步;key 仍只经这个对话框。 */
  private addCatalogProvider(entry: CatalogProvider): void {
    try {
      this.deps.addProvider?.(entry.id, entry.config);
      const provider = this.deps.providers().find((p) => p.name === entry.id);
      if (!provider)
        throw new Error(`Provider ${entry.id} did not appear after saving the config.`);
      this.catalogModels.set(entry.id, entry.models);
      this.step = this.providerEntry(provider);
    } catch (error) {
      this.step = { kind: "notice", text: cleanPasteText(`✗ ${errorMessage(error)}`) };
    }
    this.deps.onChange();
  }

  private providerEntry(provider: ProviderSummary): Step {
    return provider.requiresApiKey === false
      ? this.modelStep(
          provider,
          `${c.bold(c.text(provider.name))}  ${c.muted("no API key required")}`,
          provider.models.map((label) => ({ label })),
        )
      : { kind: "key", provider, buffer: "" };
  }

  private async check(provider: ProviderSummary, key: string): Promise<void> {
    const checking: Extract<Step, { kind: "checking" }> = {
      kind: "checking",
      provider,
      buffer: key,
      controller: new AbortController(),
    };
    this.errorOffset = 0;
    this.step = checking;
    this.deps.onChange();
    let verified = false;
    try {
      const remote = await this.deps.verifyKey(provider.name, key, checking.controller.signal);
      if (this.closed || this.step !== checking) return;
      verified = true;
      const rows: PickRow[] = provider.models.map((m) => ({
        label: m,
        ...(provider.virtualModels?.includes(m)
          ? { note: "virtual" }
          : remote.includes(m)
            ? {}
            : { note: "not on the server" }),
      }));
      const extra = remote.filter((m) => !provider.models.includes(m));
      const extras = await extraModelRows(provider.name, extra, this.deps);
      if (this.closed || this.step !== checking) return;
      this.saveAndSelect(provider, key, [...rows, ...extras.rows], remote.length, extras.inferred);
      this.deps.onChange();
    } catch (err) {
      if (this.closed || this.step !== checking) return;
      this.keyFailure(provider, key, err, !verified);
      this.deps.onChange();
    }
  }

  /** 不验证就保存。刚从目录加的供应商配置里还没有模型,用目录里的模型作候选。 */
  private saveUnverified(step: Extract<Step, { kind: "key" }>, key: string): void {
    const { provider } = step;
    const rows: PickRow[] = provider.models.map((label) => ({ label }));
    const extra = (this.catalogModels.get(provider.name) ?? []).filter(
      (m) => !provider.models.includes(m),
    );
    const save = (extras: PickRow[], inferred: Map<string, ModelConfig>) => {
      try {
        this.saveAndSelect(provider, key, [...rows, ...extras], undefined, inferred);
      } catch (error) {
        this.keyFailure(provider, key, error, true);
      }
    };
    if (!extra.length) {
      save([], new Map());
      return;
    }
    extraModelRows(provider.name, extra, this.deps).then(
      (extras) => {
        if (this.closed || this.step !== step) return;
        save(extras.rows, extras.inferred);
        this.deps.onChange();
      },
      (error) => {
        if (this.closed || this.step !== step) return;
        this.keyFailure(provider, key, error, true);
        this.deps.onChange();
      },
    );
  }

  private keyFailure(
    provider: ProviderSummary,
    key: string,
    error: unknown,
    allowUnverified: boolean,
  ): void {
    // 供应商可能在错误正文中回显凭据;先去除本次输入,再清除终端控制序列。
    const message = errorMessage(error);
    this.errorOffset = 0;
    this.step = {
      kind: "key",
      provider,
      buffer: key,
      error: cleanPasteText(message.replaceAll(key, "[redacted]")),
      allowUnverified,
    };
  }

  private saveAndSelect(
    provider: ProviderSummary,
    key: string,
    rows: PickRow[],
    verifiedModels: number | undefined,
    inferred = new Map<string, ModelConfig>(),
  ): void {
    const verified = verifiedModels !== undefined;
    this.deps.setKey(provider.name, key, verified);
    const status = verified ? `${verifiedModels} models on the server` : "not verified";
    this.step = this.modelStep(
      provider,
      `${c.bold(c.text(provider.name))}  ${c.muted("key saved")} · ${verified ? c.muted(status) : c.danger(status)}`,
      rows,
      key,
      inferred,
    );
  }

  private modelStep(
    provider: ProviderSummary,
    title: string,
    rows: PickRow[],
    key?: string,
    inferred = new Map<string, ModelConfig>(),
  ): Step {
    const picker = new ListPicker(
      title,
      rows,
      `${K.move} choose · ${K.enter} actions · ${K.esc} done`,
      (row) => {
        const actions = new ListPicker(
          `${provider.name}/${row.label}`,
          modelUseRows(),
          `${K.move} choose · ${K.enter} apply · ${K.esc} back`,
          (action) => {
            try {
              const add = inferred.get(row.label);
              if (add) this.deps.addModel?.(provider.name, add);
              this.deps.useModel(
                `${provider.name}/${row.label}`,
                action.label === SAVE_MODEL_DEFAULT,
              );
              this.deps.onDone();
            } catch (error) {
              const message = errorMessage(error);
              actions.showError(
                cleanPasteText(key ? message.replaceAll(key, "[redacted]") : message),
              );
            }
          },
          () => {
            this.step = { kind: "models", picker };
            this.deps.onChange();
          },
          () => this.deps.onChange(),
          () => this.deps.height?.() ?? 24,
        );
        this.step = { kind: "models", picker: actions };
        this.deps.onChange();
      },
      () => this.deps.onDone(),
      () => this.deps.onChange(),
      () => this.deps.height?.() ?? 24,
    );
    return { kind: "models", picker };
  }
}
