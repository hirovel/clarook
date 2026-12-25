// 在脚本之前先跑的 VM 内代码。只做三件事:把脚本的值变成文字交给 Worker,把 Worker 的文字变回值,安装全局。
// 上限、存储、图片检查、名字纠错和结束状态都在 codemode-worker.ts,脚本碰不到。
//
// 脚本可以改写任何内建对象,所以这段代码遵守四条规则(思路同 Node 的 primordials):
// 1. 内建函数在脚本运行前取成局部常量,运行期不再经过全局或原型查找。
// 2. 交给引擎读取的对象(属性描述符、Proxy 处理器)写 __proto__: null,免得读到 Object.prototype 上的字段。
// 3. 运行期不用 for-of、展开、数组下标赋值和正则,它们会经过可改写的原型;拼字符串用加号。
// 4. 交给脚本的 Promise 自带 then 与 constructor,await 和 return 都不查 Promise.prototype。
//
// 正文是字符串而不是函数的 toString:打包器会改写函数正文并引入 VM 里没有的辅助函数。
export const PRELUDE_SOURCE = String.raw`(function (scope, host, catalogJson) {
"use strict";
const { Error, Object, Promise, Proxy, RangeError, String, TypeError } = scope;
const { parse, stringify } = scope.JSON;
const { defineProperty, freeze } = Object;
const { has } = scope.Reflect;
const { isError } = Error;
const { then } = Promise.prototype;

// 引擎把调用点交给 prepareStackTrace,脚本能从中拿到这里的函数,替别的调用兑现结果。
defineProperty(Error, "prepareStackTrace", { __proto__: null, value: undefined, writable: false, configurable: false });

const put = (object, name, value, writable) =>
  defineProperty(object, name, { __proto__: null, value, writable, configurable: writable, enumerable: true });

// ---- 值与文字 ----

const field = (error, key) => {
  try {
    const value = error[key];
    return value === undefined ? "" : String(value);
  } catch {
    return "";
  }
};

const show = (value) => {
  if (typeof value === "string") return value;
  if (isError(value)) {
    const message = field(value, "message");
    const stack = host.frames(field(value, "stack"));
    return (field(value, "name") || "Error") + (message && ": " + message) + (stack && "\n" + stack);
  }
  try {
    if (typeof value === "object") {
      const json = stringify(value);
      if (json !== undefined) return json;
    }
    return String(value);
  } catch {
    return "[unprintable " + typeof value + "]";
  }
};

const toJson = (value, subject) => {
  let json;
  try {
    json = stringify(value);
  } catch (error) {
    throw new TypeError(subject + " cannot be converted to JSON: " + (isError(error) ? field(error, "message") : show(error)));
  }
  if (json === undefined)
    throw new TypeError(subject + " cannot be converted to JSON: it is a " + typeof value + ". Pass plain data.");
  return json;
};

// ---- 宿主调用 ----

const waiting = { __proto__: null };
let lastId = 0;

const hide = (object, name, value) =>
  defineProperty(object, name, { __proto__: null, value, writable: true, configurable: true });

const pinned = (promise) => hide(hide(promise, "constructor", Promise), "then", then);

const request = (target, name, encode) =>
  pinned(new Promise((resolve, reject) => {
    const json = encode();
    const id = ++lastId;
    // 在发起处建错误对象,栈里才有脚本的行号。
    waiting[id] = { resolve, reject, error: new Error() };
    host.call(String(id), target, name, json);
  }));

const single = (target, name) => (value) =>
  request(target, name, () => (value === undefined ? undefined : toJson(value, "The argument of " + name + "()")));

const variadic = (target, name) => (...values) =>
  request(target, name, () => {
    let json = "[";
    for (let i = 0; i < values.length; i++)
      json += (i ? "," : "") + (values[i] === undefined ? "null" : toJson(values[i], "Argument " + (i + 1) + " of " + name + "()"));
    return json + "]";
  });

const settle = (id, ok, payload) => {
  const { resolve, reject, error } = waiting[id];
  delete waiting[id];
  if (ok) resolve(payload === undefined ? undefined : parse(payload));
  else reject(hide(error, "message", payload));
};

// ---- 全局 ----

const members = (owner, table) =>
  new Proxy(table, {
    __proto__: null,
    get(target, key) {
      if (typeof key !== "string" || has(target, key)) return target[key];
      // await 与 JSON.stringify 会探这两个名字,不是脚本写错。
      if (key === "then" || key === "toJSON") return undefined;
      const name = host.alias(owner, key);
      if (name !== undefined) return target[name];
      throw new TypeError(host.unknown(owner, key));
    },
  });

const log = (...values) => {
  let line = "";
  for (let i = 0; i < values.length; i++) line += (i ? " " : "") + show(values[i]);
  if (host.log(line) !== undefined) throw new RangeError("Output limit reached");
};

const text = (value) => {
  const plain = typeof value === "object" && value !== null && !isError(value);
  if (host.text(plain ? toJson(value, "The text() value") : show(value)) !== undefined)
    throw new RangeError("Output limit reached");
};

const image = (value) => {
  let uri;
  let data;
  if (typeof value === "string") uri = value;
  else if (typeof value === "object" && value !== null) {
    uri = value.image_url;
    data = value.data;
  }
  if (typeof uri !== "string" && typeof data !== "string")
    throw new TypeError('image() expects a base64 data URI, {image_url: dataUri}, or an image block {type: "image", data, mimeType}.');
  const problem = typeof uri === "string" ? host.imageUri(uri) : host.imageData(data);
  if (problem !== undefined) throw new TypeError(problem);
};

const checkKey = (name, key) => {
  if (typeof key !== "string") throw new TypeError(name + "() key must be a string, got " + typeof key + ".");
};

const store = (key, value) => {
  checkKey("store", key);
  const problem = host.save(key, value === undefined ? undefined : toJson(value, "The store() value"));
  if (problem !== undefined) throw new RangeError(problem);
};

const load = (key) => {
  checkKey("load", key);
  const json = host.load(key);
  return json === undefined ? undefined : parse(json);
};

// Worker 收到 finish 就定了结果;抛错只为离开脚本,被脚本接住也不影响。
const exit = () => {
  host.finish(undefined);
  throw new Error("exit() ended the script");
};

const catalog = parse(catalogJson);
const tools = {};
for (const { name } of catalog.tools) put(tools, name, single("tool", name), true);
const console = {};
for (const level of ["log", "info", "warn", "error", "debug"]) put(console, level, log, true);
const globals = { tools: members("tools", tools), console, text, image, store, load, exit };
const namespaces = new scope.Map();
for (const { name, spread } of catalog.globals) {
  const call = (spread ? variadic : single)("global", name);
  const [owner, member] = name.split(".");
  if (member === undefined) put(globals, name, call, true);
  else {
    if (!namespaces.has(owner)) namespaces.set(owner, {});
    put(namespaces.get(owner), member, call, true);
  }
}
for (const [owner, table] of namespaces) put(globals, owner, members(owner, table), true);
for (const name of Object.keys(globals)) put(scope, name, globals[name], true);
put(scope, "ALL_TOOLS", freeze(catalog.tools.map(freeze)), false);

// ---- 运行 ----

const run = async (body) => {
  let json;
  try {
    const value = await pinned(body(globals.tools, console));
    json = value === undefined ? undefined : toJson(value, "The return value");
  } catch (error) {
    if (isError(error)) host.fail(field(error, "message"), field(error, "name"), field(error, "stack"));
    else host.fail(show(error), "", "");
    return;
  }
  host.finish(json);
};

return { run, settle };
})`;
