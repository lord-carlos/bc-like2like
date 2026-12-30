import { decodeHTML } from "entities";
import type { SearchResultItem, TrackItem } from "./types";

export class BandcampParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BandcampParseError";
  }
}

export interface ParsedBandcampReleasePage {
  tralbumType: "a" | "t";
  tralbumId: number;
  title: string;
  artist: string;
  artUrl?: string;
  albumUrl?: string;
  tags: string[];
  tracks: TrackItem[];
}

type JsonRecord = Record<string, unknown>;

interface HtmlFacts {
  pageProperties: JsonRecord[];
  tralbums: Array<{ value: JsonRecord; priority: number; order: number }>;
  ogTitles: string[];
  ogImages: string[];
  jsonLd: unknown[];
  tags: string[];
  searchResults: SearchResultItem[];
}

interface SearchDraft {
  itemTypeText?: string;
  titleText?: string;
  artistText?: string;
  urlText?: string;
  artUrl?: string;
  itemTypeSeen: boolean;
  headingSeen: boolean;
  artistSeen: boolean;
}

/** Decode the complete HTML named/numeric entity set, including legacy entities. */
export function decodeHtmlEntities(value: string): string {
  return decodeHTML(value);
}

function fail(message: string): never {
  throw new BandcampParseError(message);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, context: string): JsonRecord {
  if (!isRecord(value)) fail(`${context} must be a JSON object.`);
  return value;
}

function hasOwn(record: JsonRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeText(value: string): string {
  return decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
}

function classTokens(value: string | null): Set<string> {
  return new Set((value ?? "").split(/\s+/).filter(Boolean).map((token) => token.toLowerCase()));
}

function isBandcampHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "bandcamp.com" || host.endsWith(".bandcamp.com");
}

function parseHttpUrl(
  value: unknown,
  context: string,
  base?: string,
  options: { bandcampOnly?: boolean; stripQueryAndHash?: boolean } = {}
): URL {
  if (typeof value !== "string" || !value.trim()) {
    fail(`${context} must be a non-empty URL string.`);
  }

  let url: URL;
  try {
    url = new URL(value.trim(), base);
  } catch {
    fail(`${context} is not a valid URL.`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fail(`${context} must use HTTP or HTTPS.`);
  }
  if (url.username || url.password) fail(`${context} must not contain credentials.`);
  if (options.bandcampOnly && !isBandcampHostname(url.hostname)) {
    fail(`${context} must be a Bandcamp URL.`);
  }
  if (options.stripQueryAndHash) {
    url.search = "";
    url.hash = "";
  }
  return url;
}

function parseJson(value: string, context: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    fail(`${context} contains invalid JSON.`);
  }
}

function readStringAliases(
  record: JsonRecord,
  keys: string[],
  context: string,
  options: { required?: boolean; allowNull?: boolean; allowEmpty?: boolean } = {}
): string | undefined {
  let result: string | undefined;

  for (const key of keys) {
    if (!hasOwn(record, key) || record[key] === undefined) continue;
    const value = record[key];
    if (value === null && options.allowNull) continue;
    if (typeof value !== "string") fail(`${context}.${key} must be a string.`);
    const normalized = value.trim();
    if (!normalized && !options.allowEmpty) {
      fail(`${context}.${key} must not be empty.`);
    }
    if (result !== undefined && result !== normalized) {
      fail(`${context} contains conflicting values for ${keys.join("/")}.`);
    }
    result = normalized;
  }

  if (options.required && result === undefined) {
    fail(`${context} is missing required ${keys.join("/")} metadata.`);
  }
  return result;
}

function readPositiveIntegerAliases(
  record: JsonRecord,
  keys: string[],
  context: string,
  options: { allowNull?: boolean } = {}
): number | undefined {
  let result: number | undefined;

  for (const key of keys) {
    if (!hasOwn(record, key) || record[key] === undefined) continue;
    const value = record[key];
    // Bandcamp uses explicit null for "no value" on optional fields.
    if (value === null && options.allowNull) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      fail(`${context}.${key} must be a positive safe integer.`);
    }
    if (result !== undefined && result !== value) {
      fail(`${context} contains conflicting values for ${keys.join("/")}.`);
    }
    result = value;
  }

  return result;
}

