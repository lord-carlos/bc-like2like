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
  seed?: string;
  theme: "dark" | "light";
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const defaultTemp =
    process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Temp", "opencode", "screenshots")
      : resolve(process.cwd(), "screenshots");

  let outDir = defaultTemp;
  let viewports: ("desktop" | "mobile")[] = ["desktop", "mobile"];
  let scenarios: string[] = ["default", "filters", "crate", "results", "history"];
  let port = 3456;
  let url: string | undefined;
  let seed: string | undefined;
  let theme: "dark" | "light" = "dark";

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
      scenarios = val === "all" ? ["default", "filters", "crate", "results", "history"] : val.split(",");
    } else if (arg === "--port" && args[i + 1]) {
      port = Number(args[++i]) || 3456;
    } else if (arg === "--url" && args[i + 1]) {
      url = args[++i];
    } else if (arg === "--seed" && args[i + 1]) {
      seed = args[++i];
    } else if (arg === "--theme" && args[i + 1]) {
      const val = args[++i];
      theme = val === "light" ? "light" : "dark";
    }
  }

  return { outDir, viewports, scenarios, port, url, seed, theme };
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

async function waitForCondition(
  cdp: CDPClient,
  condition: string,
  timeoutMs: number,
  label: string
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const passed = await evaluateJs<boolean>(cdp, `Boolean(${condition})`);
    if (passed) return;
    await Bun.sleep(150);
  }
  throw new Error(`Timeout waiting for ${label}`);
}

async function waitForResults(cdp: CDPClient, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await evaluateJs<{ rows: number; error: string | null }>(
      cdp,
      `(() => {
        const status = document.getElementById("status-message");
        const error =
          status && !status.classList.contains("hidden") && status.classList.contains("error")
            ? (status.textContent || "").trim()
            : "";
        return {
          rows: document.querySelectorAll("#results-tbody .release-row").length,
          error: error || null,
        };
      })()`
    );
    if (state.rows > 0) return;
    if (state.error) throw new Error(`Explore failed: ${state.error}`);
    await Bun.sleep(150);
  }
  throw new Error("Timeout waiting for results rows");
}

async function waitForSearch(cdp: CDPClient, token: string, timeoutMs: number): Promise<void> {
  await waitForCondition(
    cdp,
    `location.search.includes(${JSON.stringify(token)}) &&
      (document.getElementById("bc-url-input")?.value || "").includes(${JSON.stringify(token)}) &&
      document.querySelectorAll("#results-tbody .release-row").length > 0`,
    timeoutMs,
    `search containing "${token}" to render`
  );
}

async function waitForDetails(cdp: CDPClient, timeoutMs: number): Promise<void> {
  await waitForCondition(
    cdp,
    `(() => {
      const rows = document.querySelectorAll("#results-tbody .release-row");
      if (rows.length === 0) return false;
      const badge = document.getElementById("tag-progress-badge");
      if (!badge || !badge.classList.contains("hidden")) return false;
      return !Array.from(document.querySelectorAll("#results-tbody .col-tags .muted-hint"))
        .some((el) => (el.textContent || "").trim() === "loading...");
    })()`,
    timeoutMs,
    "release details to finish loading"
  );
}

async function captureScreenshot(cdp: CDPClient, outDir: string, name: string): Promise<string> {
  // Wait for artwork that is currently in the viewport to finish loading
  // (ignoring lazy images below the fold), but never fail the capture over an image.
  try {
    await waitForCondition(
      cdp,
      `Array.from(document.images)
        .filter((img) => {
          const rect = img.getBoundingClientRect();
          return rect.bottom > 0 && rect.top < window.innerHeight;
        })
        .every((img) => img.complete)`,
      15000,
      "visible images to load"
    );
  } catch {
    // continue with whatever is rendered
  }
  await Bun.sleep(100);

  const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const filePath = join(outDir, `${name}.png`);
  writeFileSync(filePath, Buffer.from(shot.data, "base64"));
  return filePath;
}

