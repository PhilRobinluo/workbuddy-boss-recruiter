import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { BROWSER_USER_DATA_DIR, ensureAppDataLayout } from '../config.js';
/** 与 @puppeteer/browsers 一致，解析 Chrome 启动日志中的 CDP WebSocket URL（可能在 stdout 或 stderr）。 */
const CDP_WEBSOCKET_ENDPOINT_REGEX = /^DevTools listening on (ws:\/\/.*)$/;
const LAUNCH_READY_MS = 30_000;
/**
 * 固定的远程调试端口：boss-cli 使用独立的 user-data-dir，因此可以稳定占用一个端口，
 * 让多个命令直接通过 `http://127.0.0.1:<port>/json/version` 复用同一只浏览器。
 * 可用 `BOSS_BROWSER_REMOTE_DEBUGGING_PORT` 覆盖。
 */
export const REMOTE_DEBUGGING_PORT = (() => {
    const raw = process.env.BOSS_BROWSER_REMOTE_DEBUGGING_PORT?.trim();
    if (raw) {
        const n = Number.parseInt(raw, 10);
        if (Number.isFinite(n) && n > 0 && n <= 65535)
            return n;
    }
    return 53470;
})();
let spawnedChromeChild = null;
/** 最近一次 `connectBrowser` 是否以无头方式启动（`browser.process()` 在 connect 模式下不可用，供 login 等逻辑判断）。 */
let lastChromeLaunchHeadless = false;
export function clearSpawnedChromeProcessRef() {
    spawnedChromeChild = null;
}
/** 最近一次启动是否为无头（仅本进程内、与当前会话一致时有效）。 */
export function wasLastChromeLaunchHeadless() {
    return lastChromeLaunchHeadless;
}
/**
 * 以独立进程组启动 Chrome。WorkBuddy 会回收单次工具调用的普通子进程，
 * `detached + stdio:ignore + unref` 让浏览器在命令返回后继续保留登录会话。
 */
async function launchDetachedChrome(options) {
    const args = [
        `--remote-debugging-port=${options.port}`,
        `--user-data-dir=${options.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        ...(options.extraArgs ?? []),
    ];
    if (options.headless)
        args.push('--headless=new');
    if (options.url)
        args.push(options.url);
    return spawn(options.chromePath, args, {
        stdio: 'ignore',
        detached: true,
    });
}
async function waitForChromeDebugPort(port, timeoutMs) {
    const startedAt = Date.now();
    let lastError = 'not ready';
    while (Date.now() - startedAt < timeoutMs) {
        try {
            const endpoint = await probeRemoteDebuggingWsEndpoint(port, 800);
            if (endpoint)
                return endpoint;
            lastError = 'webSocketDebuggerUrl missing';
        }
        catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Chrome CDP 端口 ${port} 在 ${timeoutMs}ms 内未就绪：${lastError}`);
}
async function gracefulKillChrome(chrome, _port, timeoutMs = 4_000) {
    if (chrome.exitCode !== null || chrome.signalCode !== null)
        return;
    try {
        chrome.kill('SIGTERM');
    }
    catch {
        return;
    }
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        if (chrome.exitCode !== null || chrome.signalCode !== null)
            return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    try {
        chrome.kill('SIGKILL');
    }
    catch {
        /* 进程已经退出 */
    }
}
/**
 * 探测固定调试端口上是否已有在跑的 Chrome：直接命中 `/json/version` 拿当前
 * `webSocketDebuggerUrl`，避免依赖 `DevToolsActivePort` 这种二级状态文件
 * （可能被陈旧/清理/路径 UUID 漂移影响）。命中即可复用，未命中表示需要 spawn。
 */
