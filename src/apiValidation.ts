import type { DetailsRequest, ExploreRequest } from "./types";

export class RequestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestValidationError";
  }
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body is too large.");
    this.name = "PayloadTooLargeError";
  }
}

const EXPLORE_KEYS = new Set([
  "url",
  "supporterMode",
  "fanCount",
  "freshnessCount",
  "maxResults",
  "sortOrder",
  "mock",
]);
const DETAILS_KEYS = new Set(["items", "mock"]);
const DETAIL_ITEM_KEYS = new Set(["key", "itemUrl"]);
const RELEASE_KEY_PATTERN = /^[at]\d{1,15}$/;
export const MAX_EXPLORE_BODY_BYTES = 16 * 1024;
export const MAX_DETAILS_ITEMS = 20;
export const MAX_DETAILS_BODY_BYTES = 64 * 1024;

function invalid(message: string): never {
  throw new RequestValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(body: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) invalid(`${label} contains an unknown field: ${key}`);
  }
}

function optionalBoolean(body: Record<string, unknown>, key: string): void {
  if (body[key] !== undefined && typeof body[key] !== "boolean") {
    invalid(`${key} must be a boolean.`);
  }
}

function optionalInteger(
  body: Record<string, unknown>,
  key: string,
  min: number,
  max: number
): void {
  const value = body[key];
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${key} must be an integer between ${min} and ${max}.`);
  }
}

/** Validate before any outbound work, returning the same typed shape used by callers. */
export function validateExploreRequest(value: unknown): ExploreRequest {
  if (!isRecord(value)) invalid("Explore request body must be a JSON object.");
  assertKnownKeys(value, EXPLORE_KEYS, "Explore request body");

  if (typeof value.url !== "string" || !value.url.trim()) {
    invalid("url must be a non-empty Bandcamp track or album URL.");
  }
  if (value.url.length > 2048) invalid("url must be at most 2048 characters.");

  let parsed: URL;
  try {
    parsed = new URL(value.url.trim());
  } catch {
    invalid("url must be a valid Bandcamp track or album URL.");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    (hostname !== "bandcamp.com" && !hostname.endsWith(".bandcamp.com")) ||
    parsed.username ||
    parsed.password
  ) {
    invalid("url must be an http(s) Bandcamp track or album URL without credentials.");
  }

  if (
    value.supporterMode !== undefined &&
    value.supporterMode !== "recent" &&
    value.supporterMode !== "random"
  ) {
    invalid("supporterMode must be either recent or random.");
  }
  if (
    value.sortOrder !== undefined &&
    value.sortOrder !== "most_shared" &&
    value.sortOrder !== "newest" &&
    value.sortOrder !== "random"
  ) {
    invalid("sortOrder must be most_shared, newest, or random.");
  }
  optionalBoolean(value, "mock");
  optionalInteger(value, "fanCount", 1, 120);
  optionalInteger(value, "freshnessCount", 5, 250);
  optionalInteger(value, "maxResults", 10, 300);

  return value as unknown as ExploreRequest;
}

export function validateDetailsRequest(value: unknown): DetailsRequest {
  if (!isRecord(value)) invalid("Details request body must be a JSON object.");
  assertKnownKeys(value, DETAILS_KEYS, "Details request body");
  optionalBoolean(value, "mock");

  if (!Array.isArray(value.items)) invalid("items must be an array.");
  if (value.items.length === 0) invalid("items must contain at least one release.");
  if (value.items.length > MAX_DETAILS_ITEMS) {
    invalid(`items must contain at most ${MAX_DETAILS_ITEMS} releases.`);
  }

  const seenKeys = new Set<string>();
  for (let index = 0; index < value.items.length; index++) {
    const item: unknown = value.items[index];
    if (!isRecord(item)) invalid(`items[${index}] must be an object.`);
    assertKnownKeys(item, DETAIL_ITEM_KEYS, `items[${index}]`);
    if (typeof item.key !== "string" || !RELEASE_KEY_PATTERN.test(item.key)) {
      invalid(`items[${index}].key must be a canonical a<id> or t<id> release key.`);
    }
    if (seenKeys.has(item.key)) invalid(`items[${index}].key must be unique.`);
    seenKeys.add(item.key);

    if (typeof item.itemUrl !== "string" || !item.itemUrl.trim()) {
      invalid(`items[${index}].itemUrl must be a non-empty Bandcamp URL.`);
    }
    if (item.itemUrl.length > 2048) invalid(`items[${index}].itemUrl must be at most 2048 characters.`);
    let parsed: URL;
    try {
      parsed = new URL(item.itemUrl.trim());
    } catch {
      invalid(`items[${index}].itemUrl must be a valid Bandcamp URL.`);
    }
    const hostname = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      (hostname !== "bandcamp.com" && !hostname.endsWith(".bandcamp.com")) ||
      parsed.username ||
      parsed.password
    ) {
      invalid(`items[${index}].itemUrl must be an http(s) Bandcamp URL without credentials.`);
    }
  }

  return value as unknown as DetailsRequest;
}

/** Parse JSON with a byte cap even when handleRequest is called without Bun.serve. */
export async function readLimitedJsonBody(req: Request, maxBytes: number): Promise<unknown> {
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (Number.isFinite(length) && length > maxBytes) throw new PayloadTooLargeError();
  }
  if (!req.body) invalid("Request body must contain JSON.");

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    );
  } catch {
    invalid("Request body must be valid UTF-8 JSON.");
  }

  try {
    return JSON.parse(text);
  } catch {
    invalid("Request body must contain valid JSON.");
  }
}
