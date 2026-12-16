import { describe, expect, test } from "bun:test";
import { EmbedderError } from "../../src/embeddings/index.ts";
import {
  OPENAI_BACKOFF,
  OPENAI_BATCH_LIMIT,
  OPENAI_REQUEST_TIMEOUT_MS,
  backoffDelay,
  batchInputs,
  buildOpenAIEmbedder,
  defaultSleep,
} from "../../src/embeddings/openai.ts";

function jsonOk(vectors: number[][]): Response {
  return new Response(JSON.stringify({ data: vectors.map((embedding) => ({ embedding })) }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("backoffDelay", () => {
  test("matches the documented schedule", () => {
    expect(backoffDelay(0)).toBe(1_000);
    expect(backoffDelay(1)).toBe(2_000);
    expect(backoffDelay(2)).toBe(4_000);
    expect(backoffDelay(3)).toBe(8_000);
    expect(backoffDelay(4)).toBe(16_000);
  });

  test("caps at 30s", () => {
    expect(backoffDelay(10)).toBe(OPENAI_BACKOFF.capMs);
    expect(backoffDelay(100)).toBe(OPENAI_BACKOFF.capMs);
  });
});

describe("batchInputs", () => {
  test("splits at the OpenAI 96 cap", () => {
    const arr = Array.from({ length: 250 }, (_, i) => `s${i}`);
    const batches = batchInputs(arr);
    expect(batches.length).toBe(3);
    expect(batches[0]?.length).toBe(OPENAI_BATCH_LIMIT);
    expect(batches[1]?.length).toBe(OPENAI_BATCH_LIMIT);
    expect(batches[2]?.length).toBe(250 - 2 * OPENAI_BATCH_LIMIT);
  });

  test("custom limit honoured", () => {
    expect(batchInputs(["a", "b", "c", "d"], 2)).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  test("empty input → empty batches", () => {
    expect(batchInputs([])).toEqual([]);
  });
});

describe("buildOpenAIEmbedder", () => {
  test("posts to /v1/embeddings with bearer auth and json body", async () => {
    let captured: { url: string; init: RequestInit | undefined } | undefined;
    const fakeFetch: typeof fetch = async (input, init) => {
      captured = {
        url: typeof input === "string" ? input : input.toString(),
        init,
      };
      return jsonOk([[0.1, 0.2, 0.3, 0.4]]);
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "sk-test", model: "text-embedding-3-small", baseUrl: "https://example.com/" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    const [v] = await e.embed(["hello"]);
    expect(v).toBeInstanceOf(Float32Array);
    expect(captured?.url).toBe("https://example.com/v1/embeddings");
    const headers = captured?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test");
    expect(captured?.init?.method).toBe("POST");
    const body = JSON.parse(String(captured?.init?.body));
    expect(body.input).toEqual(["hello"]);
    expect(body.model).toBe("text-embedding-3-small");
    expect(e.dim).toBe(4);
  });

  test("default base URL is https://api.openai.com when none provided", async () => {
    let url = "";
    const fakeFetch: typeof fetch = async (input) => {
      url = typeof input === "string" ? input : input.toString();
      return jsonOk([[1, 0]]);
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "sk-test", model: "text-embedding-3-small" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    await e.embed(["a"]);
    expect(url).toBe("https://api.openai.com/v1/embeddings");
  });

  test("batches inputs at ≤ 96 per request", async () => {
    let calls = 0;
    const sizes: number[] = [];
    const fakeFetch: typeof fetch = async (_, init) => {
      calls++;
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      sizes.push(body.input.length);
      return jsonOk(body.input.map(() => [0, 1]));
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    const inputs = Array.from({ length: 250 }, (_, i) => `t${i}`);
    const out = await e.embed(inputs);
    expect(out.length).toBe(250);
    expect(calls).toBe(3);
    expect(sizes).toEqual([96, 96, 58]);
  });

  test("retries 429 with documented schedule", async () => {
    let attempts = 0;
    const sleepDelays: number[] = [];
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      if (attempts < 3) return new Response("rate limited", { status: 429 });
      return jsonOk([[1, 0]]);
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: fakeFetch,
        sleep: async (ms: number): Promise<void> => {
          sleepDelays.push(ms);
        },
      },
    );
    await e.embed(["x"]);
    expect(attempts).toBe(3);
    expect(sleepDelays).toEqual([1_000, 2_000]);
  });

  test("retries 500 then succeeds", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      if (attempts === 1) return new Response("oops", { status: 500 });
      return jsonOk([[1]]);
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    await e.embed(["x"]);
    expect(attempts).toBe(2);
  });

  test("non-retryable status (400) errors out immediately", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      return new Response("bad request", { status: 400 });
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    let err: unknown;
    try {
      await e.embed(["x"]);
    } catch (e2) {
      err = e2;
    }
    expect(err).toBeInstanceOf(EmbedderError);
    expect((err as Error).message).toContain("400");
    expect(attempts).toBe(1);
  });

  test("gives up after max attempts on persistent 503", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      return new Response("down", { status: 503 });
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    let err: unknown;
    try {
      await e.embed(["x"]);
    } catch (e2) {
      err = e2;
    }
    expect(err).toBeInstanceOf(EmbedderError);
    expect(attempts).toBe(OPENAI_BACKOFF.maxAttempts);
  });

  test("unreadable error response body still surfaces typed error", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller): void {
            controller.error(new Error("body broken"));
          },
        }),
        { status: 400 },
      );
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    let err: unknown;
    try {
      await e.embed(["x"]);
    } catch (e2) {
      err = e2;
    }
    expect(err).toBeInstanceOf(EmbedderError);
    expect((err as Error).message).toContain("<unreadable>");
  });

  test("network throw is retried as 5xx-equivalent then fails", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      throw new Error("ECONNRESET");
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    let err: unknown;
    try {
      await e.embed(["x"]);
    } catch (e2) {
      err = e2;
    }
    expect(err).toBeInstanceOf(EmbedderError);
    expect((err as Error).message).toContain("ECONNRESET");
    expect(attempts).toBe(OPENAI_BACKOFF.maxAttempts);
  });

  test("network throw retried then succeeds (covers retry-then-200 path)", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      if (attempts === 1) throw new Error("temp");
      return jsonOk([[1, 1]]);
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    await e.embed(["x"]);
    expect(attempts).toBe(2);
  });

  test("response with mismatched vector count rejects with EmbedderError", async () => {
    const fakeFetch: typeof fetch = async () => jsonOk([[1, 2]]);
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    let err: unknown;
    try {
      await e.embed(["a", "b"]);
    } catch (e2) {
      err = e2;
    }
    expect(err).toBeInstanceOf(EmbedderError);
    expect((err as Error).message).toContain("1");
    expect((err as Error).message).toContain("2");
  });

  test("embed([]) short-circuits before any HTTP call (LDn3)", async () => {
    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls++;
      return jsonOk([[1]]);
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    expect(await e.embed([])).toEqual([]);
    expect(calls).toBe(0);
  });

  test("response with fewer vectors than inputs rejects with EmbedderError", async () => {
    const fakeFetch: typeof fetch = async () => jsonOk([]);
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    let err: unknown;
    try {
      await e.embed(["a"]);
    } catch (e2) {
      err = e2;
    }
    expect(err).toBeInstanceOf(EmbedderError);
    expect((err as Error).message).toContain("0");
    expect((err as Error).message).toContain("1");
  });

  test("uses default sleep when none injected (covers defaultSleep)", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      if (attempts === 1) return new Response("rate", { status: 429 });
      return jsonOk([[1, 2, 3]]);
    };
    const realSetTimeout = globalThis.setTimeout;
    Object.assign(globalThis, {
      setTimeout: (cb: () => void): unknown => realSetTimeout(cb, 1),
    });
    try {
      const e = buildOpenAIEmbedder({ apiKey: "k", model: "m" }, { fetch: fakeFetch });
      await e.embed(["x"]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(attempts).toBe(2);
  });

  test("dim is set on first response and stays stable", async () => {
    const fakeFetch: typeof fetch = async (_, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      return jsonOk(body.input.map(() => [1, 2, 3, 4, 5]));
    };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: fakeFetch, sleep: async () => undefined },
    );
    expect(e.dim).toBe(0);
    await e.embed(["hello"]);
    expect(e.dim).toBe(5);
    await e.embed(["bye"]);
    expect(e.dim).toBe(5);
  });
});