function normalizeItemType(value: unknown, context: string): "a" | "t" {
  if (value === "a" || value === "album") return "a";
  if (value === "t" || value === "track") return "t";
  fail(`${context} must be one of "a", "t", "album", or "track".`);
}

function tralbumPriority(tagName: string, id: string | null, classValue: string | null): number {
  const classes = classTokens(classValue);
  const normalizedId = (id ?? "").toLowerCase();
  if (normalizedId === "pagedata" || normalizedId === "tralbumdata") return 0;
  if (tagName === "script") return 1;
  if (classes.has("trackinfo") || classes.has("albuminfo")) return 2;
  return 3;
}

function assertNotBlocked(html: string): void {
  const blockedPatterns = [
    /<title[^>]*>\s*(?:just a moment|attention required|access denied|error\s*403)/i,
    /cf-chl|challenge-platform|checking your browser|verify you are human/i,
    /enable javascript and cookies to continue|this page has been blocked/i,
    /<title[^>]*>[^<]*\bcaptcha\b[^<]*<\/title>/i,
  ];
  if (blockedPatterns.some((pattern) => pattern.test(html))) {
    fail("Bandcamp returned a challenge or blocked page instead of release/search HTML.");
  }
}

function assertHasHtmlMarkup(html: string): void {
  if (!/<\/?[a-z][^>]*>/i.test(html) && !/<!--[\s\S]*?-->/.test(html)) {
    fail("Expected valid HTML, but the response contained no HTML markup.");
  }
}

