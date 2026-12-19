// 换件:按 parts 设置在同一槽的多个提供者之间挑一个。扩展返回值不变;装载器只多记一份提供者清单。
// 未选的槽由最后装载的扩展提供;execution、steering 设置只配置内置实现,不换掉在位的件。
// 唯一的例外是 maxSteps 与 maxCost:设了任一上限就用内置终止。
// 选中的件找不到时不回落到内置实现,发送在任何请求之前失败。

import { fmtUsd } from "../src/cost.js";
import { maxSteps, type TerminationPolicy, type TurnDeps } from "../src/loop.js";
import { PART_SLOTS, type PartSlot } from "../src/settings.js";
import type { ContextChain, ExtensionProviders, SlotProvider } from "./extensions.js";

type Slots = NonNullable<TurnDeps["slots"]>;
export type Parts = Partial<Record<PartSlot, string>>;
export const BUILTIN_PART = "builtin";

/** 一个槽此刻由谁实现。 */
export type ActivePart =
  | { kind: "builtin" }
  | { kind: "part"; name: string; source: string }
  | { kind: "missing"; name: string };

/** 件名:包内文件取包名,其余取文件名;同一槽内重名时退回完整路径。 */
export function partNames(providers: readonly SlotProvider[]): string[] {
  const short = providers.map(({ source }) => {
    const pkg = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(source)?.[1];
    // 件名会画在界面上、写进设置:文件名里的控制字符(换行等)换成空格。
    const name = pkg ? pkg.replace(/\\/g, "/") : (source.split(/[\\/]/).at(-1) ?? source);
    return name.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
  });
  return short.map((name, i) =>
    short.indexOf(name) !== short.lastIndexOf(name) ? (providers[i]?.source ?? name) : name,
  );
}

/** 名字或完整来源都能指到同一个件。 */
function findPart(
  providers: readonly SlotProvider[],
  chosen: string,
): { name: string; provider: SlotProvider } | undefined {
  const names = partNames(providers);
  const index = providers.findIndex((p, i) => names[i] === chosen || p.source === chosen);
  const provider = providers[index];
  return provider && { name: names[index] ?? chosen, provider };
}

export function missingPartError(missing: readonly { slot: string; name: string }[]): Error {
  const list = missing.map(({ slot, name }) => `${slot} → ${name}`).join(", ");
  return new Error(
    `Chosen part not loaded: ${list}. Load the extension that provides it, or choose another part for the slot in /pipeline (setting parts). Nothing was sent.`,
  );
}

/**
 * 内置终止:步数与花费两个上限合成一个策略,都没设时为 undefined(内核缺省不停)。
 * 花费由宿主的 estimate 给出(状态栏同一份会话合计),内核不知道价格;maxSteps 属性留给子任务记录。
 */
export function builtinTermination(
  steps: number | undefined,
  cost: { limit: number; estimate: () => number } | undefined,
): TerminationPolicy | undefined {
  if (!cost) return steps === undefined ? undefined : maxSteps(steps);
  const stepPolicy = steps === undefined ? undefined : maxSteps(steps);
  return Object.assign(
    (state: { steps: number }) => {
      const stopped = stepPolicy?.(state);
      if (stopped) return stopped;
      const spent = cost.estimate();
      // 估算不出来(没有一个请求带用量)时也停:上限查不了就不能当作没到。
      if (Number.isNaN(spent))
        return `cost limit ${fmtUsd(cost.limit)} cannot be checked: a request has no usage or no price`;
      return spent >= cost.limit
        ? `cost limit ${fmtUsd(cost.limit)} reached (estimated ${fmtUsd(spent)})`
        : null;
    },
    {
      ...(steps !== undefined && { maxSteps: steps }),
      maxCost: cost.limit,
      withSteps: (limit: number | null) => builtinTermination(limit ?? undefined, cost),
    },
  );
}

/** /pipeline 与 /inspect slots 共用:内置终止当前的上限。 */
export function terminationLimits(policy: TerminationPolicy | undefined): string {
  const steps = policy?.maxSteps ? `${policy.maxSteps} steps` : "no step limit";
  return policy?.maxCost ? `${steps} · ${fmtUsd(policy.maxCost)} cost limit` : steps;
}

/**
 * 一组扩展实例的换件状态。builtins 是内置实现的当前配置(由 maxSteps、maxCost、execution、steering 决定);
 * overridden 是未选时也用内置实现的槽,只有设了 maxSteps 或 maxCost 的 termination。
 */