async function failure(work: Promise<unknown>): Promise<Error> {
  try {
    await work;
  } catch (e) {
    if (e instanceof Error) return e;
    throw new Error(`rejected with a non-error: ${String(e)}`);
  }
  throw new Error("expected a rejection");
}

function silentUntilAborted(attempts: { count: number }): typeof fetch {
  return (_input, init) => {
    attempts.count++;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) return;
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
        once: true,
      });
    });
  };
}

describe("replies that are not what the API promises", () => {
  async function replyFailure(
    reply: () => Response,
    texts = ["a", "b"],
  ): Promise<{ error: Error; attempts: number }> {
    let attempts = 0;
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: async () => {
          attempts++;
          return reply();
        },
        sleep: async () => undefined,
      },
    );
    return { error: await failure(e.embed(texts)), attempts };
  }

  test("an HTML page with status 200 is an EmbedderError", async () => {
    const { error, attempts } = await replyFailure(
      () =>
        new Response("<html><body>Gateway login</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings reply is not JSON");
    expect(attempts).toBe(1);
  });

  test("an empty object is an EmbedderError", async () => {
    const { error } = await replyFailure(() => new Response("{}", { status: 200 }));
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings reply does not have the expected shape");
  });

  test("an embedding that is not a list of numbers is an EmbedderError", async () => {
    const { error } = await replyFailure(
      () =>
        new Response(JSON.stringify({ data: [{ embedding: "1,2" }, { embedding: [1, 2] }] }), {
          status: 200,
        }),
    );
    expect(error.message).toBe("OpenAI embeddings reply does not have the expected shape");
  });

  test("too few vectors is an EmbedderError", async () => {
    const { error } = await replyFailure(() => jsonOk([[1, 2]]), ["a", "b", "c"]);
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings response had 1 vectors for 3 inputs");
  });

  test("vectors of different lengths in one reply are an EmbedderError", async () => {
    const { error } = await replyFailure(() =>
      jsonOk([
        [1, 2, 3],
        [1, 2],
      ]),
    );
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe(
      "OpenAI embeddings response had vectors of lengths 3, 2, expected 3",
    );
  });

  test("empty vectors are an EmbedderError", async () => {
    const { error } = await replyFailure(() => jsonOk([[], []]));
    expect(error.message).toBe(
      "OpenAI embeddings response had vectors of lengths 0, expected a positive length",
    );
  });

  test("vectors of another length than the learned dimension are an EmbedderError", async () => {
    let length = 4;
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: async (_, init) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] };
          return jsonOk(body.input.map(() => Array.from({ length }, () => 1)));
        },
        sleep: async () => undefined,
      },
    );
    await e.embed(["first"]);
    expect(e.dim).toBe(4);
    length = 3;
    const error = await failure(e.embed(["second"]));
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings response had vectors of lengths 3, expected 4");
    expect(e.dim).toBe(4);
  });
});