function collectHtmlFacts(html: string, includeReleaseMetadata = true): HtmlFacts {
  const facts: HtmlFacts = {
    pageProperties: [],
    tralbums: [],
    ogTitles: [],
    ogImages: [],
    jsonLd: [],
    tags: [],
    searchResults: [],
  };

  let activeTag: { text: string } | null = null;
  let activeScript: { text: string } | null = null;
  let activeSearch: SearchDraft | null = null;

  const finishTag = () => {
    if (!activeTag) return;
    const tag = normalizeText(activeTag.text).toLowerCase();
    if (tag && !facts.tags.includes(tag)) facts.tags.push(tag);
    activeTag = null;
  };

  const finishScript = () => {
    if (!activeScript) return;
    const source = activeScript.text.trim();
    activeScript = null;
    if (!source) fail("A JSON-LD script is empty.");
    const value = parseJson(source, "JSON-LD metadata");
    if (!isRecord(value) && !Array.isArray(value)) {
      fail("JSON-LD metadata must be an object or array.");
    }
    facts.jsonLd.push(value);
  };

  const finishSearch = () => {
    if (!activeSearch) return;
    const draft = activeSearch;
    activeSearch = null;

    if (!draft.itemTypeSeen || draft.itemTypeText === undefined) {
      fail("A Bandcamp search result is missing its item type.");
    }
    const itemTypeText = draft.itemTypeText.trim().toUpperCase();
    if (itemTypeText !== "ALBUM" && itemTypeText !== "TRACK") {
      fail("A Bandcamp search result has an invalid item type.");
    }
    const type: "a" | "t" = itemTypeText === "ALBUM" ? "a" : "t";

    if (!draft.headingSeen || draft.titleText === undefined) {
      fail("A Bandcamp search result is missing its heading link.");
    }
    const title = normalizeText(draft.titleText);
    if (!title) fail("A Bandcamp search result has an empty title.");

    if (!draft.artistSeen || draft.artistText === undefined) {
      fail("A Bandcamp search result is missing its artist.");
    }
    const artist = normalizeText(draft.artistText).replace(/^by\s+/i, "").trim();
    if (!artist) fail("A Bandcamp search result has an empty artist.");

    // The artwork is optional in Bandcamp markup, but SearchResultItem exposes a string.
    const artUrl = draft.artUrl === undefined
      ? ""
      : parseHttpUrl(draft.artUrl, "Search result artwork", "https://bandcamp.com").toString();

    const resultUrl = draft.urlText;
    const parsedResultUrl = parseHttpUrl(resultUrl, "Search result URL", "https://bandcamp.com", {
      bandcampOnly: true,
      stripQueryAndHash: true,
    });
    const expectedPath = type === "a" ? /^\/album\/[^/]+(?:\/)?$/i : /^\/track\/[^/]+(?:\/)?$/i;
    if (!expectedPath.test(parsedResultUrl.pathname)) {
      fail("A Bandcamp search result URL does not match its item type.");
    }

    facts.searchResults.push({
      type,
      title,
      artist,
      url: parsedResultUrl.toString(),
      artUrl,
      info: type === "a" ? "Album" : "Track",
    });
  };

  const rewriter = new HTMLRewriter();

  if (includeReleaseMetadata) {
  rewriter.on("meta", {
    element(element) {
      const name = (element.getAttribute("name") ?? "").toLowerCase();
      const property = (element.getAttribute("property") ?? "").toLowerCase();
      const content = element.getAttribute("content");
      const decodedContent = content === null ? undefined : decodeHtmlEntities(content);

      if (name === "bc-page-properties") {
        if (decodedContent === undefined) fail("bc-page-properties is missing its content attribute.");
        facts.pageProperties.push(assertRecord(parseJson(decodedContent, "bc-page-properties"), "bc-page-properties"));
      } else if (property === "og:title") {
        if (decodedContent !== undefined) facts.ogTitles.push(decodedContent);
      } else if (property === "og:image") {
        if (decodedContent !== undefined) facts.ogImages.push(decodedContent);
      }
    },
  });

  rewriter.on("[data-tralbum]", {
    element(element) {
      const raw = element.getAttribute("data-tralbum");
      if (raw === null) fail("data-tralbum is missing its value.");
      const value = assertRecord(
        parseJson(decodeHtmlEntities(raw), "data-tralbum"),
        "data-tralbum"
      );
      facts.tralbums.push({
        value,
        priority: tralbumPriority(element.tagName, element.getAttribute("id"), element.getAttribute("class")),
        order: facts.tralbums.length,
      });
    },
  });

  rewriter.on("script", {
    element(element) {
      const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
      activeScript = type === "application/ld+json" ? { text: "" } : null;
      if (activeScript) {
        element.onEndTag(() => finishScript());
      }
    },
    text(text) {
      if (activeScript) activeScript.text += text.text;
    },
  });

  rewriter.on("a", {
    element(element) {
      activeTag = classTokens(element.getAttribute("class")).has("tag") ? { text: "" } : null;
      if (activeTag) {
        element.onEndTag(() => finishTag());
      }
    },
    text(text) {
      if (activeTag) activeTag.text += text.text;
    },
  });

  }

  rewriter.on("li.searchresult.data-search", {
    element(element) {
      if (activeSearch) fail("Bandcamp search results must not be nested.");
      activeSearch = {
        itemTypeSeen: false,
        headingSeen: false,
        artistSeen: false,
      };
      element.onEndTag(() => finishSearch());
    },
  });

  rewriter.on("li.searchresult.data-search .itemtype", {
    element() {
      if (!activeSearch) return;
      if (activeSearch.itemTypeSeen) fail("A Bandcamp search result has multiple item types.");
      activeSearch.itemTypeSeen = true;
      activeSearch.itemTypeText = "";
    },
    text(text) {
      if (activeSearch?.itemTypeSeen) activeSearch.itemTypeText = (activeSearch.itemTypeText ?? "") + text.text;
    },
  });

  rewriter.on("li.searchresult.data-search .heading a", {
    element(element) {
      if (!activeSearch) return;
      if (activeSearch.headingSeen) fail("A Bandcamp search result has multiple heading links.");
      activeSearch.headingSeen = true;
      activeSearch.titleText = "";
      const href = element.getAttribute("href");
      activeSearch.urlText = href === null ? undefined : decodeHtmlEntities(href);
    },
    text(text) {
      if (activeSearch?.headingSeen) activeSearch.titleText = (activeSearch.titleText ?? "") + text.text;
    },
  });

  rewriter.on("li.searchresult.data-search .subhead", {
    element() {
      if (!activeSearch) return;
      if (activeSearch.artistSeen) fail("A Bandcamp search result has multiple artist blocks.");
      activeSearch.artistSeen = true;
      activeSearch.artistText = "";
    },
    text(text) {
      if (activeSearch?.artistSeen) activeSearch.artistText = (activeSearch.artistText ?? "") + text.text;
    },
  });

  rewriter.on("li.searchresult.data-search img", {
    element(element) {
      if (!activeSearch || activeSearch.artUrl !== undefined) return;
      const src = element.getAttribute("src");
      if (src !== null) activeSearch.artUrl = decodeHtmlEntities(src);
    },
  });

  rewriter.onDocument({
    end() {
      finishTag();
      finishScript();
      finishSearch();
    },
  });

  try {
    rewriter.transform(html);
  } catch (error) {
    if (error instanceof BandcampParseError) throw error;
    fail(`Could not parse Bandcamp HTML: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Be defensive about parsers that synthesize no end tag for a truncated fragment.
  finishTag();
  finishScript();
  finishSearch();
  return facts;
}

interface TralbumIdentity {
  itemType?: "a" | "t";
  itemId?: number;
}

function readTralbumIdentity(value: JsonRecord): TralbumIdentity {
  const context = "data-tralbum";
  let current: JsonRecord | undefined;
  if (hasOwn(value, "current") && value.current !== undefined && value.current !== null) {
    current = assertRecord(value.current, "data-tralbum.current");
  }

  const rawTypes: unknown[] = [];
  if (hasOwn(value, "item_type")) rawTypes.push(value.item_type);
  if (current && hasOwn(current, "type")) rawTypes.push(current.type);
  const types = rawTypes.map((raw) => normalizeItemType(raw, "data-tralbum item type"));
  if (new Set(types).size > 1) fail("data-tralbum contains conflicting item types.");

  const itemId = readPositiveIntegerAliases(value, ["id", "tralbum_id"], context)
    ?? (current ? readPositiveIntegerAliases(current, ["id"], "data-tralbum.current") : undefined);

  return { itemType: types[0], itemId };
}

function readPagePropertiesIdentity(value: JsonRecord): TralbumIdentity {
  let itemType: "a" | "t" | undefined;
  if (hasOwn(value, "item_type")) {
    itemType = normalizeItemType(value.item_type, "bc-page-properties item_type");
  }
  const itemId = readPositiveIntegerAliases(value, ["item_id"], "bc-page-properties");
  return { itemType, itemId };
}

function mergeIdentities(...identities: TralbumIdentity[]): TralbumIdentity {
  let itemType: "a" | "t" | undefined;
  let itemId: number | undefined;
  for (const identity of identities) {
    if (identity.itemType !== undefined) {
      if (itemType !== undefined && itemType !== identity.itemType) {
        fail("Bandcamp metadata contains conflicting item types.");
      }
      itemType = identity.itemType;
    }
    if (identity.itemId !== undefined) {
      if (itemId !== undefined && itemId !== identity.itemId) {
        fail("Bandcamp metadata contains conflicting item IDs.");
      }
      itemId = identity.itemId;
    }
  }
  return { itemType, itemId };
}

function parseOgTitle(value: string): { title: string; artist?: string } {
  const decoded = value.trim();
  const match = decoded.match(/^([\s\S]+?),\s*by\s+([\s\S]+)$/i);
  if (!match) return { title: decoded };
  return { title: match[1].trim(), artist: match[2].trim() };
}

function readDuration(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${context} must be a non-negative finite number.`);
  }
  return value;
}

