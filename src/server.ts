import { join } from "path";
import {
  exploreBandcamp,
  fetchBatchReleaseDetails,
  searchBandcampReleases,
} from "./bandcamp";
import {
  buildMockDetailsResponse,
  buildMockExploreResponse,
  buildMockSearchResults,
  generateMockWavAudio,
} from "./mock";
import type { DetailsRequest, ExploreRequest } from "./types";

const cliMockFlag = process.argv.includes("--mock");
const cliDevFlag = process.argv.includes("--dev");
const envMockFlag =
  process.env.MOCK_MODE === "true" ||
  process.env.MOCK_MODE === "1" ||
  cliMockFlag;

// Test/mock controls are only exposed for development or mock runs.
// `bun run start` and release builds leave this disabled.
const devToolsEnabled = cliDevFlag || envMockFlag;

const portArgIdx = process.argv.indexOf("--port");
const cliPort =
  portArgIdx !== -1 && process.argv[portArgIdx + 1]
    ? Number(process.argv[portArgIdx + 1])
    : null;

const PORT = cliPort || Number(process.env.PORT || 3000);
const PUBLIC_DIR = join(import.meta.dir, "..", "public");

async function buildFrontendJs(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(PUBLIC_DIR, "app.ts")],
    target: "browser",
    minify: process.env.NODE_ENV === "production",
  });

  if (!result.success) {
    console.error("Failed to bundle public/app.ts:", result.logs);
    throw new Error("Frontend build failed");
  }

  return await result.outputs[0].text();
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const pathname = url.pathname;

    // 1. Server status / config endpoint
    if (pathname === "/api/config" && req.method === "GET") {
      return jsonResponse({
        defaultMockMode: envMockFlag,
        devTools: devToolsEnabled,
      });
    }

    // 2. Main Explore endpoint
    if (pathname === "/api/explore" && req.method === "POST") {
      try {
        const body = (await req.json()) as ExploreRequest;
        const useMock = Boolean(
          envMockFlag ||
            (devToolsEnabled &&
              (body.mock || url.searchParams.get("mock") === "1"))
        );

        if (useMock) {
          // Small 250ms simulated delay so loading spinner can be seen in UI testing
          await new Promise((r) => setTimeout(r, 250));
          return jsonResponse(buildMockExploreResponse(body));
        }

        const result = await exploreBandcamp(body);
        return jsonResponse(result);
      } catch (err: any) {
        return jsonResponse(
          { error: err?.message || "Failed to explore Bandcamp link." },
          400
        );
      }
    }

    // 3. Progressive Details (Tags & Full Album Tracklists) endpoint
    if (pathname === "/api/details" && req.method === "POST") {
      try {
        const body = (await req.json()) as DetailsRequest;
        const useMock = Boolean(
          envMockFlag ||
            (devToolsEnabled &&
              (body.mock || url.searchParams.get("mock") === "1"))
        );

        if (useMock) {
          await new Promise((r) => setTimeout(r, 180));
          return jsonResponse(buildMockDetailsResponse(body));
        }

        const result = await fetchBatchReleaseDetails(body);
        return jsonResponse(result);
      } catch (err: any) {
        return jsonResponse(
          { error: err?.message || "Failed to fetch release details." },
          400
        );
      }
    }

    // 4. Bandcamp Search helper endpoint
    if (pathname === "/api/search" && req.method === "GET") {
      try {
        const q = url.searchParams.get("q") || "";
        const useMock = Boolean(
          envMockFlag ||
            (devToolsEnabled && url.searchParams.get("mock") === "1")
        );

        if (useMock) {
          return jsonResponse({ results: buildMockSearchResults(q), mockMode: true });
        }

        const results = await searchBandcampReleases(q);
        return jsonResponse({ results, mockMode: false });
      } catch (err: any) {
        return jsonResponse({ results: [], error: err?.message }, 200);
      }
    }

    // 5. Offline Mock WAV Audio generator (supports Range requests for instant +30s/-15s seeking)
    if (pathname === "/api/mock-audio" && req.method === "GET") {
      const dur = Number(url.searchParams.get("dur") || 45);
      const freq = Number(url.searchParams.get("freq") || 130.81);
      const tempo = Number(url.searchParams.get("tempo") || 120);
      const wavBytes = generateMockWavAudio(dur, freq, tempo);
      const total = wavBytes.byteLength;

      const rangeHeader = req.headers.get("range");
      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          const start = parseInt(match[1], 10);
          const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
          if (start < total && start <= end) {
            const chunk = wavBytes.subarray(start, end + 1);
            return new Response(chunk, {
              status: 206,
              headers: {
                "Content-Type": "audio/wav",
                "Content-Length": String(chunk.byteLength),
                "Content-Range": `bytes ${start}-${end}/${total}`,
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=3600",
              },
            });
          }
        }
      }

      return new Response(wavBytes, {
        status: 200,
        headers: {
          "Content-Type": "audio/wav",
          "Content-Length": String(total),
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    // 6. Frontend Static Assets
    if (pathname === "/app.js") {
      const js = await buildFrontendJs();
      return new Response(js, {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    if (pathname === "/styles.css") {
      const file = Bun.file(join(PUBLIC_DIR, "styles.css"));
      return new Response(file, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    if (pathname === "/" || pathname === "/index.html") {
      const file = Bun.file(join(PUBLIC_DIR, "index.html"));
      return new Response(file, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
});

console.log(
  `🎧 BC Like2Like server listening on http://localhost:${server.port} ${
    envMockFlag ? "[MOCK MODE ENABLED - ZERO BANDCAMP CALLS]" : "[LIVE MODE]"
  }`
);
