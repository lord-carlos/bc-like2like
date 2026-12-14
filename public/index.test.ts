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
    // A real button is keyboard-operable once Space is no longer intercepted.
    expect(retryButton).toContain('type="button"');
  });

  test("provides a focus target after Retry and announces details progress", () => {
    const countBadge = html.match(/<span\b[^>]*\bid="visible-count-badge"[^>]*>/s)?.[0];
    const progressBadge = html.match(/<span\b[^>]*\bid="tag-progress-badge"[^>]*>/s)?.[0];

    expect(countBadge).toBeDefined();
    expect(countBadge).toContain('tabindex="-1"');
    expect(progressBadge).toBeDefined();
    expect(progressBadge).toContain('role="status"');
    expect(progressBadge).toContain('aria-live="polite"');
  });
});

describe("index.html audio player", () => {
  test("ships a separate muted audio element for next-track prefetching", () => {
    const audioTag = html.match(/<audio\b[^>]*\bid="audio-element"[^>]*>/s)?.[0];
    const prefetchTag = html.match(/<audio\b[^>]*\bid="prefetch-element"[^>]*>/s)?.[0];

    expect(audioTag).toBeDefined();
    expect(prefetchTag).toBeDefined();
    expect(prefetchTag).toContain('preload="auto"');
    expect(prefetchTag).toContain("muted");
    expect(prefetchTag).not.toContain("controls");
    expect(prefetchTag).toContain('aria-hidden="true"');
  });
});
