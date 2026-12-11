import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, apiFetch } from "./apiClient";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("apiFetch", () => {
  test("retries a structured 429 using Retry-After", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: "Bandcamp is limiting requests.",
            code: "BANDCAMP_RATE_LIMITED",
            source: "bandcamp",
            retryAfterSeconds: 3,
          }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const delays: number[] = [];
    const result = await apiFetch<{ ok: boolean }>("/api/test", {
      retries: 1,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result).toEqual({ ok: true });
    expect(delays).toEqual([3000]);
    expect(calls).toBe(2);
  });

  test("does not retry ordinary 400 responses", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ error: "Invalid URL" }), { status: 400 });
    }) as unknown as typeof fetch;

    try {
      await apiFetch("/api/test", { retries: 2, sleepFn: async () => {} });
      throw new Error("expected ApiError");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(400);
    }
    expect(calls).toBe(1);
  });

  test("reports retry events to the UI", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls === 1
        ? new Response("unavailable", { status: 503 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const events: number[] = [];
    await apiFetch("/api/test", {
      retries: 1,
      sleepFn: async () => {},
      onRetry: (event) => events.push(event.attempt),
    });

    expect(events).toEqual([1]);
  });
});
