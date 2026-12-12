import { describe, expect, test } from "bun:test";
import { loadAppConfig, resolveMockState } from "./appConfig";

describe("loadAppConfig", () => {
  test("returns the fetched config", async () => {
    const config = await loadAppConfig({
      fetchConfig: async () => ({ defaultMockMode: true, devTools: true }),
    });

    expect(config).toEqual({ defaultMockMode: true, devTools: true });
  });

  test("falls back to an empty config when the request fails", async () => {
    const config = await loadAppConfig({
      fetchConfig: async () => {
        throw new Error("offline");
      },
    });

    expect(config).toEqual({});
  });

  test("aborts and falls back after the timeout", async () => {
    let capturedSignal: AbortSignal | undefined;

    const config = await loadAppConfig({
      timeoutMs: 10,
      fetchConfig: (signal) => {
        capturedSignal = signal;
        return new Promise(() => {});
      },
    });

    expect(config).toEqual({});
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe("resolveMockState", () => {
  test("uses the server default mock mode", () => {
    expect(resolveMockState({ defaultMockMode: true }, false)).toEqual({
      showDevTools: false,
      isMockMode: true,
    });
  });

  test("shows dev tools from config", () => {
    expect(resolveMockState({ devTools: true }, false)).toEqual({
      showDevTools: true,
      isMockMode: false,
    });
  });

  test("keeps an explicit mock deep link without waiting for config", () => {
    expect(resolveMockState({ defaultMockMode: false }, true)).toEqual({
      showDevTools: false,
      isMockMode: true,
    });
  });

  test("preserves a manual mock toggle while config loads", () => {
    expect(resolveMockState(undefined, false, true).isMockMode).toBe(true);
  });

  test("stays in live mode for a plain page with no mock signals", () => {
    expect(resolveMockState({ defaultMockMode: false }, false)).toEqual({
      showDevTools: false,
      isMockMode: false,
    });
  });
});
