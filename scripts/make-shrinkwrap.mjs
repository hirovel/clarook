// 生成或核对 npm-shrinkwrap.json:随包发布后,npm 安装 clarook 得到的依赖树与这里记录的逐个版本相同。
// 用法:node scripts/make-shrinkwrap.mjs          重新生成(联网解析一次)
//       node scripts/make-shrinkwrap.mjs --check  不联网,核对文件与 package.json、本机已安装的版本一致
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "npm-shrinkwrap.json");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// Windows 上 pnpm 与 npm 是 .cmd 脚本,不经 shell 找不到;参数都是固定字符串。
const windows = process.platform === "win32";

/** 本机(pnpm)实际装着的生产依赖:名字到版本集合。测试跑的就是这些版本。 */
function installedVersions() {
  const out = execFileSync("pnpm", ["list", "--prod", "--depth", "Infinity", "--json"], {
    shell: windows,
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const versions = new Map();
  const walk = (dependencies) => {
    for (const [name, info] of Object.entries(dependencies ?? {})) {
      if (!versions.has(name)) versions.set(name, new Set());
      versions.get(name).add(info.version);
      walk(info.dependencies);
      walk(info.optionalDependencies);
    }
  };
  for (const project of JSON.parse(out)) walk(project.dependencies);
  return versions;
}

/** 文件与清单、与本机安装的差异;空数组表示一致。 */
function problems(lock) {
  const found = [];
  const top = lock.packages?.[""] ?? {};
  if (lock.name !== manifest.name || lock.version !== manifest.version)
    found.push(`records ${lock.name}@${lock.version}, package.json is ${manifest.name}@${manifest.version}`);
  if (JSON.stringify(top.dependencies ?? {}) !== JSON.stringify(manifest.dependencies ?? {}))
    found.push("dependency list differs from package.json");
  if (top.devDependencies) found.push("contains development dependencies");
  const installed = installedVersions();
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === "") continue;
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    // 别的平台的可选包本机不会装,无从对照。
    if (entry.optional && !installed.has(name)) continue;
    if (!installed.get(name)?.has(entry.version))
      found.push(`${name}@${entry.version} is not the tested version (${[...(installed.get(name) ?? ["not installed"])].join(", ")})`);
  }
  return found;
}

if (process.argv.includes("--check")) {
  if (!existsSync(target)) {
    console.error("npm-shrinkwrap.json is missing. Run: node scripts/make-shrinkwrap.mjs");
    process.exit(1);
  }
  const found = problems(JSON.parse(readFileSync(target, "utf8")));
  if (found.length) {
    console.error(`npm-shrinkwrap.json is out of date:\n  ${found.join("\n  ")}\nRun: node scripts/make-shrinkwrap.mjs`);
    process.exit(1);
  }
  console.log("npm-shrinkwrap.json matches package.json and the installed versions.");
} else {
  // 在空目录里只按生产依赖解析,不带开发依赖,也不执行任何包的脚本。
  const dir = mkdtempSync(join(tmpdir(), "clarook-shrinkwrap-"));
  // 传递依赖钉在本机装着的版本上:npm 自己解析会取当时最新的,那不是测试跑过的版本。
  const overrides = Object.fromEntries(
    [...installedVersions()]
      .filter(([name, versions]) => !(name in manifest.dependencies) && versions.size === 1)
      .map(([name, versions]) => [name, [...versions][0]]),
  );
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        license: manifest.license,
        bin: manifest.bin,
        engines: manifest.engines,
        dependencies: manifest.dependencies,
        bundleDependencies: manifest.bundleDependencies,
        overrides,
      }),
    );
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
      shell: windows,
      cwd: dir,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    const found = problems(lock);
    if (found.length) {
      // 只设退出码:在这里直接退出会跳过下面对临时目录的回收。
      console.error(`Resolved versions differ from the tested ones; nothing written:\n  ${found.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`);
      console.log(`Wrote npm-shrinkwrap.json with ${Object.keys(lock.packages).length - 1} packages.`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
