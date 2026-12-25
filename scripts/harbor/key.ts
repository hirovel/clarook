// 把一家供应商的 key 写到标准输出,只给 run.sh 接到 podman secret 用;接到终端时拒绝。
import { CONFIG_TEMPLATE, resolveApiKey } from "../../src/config.js";

const name = process.argv[2] ?? "";
const provider = CONFIG_TEMPLATE.providers[name];
if (!provider) throw new Error(`unknown provider "${name}"`);
if (process.stdout.isTTY) throw new Error("refusing to print a key to a terminal");
process.stdout.write(resolveApiKey(name, provider));