export class PartRegistry {
  private readonly overridden = new Set<PartSlot>();
  constructor(
    readonly providers: ExtensionProviders,
    private chosen: Parts,
    private readonly builtins: Partial<Slots> = {},
    overridden: readonly PartSlot[] = [],
    private readonly contextChain?: ContextChain,
  ) {
    for (const slot of overridden) this.overridden.add(slot);
  }

  get parts(): Parts {
    return { ...this.chosen };
  }

  slotProviders(slot: PartSlot): readonly SlotProvider[] {
    return this.providers.slots[slot] ?? [];
  }

  active(slot: PartSlot): ActivePart {
    const providers = this.slotProviders(slot);
    const chosen = this.chosen[slot];
    if (chosen === undefined) {
      const last = providers.at(-1);
      if (!last || this.overridden.has(slot)) return { kind: "builtin" };
      return {
        kind: "part",
        name: partNames(providers).at(-1) ?? last.source,
        source: last.source,
      };
    }
    if (chosen === BUILTIN_PART) return { kind: "builtin" };
    const found = findPart(providers, chosen);
    return found
      ? { kind: "part", name: found.name, source: found.provider.source }
      : { kind: "missing", name: chosen };
  }

  missing(): { slot: PartSlot; name: string }[] {
    return PART_SLOTS.flatMap((slot) => {
      const active = this.active(slot);
      return active.kind === "missing" ? [{ slot, name: active.name }] : [];
    });
  }

  /** 这个槽现在该装的实现;undefined 表示内核缺省。 */
  slot<K extends PartSlot>(slot: K): Slots[K] {
    const active = this.active(slot);
    let impl: unknown;
    if (active.kind === "builtin") impl = this.builtins[slot];
    else if (active.kind === "part")
      impl = this.slotProviders(slot).find((p) => p.source === active.source)?.impl;
    else {
      // 缺件的槽在被调用时也报同一个错误;发送前的检查在 resolveModel 里先拦下。
      const error = missingPartError([{ slot, name: active.name }]);
      impl =
        slot === "execution"
          ? undefined
          : () => {
              throw error;
            };
    }
    if (slot === "assemble" && active.kind !== "missing" && this.contextChain)
      return this.contextChain(impl as Slots["assemble"]) as Slots[K];
    return impl as Slots[K];
  }

  /** 合并结果:非可选槽(改写链、观察者)沿用装载器的合并,可选槽按当前选择。 */
  resolve(merged: Slots | undefined): Slots {
    const slots: Slots = { ...merged };
    for (const slot of PART_SLOTS) {
      const impl = this.slot(slot);
      if (impl === undefined) delete slots[slot];
      else (slots as Record<string, unknown>)[slot] = impl;
    }
    return slots;
  }

  choose(parts: Parts): void {
    this.chosen = { ...parts };
  }

  /** 内置实现的当前配置;扩展件在位时也读得到,会话快照记的是它。 */
  builtin<K extends PartSlot>(slot: K): Slots[K] {
    return this.builtins[slot] as Slots[K];
  }

  /**
   * 设置改了内置实现(/set steering、/set execution)。扩展件在位时拒绝:换件只走 parts 一条路,
   * 记录里因此总有这次选择,恢复后还是同一个实现。
   */
  setBuiltin<K extends "steering" | "execution">(slot: K, impl: Slots[K]): void {
    const active = this.active(slot);
    if (active.kind !== "builtin")
      throw new Error(
        `${slot} uses part ${active.name}. Choose the built-in ${slot} in /pipeline first.`,
      );
    this.builtins[slot] = impl;
  }
}

/** 供 /inspect slots 与管线图共用:一个槽的提供者件名、当前实现与是否由 parts 显式选定。 */
export function describeSlot(
  registry: PartRegistry | undefined,
  slot: PartSlot,
): { names: string[]; active: ActivePart; chosen: boolean } {
  if (!registry) return { names: [], active: { kind: "builtin" }, chosen: false };
  return {
    names: partNames(registry.slotProviders(slot)),
    active: registry.active(slot),
    chosen: registry.parts[slot] !== undefined,
  };
}

/** 链式与观察钩子的来源件名;这些钩子全部执行,只列出。 */
export function hookSources(registry: PartRegistry | undefined, hook: string): string[] {
  const sources = registry?.providers.hooks[hook as keyof ExtensionProviders["hooks"]] ?? [];
  return partNames(sources.map((source) => ({ source, impl: undefined })));
}

export function activeLabel(active: ActivePart): string {
  return active.kind === "builtin"
    ? "built-in"
    : active.kind === "part"
      ? active.name
      : `missing ${active.name}`;
}
