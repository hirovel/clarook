// 复合类型遍历改编自 TypeBox 0.34.52，许可与固定来源见 THIRD_PARTY_NOTICES.md。
import { Kind, type TSchema, TypeBoxError } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/** 自有键按数据属性复制，保留 schema 的符号元数据，不触发继承的 setter。 */
export function cloneToolValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneToolValue(item)) as T;
  if (value && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null)
      return Object.fromEntries(
        Reflect.ownKeys(value).map((key) => [key, cloneToolValue(Reflect.get(value, key))]),
      ) as T;
  }
  // 非普通对象沿用既有库语义，不扩大工具数据的支持范围。
  return Value.Clone(value);
}

class TypeDereferenceError extends TypeBoxError {
  constructor(readonly schema: TSchema) {
    super(`Unable to dereference schema with $id '${schema.$ref}'`);
  }
}

function visit(schema: TSchema, references: TSchema[], value: unknown): unknown {
  if (typeof schema.$id === "string" && !references.some((entry) => entry.$id === schema.$id))
    references.push(schema);
  switch (schema[Kind]) {
    case "Array":
      return (Array.isArray(value) ? value : [value]).map((item) =>
        visit(schema.items, references, item),
      );
    case "Tuple":
      return Array.isArray(value) && schema.items !== undefined
        ? value.map((item, index) =>
            index < schema.items.length ? visit(schema.items[index], references, item) : item,
          )
        : value;
    case "Object":
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const object = value as Record<string, unknown>;
        // JSON 参数只包含自有字段，不能读取并改写继承的 __proto__ 等属性。
        for (const key of Object.getOwnPropertyNames(schema.properties))
          if (Object.hasOwn(object, key))
            object[key] = visit(schema.properties[key], references, object[key]);
      }
      return value;
    case "Record":
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const object = value as Record<string, unknown>;
        const key = Object.getOwnPropertyNames(schema.patternProperties)[0] as string;
        for (const [name, item] of Object.entries(object))
          object[name] = visit(schema.patternProperties[key], references, item);
      }
      return value;
    case "Union": {
      const variants = schema.anyOf as TSchema[];
      // 保留已满足的原类型，否则按上游的第一有效分支转换；分支互不污染。
      if (variants.some((variant) => Value.Check(variant, references, value))) return value;
      for (const variant of variants) {
        const converted = visit(variant, references, cloneToolValue(value));
        if (Value.Check(variant, references, converted)) return converted;
      }
      return value;
    }
    case "Intersect":
      return (schema.allOf as TSchema[]).reduce<unknown>(
        (current, part) => visit(part, references, current),
        value,
      );
    case "Import":
      return visit(
        schema.$defs[schema.$ref],
        [...references, ...(Object.values(schema.$defs) as TSchema[])],
        value,
      );
    case "Ref":
    case "This": {
      const target = references.find((entry) => entry.$id === schema.$ref);
      if (!target) throw new TypeDereferenceError(schema);
      return visit(target, references, value);
    }
    default:
      // 标量转换仍由依赖负责，避免复制日期、数字等解析规则。
      return Value.Convert(schema, references, value);
  }
}

/** 在调用者的私有副本上转换参数；引用表与分支复制由本 module 维护。 */
export function convertToolValue(schema: TSchema, value: unknown): unknown {
  return visit(schema, [], value);
}
