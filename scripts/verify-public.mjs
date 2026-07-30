#!/usr/bin/env node

/**
 * 发布前门禁：扫描自有源码和最终 ZIP 文件名，阻止凭证、本机绝对路径和个人验证
 * 证据进入公开仓库。依赖包内容由 npm 锁文件和固定版本负责，不重复扫描第三方代码。
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);
const EXCLUDED = new Set([".git", "dist", "node_modules"]);
const TEXT_EXTENSIONS = new Set([
  "",
  ".json",
  ".md",
  ".mjs",
  ".js",
  ".yml",
  ".yaml",
  ".sh",
  ".txt",
]);

const forbidden = [
  { label: "macOS 用户绝对路径", pattern: /\/Users\/[^/\s]+/ },
  { label: "GitHub/OAuth token", pattern: /\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: "私钥", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  {
    label: "本次账号或聊天数据",
    pattern: new RegExp(
      [
        ["luo", "bin", "2565"].join(""),
        ["dd", "2d"].join(""),
        ["账号：", "罗", "斌"].join(""),
      ].join("|"),
    ),
  },
];

async function collect(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue;
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await collect(path)));
    else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name))) files.push(path);
  }
  return files;
}

const findings = [];
for (const file of await collect(ROOT)) {
  if (file === SELF) continue;
  const content = await readFile(file, "utf8");
  for (const rule of forbidden) {
    if (rule.pattern.test(content)) {
      findings.push(`${relative(ROOT, file)}: ${rule.label}`);
    }
  }
}

const required = [
  "README.md",
  "LICENSE",
  "NOTICE.md",
  "SECURITY.md",
  "skill/SKILL.md",
  "skill/assets/real-adapter.json",
  "skill/runtime/package-lock.json",
  "dist/workbuddy-boss-recruiter-0.1.0.zip",
];
for (const path of required) {
  try {
    const info = await stat(resolve(ROOT, path));
    if (!info.isFile() || info.size === 0) findings.push(`${path}: 文件为空`);
  } catch {
    findings.push(`${path}: 缺失`);
  }
}

const archive = resolve(ROOT, "dist", "workbuddy-boss-recruiter-0.1.0.zip");
const archiveList = spawnSync("unzip", ["-Z1", archive], { encoding: "utf8" });
if (archiveList.status !== 0) {
  findings.push("dist ZIP: 无法读取");
} else if (/\.DS_Store|verification|workbuddy-final-real-list|\/Users\//.test(archiveList.stdout)) {
  findings.push("dist ZIP: 含本机或验证残留");
}

if (findings.length > 0) {
  console.error(findings.join("\n"));
  process.exit(1);
}
console.log("public-verification: PASS");
