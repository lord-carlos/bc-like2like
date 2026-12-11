export interface RecordedCall {
  url: string;
  method: string;
  body: any;
}

export interface BandcampFetchState {
  calls: RecordedCall[];
  failAllRequests: boolean;
  statusOverride?: number;
  retryAfter?: string;
}

export const collectorsFixture = [
  {
    fan_id: 1001,
    username: "fan1",
    name: "Fan One",
    url: "https://bandcamp.com/fan1",
  },
  {
    fan_id: 1002,
    username: "fan2",
    name: "Fan Two",
    url: "https://bandcamp.com/fan2",
  },
];

export function pageHtml(id: number): string {
  const props = JSON.stringify({ item_type: "a", item_id: id }).replace(/"/g, "&quot;");
  return `<!doctype html>
    <html>
      <head>
        <meta name="bc-page-properties" content="${props}">
        <meta property="og:title" content="Release ${id}, by Test Artist">
        <meta property="og:image" content="https://f4.bcbits.com/img/a${id}_16.jpg">
      </head>
      <body>
        <a class="tag" href="/tag/ambient">ambient</a>
      </body>
    </html>`;
}

export function fanCollectionData(count: number) {
  const items = [2, 3, 4, 5, 6].slice(0, Math.max(1, Math.min(count, 5))).map((id) => ({
    tralbum_id: id,
    tralbum_type: "a",
    item_type: "album",
    item_title: `Release ${id}`,
    band_name: "Test Artist",
    item_url: `https://testartist.bandcamp.com/album/release-${id}`,
    item_art_id: id,
    num_streamable_tracks: 1,
    also_collected_count: 20,
    purchased: "2026-01-01T00:00:00Z",
  }));

  const tracklists: Record<string, unknown[]> = {};
  for (const id of [2, 3, 4, 5, 6]) {
    tracklists[`a${id}`] = [
      {
        id: 100 + id,
        title: `Track ${id}`,
        duration: 60 + id,
        track_number: 1,
        file: { "mp3-128": `https://f4.bcbits.com/stream/a${id}/mp3-128/x` },
      },
    ];
  }

  return { items, tracklists };
}

export const searchHtml = `
  <li class="searchresult data-search">
    <div class="itemtype">ALBUM</div>
    <div class="heading">
      <a href="https://testartist.bandcamp.com/album/release-2">Release Two</a>
    </div>
    <div class="subhead">by Test Artist</div>
    <img src="https://f4.bcbits.com/img/a2_16.jpg" />
  </li>`;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html" },
  });
}

function parseBody(init?: RequestInit): any {
  if (!init?.body) return null;
  try {
    return JSON.parse(String(init.body));
  } catch {
    return null;
  }
}

export function createBandcampFetchMock(state: BandcampFetchState) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method || "GET";
    const body = parseBody(init);
    state.calls.push({ url, method, body });

    if (state.failAllRequests) {
      return new Response("upstream failure", { status: 500 });
    }
    if (state.statusOverride) {
      return new Response("upstream response", {
        status: state.statusOverride,
        headers: state.retryAfter ? { "Retry-After": state.retryAfter } : undefined,
      });
    }

    if (url.includes("/api/tralbumcollectors/")) {
      return jsonResponse({ results: collectorsFixture });
    }

    if (url.includes("/api/fancollection/")) {
      return jsonResponse(fanCollectionData(Number(body?.count || 0)));
    }

    if (url.includes("bandcamp.com/search")) {
      return htmlResponse(searchHtml);
    }

    if (url.includes(".bandcamp.com/album/")) {
      const id = url.includes("/album/two") ? 2 : url.includes("/album/three") ? 3 : 1;
      return htmlResponse(pageHtml(id));
    }

    if (url.includes(".bandcamp.com/track/")) {
      return htmlResponse(pageHtml(9));
    }

    throw new Error(`Unexpected fetch: ${url}`);
  };
}

export function pageCalls(calls: RecordedCall[]) {
  return calls.filter(
    (call) =>
      call.url.includes(".bandcamp.com/album/") || call.url.includes(".bandcamp.com/track/")
  );
}

export function collectorCalls(calls: RecordedCall[]) {
  return calls.filter((call) => call.url.includes("/api/tralbumcollectors/"));
}

export function fanCalls(calls: RecordedCall[]) {
  return calls.filter((call) => call.url.includes("/api/fancollection/"));
}

export function searchCalls(calls: RecordedCall[]) {
  return calls.filter((call) => call.url.includes("bandcamp.com/search"));
}
