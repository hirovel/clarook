/** 本文档内的 JSON pointer(`#` 或 `#/…`)指向的值。远程引用、坏写法和不存在的路径都是 undefined。 */
export function resolvePointer(root: unknown, ref: string): unknown {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(ref.slice(1));
  } catch {
    return undefined;
  }
  let target = root;
  for (const token of path.split("/").slice(1)) {
    if (/~(?![01])/.test(token)) return undefined;
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof target !== "object" || target === null || !Object.hasOwn(target, key))
      return undefined;
    target = (target as Record<string, unknown>)[key];
  }
  return target;
}
