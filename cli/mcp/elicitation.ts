// MCP 服务器向用户要输入(elicitation)的表单:读服务器给的字段,核对用户填的值。
// 只做表单;字段限于协议列出的几种类型。界面在 cli/tui-elicitation.ts,收发在 client.ts。
import { plainDisplayText } from "../tui-format.js";
import { visibleFormatChars } from "../ui/index.js";

type Option = { value: string; label: string };
export type InputField = {
  name: string;
  label: string;
  description?: string;
  required: boolean;
} & (
  | {
      kind: "text";
      format?: string;
      minLength?: number;
      maxLength?: number;
      /** 2025-11-25 有这一项。服务器给的正则可能让界面卡住,只写出来,由服务器自己核对。 */
      pattern?: string;
      initial?: string;
    }
  | { kind: "number"; integer: boolean; minimum?: number; maximum?: number; initial?: number }
  | { kind: "boolean"; initial?: boolean }
  | { kind: "choice"; options: Option[]; initial?: string }
  | { kind: "choices"; options: Option[]; minItems?: number; maxItems?: number; initial?: string[] }
);
export type InputForm = { message: string; fields: InputField[] };
export type InputValue = string | number | boolean | string[];
export type InputAnswer =
  | { action: "accept"; content: Record<string, InputValue> }
  | { action: "decline" }
  | { action: "cancel" };
/** server 是配置里的名字;subagent 说明这次调用是子 agent 发起的。 */
export type InputRequest = { server: string; tool: string; form: InputForm; subagent?: boolean };
/** 宿主把表单交给用户。signal 中止后表单必须收走;这时的返回值没有人用。 */
export type AskUser = (request: InputRequest, signal: AbortSignal) => Promise<InputAnswer>;

type Schema = Record<string, unknown>;
const isObject = (value: unknown): value is Schema =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** 服务器写的文字:不带终端控制序列,看不见的格式字符写成转义。 */
export const serverText = (text: string): string =>
  visibleFormatChars(plainDisplayText(text).replace(/\t/g, " "));
export const serverLine = (text: string): string => serverText(text).replace(/\s+/g, " ").trim();

/** 选项的三种写法:enum、enum 加 enumNames(2025-06-18)、const 加 title 的列表。 */
function optionsOf(schema: Schema, titled: "oneOf" | "anyOf"): Option[] | undefined {
  const list = schema[titled];
  const names = isTexts(schema.enumNames) ? schema.enumNames : [];
  const options = isTexts(schema.enum)
    ? schema.enum.map((value, i) => ({ value, label: names[i] ?? value }))
    : Array.isArray(list) && list.every((item) => isObject(item) && isText(item.const))
      ? (list as { const: string; title?: unknown }[]).map((item) => ({
          value: item.const,
          label: isText(item.title) ? item.title : item.const,
        }))
      : [];
  return options.length
    ? options.map(({ value, label }) => ({ value, label: serverLine(label) || serverLine(value) }))
    : undefined;
}

/** 认得的类型返回它自己的那几项;认不出返回 undefined。缺省值不合类型或不在选项里时当作没有。 */
function kindOf(schema: Schema) {
  const { type, default: initial } = schema;
  const known = (options: Option[], value: unknown) => options.some((o) => o.value === value);
  if (type === "string" && (schema.enum !== undefined || schema.oneOf !== undefined)) {
    const options = optionsOf(schema, "oneOf");
    return (
      options && {
        kind: "choice" as const,
        options,
        ...(isText(initial) && known(options, initial) && { initial }),
      }
    );
  }
  if (type === "string")
    return {
      kind: "text" as const,
      ...(isText(schema.format) && { format: serverLine(schema.format) }),
      ...(isText(schema.pattern) && { pattern: serverLine(schema.pattern) }),
      ...(isNumber(schema.minLength) && { minLength: schema.minLength }),
      ...(isNumber(schema.maxLength) && { maxLength: schema.maxLength }),
      // 缺省值会原样交回去。单行输入框显示不了的(换行、看不见的字符)不预填,免得交出的和看到的不同。
      ...(isText(initial) &&
        !/\p{Cc}/u.test(initial) &&
        visibleFormatChars(initial) === initial && { initial }),
    };
  if (type === "number" || type === "integer")
    return {
      kind: "number" as const,
      integer: type === "integer",
      ...(isNumber(schema.minimum) && { minimum: schema.minimum }),
      ...(isNumber(schema.maximum) && { maximum: schema.maximum }),
      ...(isNumber(initial) && { initial }),
    };
  if (type === "boolean")
    return { kind: "boolean" as const, ...(typeof initial === "boolean" && { initial }) };
  if (type === "array" && isObject(schema.items)) {
    const options = optionsOf(schema.items, "anyOf");
    return (
      options && {
        kind: "choices" as const,
        options,
        ...(isNumber(schema.minItems) && { minItems: schema.minItems }),
        ...(isNumber(schema.maxItems) && { maxItems: schema.maxItems }),
        ...(isTexts(initial) &&
          initial.every((value) => known(options, value)) && { initial: [...new Set(initial)] }),
      }
    );
  }
  return undefined;
}

/** 一张表单的参数最多这么大。人填不了更大的,而每一帧都要重排它。 */
const FORM_MAX_CHARS = 64 * 1024;

