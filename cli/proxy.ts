// 出站请求的代理:只在设了代理变量时加载 undici。放在独立的小模块里,子命令不必为它加载 bootstrap。
import { EventEmitter } from "node:events";

/**
 * HTTP_PROXY、HTTPS_PROXY(及小写写法)设了时,全部出站请求走代理,NO_PROXY 列出的主机直连。
 * Node 自带的 fetch 不读这些变量;照 pi(core/http-dispatcher.ts)装 undici 的 EnvHttpProxyAgent,
 * 并换上同一份 undici 的 fetch,让 fetch 与分发器同一实现。没设代理时什么都不加载。
 * 代理地址可能带账号口令:报错不带地址,也不打印。
 */
export async function useProxyFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!(env.HTTP_PROXY || env.http_proxy || env.HTTPS_PROXY || env.https_proxy)) return false;
  // 它是 CommonJS:打包之后动态导入只有 default,没有具名导出。
  const undici = (await import("undici")).default as unknown as typeof import("undici");
  // 中途断开的流体会让 undici 的内部连接发 error 事件;读取方已经从 reader 拿到失败,这里只防进程崩溃。
  const quiet = <T extends object>(dispatcher: T): T => {
    if (dispatcher instanceof EventEmitter)
      EventEmitter.prototype.on.call(dispatcher, "error", () => {});
    return dispatcher;
  };
  const client = (origin: string | URL, options: object) =>
    quiet(new undici.Client(origin, options as ConstructorParameters<typeof undici.Client>[1]));
  try {
    undici.setGlobalDispatcher(
      quiet(
        new undici.EnvHttpProxyAgent({
          // 照 pi:http 目标也走 CONNECT 隧道。
          proxyTunnel: true,
          clientFactory: client,
          factory: (origin, options) =>
            (options as { connections?: number }).connections === 1
              ? client(origin, options)
              : quiet(new undici.Pool(origin, { ...options, factory: client })),
        }),
      ),
    );
  } catch (error) {
    // 只有地址本身的问题这样说;别的错误照原样报。
    const code = (error as { code?: unknown }).code;
    // 账号口令里的坏百分号编码是 URIError。
    if (
      code !== "ERR_INVALID_URL" &&
      code !== "UND_ERR_INVALID_ARG" &&
      !(error instanceof URIError)
    )
      throw error;
    throw new Error("HTTP_PROXY or HTTPS_PROXY is not a valid proxy URL");
  }
  undici.install();
  return true;
}
