import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import {
  findHeadlessChromium as resolveHeadlessChromium,
  stopBrowserProcess,
  trackBrowserProcess,
} from "../scripts/headless-browser.mjs";

export const CHROME_STARTUP_TIMEOUT_MS = 45_000;
export const CDP_CALL_TIMEOUT_MS = 30_000;
export const CHROME_EXIT_GRACE_MS = 2_000;

export function findHeadlessChromium(): string {
  return resolveHeadlessChromium();
}

export function spawnHeadlessChrome(
  chromeBin: string,
  args: string[],
  options: SpawnOptions = { stdio: ["ignore", "pipe", "pipe"] },
): ChildProcess {
  return trackBrowserProcess(spawn(chromeBin, args, options));
}

export function buildHeadlessChromeArgs(userDataDir: string, extraArgs: string[] = []): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-extensions",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-hang-monitor",
    "--disable-ipc-flooding-protection",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints",
    "--metrics-recording-only",
    "--no-service-autorun",
    "--password-store=basic",
    "--use-mock-keychain",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    ...extraArgs,
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];
}

export function waitForBrowserWsUrl(
  chrome: ChildProcess,
  userDataDir: string,
  timeoutMs = CHROME_STARTUP_TIMEOUT_MS,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let stderr = "";
    let settled = false;
    const portFile = path.join(userDataDir, "DevToolsActivePort");

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(portPoll);
      chrome.stderr?.off("data", onStderr);
      chrome.off("exit", onExit);
      chrome.off("error", onError);
    };
    const finishResolve = (wsUrl: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(wsUrl);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onStderr = (chunk: Buffer | string) => {
      stderr += String(chunk);
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) finishResolve(match[1]);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finishReject(new Error(`Chrome exited early (${code ?? signal}):\n${stderr}`));
    };
    const onError = (err: Error) => {
      finishReject(err);
    };

    const timer = setTimeout(
      () => finishReject(new Error(`Chrome startup timed out after ${timeoutMs}ms:\n${stderr}`)),
      timeoutMs,
    );
    const portPoll = setInterval(() => {
      if (!existsSync(portFile)) return;
      try {
        const [portLine, pathLine] = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
        if (portLine && pathLine) {
          finishResolve(`ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`);
        }
      } catch {
        // file may still be flushing
      }
    }, 50);

    chrome.stderr?.on("data", onStderr);
    chrome.once("exit", onExit);
    chrome.once("error", onError);
  });
}

export async function stopHeadlessChrome(opts: {
  cdp?: { close(): void } | null;
  chrome?: ChildProcess | null;
  server?: Server | null;
  userDataDir?: string;
}): Promise<void> {
  opts.cdp?.close();
  await stopBrowserProcess(opts.chrome ?? null, {
    profileDir: opts.userDataDir ?? "",
    graceMs: CHROME_EXIT_GRACE_MS,
  });
  if (opts.server) {
    const srv = opts.server;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}