async function main() {
  const opts = parseArgs();
  mkdirSync(opts.outDir, { recursive: true });

  const browserBin = findBrowserExecutable();
  const liveMode = Boolean(opts.seed);
  let serverProc: ReturnType<typeof Bun.spawn> | null = null;
  const targetUrl = opts.url || `http://127.0.0.1:${opts.port}/${liveMode ? "" : "?mock=1"}`;

  // Start the local server automatically unless a custom external --url was provided.
  // A real seed URL means live mode: no mock flag, so the app talks to Bandcamp.
  if (!opts.url) {
    const serverArgs = ["bun", "run", "src/server.ts", "--port", String(opts.port)];
    if (!liveMode) serverArgs.push("--mock");
    serverProc = Bun.spawn(serverArgs, {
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

      // Wait for the app script to finish booting (the live mode form submission must not race it)
      await waitForCondition(
        cdp,
        `document.readyState === "complete" && document.documentElement.dataset.appReady === "true"`,
        30000,
        "the app to finish booting"
      );

      // In live mode, populate the search box with the real Bandcamp release and submit it.
      if (opts.seed) {
        await evaluateJs(
          cdp,
          `(() => {
            const input = document.getElementById("bc-url-input");
            if (!input) throw new Error("Could not find the Bandcamp URL input");
            input.value = ${JSON.stringify(opts.seed)};
            input.dispatchEvent(new Event("input", { bubbles: true }));

            // Keep the live scrape reasonably quick while still showing a rich result set.
            const maxResults = document.getElementById("max-results-select");
            if (maxResults) maxResults.value = "40";

            document.getElementById("explore-form").requestSubmit();
          })()`
        );
      }

      // Wait for rows to render, then for progressive tags/tracklists to finish loading
      await waitForResults(cdp, liveMode ? 300000 : 15000);
      await waitForDetails(cdp, liveMode ? 600000 : 30000);

      // Seed 2 marked items & expand discovery options + play row 1 so the UI state is rich and matches real usage
      await evaluateJs(
        cdp,
        `(() => {
          // Ensure the requested theme
          document.documentElement.setAttribute("data-theme", ${JSON.stringify(opts.theme)});
          document.documentElement.style.colorScheme = ${JSON.stringify(opts.theme)};
          const themeBtn = document.getElementById("theme-toggle-btn");
          if (themeBtn) themeBtn.textContent = ${JSON.stringify(opts.theme === "dark" ? "🌙 Dark" : "☀ Light")};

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
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-default`));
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
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-filters`));

        // Verify the active filter chip removes the tag filter, then restore a tag filter
        const chipCleared = await evaluateJs<boolean>(
          cdp,
          `(() => {
            const chip = document.querySelector(".active-filter-chip[data-filter-kind='tag']");
            if (!chip) return false;
            chip.click();
            return !document.querySelector(".active-filter-chip[data-filter-kind='tag']");
          })()`
        );
        if (!chipCleared) {
          throw new Error("Active filter chip did not clear the tag filter");
        }
        await evaluateJs(
          cdp,
          `(() => {
            const pill = document.querySelector("#tag-cloud .tag-pill");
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
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-crate`));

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
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-results`));
      }

      if (opts.scenarios.includes("history")) {
        const firstUrl = "https://history-check.bandcamp.com/album/first-search";
        const secondUrl = "https://history-check.bandcamp.com/album/second-search";

        // Reset filters and scroll so both screenshots are directly comparable.
        await evaluateJs(
          cdp,
          `(() => {
            const resetBtn = document.getElementById("clear-filters-btn");
            if (resetBtn && !resetBtn.classList.contains("hidden")) resetBtn.click();
            window.scrollTo(0, 0);
          })()`
        );

        // Search 1: fast sampling, most-shared order.
        await evaluateJs(
          cdp,
          `(() => {
            document.getElementById("bc-url-input").value = ${JSON.stringify(firstUrl)};
            document.getElementById("sort-order-select").value = "most_shared";
            document.getElementById("fan-count-select").value = "15";
            document.getElementById("freshness-select").value = "30";
            document.getElementById("max-results-select").value = "80";
            document.getElementById("explore-form").requestSubmit();
          })()`
        );
        await waitForSearch(cdp, "first-search", 30000);
        await waitForDetails(cdp, 30000);

        const firstState = await evaluateJs<{ firstRow: string; seed: string; search: string }>(
          cdp,
          `(() => ({
            firstRow: (document.querySelector("#results-tbody .release-row .col-title .release-title-line span")?.textContent || "").trim(),
            seed: (document.getElementById("seed-banner")?.textContent || "").replace(/\\s+/g, " ").trim(),
            search: location.search,
          }))()`
        );
        await evaluateJs(cdp, `window.scrollTo(0, 0)`);
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-history-first`));

        if (!firstState.search.includes("first-search") || !firstState.seed.includes("Sampled 15")) {
          throw new Error(`First search did not render as expected: ${firstState.search}`);
        }

        // Add a tag filter so History Back also has to restore filter state.
        const tagFilter = await evaluateJs<{ tag: string; chips: number; firstRow: string }>(
          cdp,
          `(() => {
            const pill = document.querySelector("#tag-cloud .tag-pill");
            if (!pill) return { tag: "", chips: 0, firstRow: "" };
            pill.click();
            const chip = document.querySelector(".active-filter-chip[data-filter-kind='tag']");
            return {
              tag: (chip?.dataset.filterValue || ""),
              chips: chip ? 1 : 0,
              firstRow: (document.querySelector("#results-tbody .release-row .col-title .release-title-line span")?.textContent || "").trim(),
            };
          })()`
        );
        if (!tagFilter.tag || tagFilter.chips !== 1) {
          throw new Error("Could not apply a tag filter before testing history");
        }

        // Search 2: deeper sampling, newest-first order.
        await evaluateJs(
          cdp,
          `(() => {
            document.getElementById("bc-url-input").value = ${JSON.stringify(secondUrl)};
            document.getElementById("sort-order-select").value = "newest";
            document.getElementById("fan-count-select").value = "60";
            document.getElementById("explore-form").requestSubmit();
          })()`
        );
        await waitForSearch(cdp, "second-search", 30000);
        await waitForDetails(cdp, 30000);
        await evaluateJs(cdp, `window.scrollTo(0, 0)`);
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-history-second`));

        // Back must restore search 1's rows, options, seed banner, and filters.
        await evaluateJs(cdp, `history.back()`);
        await waitForSearch(cdp, "first-search", 30000);

        const backState = await evaluateJs<{
          firstRow: string;
          seed: string;
          search: string;
          buyers: string;
          tag: string;
          tagSelected: boolean;
        }>(
          cdp,
          `(() => {
            const chip = document.querySelector(".active-filter-chip[data-filter-kind='tag']");
            const selectedPill = document.querySelector("#tag-cloud .tag-pill.selected");
            return {
              firstRow: (document.querySelector("#results-tbody .release-row .col-title .release-title-line span")?.textContent || "").trim(),
              seed: (document.getElementById("seed-banner")?.textContent || "").replace(/\\s+/g, " ").trim(),
              search: location.search,
              buyers: document.getElementById("fan-count-select").value,
              tag: (chip?.dataset.filterValue || ""),
              tagSelected: Boolean(selectedPill && selectedPill.dataset.tag === (chip?.dataset.filterValue || "")),
            };
          })()`
        );

        if (backState.firstRow !== tagFilter.firstRow) {
          throw new Error(
            `History Back did not restore the first search rows: "${backState.firstRow}" !== "${tagFilter.firstRow}"`
          );
        }
        if (!backState.search.includes("first-search") || backState.buyers !== "15") {
          throw new Error(
            `History Back did not restore the first search options: ${backState.search} (buyers=${backState.buyers})`
          );
        }
        if (!backState.seed.includes("Sampled 15")) {
          throw new Error(`History Back did not restore the first seed banner: ${backState.seed}`);
        }
        if (backState.tag !== tagFilter.tag || !backState.tagSelected) {
          throw new Error(
            `History Back did not restore the first search tag filter: "${backState.tag}" (selected=${backState.tagSelected})`
          );
        }

        await evaluateJs(cdp, `window.scrollTo(0, 0)`);
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-history-back`));

        // Forward must restore search 2 again.
        await evaluateJs(cdp, `history.forward()`);
        await waitForSearch(cdp, "second-search", 30000);

        const forwardState = await evaluateJs<{ buyers: string; search: string; tags: number }>(
          cdp,
          `(() => ({
            buyers: document.getElementById("fan-count-select").value,
            search: location.search,
            tags: document.querySelectorAll(".active-filter-chip[data-filter-kind='tag']").length,
          }))()`
        );
        if (!forwardState.search.includes("second-search") || forwardState.buyers !== "60") {
          throw new Error(
            `History Forward did not restore the second search: ${forwardState.search} (buyers=${forwardState.buyers})`
          );
        }
        if (forwardState.tags !== 0) {
          throw new Error("History Forward unexpectedly kept the first search's tag filter");
        }

        await evaluateJs(cdp, `window.scrollTo(0, 0)`);
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-history-forward`));

        // Reloading search 2's URL should re-run it from scratch and lose the
        // in-session-only filters (they are not encoded in the URL).
        const reloadUrl = await evaluateJs<string>(cdp, `location.href`);
        await cdp.send("Page.navigate", { url: reloadUrl });
        await waitForCondition(
          cdp,
          `document.readyState === "complete" && document.documentElement.dataset.appReady === "true"`,
          30000,
          "the app to finish booting after reload"
        );
        await waitForSearch(cdp, "second-search", 30000);
        await waitForDetails(cdp, 30000);

        const reloadState = await evaluateJs<{ buyers: string; search: string; tags: number }>(
          cdp,
          `(() => ({
            buyers: document.getElementById("fan-count-select").value,
            search: location.search,
            tags: document.querySelectorAll(".active-filter-chip[data-filter-kind='tag']").length,
          }))()`
        );
        if (!reloadState.search.includes("second-search") || reloadState.buyers !== "60") {
          throw new Error(
            `Reload did not restore the second search: ${reloadState.search} (buyers=${reloadState.buyers})`
          );
        }
        if (reloadState.tags !== 0) {
          throw new Error("Reload unexpectedly restored in-session tag filters");
        }

        await evaluateJs(cdp, `window.scrollTo(0, 0)`);
        savedFiles.push(await captureScreenshot(cdp, opts.outDir, `${vp}-history-reload`));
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
