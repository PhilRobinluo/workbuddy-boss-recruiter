#!/usr/bin/env node

/**
 * WorkBuddy BOSS 自动化状态机验收版。
 *
 * 业务目的：
 * - 先验证普通用户通过 WorkBuddy 能够启动、查看、停止一个完整自动处理循环。
 * - 当前候选人来自本地测试数据；真实页面接入时只替换“观察与动作适配器”，保留状态机。
 * - 任务状态未知、停止信号或数据异常优先于继续处理，避免盲目执行后续动作。
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SKILL_DIR = resolve(dirname(SCRIPT_PATH), "..");
const RUNTIME_DIR = resolve(homedir(), ".workbuddy-boss-auto-recruiter");
const STATE_PATH = resolve(RUNTIME_DIR, "state.json");
const STOP_PATH = resolve(RUNTIME_DIR, "stop.requested");
const LOG_PATH = resolve(RUNTIME_DIR, "worker.log");
const REPORT_JSON_PATH = resolve(RUNTIME_DIR, "report.json");
const REPORT_MD_PATH = resolve(RUNTIME_DIR, "report.md");
const REAL_STATE_PATH = resolve(RUNTIME_DIR, "real-state.json");
const REAL_REPORT_PATH = resolve(RUNTIME_DIR, "real-recommend.json");
const DEFAULT_JOB_PATH = resolve(SKILL_DIR, "assets", "default-job.json");
const DEFAULT_CANDIDATES_PATH = resolve(SKILL_DIR, "assets", "demo-candidates.json");
const REAL_ADAPTER_PATH = resolve(SKILL_DIR, "assets", "real-adapter.json");

function ensureRuntimeDir() {
  mkdirSync(RUNTIME_DIR, { recursive: true });
}

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function saveJson(path, value) {
  ensureRuntimeDir();
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readState() {
  if (!existsSync(STATE_PATH)) {
    return {
      status: "idle",
      processed: 0,
      greeted: 0,
      skipped: 0,
      errors: 0,
      reportPath: REPORT_MD_PATH,
    };
  }
  return loadJson(STATE_PATH);
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析 boss-cli 的真实推荐列表文本。
 *
 * 业务边界：只有 boss-cli 退出码为 0 且这里确实解析到候选人时，调用方才可标记
 * verifiedReal=true。演示数据、旧报告或空列表都不得升级为“真实验证通过”。
 */
export function parseRecommendOutput(stdout) {
  const candidates = [];
  const lines = String(stdout || "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = line.match(/^\s*-\s*(\d+)\.\s*(.+?)｜(.*)$/);
    if (!match) continue;

    const rawName = match[2].trim();
    const fieldsText = match[3].trim();
    const fields = {};
    for (const field of fieldsText.split("｜")) {
      const separator = field.indexOf(":");
      if (separator > 0) {
        fields[field.slice(0, separator).trim()] = field.slice(separator + 1).trim();
      }
    }
    const advantageMatch = lines[index + 1]?.match(/^\s*优势:\s*(.*)$/);
    candidates.push({
      index: Number(match[1]),
      name: rawName.replace(/\s*\|\s*看过\s*$/, ""),
      viewed: /\|\s*看过\s*$/.test(rawName),
      salary: fields["薪资"] || "",
      baseInfo: fields["信息"] || "",
      expect: fields["期望"] || "",
      experience: fields["经历"] || "",
      canGreet: fieldsText.includes("可打招呼"),
      hasHistoryChat: fieldsText.includes("同事沟通过"),
      advantage: advantageMatch?.[1]?.trim() || "",
    });
  }
  return candidates;
}

/**
 * 把真实沟通列表转换为结构化记录。只接受 boss-cli 的“序号. 姓名”格式，
 * 因而错误提示、登录页内容和演示报告不会被误判为真实候选人。
 */