describe("time limit per attempt", () => {
  test("the default limit is 60 s", () => {
    expect(OPENAI_REQUEST_TIMEOUT_MS).toBe(60_000);
  });

  test("a request that never answers runs out of time, is retried, then fails", async () => {
    const attempts = { count: 0 };
    const sleeps: number[] = [];
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: silentUntilAborted(attempts),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        timeoutMs: 5,
      },
    );
    const error = await failure(e.embed(["x"]));
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings failed after retries: no reply within 5 ms");
    expect(attempts.count).toBe(OPENAI_BACKOFF.maxAttempts);
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  test("a request that times out once and then answers succeeds", async () => {
    let attempts = 0;
    const silent = silentUntilAborted({ count: 0 });
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: (input, init) => {
          attempts++;
          return attempts === 1 ? silent(input, init) : Promise.resolve(jsonOk([[1, 2]]));
        },
        sleep: async () => undefined,
        timeoutMs: 5,
      },
    );
    expect(await e.embed(["x"])).toEqual([Float32Array.from([1, 2])]);
    expect(attempts).toBe(2);
  });

  test("a body that stops arriving is a network failure and is retried", async () => {
    let attempts = 0;
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: async () => {
          attempts++;
          if (attempts > 1) return jsonOk([[1]]);
          return new Response(
            new ReadableStream({
              start(controller): void {
                controller.error(new Error("connection reset mid-body"));
              },
            }),
            { status: 200 },
          );
        },
        sleep: async () => undefined,
      },
    );
    expect(await e.embed(["x"])).toEqual([Float32Array.from([1])]);
    expect(attempts).toBe(2);
  });
});

describe("a stop signal ends a request at once", () => {
  test("aborting while the request is pending rejects without another attempt", async () => {
    const attempts = { count: 0 };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: silentUntilAborted(attempts), sleep: async () => undefined },
    );
    const stop = new AbortController();
    const pending = failure(e.embed(["x"], stop.signal));
    expect(attempts.count).toBe(1);
    stop.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings request stopped");
    expect(attempts.count).toBe(1);
  });

  test("an aborted signal sends nothing", async () => {
    const attempts = { count: 0 };
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: silentUntilAborted(attempts), sleep: async () => undefined },
    );
    const stop = new AbortController();
    stop.abort();
    const error = await failure(e.embed(["x"], stop.signal));
    expect(error.message).toBe("OpenAI embeddings request stopped");
    expect(attempts.count).toBe(0);
  });

  test("aborting during the backoff ends the wait and sends nothing more", async () => {
    let attempts = 0;
    let sleeping: () => void = () => undefined;
    const asleep = new Promise<void>((resolve) => {
      sleeping = resolve;
    });
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: async () => {
          attempts++;
          return new Response("down", { status: 503 });
        },
        sleep: () => {
          sleeping();
          return new Promise<void>(() => undefined);
        },
      },
    );
    const stop = new AbortController();
    const pending = failure(e.embed(["x"], stop.signal));
    await asleep;
    stop.abort();
    expect((await pending).message).toBe("OpenAI embeddings request stopped");
    expect(attempts).toBe(1);
  });

  test("a signal that is never aborted changes nothing", async () => {
    let attempts = 0;
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: async () => {
          attempts++;
          if (attempts === 1) return new Response("busy", { status: 429 });
          return jsonOk([[1, 0]]);
        },
        sleep: async () => undefined,
      },
    );
    const stop = new AbortController();
    expect(await e.embed(["x"], stop.signal)).toEqual([Float32Array.from([1, 0])]);
    expect(attempts).toBe(2);
  });
});

