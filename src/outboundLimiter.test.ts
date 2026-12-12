import { describe, expect, test } from "bun:test";
import {
  BandcampRateLimitError,
  BandcampResponseTooLargeError,
  BandcampUpstreamError,
  OutboundLimiter,
  OutboundQueueFullError,
  OutboundTimeoutError,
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

  test("rejects a queue overflow without starting another task", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter({
      ...limiterOptions(clock),
      maxConcurrent: 1,
      maxQueueSize: 1,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = limiter.run(async () => { await gate; });
    const queued = limiter.run(async () => {});

    await expect(limiter.run(async () => {})).rejects.toBeInstanceOf(OutboundQueueFullError);
    release();
    await Promise.all([first, queued]);
  });

  test("removes and rejects a queued task when its signal aborts", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter({
      ...limiterOptions(clock),
      maxConcurrent: 1,
      maxQueueSize: 1,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = limiter.run(async () => { await gate; });
    const controller = new AbortController();
    let canceledTaskStarted = false;
    const canceled = limiter.run(async () => {
      canceledTaskStarted = true;
    }, { signal: controller.signal });
    controller.abort();
    await expect(canceled).rejects.toThrow("aborted");

    let nextTaskStarted = false;
    const next = limiter.run(async () => {
      nextTaskStarted = true;
    });
    release();
    await Promise.all([first, next]);

    expect(canceledTaskStarted).toBe(false);
    expect(nextTaskStarted).toBe(true);
  });

  test("rejects an already-aborted call and aborts active work", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter(limiterOptions(clock));
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    let calls = 0;
    await expect(limiter.run(async () => { calls++; }, {
      signal: alreadyAborted.signal,
    })).rejects.toThrow("aborted");
    expect(calls).toBe(0);

    const controller = new AbortController();
    let observedAbort = false;
    const running = limiter.run(async (signal) => {
      signal.addEventListener("abort", () => { observedAbort = true; });
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    }, { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow("aborted");
    expect(observedAbort).toBe(true);
  });

  test("times out a running task and passes abortion to it", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter(limiterOptions(clock));
    let observedSignal: AbortSignal | undefined;
    const running = limiter.run(async (signal) => {
      observedSignal = signal;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    }, { timeoutMs: 10 });

    await expect(running).rejects.toBeInstanceOf(OutboundTimeoutError);
    expect(observedSignal?.aborted).toBe(true);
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

  test("times out fetch headers and retries within the attempt budget", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 1 });
    let calls = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      if (calls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }
      return new Response("ok");
    }) as unknown as typeof fetch;

    const response = await fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { timeoutMs: 10 }
    );
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("propagates caller cancellation without retrying", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 4 });
    const controller = new AbortController();
    const reason = new Error("client disconnected");
    let calls = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;

    const pending = fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { signal: controller.signal }
    );
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(calls).toBe(1);
  });

  test("cancels retry backoff promptly", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 4 });
    limiter.updateOptionsForTests({
      sleep: (_ms, signal) => new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
    });
    const controller = new AbortController();
    const reason = new Error("client disconnected during backoff");
    const fetchImpl = (async () => new Response("error", { status: 500 })) as unknown as typeof fetch;
    const pending = fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { signal: controller.signal }
    );
    await Promise.resolve();
    await Promise.resolve();
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  test("bounds the overall retry deadline even with a long Retry-After", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 10 });
    limiter.updateOptionsForTests({
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    });
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response("limited", { status: 429, headers: { "Retry-After": "10" } });
    }) as unknown as typeof fetch;

    await expect(fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { deadlineMs: 20 }
    )).rejects.toThrow("deadline exceeded");
    expect(calls).toBe(1);
  });

  test("bounds retries that repeatedly fail with network errors", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 100 });
    limiter.updateOptionsForTests({
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    });
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      throw new Error("network down");
    }) as unknown as typeof fetch;

    await expect(fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { deadlineMs: 20 }
    )).rejects.toBeInstanceOf(BandcampUpstreamError);
    expect(calls).toBeLessThan(100);
  });

  test("cancels a queued fetch when the overall deadline expires", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxConcurrent: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = limiter.run(async () => {
      await gate;
      return new Response("first");
    });
    let secondFetchCalls = 0;
    const fetchImpl = (async () => {
      secondFetchCalls++;
      return new Response("ok");
    }) as unknown as typeof fetch;
    const pending = fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { deadlineMs: 10 }
    );
    await expect(pending).rejects.toThrow("deadline exceeded");
    expect(secondFetchCalls).toBe(0);
    release();
    await first;
  });

  test("holds the concurrency slot until the response body is consumed", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({
      ...limiterOptions(clock),
      maxConcurrent: 1,
    });
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    let bodyRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { bodyRead = resolve; });
    const firstResponse = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
      },
      pull() {
        bodyRead();
      },
    }));
    let calls = 0;
    const fetchImpl = (async () => ++calls === 1 ? firstResponse : new Response("second")) as unknown as typeof fetch;

    const first = fetchWithRetry(limiter, "https://bandcamp.com/first", {}, fetchImpl);
    await readStarted;
    const second = fetchWithRetry(limiter, "https://bandcamp.com/second", {}, fetchImpl);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);

    bodyController.enqueue(new TextEncoder().encode("complete"));
    bodyController.close();
    expect(await (await first).text()).toBe("complete");
    expect(await (await second).text()).toBe("second");
    expect(calls).toBe(2);
  });

  test("times out and cancels a stalled body before releasing its slot", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({
      ...limiterOptions(clock),
      maxConcurrent: 1,
    });
    let bodyCanceled = false;
    let bodyRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { bodyRead = resolve; });
    const stalled = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
      },
      pull() {
        bodyRead();
      },
      cancel() {
        bodyCanceled = true;
      },
    }));
    let calls = 0;
    const fetchImpl = (async () => ++calls === 1 ? stalled : new Response("second")) as unknown as typeof fetch;

    await expect(fetchWithRetry(
      limiter, "https://bandcamp.com/first", {}, fetchImpl, { timeoutMs: 15 }
    )).rejects.toBeInstanceOf(OutboundTimeoutError);
    await readStarted;
    expect(bodyCanceled).toBe(true);
    const second = await fetchWithRetry(limiter, "https://bandcamp.com/second", {}, fetchImpl);
    expect(await second.text()).toBe("second");
    expect(calls).toBe(2);
  });

  test("cancels an in-flight body read when the caller aborts", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({
      ...limiterOptions(clock),
      maxConcurrent: 1,
    });
    let bodyCanceled = false;
    let bodyRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { bodyRead = resolve; });
    const stalled = new Response(new ReadableStream<Uint8Array>({
      pull() {
        bodyRead();
      },
      cancel() {
        bodyCanceled = true;
      },
    }));
    const fetchImpl = (async () => stalled) as unknown as typeof fetch;
    const controller = new AbortController();
    const reason = new Error("client disconnected while reading");
    const pending = fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { signal: controller.signal }
    );
    await readStarted;
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(bodyCanceled).toBe(true);
  });

  test("rejects an oversized buffered response without retrying", async () => {
    const clock = fakeClock();
    const limiter = new OutboundLimiter<Response>({ ...limiterOptions(clock), maxRetries: 3 });
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response("too large");
    }) as unknown as typeof fetch;

    await expect(fetchWithRetry(
      limiter, "https://bandcamp.com/test", {}, fetchImpl, { maxResponseBytes: 3 }
    )).rejects.toBeInstanceOf(BandcampResponseTooLargeError);
    expect(calls).toBe(1);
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