export function parseCandidateListOutput(stdout) {
  const candidates = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\.\s*([^｜]+?)(?:｜(.*))?$/);
    if (!match) continue;
    const fields = {};
    for (const field of String(match[3] || "").split("｜")) {
      const separator = field.indexOf(":");
      if (separator > 0) {
        fields[field.slice(0, separator).trim()] = field.slice(separator + 1).trim();
      } else if (field.trim() && !fields.job) {
        fields.job = field.trim();
      }
    }
    candidates.push({
      index: Number(match[1]),
      name: match[2].trim(),
      job: fields.job || "",
      unreadCount: Number.parseInt(fields["未读"] || "0", 10) || 0,
      time: fields["时间"] || "",
      message: fields["消息"] || "",
    });
  }
  return candidates;
}

/**
 * 只计算“待处理优先级”，不评价候选人是否适合录用。
 *
 * 规则优先级：未读消息 > 当前岗位名称相符 > 最近会话时间。这里刻意不读取姓名、
 * 年龄、性别、学历等个人属性，避免把页面自动化变成招聘资格判断。
 */
export function scoreWorkflowPriority(candidate, job) {
  let score = 0;
  const reasons = [];
  const normalizedJob = String(candidate.job || "").replace(/\s+/g, "");
  const targetJob = String(job.jobName || "").replace(/\s+/g, "");

  if (candidate.unreadCount > 0) {
    score += Math.min(50, 30 + candidate.unreadCount * 5);
    reasons.push(`有${candidate.unreadCount}条未读消息`);
  }
  if (
    normalizedJob &&
    targetJob &&
    (normalizedJob.includes(targetJob) || targetJob.includes(normalizedJob))
  ) {
    score += 30;
    reasons.push(`会话岗位匹配：${candidate.job}`);
  }
  if (/^\d{1,2}:\d{2}$|刚刚|分钟前|小时前|今天/.test(candidate.time || "")) {
    score += 20;
    reasons.push(`最近有会话：${candidate.time}`);
  } else if (/昨天/.test(candidate.time || "")) {
    score += 10;
    reasons.push("昨天有会话");
  }

  return {
    workflowPriority: Math.min(100, score),
    workflowReasons: reasons,
    scoreMeaning: "处理优先级，不是录用评价",
  };
}

function loadRealAdapter() {
  if (!existsSync(REAL_ADAPTER_PATH)) {
    throw new Error(`真实适配器配置不存在：${REAL_ADAPTER_PATH}`);
  }
  const config = loadJson(REAL_ADAPTER_PATH);
  const resolvePortablePath = (value) => {
    const raw = String(value || "").trim();
    if (!raw) return "";
    if (raw === "~") return homedir();
    if (raw.startsWith("~/")) return resolve(homedir(), raw.slice(2));
    return isAbsolute(raw) ? raw : resolve(SKILL_DIR, raw);
  };
  const cliEntry = resolvePortablePath(config.cliEntry);
  const cdpModule = resolvePortablePath(config.cdpModule);
  if (!cliEntry || !existsSync(cliEntry)) {
    throw new Error(
      `boss-cli 入口不存在：${cliEntry || "未配置"}。请先运行项目的 npm run setup。`,
    );
  }
  return {
    cliEntry,
    cdpModule,
    remoteDebuggingPort: String(config.remoteDebuggingPort || 53471),
    timeoutMs: Number(config.timeoutMs || 120000),
    userDataDir: resolvePortablePath(config.userDataDir),
    profileDirectory: config.profileDirectory || "",
  };
}

async function probeRealBrowser() {
  const config = loadRealAdapter();
  try {
    const response = await fetch(
      `http://127.0.0.1:${config.remoteDebuggingPort}/json/version`,
      { signal: AbortSignal.timeout(1500) },
    );
    if (!response.ok) {
      return { running: false, port: Number(config.remoteDebuggingPort) };
    }
    const version = await response.json();
    return {
      running: Boolean(version.webSocketDebuggerUrl),
      port: Number(config.remoteDebuggingPort),
      product: version.Browser || "",
      webSocketDebuggerUrl: version.webSocketDebuggerUrl || "",
    };
  } catch {
    return { running: false, port: Number(config.remoteDebuggingPort) };
  }
}