describe("defaultSleep", () => {
  test("resolves after its delay", async () => {
    await defaultSleep(0);
    expect(true).toBe(true);
  });

  test("resolves at once for a signal already aborted", async () => {
    const stop = new AbortController();
    stop.abort();
    await defaultSleep(OPENAI_BACKOFF.capMs, stop.signal);
    expect(stop.signal.aborted).toBe(true);
  });

  test("resolves when its signal aborts", async () => {
    const stop = new AbortController();
    const slept = defaultSleep(OPENAI_BACKOFF.capMs, stop.signal);
    stop.abort();
    await slept;
    expect(stop.signal.aborted).toBe(true);
  });
});

function stalledBody(status: number, attempts: { count: number }, started?: () => void) {
  const stalled: typeof fetch = async (_input, init) => {
    attempts.count++;
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode('{"error": "partial'));
        signal?.addEventListener(
          "abort",
          () => controller.error(new DOMException("aborted", "AbortError")),
          { once: true },
        );
        started?.();
      },
    });
    return new Response(body, { status });
  };
  return stalled;
}

describe("a body that never finishes", () => {
  test("a stalled error body runs out of time and gets the full retry schedule", async () => {
    const attempts = { count: 0 };
    const sleeps: number[] = [];
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: stalledBody(400, attempts),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        timeoutMs: 5,
      },
    );
    const error = await failure(e.embed(["x"]));
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings failed after retries: no reply within 5 ms");
    expect(attempts.count).toBe(OPENAI_BACKOFF.maxAttempts);
    expect(sleeps).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  test("a stalled 2xx body runs out of time and is retried", async () => {
    const attempts = { count: 0 };
    const stalled = stalledBody(200, attempts);
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      {
        fetch: (input, init) =>
          attempts.count === 0 ? stalled(input, init) : Promise.resolve(jsonOk([[1, 2]])),
        sleep: async () => undefined,
        timeoutMs: 5,
      },
    );
    expect(await e.embed(["x"])).toEqual([Float32Array.from([1, 2])]);
    expect(attempts.count).toBe(1);
  });

  test("a stop while an error body is read is a cancellation, with no retry", async () => {
    const attempts = { count: 0 };
    const reading = gateOpened();
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: stalledBody(400, attempts, reading.open), sleep: async () => undefined },
    );
    const stop = new AbortController();
    const pending = failure(e.embed(["x"], stop.signal));
    await reading.wait;
    stop.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe("OpenAI embeddings request stopped");
    expect(attempts.count).toBe(1);
  });

  test("a real server that sends error headers and never finishes the body is retried", async () => {
    let received = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch() {
        received++;
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new TextEncoder().encode("partial error"));
          },
        });
        return new Response(body, { status: 400 });
      },
    });
    try {
      const e = buildOpenAIEmbedder(
        { apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${server.port}` },
        { sleep: async () => undefined, timeoutMs: 50 },
      );
      const error = await failure(e.embed(["x"]));
      expect(error.message).toBe("OpenAI embeddings failed after retries: no reply within 50 ms");
      expect(received).toBe(OPENAI_BACKOFF.maxAttempts);
    } finally {
      server.stop(true);
    }
  });
});

function gateOpened(): { readonly wait: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe("values a vector or a limit cannot take", () => {
  test("a component too large for a 32-bit float is an EmbedderError", async () => {
    const e = buildOpenAIEmbedder(
      { apiKey: "k", model: "m" },
      { fetch: async () => jsonOk([[1e39, 0.5]]), sleep: async () => undefined },
    );
    const error = await failure(e.embed(["x"]));
    expect(error).toBeInstanceOf(EmbedderError);
    expect(error.message).toBe(
      "OpenAI embeddings response had a vector component that is not a finite 32-bit float",
    );
    expect(e.dim).toBe(0);
  });

  test("a time limit that is not a positive number is refused before any request", () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        buildOpenAIEmbedder(
          { apiKey: "k", model: "m" },
          { timeoutMs, fetch: async () => jsonOk([]) },
        ),
      ).toThrow(RangeError);
    }
  });
});