async function probeRemoteDebuggingWsEndpoint(port, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
            signal: ctrl.signal,
        });
        if (!res.ok)
            return undefined;
        const data = (await res.json());
        const ws = data.webSocketDebuggerUrl;
        return typeof ws === 'string' && ws.length > 0 ? ws : undefined;
    }
    catch {
        return undefined;
    }
    finally {
        clearTimeout(timer);
    }
}
function waitForDevToolsWebSocketUrl(proc, userDataDir, timeoutMs) {
    const streams = [proc.stdout, proc.stderr].filter((s) => s != null);
    if (streams.length === 0) {
        return Promise.reject(new Error('浏览器子进程无 stdout/stderr，无法获取 CDP 地址'));
    }
    return new Promise((resolve, reject) => {
        const rls = [];
        let settled = false;
        let timer;
        const cleanup = () => {
            for (const rl of rls) {
                try {
                    rl.close();
                }
                catch {
                    /* ignore */
                }
            }
            rls.length = 0;
        };
        const finish = (fn) => {
            if (settled)
                return;
            settled = true;
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            proc.off('exit', onExit);
            proc.off('error', onProcError);
            cleanup();
            fn();
        };
        timer = setTimeout(() => {
            finish(() => {
                reject(new Error(`等待 Chrome 输出 DevTools 地址超时（${timeoutMs}ms）`));
            });
        }, timeoutMs);
        const onExit = (code) => {
            finish(() => {
                reject(new Error(code === 0
                    ? `浏览器进程立即以代码 0 退出：user-data-dir「${userDataDir}」可能正被另一只「无远程调试端口」的 Chrome 持有（Chrome 单例锁会让我们 spawn 的新进程把命令行交还给它后立刻退出）。请关闭占用该目录的 Chrome 窗口后重试。`
                    : `浏览器进程在就绪前退出（代码 ${code ?? 'unknown'}）`));
            });
        };
        const onProcError = (err) => {
            finish(() => {
                reject(err);
            });
        };
        const onLine = (line) => {
            const m = line.trim().match(CDP_WEBSOCKET_ENDPOINT_REGEX);
            if (m?.[1]) {
                finish(() => {
                    resolve(m[1]);
                });
            }
        };
        proc.once('exit', onExit);
        proc.once('error', onProcError);
        for (const s of streams) {
            const rl = readline.createInterface(s);
            rls.push(rl);
            rl.on('line', onLine);
        }
    });
}
/** 在未配置路径时，尝试常见安装位置（Chrome / Edge / Chromium）。 */
function findLocalChromiumExecutable() {
    const candidates = [];
    if (process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA;
        const pf = process.env.PROGRAMFILES;
        const pf86 = process.env['PROGRAMFILES(X86)'];
        if (local) {
            candidates.push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
        }
        if (pf) {
            candidates.push(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
            candidates.push(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
        }
        if (pf86) {
            candidates.push(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
            candidates.push(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
        }
    }
    else if (process.platform === 'darwin') {
        candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
    }
    else {
        candidates.push('/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge');
    }
    for (const p of candidates) {
        if (existsSync(p))
            return p;
    }
    return undefined;
}
/** 减轻「正受到自动测试软件的控制」提示与常见自动化特征（非万能，站点仍可能用其它方式检测）。手动开 Chrome 并接 CDP 时可复用。 */
export const LAUNCH_ARGS_LESS_AUTOMATION = [
    '--disable-infobars',
];
/** 仅用于本地调试：尽量放宽同源/CORS 限制，便于跨域 iframe/canvas 处理。 */
export const LAUNCH_ARGS_ALLOW_ALL_CORS = [
    '--disable-web-security',
    '--allow-running-insecure-content',
];
/**
 * 启动本机浏览器（puppeteer-core 底层为 Chrome DevTools Protocol）。
 *
 * 环境变量（可选）：
 * - `CHROME_PATH` / `PUPPETEER_EXECUTABLE_PATH` — 启动本机浏览器可执行文件路径（高于自动探测）
 * - `BOSS_BROWSER_USER_DATA_DIR` — 启动浏览器时复用的用户数据目录；未设置时默认 `~/.boss-cli/.cache/browser-data`
 * - `BOSS_BROWSER_PROFILE_DIRECTORY` — 启动浏览器时指定 profile（如 `Default`）
 * - `BOSS_BROWSER_REMOTE_DEBUGGING_PORT` — 远程调试端口（默认 53470）；同一 user-data-dir 跨命令复用该端口
 * - `BOSS_BROWSER_ALLOW_ALL_CORS` — 设为 `true` 时附加放宽同源/CORS 的启动参数（仅调试）
 * - `BOSS_BROWSER_DISABLE_GPU` — 设为 `true` 时附加 `--disable-gpu`
 *
 * 若以上均未设置，会按系统尝试常见 Chrome / Edge / Chromium 安装路径。
 * - `BOSS_BROWSER_HEADLESS` — 设为 `true` 时启用无头；默认**有界面**。
 * - `BOSS_BROWSER_VIEWPORT_WIDTH` / `BOSS_BROWSER_VIEWPORT_HEIGHT` — 启动时显式指定视口；未设置时不覆盖浏览器窗口尺寸
 */
/** 启动浏览器时的默认视口（与环境变量一致）；截图恢复时 `viewport()` 为 null 也可用其兜底。 */
export function defaultViewportFromEnv() {
    const w = Number.parseInt(process.env.BOSS_BROWSER_VIEWPORT_WIDTH?.trim() ?? '', 10);
    const h = Number.parseInt(process.env.BOSS_BROWSER_VIEWPORT_HEIGHT?.trim() ?? '', 10);
    return {
        width: Number.isFinite(w) && w > 0 ? w : 1280,
        height: Number.isFinite(h) && h > 0 ? h : 1200,
    };
}
/** 仅在显式配置了视口环境变量时返回启动视口；否则返回 null，不覆盖浏览器实际窗口尺寸。 */
function launchViewportFromEnv() {
    const rawW = process.env.BOSS_BROWSER_VIEWPORT_WIDTH?.trim() ?? '';
    const rawH = process.env.BOSS_BROWSER_VIEWPORT_HEIGHT?.trim() ?? '';
    if (!rawW && !rawH) {
        return null;
    }
    return defaultViewportFromEnv();
}
export async function connectBrowser(options = {}) {
    const executablePath = options.executablePath?.trim() ||
        process.env.CHROME_PATH?.trim() ||
        process.env.PUPPETEER_EXECUTABLE_PATH?.trim() ||
        findLocalChromiumExecutable();
    const envUserData = process.env.BOSS_BROWSER_USER_DATA_DIR?.trim();
    if (!envUserData) {
        ensureAppDataLayout();
    }
    const userDataDir = options.userDataDir?.trim() || envUserData || BROWSER_USER_DATA_DIR;
    const profileDirectory = options.profileDirectory?.trim() || process.env.BOSS_BROWSER_PROFILE_DIRECTORY?.trim();
    if (!executablePath) {
        throw new Error('未找到本机 Chrome/Edge：请设置 CHROME_PATH / PUPPETEER_EXECUTABLE_PATH（可执行文件路径）。');
    }
    const headless = options.headless ?? process.env.BOSS_BROWSER_HEADLESS === 'true';
    const allowAllCors = options.allowAllCors ?? process.env.BOSS_BROWSER_ALLOW_ALL_CORS === 'true';
    const disableGpu = process.env.BOSS_BROWSER_DISABLE_GPU === 'true';
    clearSpawnedChromeProcessRef();
    lastChromeLaunchHeadless = !!headless;
    /**
     * 优先直连固定调试端口上的已有实例：boss-cli 使用独立 user-data-dir，
     * 端口稳定可期，命中即跨命令复用同一只浏览器（同一登录态、同一标签）。
     */
    const existingWsUrl = await probeRemoteDebuggingWsEndpoint(REMOTE_DEBUGGING_PORT, 800);
    if (existingWsUrl) {
        return await puppeteer.connect({
            browserWSEndpoint: existingWsUrl,
            defaultViewport: launchViewportFromEnv(),
        });
    }
    // 默认保留 WebAssembly；只有显式配置时才改变浏览器能力。
    const disableWasm = process.env.BOSS_BROWSER_DISABLE_WASM === 'true' || process.env.BOSS_BROWSER_DISABLE_WASM === '1';
    const userArgs = [
        ...LAUNCH_ARGS_LESS_AUTOMATION,
        ...(disableGpu ? ['--disable-gpu'] : []),
        ...(disableWasm ? ['--js-flags=--noexpose_wasm'] : []),
        ...(allowAllCors ? LAUNCH_ARGS_ALLOW_ALL_CORS : []),
        ...(profileDirectory ? [`--profile-directory=${profileDirectory}`] : []),
    ];
    /**
     * 采用宝玉公共 CDP 会话层启动独立持久 Profile：
     * - `waitForChromeDebugPort` 通过真实 `/json/version` 就绪信号消除“主 Frame 过早读取”竞态；
     * - Chrome 使用独立 user-data-dir，不接管用户日常 Profile；
     * - CLI 退出时仅断开 CDP，浏览器与登录态继续保留给下一条 WorkBuddy 命令复用。
     */
    const proc = await launchDetachedChrome({
        chromePath: executablePath,
        profileDir: userDataDir,
        port: REMOTE_DEBUGGING_PORT,
        url: 'https://www.zhipin.com/',
        headless,
        extraArgs: userArgs,
    });
    spawnedChromeChild = proc;
    let wsUrl;
    try {
        wsUrl = await waitForChromeDebugPort(REMOTE_DEBUGGING_PORT, LAUNCH_READY_MS);
    }
    catch (e) {
        await gracefulKillChrome(proc, REMOTE_DEBUGGING_PORT);
        clearSpawnedChromeProcessRef();
        throw e;
    }
    // 子进程仍由 Chrome 自己维持；unref 避免命令行因为窗口常驻而无法退出。
    proc.unref();
    try {
        return await puppeteer.connect({
            browserWSEndpoint: wsUrl,
            defaultViewport: launchViewportFromEnv(),
        });
    }
    catch (e) {
        await gracefulKillChrome(proc, REMOTE_DEBUGGING_PORT);
        clearSpawnedChromeProcessRef();
        throw e;
    }
}
/** 对某一页创建原生 CDP Session（需要低层域如 `Network.*`、`Fetch.*` 时使用）。 */
export async function createPageCDPSession(page) {
    return page.createCDPSession();
}
//# sourceMappingURL=cdp_browser.js.map