function readTracks(tralbum: JsonRecord | undefined, artist: string): TrackItem[] {
  if (!tralbum || !hasOwn(tralbum, "trackinfo") || tralbum.trackinfo === undefined) return [];
  if (!Array.isArray(tralbum.trackinfo)) fail("data-tralbum.trackinfo must be an array.");

  const tracks: TrackItem[] = [];
  for (let index = 0; index < tralbum.trackinfo.length; index++) {
    const context = `data-tralbum.trackinfo[${index}]`;
    const raw = assertRecord(tralbum.trackinfo[index], context);
    const id = readPositiveIntegerAliases(raw, ["track_id", "id"], context);
    if (id === undefined) fail(`${context} is missing its track ID.`);
    const title = readStringAliases(raw, ["title"], context, { required: true });
    // Standalone track pages send track_num: null; fall back to position.
    const trackNumber =
      readPositiveIntegerAliases(raw, ["track_num", "track_number"], context, { allowNull: true }) ??
      index + 1;
    const duration = readDuration(raw.duration, `${context}.duration`);
    const trackArtist = readStringAliases(raw, ["artist"], context, { allowNull: true });

    let file: JsonRecord | undefined;
    if (hasOwn(raw, "file") && raw.file !== undefined && raw.file !== null) {
      file = assertRecord(raw.file, `${context}.file`);
    }
    const rawStreamUrl = file && hasOwn(file, "mp3-128") ? file["mp3-128"] : undefined;
    if (rawStreamUrl === undefined || rawStreamUrl === null) continue;
    if (typeof rawStreamUrl !== "string" || !rawStreamUrl.trim()) {
      fail(`${context}.file["mp3-128"] must be a non-empty URL string.`);
    }
    const streamUrl = parseHttpUrl(rawStreamUrl, `${context}.file["mp3-128"]`, "https://bandcamp.com").toString();

    tracks.push({
      id,
      title: title as string,
      artist: trackArtist ?? artist,
      trackNumber,
      duration,
      streamUrl,
    });
  }
  return tracks;
}

