import type { JsonValue } from "./tool-result.js";

// 日志与执行准备共用同一 JSON 值域和不可变快照,不让对象别名改写已确认的值。
export function freezeJson<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

export function jsonSnapshot<T>(input: T): { json: string; value: T } {
  const json = JSON.stringify(input);
  return { json, value: freezeJson(JSON.parse(json) as T) };
}

// JSON.stringify 会悄悄丢字段、改写NaN或调用toJSON;状态必须在序列化前拒绝这些值。
export function losslessJsonSnapshot(input: unknown, label: string): JsonValue {
  const ancestors = new Set<object>();
  function visit(value: unknown): JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return value;
    if (!value || typeof value !== "object" || ancestors.has(value))
      throw new Error(`${label} must be lossless JSON.`);
    const proto = Object.getPrototypeOf(value);
    if (
      (!Array.isArray(value) && proto !== Object.prototype && proto !== null) ||
      Object.getOwnPropertySymbols(value).length
    )
      throw new Error(`${label} must be lossless JSON.`);
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getOwnPropertyNames(value).length !== value.length + 1)
          throw new Error(`${label} must be lossless JSON.`);
        const result: JsonValue[] = [];
        for (let index = 0; index < value.length; index++) {
          const field = Object.getOwnPropertyDescriptor(value, String(index));
          if (!field?.enumerable || !("value" in field))
            throw new Error(`${label} must be lossless JSON.`);
          result.push(visit(field.value));
        }
        return result;
      }
      const result: Record<string, JsonValue> = {};
      for (const key of Object.getOwnPropertyNames(value)) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (!field?.enumerable || !("value" in field))
          throw new Error(`${label} must be lossless JSON.`);
        Object.defineProperty(result, key, {
          value: visit(field.value),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return result;
    } finally {
      ancestors.delete(value);
    }
  }
  return visit(input);
}