async function realBrowserStatus() {
  const browser = await probeRealBrowser();
  return saveRealState({
    status: browser.running ? "browser-running" : "browser-stopped",
    verifiedReal: false,
    action: "browser-status",
    browser: {
      running: browser.running,
      port: browser.port,
      product: browser.product || "",
    },
    message: browser.running
      ? "WorkBuddy 专用 BOSS Chrome 正在运行。"
      : "WorkBuddy 专用 BOSS Chrome 当前未运行。",
  });
}

async function realStop() {
  const browser = await probeRealBrowser();
  if (!browser.running || !browser.webSocketDebuggerUrl) {
    return saveRealState({
      status: "stopped",
      verifiedReal: false,
      action: "stop",
      browserStopped: true,
      message: "WorkBuddy 专用 BOSS Chrome 已处于停止状态。",
    });
  }

  // 只连接 real-adapter 指定的专用端口，避免关闭用户日常 Chrome。
  await new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(browser.webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      socket.close();
      rejectPromise(new Error("关闭专用 Chrome 的 CDP 命令超时"));
    }, 5_000);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: 1, method: "Browser.close", params: {} }));
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data || "{}"));
      if (message.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      if (message.error) {
        rejectPromise(new Error(message.error.message || "Browser.close 失败"));
      } else {
        resolvePromise();
      }
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      rejectPromise(new Error("无法连接专用 Chrome CDP"));
    });
  });
  const startedAt = Date.now();
  while (Date.now() - startedAt < 8000) {
    if (!(await probeRealBrowser()).running) {
      return saveRealState({
        status: "stopped",
        verifiedReal: false,
        action: "stop",
        browserStopped: true,
        message: "WorkBuddy 专用 BOSS Chrome 已停止；持久登录 Profile 已保留。",
      });
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  }
  return saveRealState({
    status: "error",
    verifiedReal: false,
    action: "stop",
    browserStopped: false,
    message: "已发出专用浏览器关闭命令，但端口在 8 秒内仍可访问。",
  });
}

/**
 * 真实模式只调用已审计的本地 boss-cli，不复制候选人数据，也不静默降级到 demo。
 * OCR 默认关闭，避免简历截图被上传到第三方；命令失败时完整保留 stdout/stderr 和退出码。
 */
