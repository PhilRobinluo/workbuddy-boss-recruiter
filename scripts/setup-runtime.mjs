#!/usr/bin/env node

/**
 * 安装固定版本的上游运行时，再覆盖本项目审计过的 CDP 会话文件。
 *
 * 公开仓库不提交 node_modules；setup 只在 skill/runtime 内写依赖，避免污染用户
 * 的全局 Node 环境。覆盖清单是显式白名单，新增上游文件不会被静默替换。
 */

import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = resolve(ROOT, "skill", "runtime");

const result = spawnSync(
  "npm",
  ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  {
    cwd: RUNTIME,
    stdio: "inherit",
  },
);
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const overrides = [
  [
    "overrides/boss-cli/dist/browser/cdp_browser.js",
    "skill/runtime/node_modules/@joohw/boss-cli/dist/browser/cdp_browser.js",
  ],
  [
    "overrides/boss-cli/dist/browser/browser_session.js",
    "skill/runtime/node_modules/@joohw/boss-cli/dist/browser/browser_session.js",
  ],
  [
    "overrides/boss-cli/dist/toolset/login.js",
    "skill/runtime/node_modules/@joohw/boss-cli/dist/toolset/login.js",
  ],
];

for (const [sourceRelative, targetRelative] of overrides) {
  const source = resolve(ROOT, sourceRelative);
  const target = resolve(ROOT, targetRelative);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  console.log(`override: ${sourceRelative} -> ${targetRelative}`);
}

const guardPath = resolve(
  RUNTIME,
  "node_modules",
  "@joohw",
  "boss-cli",
  "dist",
  "common",
  "boss_page_guards.js",
);
let guardSource = await readFile(guardPath, "utf8");
const guardMarker = "async function waitForGuardPageReady";
if (!guardSource.includes(guardMarker)) {
  const anchor = `export async function installBossPageGuards(page) {
    if (page.isClosed())
        return;
`;
  if (!guardSource.includes(anchor)) {
    throw new Error(
      "boss_page_guards.js 结构与 0.6.6 预期不符；停止应用补丁，避免误改上游代码。",
    );
  }
  const replacement = `async function waitForGuardPageReady(page, timeoutMs = 12_000) {
    const startedAt = Date.now();
    let lastError = null;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            page.url();
            page.mainFrame();
            return;
        }
        catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown');
    throw new Error(\`Chrome 页面 mainFrame 在 \${timeoutMs}ms 内未就绪：\${message}\`);
}
export async function installBossPageGuards(page) {
    if (page.isClosed())
        return;
    await waitForGuardPageReady(page);
`;
  guardSource = guardSource.replace(anchor, replacement);
  await writeFile(guardPath, guardSource, "utf8");
  console.log("patch: boss_page_guards.js mainFrame readiness");
}

const runtimePackage = JSON.parse(
  await readFile(resolve(RUNTIME, "package.json"), "utf8"),
);
console.log(`runtime-ready: boss-cli=${runtimePackage.dependencies["@joohw/boss-cli"]}`);