/** 读 elicitation/create 的参数。做不了的问法抛错并说明原因,不显示残缺的表单。 */
export function parseInputForm(params: unknown): InputForm {
  if (!isObject(params) || !isText(params.message)) throw new Error("the form has no message");
  if (params.mode === "url") throw new Error("asking to open a web page is not supported");
  if (params.mode !== undefined && params.mode !== "form")
    throw new Error("the way of asking is not supported");
  if (JSON.stringify(params).length > FORM_MAX_CHARS) throw new Error("the form is too large");
  const schema = params.requestedSchema;
  if (!isObject(schema) || schema.type !== "object" || !isObject(schema.properties))
    throw new Error("the form has no field list");
  const required = isTexts(schema.required) ? schema.required : [];
  return {
    message: serverText(params.message).trim(),
    fields: Object.entries(schema.properties).map(([name, property]) => {
      const kind = isObject(property) ? kindOf(property) : undefined;
      if (!isObject(property) || !kind)
        throw new Error(`form field ${JSON.stringify(serverLine(name))} has an unsupported type`);
      const label = isText(property.title) ? serverLine(property.title) : "";
      const description = isText(property.description) ? serverText(property.description) : "";
      return {
        name,
        label: label || serverLine(name),
        ...(description && { description }),
        required: required.includes(name),
        ...kind,
      };
    }),
  };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4}-\d{2}-\d{2})[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
function isDate(text: string): boolean {
  const [, year, month, day] = DATE.exec(text)?.map(Number) ?? [];
  if (year === undefined || month === undefined || day === undefined) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
/** 协议列出的四种格式:怎么核对,不对时怎么说。别的格式不核对,交给服务器。 */
const FORMATS = new Map<string, { valid(text: string): boolean; want: string }>([
  ["email", { valid: (text) => /^[^\s@]+@[^\s@]+$/.test(text), want: "an email address" }],
  [
    "uri",
    { valid: (text) => URL.canParse(text), want: "a full address such as https://example.com" },
  ],
  ["date", { valid: isDate, want: "a date such as 2026-01-31" }],
  [
    "date-time",
    {
      valid: (text) => isDate(DATE_TIME.exec(text)?.[1] ?? ""),
      want: "a time with a zone, such as 2026-01-31T09:00:00Z",
    },
  ],
]);

/** 上下限的说法:给提示行与报错共用。 */
function limits(min: number | undefined, max: number | undefined, unit = ""): string {
  if (min !== undefined && max !== undefined)
    return min === max ? `exactly ${min}${unit}` : `${min} to ${max}${unit}`;
  if (min !== undefined) return `at least ${min}${unit}`;
  return max === undefined ? "" : `at most ${max}${unit}`;
}
const outside = (value: number, min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY) =>
  value < min || value > max;

/** 这个字段要什么:一行提示。 */
export function fieldHint(field: InputField): string {
  switch (field.kind) {
    case "text":
      return [
        field.format && (FORMATS.get(field.format)?.want ?? field.format),
        limits(field.minLength, field.maxLength, " characters"),
        field.pattern && `pattern ${field.pattern}`,
      ]
        .filter(Boolean)
        .join(" · ");
    case "number":
      return [field.integer ? "whole number" : "number", limits(field.minimum, field.maximum)]
        .filter(Boolean)
        .join(", ");
    case "choices":
      return ["choose any", limits(field.minItems, field.maxItems)].filter(Boolean).join(", ");
    case "choice":
      return "choose one";
    default:
      return "yes or no";
  }
}

/** 核对界面交来的值。文字与数字交原文,没填是空串;没选是 undefined。没填的可选项不带值。 */
export function checkField(
  field: InputField,
  raw: string | boolean | string[] | undefined,
): { value: InputValue | undefined } | { error: string } {
  if (typeof raw === "boolean") return { value: raw };
  const empty = raw === undefined || raw.length === 0;
  if (field.kind === "choices") {
    const chosen = Array.isArray(raw) ? raw : [];
    // 可选、至少选一个的字段一个都没选:就是没填。
    if (!field.required && (raw === undefined || (empty && (field.minItems ?? 0) > 0)))
      return { value: undefined };
    return outside(chosen.length, field.minItems, field.maxItems)
      ? { error: `Choose ${limits(field.minItems, field.maxItems)}` }
      : { value: chosen };
  }
  if (empty || Array.isArray(raw)) {
    if (!field.required) return { value: undefined };
    return {
      error: field.kind === "boolean" || field.kind === "choice" ? "Choose a value" : "Required",
    };
  }
  if (field.kind === "number") {
    const text = raw.trim();
    const value = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : Number.NaN;
    if (!Number.isFinite(value) || (field.integer && !Number.isSafeInteger(value)))
      return { error: field.integer ? "Enter a whole number" : "Enter a number" };
    return outside(value, field.minimum, field.maximum)
      ? { error: `Enter ${limits(field.minimum, field.maximum)}` }
      : { value };
  }
  if (field.kind === "text") {
    if (outside([...raw].length, field.minLength, field.maxLength))
      return { error: `Enter ${limits(field.minLength, field.maxLength, " characters")}` };
    const format = FORMATS.get(field.format ?? "");
    if (format && !format.valid(raw)) return { error: `Enter ${format.want}` };
  }
  return { value: raw };
}
