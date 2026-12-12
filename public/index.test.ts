import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const html = readFileSync(join(import.meta.dir, "index.html"), "utf8");

describe("index.html startup hints", () => {
  test("does not prefill the live URL input with an example release", () => {
    const inputTag = html.match(/<input\b[^>]*\bid="bc-url-input"[^>]*>/s)?.[0];

    expect(inputTag).toBeDefined();
    expect(inputTag).not.toMatch(/\bvalue\s*=/);
    expect(html).not.toContain("tobagotracks.bandcamp.com");
  });

  test("keeps example guidance in the placeholder", () => {
    const inputTag = html.match(/<input\b[^>]*\bid="bc-url-input"[^>]*>/s)?.[0];

    expect(inputTag).toContain('placeholder="');
    expect(inputTag).toContain("bandcamp.com");
  });

  test("preconnects to the Bandcamp artwork/audio host", () => {
    expect(html).toContain('rel="preconnect"');
    expect(html).toContain('href="https://f4.bcbits.com"');
  });

  test("ships a hidden Retry details action for failed background batches", () => {
    const retryButton = html.match(
      /<button\b[^>]*\bid="retry-details-btn"[^>]*>[\s\S]*?<\/button>/s
    )?.[0];

    expect(retryButton).toBeDefined();
    expect(retryButton).toContain("Retry details");
    expect(retryButton).toMatch(/\bhidden\b/);
  });
});