function readParentAlbumCandidates(tralbum: JsonRecord | undefined): unknown[] {
  if (!tralbum) return [];
  const candidates: unknown[] = [];
  const records = [tralbum];
  if (isRecord(tralbum.current)) records.push(tralbum.current);

  for (const record of records) {
    const albumId = readPositiveIntegerAliases(record, ["album_id"], "data-tralbum parent album", {
      allowNull: true,
    });
    void albumId;
    readStringAliases(record, ["album_title"], "data-tralbum parent album", {
      allowEmpty: true,
      allowNull: true,
    });

    for (const key of ["album_url", "albumUrl"]) {
      if (!hasOwn(record, key) || record[key] === undefined || record[key] === null || record[key] === "") continue;
      if (typeof record[key] !== "string") fail(`data-tralbum.${key} must be a URL string.`);
      candidates.push(record[key]);
    }

    if (hasOwn(record, "album") && record.album !== undefined && record.album !== null) {
      if (typeof record.album === "string") {
        candidates.push(record.album);
      } else {
        const album = assertRecord(record.album, "data-tralbum.album");
        const url = readStringAliases(album, ["url", "@id"], "data-tralbum.album");
        if (url !== undefined) candidates.push(url);
      }
    }
  }
  return candidates;
}

function readJsonLdParentAlbumCandidates(value: unknown): unknown[] {
  const candidates: unknown[] = [];
  const seen = new Set<object>();

  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      if (seen.has(node)) return;
      seen.add(node);
      node.forEach(visit);
      return;
    }
    if (!isRecord(node) || seen.has(node)) return;
    seen.add(node);

    if (hasOwn(node, "inAlbum") && node.inAlbum !== undefined && node.inAlbum !== null) {
      if (typeof node.inAlbum === "string") {
        candidates.push(node.inAlbum);
      } else {
        const album = assertRecord(node.inAlbum, "JSON-LD inAlbum");
        // Optional parent hint: BC emits inAlbum objects without url/@id
        // (e.g. describing the single itself); skip those instead of failing.
        const url = readStringAliases(album, ["url", "@id"], "JSON-LD inAlbum");
        if (url !== undefined) candidates.push(url);
      }
    }

    Object.values(node).forEach(visit);
  };

  visit(value);
  return candidates;
}

function resolveAlbumUrl(candidates: unknown[], pageUrl: string): string | undefined {
  const urls = new Set<string>();
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === "") continue;
    const url = parseHttpUrl(candidate, "Parent album URL", pageUrl, {
      bandcampOnly: true,
      stripQueryAndHash: true,
    });
    if (!/^\/album\/[^/]+(?:\/)?$/i.test(url.pathname)) {
      fail("Parent album metadata must point to a Bandcamp /album/ URL.");
    }
    urls.add(url.toString());
  }
  if (urls.size > 1) fail("Bandcamp metadata contains conflicting parent album URLs.");
  return urls.values().next().value as string | undefined;
}

