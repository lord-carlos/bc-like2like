import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";

const EDGE_CANDIDATES = [
  process.env.BROWSER_BIN,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
].filter(Boolean) as string[];

function findBrowserExecutable(): string {
  for (const candidate of EDGE_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not find headless browser (Edge or Chrome). Set BROWSER_BIN env var. Checked: ${EDGE_CANDIDATES.join(", ")}`
  );
}

interface CliOptions {
  outDir: string;
  viewports: ("desktop" | "mobile")[];
  scenarios: string[];
  port: number;
  url?: string;
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const defaultTemp =
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Temp", "opencode", "screenshots")
      : resolve(process.cwd(), "screenshots");

  let outDir = defaultTemp;
  let viewports: ("desktop" | "mobile")[] = ["desktop", "mobile"];
  let scenarios: string[] = ["default", "filters", "crate", "results"];
  let port = 3456;
  let url: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--out" && args[i + 1]) {
      outDir = resolve(args[++i]);
    } else if (arg === "--viewport" && args[i + 1]) {
      const val = args[++i];
      if (val === "desktop" || val === "mobile") {
        viewports = [val];
      } else if (val === "all") {
        viewports = ["desktop", "mobile"];
      }
    } else if (arg === "--scenario" && args[i + 1]) {
      const val = args[++i];
      scenarios = val === "all" ? ["default", "filters", "crate", "results"] : val.split(",");
    } else if (arg === "--port" && args[i + 1]) {
      port = Number(args[++i]) || 3456;
    } else if (arg === "--url" && args[i + 1]) {
      url = args[++i];
    }
  }

  return { outDir, viewports, scenarios, port, url };
}

class CDPClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: any) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (event) => {
      try {
        const data = JSON.parse(String(event.data));
        if (typeof data.id === "number" && this.pending.has(data.id)) {
          const handler = this.pending.get(data.id)!;
          this.pending.delete(data.id);
          if (data.error) {
            handler.reject(new Error(data.error.message || JSON.stringify(data.error)));
          } else {
            handler.resolve(data.result);
          }
        }
      } catch {
        // ignore parse errors
      }
    });
  }

  static async connect(wsUrl: string): Promise<CDPClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error(`Timeout connecting to CDP: ${wsUrl}`)), 10000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CDPClient(ws));
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForHttpReady(url: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function getPageWebSocketUrl(debugPort: number, timeoutMs = 10000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const targets = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for CDP page target on port ${debugPort}`);
}

async function evaluateJs<T = any>(cdp: CDPClient, expression: string): Promise<T> {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res?.exceptionDetails) {
    throw new Error(
      `JS Evaluation failed: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`
    );
  }
  return res?.result?.value as T;
}

