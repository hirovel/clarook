import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: 2,
    include: ["tests/**/*.test.ts"],
    // 每个测试进程先把用户目录指到临时目录:发现类逻辑(AGENTS.md、skills、prompts、config)不碰真机。
    setupFiles: ["tests/helpers/setup.ts"],
    // CI 的 Windows 与 macOS 机器上,要起子进程的用例两次超过缺省的 5 秒(5.2 秒与 5.5 秒)而本机不到 1 秒。
    // 上限只为挡住挂死,放到 20 秒;不再逐个用例加超时。
    testTimeout: 20000,
  },
});