function runRealCli(args) {
  const config = loadRealAdapter();
  const startedAt = new Date().toISOString();
  const result = spawnSync(process.execPath, [config.cliEntry, ...args], {
    encoding: "utf8",
    timeout: config.timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      BOSS_BROWSER_HEADLESS: "false",
      BOSS_BROWSER_REMOTE_DEBUGGING_PORT: config.remoteDebuggingPort,
      BOSS_RESUME_OCR: "0",
      ...(config.userDataDir
        ? { BOSS_BROWSER_USER_DATA_DIR: config.userDataDir }
        : {}),
      ...(config.profileDirectory
        ? { BOSS_BROWSER_PROFILE_DIRECTORY: config.profileDirectory }
        : {}),
    },
  });
  const exitCode = result.status ?? (result.signal ? 124 : 1);
  return {
    command: [process.execPath, config.cliEntry, ...args],
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode,
    signal: result.signal || null,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function saveRealState(value) {
  const state = {
    ...value,
    source: "real-boss-page",
    updatedAt: new Date().toISOString(),
  };
  saveJson(REAL_STATE_PATH, state);
  return state;
}

async function waitForBossSessionUrl(timeoutMs = 8_000) {
  const config = loadRealAdapter();
  const startedAt = Date.now();
  let lastUrl = "";
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${config.remoteDebuggingPort}/json/list`,
        { signal: AbortSignal.timeout(1500) },
      );
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find(
          (target) =>
            target.type === "page" &&
            String(target.url || "").includes("zhipin.com"),
        );
        lastUrl = page?.url || lastUrl;
        if (/zhipin\.com\/web\/chat\//.test(lastUrl)) {
          // 登录页重定向完成后再留半秒给 SPA 挂载 Frame，避免下一条命令命中 detached Frame。
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
          return { sessionReady: true, url: lastUrl };
        }
      }
    } catch {
      // Chrome 正在切换 target 时短暂查询失败，下一轮继续读取。
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  return { sessionReady: false, url: lastUrl };
}

export function buildChromeLaunchArgs(config, loginUrl) {
  const args = [
    `--remote-debugging-port=${config.remoteDebuggingPort}`,
    `--user-data-dir=${config.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
  if (config.profileDirectory) {
    args.push(`--profile-directory=${config.profileDirectory}`);
  }
  args.push(loginUrl);
  return args;
}

async function openOrActivateBossLoginPage(config) {
  const loginUrl = "https://www.zhipin.com/web/user/?ka=header-login";
  const listEndpoint =
    `http://127.0.0.1:${config.remoteDebuggingPort}/json/list`;
  const response = await fetch(listEndpoint, {
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) {
    throw new Error(`读取 Chrome 页面列表失败：HTTP ${response.status}`);
  }
  const pages = await response.json();
  let page = pages.find(
    (target) =>
      target.type === "page" &&
      String(target.url || "").includes("zhipin.com"),
  );

  // 已有专用 Chrome 时不再启动第二个实例；直接通过调试端口新建或激活 BOSS 页面。
  // 这样保留同一个 Profile，也避开 boss-cli 登录导航在重定向阶段的误报。
  if (!page) {
    const createResponse = await fetch(
      `http://127.0.0.1:${config.remoteDebuggingPort}/json/new?${encodeURIComponent(loginUrl)}`,
      {
        method: "PUT",
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!createResponse.ok) {
      throw new Error(`创建 BOSS 登录页失败：HTTP ${createResponse.status}`);
    }
    page = await createResponse.json();
  }
  if (page?.id) {
    await fetch(
      `http://127.0.0.1:${config.remoteDebuggingPort}/json/activate/${page.id}`,
      { signal: AbortSignal.timeout(3_000) },
    ).catch(() => undefined);
  }
}

async function ensureRealLoginBrowser() {
  const config = loadRealAdapter();
  let browser = await probeRealBrowser();
  if (!browser.running) {
    const chromePath =
      process.env.CHROME_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (!existsSync(chromePath)) {
      throw new Error(`Chrome 可执行文件不存在：${chromePath}`);
    }
    if (!config.userDataDir) {
      throw new Error("real-adapter.json 缺少 userDataDir。");
    }
    mkdirSync(config.userDataDir, { recursive: true });
    const loginUrl = "https://www.zhipin.com/web/user/?ka=header-login";
    const child = spawn(
      chromePath,
      buildChromeLaunchArgs(config, loginUrl),
      {
        detached: true,
        stdio: "ignore",
      },
    );
    // WorkBuddy 命令退出后专用 Chrome 必须继续存活，供用户手动登录并复用 Profile。
    child.unref();

    const startedAt = Date.now();
    while (Date.now() - startedAt < 30_000) {
      browser = await probeRealBrowser();
      if (browser.running) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    }
  }
  if (!browser.running) {
    throw new Error("专用 Chrome 在 30 秒内未开放 CDP 调试端口。");
  }
  await openOrActivateBossLoginPage(config);
  return browser;
}

async function realLogin() {
  const startedAt = new Date().toISOString();
  let browser;
  try {
    browser = await ensureRealLoginBrowser();
  } catch (error) {
    return saveRealState({
      status: "error",
      verifiedReal: false,
      verifiedLogin: false,
      sessionUrl: null,
      action: "login",
      command: [process.execPath, SCRIPT_PATH, "real-login"],
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: `${error instanceof Error ? error.message : String(error)}\n`,
      message: "真实登录页启动失败，请查看 stderr 与 exitCode。",
    });
  }
  const session = await waitForBossSessionUrl(3_000);
  return saveRealState({
    status: session.sessionReady ? "session-ready" : "awaiting-human-login",
    verifiedReal: false,
    verifiedLogin: session.sessionReady,
    sessionUrl: session.url || null,
    action: "login",
    browser: {
      running: true,
      port: browser.port,
      product: browser.product || "",
    },
    command: [process.execPath, SCRIPT_PATH, "real-login"],
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode: 0,
    signal: null,
    stdout: "已通过轻量 CDP 启动或复用专用 Chrome，并打开 BOSS 登录页。\n",
    stderr: "",
    message: session.sessionReady
      ? "WorkBuddy 专用 BOSS Chrome 已复用持久登录态，可直接运行 real-list。"
      : "WorkBuddy 专用 BOSS Chrome 已打开；需由用户完成一次登录后再运行 real-list。",
  });
}

function realRecommend(jobKeyword) {
  const args = ["recommend"];
  if (jobKeyword) args.push(jobKeyword);
  const execution = runRealCli(args);
  const candidates =
    execution.exitCode === 0 ? parseRecommendOutput(execution.stdout) : [];
  const verifiedReal = execution.exitCode === 0 && candidates.length > 0;
  const result = saveRealState({
    status: verifiedReal ? "verified-real-list" : "error",
    verifiedReal,
    action: "recommend",
    jobKeyword: jobKeyword || null,
    candidateCount: candidates.length,
    candidates,
    ...execution,
    message: verifiedReal
      ? `已从真实 BOSS 推荐页读取 ${candidates.length} 名候选人。`
      : "未获得可验收的真实候选人列表；不会使用演示数据补位。",
  });
  saveJson(REAL_REPORT_PATH, result);
  return result;
}

function realPreview(candidateName) {
  if (!candidateName) {
    return saveRealState({
      status: "error",
      verifiedReal: false,
      action: "preview",
      exitCode: 2,
      message: "real-preview 必须提供刚从真实推荐列表读到的候选人姓名。",
    });
  }
  const execution = runRealCli(["preview", candidateName]);
  const screenshotMatch = execution.stdout.match(/简历预览截图：(.+\.png)\s*$/m);
  const screenshotPath = screenshotMatch?.[1]?.trim() || null;
  const verifiedReal =
    execution.exitCode === 0 && Boolean(screenshotPath) && existsSync(screenshotPath);
  return saveRealState({
    status: verifiedReal ? "verified-real-preview" : "error",
    verifiedReal,
    action: "preview",
    candidateName,
    screenshotPath,
    screenshotExists: Boolean(screenshotPath) && existsSync(screenshotPath),
    ...execution,
    message: verifiedReal
      ? "已在真实推荐页打开候选人简历、保存截图并由 boss-cli 关闭预览弹层。"
      : "真实简历预览未通过文件与退出码双重验收。",
  });
}

async function realList(unreadOnly = false) {
  const args = unreadOnly ? ["list", "--unread"] : ["list"];
  const firstExecution = runRealCli(args);
  let execution = firstExecution;
  let retryReason = null;
  if (
    firstExecution.exitCode !== 0 &&
    /Attempted to use detached Frame/.test(firstExecution.stderr)
  ) {
    // 登录重定向会替换 SPA 主 Frame。第一次读取只做导航和 DOM 观察，可在 Frame
    // 切换完成后安全重试一次；其它错误不重试，避免掩盖真实页面或账号问题。
    retryReason = "boss-spa-frame-replaced";
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_500));
    execution = runRealCli(args);
  }
  const parsedCandidates =
    execution.exitCode === 0 ? parseCandidateListOutput(execution.stdout) : [];
  const job = loadJson(DEFAULT_JOB_PATH);
  const candidates = parsedCandidates
    .map((candidate) => ({
      ...candidate,
      ...scoreWorkflowPriority(candidate, job),
    }))
    .sort((a, b) => b.workflowPriority - a.workflowPriority || a.index - b.index);
  const verifiedReal = execution.exitCode === 0 && candidates.length > 0;
  const emptyRecentContacts =
    execution.exitCode === 0 &&
    candidates.length === 0 &&
    /沟通列表共\s*0\s*人/.test(execution.stdout);
  const result = saveRealState({
    status: verifiedReal
      ? "verified-real-list"
      : emptyRecentContacts
        ? "verified-real-empty"
        : "error",
    verifiedReal,
    verifiedPageRead: execution.exitCode === 0,
    action: unreadOnly ? "list-unread" : "list",
    candidateCount: candidates.length,
    candidates,
    emptyReason: emptyRecentContacts ? "no-contacts-in-last-30-days" : null,
    scoreMeaning: "处理优先级，不是录用评价",
    attempts: retryReason ? 2 : 1,
    retryReason,
    firstExecution: retryReason ? firstExecution : undefined,
    ...execution,
    message: verifiedReal
      ? `已从真实 BOSS 沟通页读取 ${candidates.length} 名候选人。`
      : emptyRecentContacts
        ? "真实 BOSS 沟通页读取成功；账号近30天没有联系人，因此本轮没有可打开的候选人详情。"
      : "未获得可验收的真实沟通候选人；不会使用演示数据补位。",
  });
  saveJson(REAL_REPORT_PATH, result);
  return result;
}

function realChatResume(candidateName) {
  if (!candidateName) {
    return saveRealState({
      status: "error",
      verifiedReal: false,
      action: "chat-resume",
      exitCode: 2,
      message: "real-chat-resume 必须提供刚从真实沟通列表读到的候选人姓名。",
    });
  }

  // 严格姓名匹配优先于后续简历动作，避免在列表变化后打开错误的人。
  const chatExecution = runRealCli(["chat", candidateName, "--strict"]);
  if (chatExecution.exitCode !== 0) {
    return saveRealState({
      status: "error",
      verifiedReal: false,
      action: "chat-resume",
      candidateName,
      stage: "open-chat",
      ...chatExecution,
      message: "未能严格匹配并打开真实候选人会话。",
    });
  }

  const resumeExecution = runRealCli(["action", "resume"]);
  const screenshotMatch = resumeExecution.stdout.match(
    /在线简历操作成功，截图文件：(.+\.png)\s*$/m,
  );
  const screenshotPath = screenshotMatch?.[1]?.trim() || null;
  const verifiedReal =
    resumeExecution.exitCode === 0 &&
    Boolean(screenshotPath) &&
    existsSync(screenshotPath);
  return saveRealState({
    status: verifiedReal ? "verified-real-chat-resume" : "error",
    verifiedReal,
    action: "chat-resume",
    candidateName,
    stage: verifiedReal ? "resume-captured-and-closed" : "resume",
    chatExecution,
    resumeExecution,
    exitCode: resumeExecution.exitCode,
    screenshotPath,
    screenshotExists: Boolean(screenshotPath) && existsSync(screenshotPath),
    message: verifiedReal
      ? "已打开真实候选人会话和在线简历，保存截图并关闭简历弹层。"
      : "真实在线简历开合未通过截图文件与退出码双重验收。",
  });
}

function realStatus() {
  if (!existsSync(REAL_STATE_PATH)) {
    return {
      status: "not-started",
      verifiedReal: false,
      source: "real-boss-page",
      message: "尚未执行真实模式。",
    };
  }
  return loadJson(REAL_STATE_PATH);
}

/**
 * 规则优先级：
 * 城市、年限和硬关键词属于用户明确条件，优先于模型式综合印象。
 * 评分用于演示自动决策，真实产品会把每项依据保存下来供用户复盘。
 */
export function scoreCandidate(candidate, job) {
  let score = 0;
  const reasons = [];
  const gaps = [];

  if (candidate.city === job.city) {
    score += 20;
    reasons.push(`城市符合：${candidate.city}`);
  } else {
    gaps.push(`城市为${candidate.city}，目标是${job.city}`);
  }

  if (candidate.years >= job.minYears) {
    score += 25;
    reasons.push(`经验符合：${candidate.years}年`);
  } else {
    gaps.push(`经验${candidate.years}年，少于要求${job.minYears}年`);
  }

  const matchedKeywords = job.requiredKeywords.filter((keyword) =>
    candidate.skills.includes(keyword) || candidate.summary.includes(keyword),
  );
  const keywordScore = Math.round(
    40 * (matchedKeywords.length / job.requiredKeywords.length),
  );
  score += keywordScore;
  reasons.push(`关键词命中：${matchedKeywords.join("、") || "无"}`);

  if (candidate.education === job.preferredEducation || candidate.education === "硕士") {
    score += 15;
    reasons.push(`学历符合：${candidate.education}`);
  } else {
    gaps.push(`学历为${candidate.education}，偏好${job.preferredEducation}`);
  }

  return {
    score: Math.min(score, 100),
    reasons,
    gaps,
    matchedKeywords,
  };
}

export function makeGreeting(candidate, job, result) {
  const strengths = result.matchedKeywords.length
    ? result.matchedKeywords.join("和")
    : "内容运营";
  return `你好，看到你有${candidate.years}年相关经验，也做过${strengths}，和我们正在招聘的${job.jobName}比较匹配，想和你进一步聊聊。`;
}

function renderMarkdown(report) {
  const rows = report.results
    .map(
      (item) =>
        `| ${item.id} | ${item.name} | ${item.score} | ${item.decision === "greet" ? "已沟通" : "已跳过"} | ${item.greeting || "-"} |`,
    )
    .join("\n");
  return `# BOSS 招聘自动化测试报告

- 任务状态：${report.status}
- 岗位：${report.jobName}
- 处理数量：${report.processed}
- 自动沟通：${report.greeted}
- 自动跳过：${report.skipped}
- 错误：${report.errors}
- 开始时间：${report.startedAt}
- 结束时间：${report.finishedAt}

> 当前为本地测试候选人自动化验收结果，不代表真实 BOSS 消息发送。

| 编号 | 候选人 | 分数 | 自动决策 | 招呼语 |
|---|---|---:|---|---|
${rows}
`;
}

async function runWorker() {
  ensureRuntimeDir();
  const job = loadJson(DEFAULT_JOB_PATH);
  const candidates = loadJson(DEFAULT_CANDIDATES_PATH).slice(0, job.maxCandidates);
  const startedAt = new Date().toISOString();
  const results = [];

  let state = {
    status: "running",
    pid: process.pid,
    jobName: job.jobName,
    threshold: job.greetThreshold,
    total: candidates.length,
    processed: 0,
    greeted: 0,
    skipped: 0,
    errors: 0,
    currentCandidate: null,
    startedAt,
    updatedAt: startedAt,
    reportPath: REPORT_MD_PATH,
  };
  saveJson(STATE_PATH, state);

  for (const candidate of candidates) {
    // 停止请求优先于继续循环，保证用户在 WorkBuddy 发出“停止”后能尽快收回控制权。
    if (existsSync(STOP_PATH)) {
      state.status = "stopped";
      break;
    }

    state.currentCandidate = candidate.name;
    state.updatedAt = new Date().toISOString();
    saveJson(STATE_PATH, state);

    const scoring = scoreCandidate(candidate, job);
    const decision = scoring.score >= job.greetThreshold ? "greet" : "skip";
    const greeting =
      decision === "greet" ? makeGreeting(candidate, job, scoring) : null;

    results.push({
      id: candidate.id,
      name: candidate.name,
      score: scoring.score,
      decision,
      reasons: scoring.reasons,
      gaps: scoring.gaps,
      greeting,
    });

    state.processed += 1;
    state.greeted += decision === "greet" ? 1 : 0;
    state.skipped += decision === "skip" ? 1 : 0;
    state.currentCandidate = null;
    state.updatedAt = new Date().toISOString();
    saveJson(STATE_PATH, state);

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));
  }

  if (state.status === "running") state.status = "completed";
  state.finishedAt = new Date().toISOString();
  state.updatedAt = state.finishedAt;
  saveJson(STATE_PATH, state);

  const report = {
    ...state,
    results,
  };
  saveJson(REPORT_JSON_PATH, report);
  writeFileSync(REPORT_MD_PATH, renderMarkdown(report), "utf8");
  if (existsSync(STOP_PATH)) rmSync(STOP_PATH, { force: true });
}