async function waitForSelector(cdp: CDPClient, selector: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await evaluateJs<boolean>(
      cdp,
      `Boolean(document.querySelector(${JSON.stringify(selector)}))`
    );
    if (found) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timeout waiting for selector: ${selector}`);
}

async function main() {
  const opts = parseArgs();
  mkdirSync(opts.outDir, { recursive: true });

  const browserBin = findBrowserExecutable();
  let serverProc: ReturnType<typeof Bun.spawn> | null = null;
  const targetUrl = opts.url || `http://127.0.0.1:${opts.port}/?mock=1`;

  // Start mock server automatically unless a custom external --url was provided
  if (!opts.url) {
    serverProc = Bun.spawn(["bun", "run", "src/server.ts", "--mock", "--port", String(opts.port)], {
      cwd: process.cwd(),
      stdout: "ignore",
      stderr: "ignore",
    });
    await waitForHttpReady(`http://127.0.0.1:${opts.port}/api/config`);
  }

  const debugPort = 9222 + Math.floor(Math.random() * 1000);
  const userDataDir = join(
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Temp", "opencode")
      : "/tmp",
    `cdp-profile-${Date.now()}-${Math.floor(Math.random() * 10000)}`
  );
  mkdirSync(userDataDir, { recursive: true });

  const browserProc = Bun.spawn(
    [
      browserBin,
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--hide-scrollbars",
      "--mute-audio",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      stdout: "ignore",
      stderr: "ignore",
    }
  );

  const savedFiles: string[] = [];

  try {
    const wsUrl = await getPageWebSocketUrl(debugPort);
    const cdp = await CDPClient.connect(wsUrl);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });

    for (const vp of opts.viewports) {
      const isMobile = vp === "mobile";
      const width = isMobile ? 390 : 1440;
      const height = isMobile ? 844 : 900;

      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // Navigate fresh for this viewport
      await cdp.send("Page.navigate", { url: targetUrl });

      // Wait for mock rows to render and progressive details to finish loading
      await waitForSelector(cdp, "#results-tbody .release-row");
      await evaluateJs(
        cdp,
        `new Promise((resolve) => {
          const check = () => {
            const rows = document.querySelectorAll("#results-tbody .release-row");
            const badge = document.getElementById("tag-progress-badge");
            const tagsLoaded = badge && badge.classList.contains("hidden");
            if (rows.length > 0 && tagsLoaded) {
              resolve(true);
            } else {
              setTimeout(check, 80);
            }
          };
          check();
        })`
      );

      // Seed 2 marked items & expand discovery options + play row 1 so the UI state is rich and matches real usage
      await evaluateJs(
        cdp,
        `(() => {
          // Ensure dark theme
          document.documentElement.setAttribute("data-theme", "dark");
          const themeBtn = document.getElementById("theme-toggle-btn");
          if (themeBtn) themeBtn.textContent = "🌙 Dark";

          // Mark first two rows if not already marked
          const markBtns = document.querySelectorAll("[data-mark-key]");
          if (markBtns[0] && !markBtns[0].classList.contains("marked")) markBtns[0].click();
          const markBtnsAfter = document.querySelectorAll("[data-mark-key]");
          if (markBtnsAfter[1] && !markBtnsAfter[1].classList.contains("marked")) markBtnsAfter[1].click();

          // Open Discovery Options panel
          const optPanel = document.getElementById("discovery-options-panel");
          const optBtn = document.getElementById("toggle-options-btn");
          if (optPanel && optPanel.classList.contains("hidden") && optBtn) {
            optBtn.click();
          }

          // Click play on first row so sticky player is populated and album tracklist expands
          const firstRowPlay = document.querySelector(".release-row .row-play-btn");
          if (firstRowPlay) firstRowPlay.click();
        })()`
      );
      await Bun.sleep(250);

      if (opts.scenarios.includes("default")) {
        await evaluateJs(cdp, `window.scrollTo(0, 0)`);
        await Bun.sleep(100);
        const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
        });
        const filePath = join(opts.outDir, `${vp}-default.png`);
        writeFileSync(filePath, Buffer.from(shot.data, "base64"));
        savedFiles.push(filePath);
      }

      if (opts.scenarios.includes("filters")) {
        // Collapse options so filters + table are clearly visible, open filters drawer, and select a tag
        await evaluateJs(
          cdp,
          `(() => {
            const optPanel = document.getElementById("discovery-options-panel");
            const optBtn = document.getElementById("toggle-options-btn");
            if (optPanel && !optPanel.classList.contains("hidden") && optBtn) {
              optBtn.click();
            }
            const filterBody = document.getElementById("filter-collapsible-body");
            const filterBtn = document.getElementById("toggle-filters-btn");
            if (filterBody && filterBody.classList.contains("hidden") && filterBtn) {
              filterBtn.click();
            }
            const firstTag = document.querySelector("#tag-cloud .tag-pill");
            if (firstTag && !firstTag.classList.contains("selected")) {
              firstTag.click();
            }
            window.scrollTo(0, 0);
          })()`
        );
        await Bun.sleep(200);
        const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
        });
        const filePath = join(opts.outDir, `${vp}-filters.png`);
        writeFileSync(filePath, Buffer.from(shot.data, "base64"));
        savedFiles.push(filePath);

        // Verify the active filter chip removes the tag filter, then restore it
        const chipCleared = await evaluateJs<boolean>(
          cdp,
          `(() => {
            const chip = document.querySelector(".active-filter-chip[data-filter-kind='tag']");
            if (!chip) return false;
            chip.click();
            const badge = document.getElementById("visible-count-badge");
            return Boolean(badge && badge.textContent.startsWith("12 of 12"));
          })()`
        );
        if (!chipCleared) {
          throw new Error("Active filter chip did not clear the tag filter");
        }
        await evaluateJs(
          cdp,
          `(() => {
            const pill = Array.from(document.querySelectorAll("#tag-cloud .tag-pill")).find(
              (el) => el.dataset.tag === "ambient"
            );
            if (pill) pill.click();
          })()`
        );
        await Bun.sleep(100);
      }

      if (opts.scenarios.includes("crate")) {
        await evaluateJs(
          cdp,
          `(() => {
            const crateBtn = document.getElementById("open-crate-btn");
            if (crateBtn) crateBtn.click();
          })()`
        );
        await Bun.sleep(200);
        const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
        });
        const filePath = join(opts.outDir, `${vp}-crate.png`);
        writeFileSync(filePath, Buffer.from(shot.data, "base64"));
        savedFiles.push(filePath);

        // Close modal afterwards
        await evaluateJs(
          cdp,
          `(() => {
            const closeBtn = document.getElementById("close-crate-btn");
            if (closeBtn) closeBtn.click();
          })()`
        );
      }

      if (opts.scenarios.includes("results")) {
        // Reset filters, collapse the drawers, and scroll the first card into view
        await evaluateJs(
          cdp,
          `(() => {
            const resetBtn = document.getElementById("clear-filters-btn");
            if (resetBtn && !resetBtn.classList.contains("hidden")) resetBtn.click();

            const optPanel = document.getElementById("discovery-options-panel");
            const optBtn = document.getElementById("toggle-options-btn");
            if (optPanel && !optPanel.classList.contains("hidden") && optBtn) optBtn.click();

            const filterBody = document.getElementById("filter-collapsible-body");
            const filterBtn = document.getElementById("toggle-filters-btn");
            if (filterBody && !filterBody.classList.contains("hidden") && filterBtn) filterBtn.click();

            const firstRow = document.querySelector("#results-tbody .release-row");
            if (firstRow) {
              firstRow.scrollIntoView({ block: "start" });
              window.scrollBy(0, -8);
            }
          })()`
        );
        await Bun.sleep(200);
        const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
        });
        const filePath = join(opts.outDir, `${vp}-results.png`);
        writeFileSync(filePath, Buffer.from(shot.data, "base64"));
        savedFiles.push(filePath);
      }
    }

    cdp.close();
  } finally {
    try {
      browserProc.kill();
    } catch {
      // ignore
    }
    if (serverProc) {
      try {
        serverProc.kill();
      } catch {
        // ignore
      }
    }
    await Bun.sleep(200);
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows file locks
    }
  }

  console.log("Captured screenshots:");
  for (const f of savedFiles) {
    console.log(`  - ${f}`);
  }
}

main().catch((err) => {
  console.error("Screenshot script failed:", err);
  process.exit(1);
});
