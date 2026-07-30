#!/usr/bin/env node

/**
 * 生成 WorkBuddy 可直接导入的自包含 ZIP。
 * ZIP 内含 Skill、固定版本运行时和本项目覆盖文件，不依赖开发者机器绝对路径。
 */

import { mkdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = resolve(ROOT, "skill");
const DIST = resolve(ROOT, "dist");
const OUTPUT = resolve(DIST, "workbuddy-boss-recruiter-0.1.0.zip");

await mkdir(DIST, { recursive: true });
await rm(OUTPUT, { force: true });

const zip = spawnSync(
  "zip",
  [
    "-qr",
    OUTPUT,
    ".",
    "-x",
    "*.DS_Store",
    "-x",
    "runtime/node_modules/.package-lock.json",
  ],
  { cwd: SKILL, stdio: "inherit" },
);
if (zip.status !== 0) process.exit(zip.status ?? 1);

const test = spawnSync("unzip", ["-tqq", OUTPUT], {
  cwd: ROOT,
  stdio: "inherit",
});
if (test.status !== 0) process.exit(test.status ?? 1);

console.log(`built: ${OUTPUT}`);
