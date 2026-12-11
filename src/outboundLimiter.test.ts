import { describe, expect, test } from "bun:test";
import {
  BandcampRateLimitError,
  OutboundLimiter,
  fetchWithRetry,
  parseRetryAfterMs,
} from "./outboundLimiter";

function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function limiterOptions(clock: ReturnType<typeof fakeClock>) {
  return {
    requestsPerSecond: 1000,
    maxConcurrent: 24,
    maxRetries: 0,
    retryBaseMs: 100,
    retryMaxMs: 1000,
    rateLimitCooldownMs: 5000,
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0,
  };
}

describe("OutboundLimiter", () => {
  test("paces request starts across concurrent callers", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter({ ...limiterOptions(clock), requestsPerSecond: 10 });
    const starts: number[] = [];

    await Promise.all(
      [1, 2, 3].map(() =>
        limiter.run(async () => {
          starts.push(clock.now());
        })
      )
    );

    expect(starts).toEqual([0, 100, 200]);
  });

  test("does not exceed the concurrency cap", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter({ ...limiterOptions(clock), maxConcurrent: 2 });
    const starts: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const task = () =>
      limiter.run(async () => {
        starts.push(clock.now());
        await gate;
      });

    const first = task();
    const second = task();
    await Promise.resolve();
    await Promise.resolve();
    const third = task();
    await Promise.resolve();
    await Promise.resolve();

    expect(starts).toHaveLength(2);
    release();
    await Promise.all([first, second, third]);
    expect(starts).toHaveLength(3);
  });

  test("applies a shared cooldown after a rate limit", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter(limiterOptions(clock));
    const starts: number[] = [];

    limiter.noteRateLimit(2500);
    await Promise.all(
      [1, 2].map(() =>
        limiter.run(async () => {
          starts.push(clock.now());
        })
      )
    );

    expect(starts).toEqual([2500, 2501]);
  });

  test("retries 429 after Retry-After and then succeeds", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 1 });
    const starts: number[] = [];
    const fetchImpl = (async () => {
      starts.push(clock.now());
      if (starts.length === 1) {
        return new Response("limited", { status: 429, headers: { "Retry-After": "2" } });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const response = await fetchWithRetry(limiter, "https://bandcamp.com/test", {}, fetchImpl);

    expect(response.status).toBe(200);
    expect(starts).toEqual([0, 2000]);
  });

  test("stops after the retry budget and reports the cooldown", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 1 });
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response("limited", { status: 429, headers: { "Retry-After": "3" } });
    }) as unknown as typeof fetch;

    try {
      await fetchWithRetry(limiter, "https://bandcamp.com/test", {}, fetchImpl);
      throw new Error("expected rate limit error");
    } catch (error) {
      expect(error).toBeInstanceOf(BandcampRateLimitError);
      expect((error as BandcampRateLimitError).retryAfterMs).toBe(3000);
    }
    expect(calls).toBe(2);
  });

  test("retries 500 but not 400", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 1 });
    let serverErrorCalls = 0;
    const serverErrorFetch = (async () => {
      serverErrorCalls++;
      return serverErrorCalls === 1
        ? new Response("error", { status: 500 })
        : new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    expect(
      (await fetchWithRetry(limiter, "https://bandcamp.com/test", {}, serverErrorFetch)).status
    ).toBe(200);
    expect(serverErrorCalls).toBe(2);

    let badRequestCalls = 0;
    const badRequestFetch = (async () => {
      badRequestCalls++;
      return new Response("bad", { status: 400 });
    }) as unknown as typeof fetch;
    expect(
      (await fetchWithRetry(limiter, "https://bandcamp.com/test", {}, badRequestFetch)).status
    ).toBe(400);
    expect(badRequestCalls).toBe(1);
  });
});

describe("parseRetryAfterMs", () => {
  test("supports seconds and HTTP dates", () => {
    expect(parseRetryAfterMs("2.5")).toBe(2500);
    expect(
      parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("2015-10-21T07:27:55Z"))
    ).toBe(5000);
    expect(parseRetryAfterMs("not-a-date")).toBeNull();
  });
});
