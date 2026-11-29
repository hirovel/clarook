#!/usr/bin/env node
// 可执行入口:npx clarook / pnpm dlx。真正的分发在 cli/main.ts,打包产物在 dist/bundle/。
import("../dist/bundle/main.js");