function readReleaseIdentity(facts: HtmlFacts): { identity: Required<TralbumIdentity>; tralbum?: JsonRecord } {
  const pageIdentities = facts.pageProperties.map(readPagePropertiesIdentity);
  const tralbum = facts.tralbums.slice().sort((a, b) => a.priority - b.priority || a.order - b.order)[0]?.value;
  const tralbumIdentity = tralbum ? readTralbumIdentity(tralbum) : {};
  const identity = mergeIdentities(...pageIdentities, tralbumIdentity);
  if (!identity.itemType || !identity.itemId) {
    fail("Could not detect a valid Bandcamp track or album in the page metadata.");
  }
  return { identity: identity as Required<TralbumIdentity>, tralbum };
}

function readArtUrl(facts: HtmlFacts, tralbum: JsonRecord | undefined, pageUrl: string): string | undefined {
  const artId = tralbum ? readPositiveIntegerAliases(tralbum, ["art_id"], "data-tralbum") : undefined;
  if (artId !== undefined) return `https://f4.bcbits.com/img/a${artId}_16.jpg`;
  if (facts.ogImages.length === 0) return undefined;
  return parseHttpUrl(facts.ogImages[0], "og:image", pageUrl).toString();
}

export function parseBandcampReleaseHtml(html: string, pageUrl: string): ParsedBandcampReleasePage {
  if (typeof html !== "string" || !html.trim()) fail("Bandcamp release HTML is empty.");
  if (typeof pageUrl !== "string" || !pageUrl.trim()) fail("A Bandcamp page URL is required.");
  const parsedPageUrl = parseHttpUrl(pageUrl, "Bandcamp page URL", undefined, { bandcampOnly: true });
  assertNotBlocked(html);
  assertHasHtmlMarkup(html);

  const facts = collectHtmlFacts(html);
  const { identity, tralbum } = readReleaseIdentity(facts);

  let current: JsonRecord | undefined;
  if (tralbum && isRecord(tralbum.current)) current = tralbum.current;
  const metadataTitle = tralbum
    ? readStringAliases(tralbum, ["title"], "data-tralbum")
      ?? (current ? readStringAliases(current, ["title"], "data-tralbum.current") : undefined)
    : undefined;
  const metadataArtist = tralbum
    ? readStringAliases(tralbum, ["artist"], "data-tralbum", { allowNull: true })
      ?? (current ? readStringAliases(current, ["artist"], "data-tralbum.current", { allowNull: true }) : undefined)
    : undefined;

  const ogTitle = facts.ogTitles.length > 0 ? parseOgTitle(facts.ogTitles[0]) : undefined;
  const title = metadataTitle ?? ogTitle?.title;
  const artist = metadataArtist ?? ogTitle?.artist;
  if (!title) fail("Bandcamp release metadata is missing a valid title.");
  if (!artist) fail("Bandcamp release metadata is missing a valid artist.");

  const albumUrl = identity.itemType === "t"
    ? resolveAlbumUrl(
      [...readParentAlbumCandidates(tralbum), ...facts.jsonLd.flatMap(readJsonLdParentAlbumCandidates)],
      parsedPageUrl.toString()
    )
    : undefined;

  return {
    tralbumType: identity.itemType,
    tralbumId: identity.itemId,
    title,
    artist,
    artUrl: readArtUrl(facts, tralbum, parsedPageUrl.toString()),
    albumUrl,
    tags: facts.tags,
    tracks: readTracks(tralbum, artist),
  };
}

export function parseBandcampSearchHtml(html: string): SearchResultItem[] {
  if (typeof html !== "string" || !html.trim()) fail("Bandcamp search HTML is empty.");
  assertNotBlocked(html);
  assertHasHtmlMarkup(html);
  return collectHtmlFacts(html, false).searchResults;
}