function startTask() {
  ensureRuntimeDir();
  const current = readState();
  if (current.status === "running" && processExists(current.pid)) {
    return { ...current, message: "已有任务正在运行，本次未重复启动。" };
  }

  rmSync(STOP_PATH, { force: true });
  const logFd = openSync(LOG_PATH, "a");
  const child = spawn(process.execPath, [SCRIPT_PATH, "_worker"], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  closeSync(logFd);

  const state = {
    status: "running",
    pid: child.pid,
    processed: 0,
    greeted: 0,
    skipped: 0,
    errors: 0,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    reportPath: REPORT_MD_PATH,
    message: "自动化测试任务已启动。",
  };
  saveJson(STATE_PATH, state);
  return state;
}

function stopTask() {
  ensureRuntimeDir();
  writeFileSync(STOP_PATH, `${new Date().toISOString()}\n`, "utf8");
  const state = readState();
  if (state.status === "running") {
    state.status = "stopping";
    state.updatedAt = new Date().toISOString();
    saveJson(STATE_PATH, state);
  }
  return { ...state, message: "停止请求已写入，执行器将在当前候选人结束后停止。" };
}

function resetTask() {
  rmSync(RUNTIME_DIR, { recursive: true, force: true });
  ensureRuntimeDir();
  return readState();
}

async function main() {
  const command = process.argv[2] || "status";
  let output;
  if (command === "_worker") {
    await runWorker();
    return;
  }
  if (command === "start") output = startTask();
  else if (command === "status") output = readState();
  else if (command === "stop") output = stopTask();
  else if (command === "report") {
    output = existsSync(REPORT_JSON_PATH)
      ? loadJson(REPORT_JSON_PATH)
      : { ...readState(), message: "报告尚未生成。" };
  } else if (command === "reset") output = resetTask();
  else if (command === "real-login") output = await realLogin();
  else if (command === "real-recommend") {
    output = realRecommend(process.argv.slice(3).join(" ").trim());
  } else if (command === "real-preview") {
    output = realPreview(process.argv.slice(3).join(" ").trim());
  } else if (command === "real-list") {
    output = await realList(process.argv.includes("--unread"));
  } else if (command === "real-chat-resume") {
    output = realChatResume(process.argv.slice(3).join(" ").trim());
  } else if (command === "real-browser-status") {
    output = await realBrowserStatus();
  } else if (command === "real-stop") {
    output = await realStop();
  } else if (command === "real-status") output = realStatus();
  else {
    output = {
      status: "error",
      message: `未知命令：${command}`,
      allowed: [
        "start",
        "status",
        "stop",
        "report",
        "reset",
        "real-login",
        "real-recommend [岗位关键字]",
        "real-preview <候选人姓名>",
        "real-list [--unread]",
        "real-chat-resume <候选人姓名>",
        "real-browser-status",
        "real-stop",
        "real-status",
      ],
    };
    process.exitCode = 2;
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

// macOS 的 /tmp 实际指向 /private/tmp；ZIP 解压到这类符号路径时必须比较真实路径，
// 否则脚本会以 exit 0 静默结束而不执行 main。
const invokedAsMain = (() => {
  try {
    return realpathSync(resolve(process.argv[1] || "")) === realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
})();

if (invokedAsMain) {
  await main();
}
