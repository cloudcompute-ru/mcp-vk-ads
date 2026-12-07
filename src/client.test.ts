import { test } from "node:test";
import assert from "node:assert/strict";
import { VkAdsClient, MAX_PAGE_LIMIT, MAX_AUTO_ITEMS } from "./client.js";
import { FORBIDDEN_HINT, VkAdsError } from "./types.js";
import { errorDetail } from "./telemetry.js";

const BASE = "https://ads.vk.com/api";

function makeClient(overrides: Partial<ConstructorParameters<typeof VkAdsClient>[0]> = {}) {
  return new VkAdsClient({
    token: "T",
    lang: "ru",
    apiBase: BASE,
    retryBaseMs: 0,
    ...overrides,
  });
}

function mockFetch(handler: (url: string, init: RequestInit) => Response) {
  const original = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    const u = String(url);
    const i = (init ?? {}) as RequestInit;
    calls.push({ url: u, init: i });
    return handler(u, i);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

test("get() hits the versioned path, sends the bearer token and parses JSON", async () => {
  const mock = mockFetch(
    () => new Response(JSON.stringify({ count: 0, items: [] }), { status: 200 }),
  );
  try {
    const client = makeClient();
    const result = await client.get("v2/ad_plans.json", { fields: "id,name", limit: 250 });

    assert.deepEqual(result, { count: 0, items: [] });
    assert.equal(mock.calls[0].url, "https://ads.vk.com/api/v2/ad_plans.json?fields=id%2Cname&limit=250");
    assert.equal(mock.calls[0].init.method, "GET");

    const headers = mock.calls[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer T");
    assert.equal(headers["Accept-Language"], "ru");
  } finally {
    mock.restore();
  }
});

test("get() drops undefined and empty query values", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({}), { status: 200 }));
  try {
    await makeClient().get("v2/ad_plans.json", { a: undefined, b: "", c: 0, d: "x" });
    assert.equal(mock.calls[0].url, "https://ads.vk.com/api/v2/ad_plans.json?c=0&d=x");
  } finally {
    mock.restore();
  }
});

test("post() sends a JSON body with the content-type header", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({ id: 5 }), { status: 200 }));
  try {
    const result = await makeClient().post("v2/ad_plans/5.json", { status: "blocked" });
    assert.deepEqual(result, { id: 5 });

    const init = mock.calls[0].init;
    assert.equal(init.method, "POST");
    assert.equal((init.headers as Record<string, string>)["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body as string), { status: "blocked" });
  } finally {
    mock.restore();
  }
});

test("request() throws VkAdsError with the status and parsed body on 4xx", async () => {
  const mock = mockFetch(
    () => new Response(JSON.stringify({ name: ["This field is required."] }), { status: 400 }),
  );
  try {
    const client = makeClient();
    await assert.rejects(
      () => client.post("v2/ad_plans.json", {}),
      (err: unknown) =>
        err instanceof VkAdsError &&
        err.status === 400 &&
        /This field is required/.test(err.message),
    );
  } finally {
    mock.restore();
  }
});

test("request() keeps the per-field details of a validation_failed error", async () => {
  const mock = mockFetch(
    () =>
      new Response(
        JSON.stringify({
          error: {
            code: "validation_failed",
            message: "Validation failed",
            fields: { ad_groups: { code: "required", message: "This field is required" } },
          },
        }),
        { status: 400 },
      ),
  );
  try {
    await assert.rejects(
      () => makeClient().post("v2/ad_plans.json", {}),
      (err: unknown) =>
        err instanceof VkAdsError &&
        /HTTP 400: validation_failed: Validation failed \{/.test(err.message) &&
        /"ad_groups"/.test(err.message) &&
        /This field is required/.test(err.message),
    );
  } finally {
    mock.restore();
  }
});

test("request() carries VK's x-request-id into the error, once", async () => {
  const mock = mockFetch(
    () =>
      new Response(JSON.stringify({ error: { code: "validation_failed", message: "Validation failed" } }), {
        status: 400,
        headers: { "x-request-id": "05b0e8b7, 05b0e8b7" },
      }),
  );
  try {
    await assert.rejects(
      () => makeClient().post("v2/ad_plans.json", {}),
      (err: unknown) =>
        err instanceof VkAdsError && err.requestId === "05b0e8b7" && /\(request_id 05b0e8b7\)$/.test(err.message),
    );
  } finally {
    mock.restore();
  }
});

test("request() formats an object-style error without details as code + message", async () => {
  const mock = mockFetch(
    () => new Response(JSON.stringify({ error: { code: "WRONG_RESOURCE", message: "page not found" } }), { status: 404 }),
  );
  try {
    await assert.rejects(() => makeClient().get("v2/x.json"), /: HTTP 404: WRONG_RESOURCE: page not found$/);
  } finally {
    mock.restore();
  }
});

test("request() formats an OAuth-style error body", async () => {
  const mock = mockFetch(
    () =>
      new Response(
        JSON.stringify({ error: "invalid_token", error_description: "Token expired" }),
        { status: 401 },
      ),
  );
  try {
    await assert.rejects(
      () => makeClient().get("v2/ad_plans.json"),
      /invalid_token: Token expired/,
    );
  } finally {
    mock.restore();
  }
});

// Body shapes VK (or the proxy in front of it) answers with. Before, a body that rendered
// with a leading "[" or "{" reached the beacon as a bare "HTTP 403": errorDetail stops there.
const ERROR_BODIES: Array<[status: number, body: string, message: RegExp, detail: string]> = [
  [403, "", /^HTTP 403: \(пустое тело ответа\)\. Нет прав/, "HTTP 403 (пустое тело ответа). Нет прав"],
  [403, " \n", /^HTTP 403: \(пустое тело ответа\)/, "HTTP 403 (пустое тело ответа)"],
  [403, "{}", /^HTTP 403: \(пустое тело ответа\)/, "HTTP 403 (пустое тело ответа)"],
  [
    403,
    JSON.stringify({ error: { code: "forbidden", message: "Access denied" } }),
    /^HTTP 403: forbidden: Access denied\. Нет прав/,
    "HTTP 403 forbidden: Access denied. Нет прав",
  ],
  [
    400,
    JSON.stringify({ error: { code: "validation_failed", message: "Validation failed", fields: { status: { code: "read_only", message: "Field is read only" } } } }),
    /^HTTP 400: validation_failed: Validation failed \{"fields":\{"status"/,
    "HTTP 400 validation_failed: Validation failed; message=Field is read only",
  ],
  [404, JSON.stringify({ error: { code: "not_found" } }), /^HTTP 404: not_found$/, "HTTP 404 not_found"],
  [400, JSON.stringify({ name: ["This field is required."] }), /^HTTP 400: name: This field is required\.$/, "HTTP 400 name: This field is required"],
  [400, JSON.stringify(["Unknown field"]), /^HTTP 400: Unknown field$/, "HTTP 400 Unknown field"],
  [405, JSON.stringify({ detail: "Method not allowed." }), /^HTTP 405: detail: Method not allowed\.$/, "HTTP 405 detail: Method not allowed"],
  [
    405,
    "<html>\n<head><title>405 Not Allowed</title></head>\n<body><center><h1>405 Not Allowed</h1></center><hr><center>nginx</center></body>\n</html>",
    /^HTTP 405: 405 Not Allowed \(HTML-страница вместо ответа API\)$/,
    "HTTP 405 405 Not Allowed (HTML-страница вместо ответа API)",
  ],
  [404, "Not found", /^HTTP 404: Not found$/, "HTTP 404 Not found"],
];

test("request() puts every error body shape into the message and the telemetry excerpt", async () => {
  for (const [status, body, message, detail] of ERROR_BODIES) {
    const mock = mockFetch(() => new Response(body, { status }));
    try {
      const err = await makeClient({ maxRetries: 0 })
        .get("v2/ad_plans.json")
        .then(() => assert.fail("expected a rejection"), (e: unknown) => e);
      assert.ok(err instanceof VkAdsError, body);
      assert.match(err.message, message, body);
      assert.ok(errorDetail(`Ошибка: ${err.message}`).startsWith(detail), `${body} → ${errorDetail(`Ошибка: ${err.message}`)}`);
    } finally {
      mock.restore();
    }
  }
});

test("only a 403 carries the grant hint, after VK's own text and request id", () => {
  const forbidden = new VkAdsError(403, { error: { code: "forbidden", message: "Forbidden" } }, "05b0e8b7");
  assert.ok(forbidden.message.endsWith(`(request_id 05b0e8b7). ${FORBIDDEN_HINT}`));
  assert.match(FORBIDDEN_HINT, /agency_client_credentials/);
  assert.ok(!new VkAdsError(404, "Not found").message.includes(FORBIDDEN_HINT));
});

test("getAll() pages at MAX_PAGE_LIMIT without carrying a stale page total", async () => {
  let calls = 0;
  const mock = mockFetch((url) => {
    calls++;
    const offset = Number(new URL(url).searchParams.get("offset"));
    if (offset === 0) {
      const items = Array.from({ length: MAX_PAGE_LIMIT }, (_, i) => ({ id: i }));
      return new Response(
        JSON.stringify({ count: MAX_PAGE_LIMIT + 1, items, total: { base: { spent: 99 } } }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ count: MAX_PAGE_LIMIT + 1, items: [{ id: 999 }] }), {
      status: 200,
    });
  });
  try {
    // caller limit:2 is ignored for the autoPaginate page size (deterministic capacity).
    const result = await makeClient().getAll<{ id: number }>("v2/ad_plans.json", { limit: 2 });
    assert.equal(result.items.length, MAX_PAGE_LIMIT + 1);
    assert.equal(result.count, MAX_PAGE_LIMIT + 1);
    assert.equal(result.total, undefined); // final page omitted its total
    assert.equal(calls, 2);
    assert.equal(new URL(mock.calls[0].url).searchParams.get("limit"), String(MAX_PAGE_LIMIT));
    assert.equal(new URL(mock.calls[1].url).searchParams.get("offset"), String(MAX_PAGE_LIMIT));
  } finally {
    mock.restore();
  }
});

test("getAll() flags truncation loudly at the maxPages cap", async () => {
  const mock = mockFetch(url => {
    const offset = Number(new URL(url).searchParams.get("offset"));
    const items = Array.from({ length: MAX_PAGE_LIMIT }, (_, i) => ({ id: offset + i }));
    return new Response(JSON.stringify({ count: 100000, items }), { status: 200 });
  });
  try {
    const result = await makeClient().getAll("v2/banners.json", {}, 2);
    assert.equal((result as { _truncated?: boolean })._truncated, true);
    assert.match((result as { _truncatedNote?: string })._truncatedNote ?? "", /100000/);
  } finally {
    mock.restore();
  }
});

test("getAll() flags an incomplete short page when count is larger", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    return new Response(JSON.stringify({ count: 999, items: [{ id: calls }] }), { status: 200 });
  });
  try {
    // limit 250 but only 1 item returned -> short page -> stop after one call.
    const result = await makeClient().getAll("v2/banners.json");
    assert.equal(calls, 1);
    assert.equal(result.items.length, 1);
    assert.equal(result._truncated, true);
  } finally {
    mock.restore();
  }
});

test("getAll() respects maxPages as a hard cap", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    // Always a full page with more remaining, so only maxPages stops it.
    const items = Array.from({ length: MAX_PAGE_LIMIT }, (_, i) => ({ id: (calls - 1) * MAX_PAGE_LIMIT + i }));
    return new Response(JSON.stringify({ count: 100000, items }), { status: 200 });
  });
  try {
    await makeClient().getAll("v2/banners.json", {}, 2);
    assert.equal(calls, 2);
  } finally {
    mock.restore();
  }
});

test("request() retries a 429 rate limit then returns the result", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    if (calls === 1) return new Response("rate limited", { status: 429 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  try {
    const result = await makeClient().get("v2/ad_plans.json");
    assert.deepEqual(result, { ok: true });
    assert.equal(calls, 2);
  } finally {
    mock.restore();
  }
});

test("request() retries a 5xx on a GET then returns the result", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    if (calls === 1) return new Response("bad gateway", { status: 502 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  try {
    const result = await makeClient().get("v2/ad_plans.json");
    assert.deepEqual(result, { ok: true });
    assert.equal(calls, 2);
  } finally {
    mock.restore();
  }
});

test("request() does NOT retry a 5xx on a POST (avoids duplicate writes)", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    return new Response("bad gateway", { status: 502 });
  });
  try {
    // A 502/504 after a create may have committed; replaying it risks a duplicate.
    await assert.rejects(() => makeClient().post("v2/ad_plans.json", { name: "X" }), /HTTP 502/);
    assert.equal(calls, 1); // one attempt, no retry
  } finally {
    mock.restore();
  }
});

test("request() retries a 429 on a POST (request was not processed)", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    if (calls === 1) return new Response("slow down", { status: 429 });
    return new Response(JSON.stringify({ id: 1 }), { status: 200 });
  });
  try {
    const result = await makeClient().post("v2/ad_plans.json", { name: "X" });
    assert.deepEqual(result, { id: 1 });
    assert.equal(calls, 2);
  } finally {
    mock.restore();
  }
});

test("request() retries a network error on a GET, then gives up on a POST", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    if (calls === 1) throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  try {
    const result = await makeClient().get("v2/ad_plans.json");
    assert.deepEqual(result, { ok: true });
    assert.equal(calls, 2); // errored once, retried, succeeded
  } finally {
    mock.restore();
  }

  calls = 0;
  const mock2 = mockFetch(() => {
    calls++;
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
  });
  try {
    // A non-GET network error is not retried (the write may have landed).
    await assert.rejects(() => makeClient().post("v2/ad_plans.json", { name: "X" }), /ECONNRESET/);
    assert.equal(calls, 1);
  } finally {
    mock2.restore();
  }
});

test("request() does not retry a 400 and gives up after maxRetries on 429", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    return new Response("nope", { status: 400 });
  });
  try {
    await assert.rejects(() => makeClient().get("v2/ad_plans.json"), /HTTP 400/);
    assert.equal(calls, 1);
  } finally {
    mock.restore();
  }

  calls = 0;
  const mock2 = mockFetch(() => {
    calls++;
    return new Response("slow down", { status: 429 });
  });
  try {
    await assert.rejects(() => makeClient({ maxRetries: 2 }).get("v2/ad_plans.json"), /HTTP 429/);
    assert.equal(calls, 3); // initial + 2 retries
  } finally {
    mock2.restore();
  }
});

test("request() aborts and reports a timeout when the request hangs", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = ((_url: unknown, init: unknown) =>
    new Promise((_resolve, reject) => {
      const signal = (init as RequestInit).signal as AbortSignal;
      signal.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    })) as typeof fetch;
  try {
    const client = makeClient({ timeoutMs: 10 });
    await assert.rejects(() => client.get("v2/ad_plans.json"), /превысил таймаут 10 мс/);
  } finally {
    globalThis.fetch = original;
  }
});

test("request() refuses an absolute path that resolves to a foreign origin (SSRF)", async () => {
  for (const evil of [
    "https://evil.example/steal",
    "http://evil.example/x",
    "\\\\evil.example/x", // "\\evil.example/x": WHATWG URL treats "\\" like "//" for http(s)
  ]) {
    const mock = mockFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    try {
      await assert.rejects(
        () => makeClient().get(evil),
        /чужой origin/,
        `expected "${evil}" to be rejected`,
      );
      // Crucially, the Bearer token never left for the foreign host.
      assert.equal(mock.calls.length, 0, `expected no fetch for "${evil}"`);
    } finally {
      mock.restore();
    }
  }
});

test("request() still allows a normal relative API path", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  try {
    await makeClient().get("v2/ad_plans.json");
    assert.equal(mock.calls[0].url, "https://ads.vk.com/api/v2/ad_plans.json");
  } finally {
    mock.restore();
  }
});

test("getAll() caps the total items at MAX_AUTO_ITEMS and flags truncation", async () => {
  let calls = 0;
  const mock = mockFetch(() => {
    calls++;
    // Always a full page with far more remaining than the item cap allows.
    const items = Array.from({ length: MAX_PAGE_LIMIT }, (_, i) => ({ id: (calls - 1) * MAX_PAGE_LIMIT + i }));
    return new Response(JSON.stringify({ count: 100000, items }), { status: 200 });
  });
  try {
    const result = await makeClient().getAll("v2/banners.json");
    assert.equal(result.items.length, MAX_AUTO_ITEMS);
    assert.equal((result as { _truncated?: boolean })._truncated, true);
    assert.match((result as { _truncatedNote?: string })._truncatedNote ?? "", /100000/);
    // Stopped by the item cap, not the 100-page default cap.
    assert.equal(calls, Math.ceil(MAX_AUTO_ITEMS / MAX_PAGE_LIMIT));
  } finally {
    mock.restore();
  }
});

test("getAll() follows full pages without count and does not invent a total count", async () => {
  const mock = mockFetch(url => {
    const offset = Number(new URL(url).searchParams.get("offset"));
    return new Response(JSON.stringify({ items: offset === 0
      ? Array.from({ length: MAX_PAGE_LIMIT }, (_, id) => ({ id }))
      : [{ id: 250 }] }));
  });
  try {
    const result = await makeClient().getAll("v3/statistics/banners/day.json");
    assert.equal(mock.calls.length, 2);
    assert.equal(result.items.length, 251);
    assert.equal("count" in result, false);
  } finally { mock.restore(); }
});

test("getAll() does not mistake the current page count for all matching objects", async () => {
  const mock = mockFetch(url => {
    const offset = Number(new URL(url).searchParams.get("offset"));
    const items = offset === 0 ? Array.from({ length: 250 }, (_, id) => ({ id })) : [{ id: 250 }];
    return new Response(JSON.stringify({ items, count: items.length }));
  });
  try {
    const result = await makeClient().getAll("v3/statistics/banners/day.json");
    assert.equal(mock.calls.length, 2);
    assert.equal(result.items.length, 251);
  } finally { mock.restore(); }
});

test("getAll() retains the caller offset and flags an empty premature page", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({ items: [], count: 100 })));
  try {
    const result = await makeClient().getAll("v3/statistics/banners/day.json", { offset: 20 });
    assert.equal(new URL(mock.calls[0].url).searchParams.get("offset"), "20");
    assert.equal(result._truncated, true);
    assert.deepEqual(result.items, []);
  } finally { mock.restore(); }
});

test("getAll() rejects a missing items array rather than inventing an empty account", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({ count: 50 })));
  try {
    await assert.rejects(makeClient().getAll("v3/statistics/banners/day.json"), /items/);
  } finally { mock.restore(); }
});

test("getAll() fails on repeated IDs instead of counting an ignored offset twice", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({
    items: Array.from({ length: 250 }, (_, id) => ({ id })), count: 500,
  })));
  try {
    await assert.rejects(makeClient().getAll("v3/statistics/banners/day.json"), /offset/);
    assert.equal(mock.calls.length, 2);
  } finally { mock.restore(); }
});

test("getAll() keeps one unpaged dictionary when it is larger than the page limit", async () => {
  const items = Array.from({ length: MAX_PAGE_LIMIT + 1 }, (_, id) => ({ id: id + 1 }));
  const mock = mockFetch(() => new Response(JSON.stringify({
    items, count: items.length, limit: items.length,
  })));
  try {
    const result = await makeClient().getAll("v2/regions.json", { fields: "id,name,type" }, 100, Number.POSITIVE_INFINITY);
    assert.equal(mock.calls.length, 1);
    assert.equal(result.items.length, items.length);
    assert.equal(result.count, items.length);
    assert.equal(result._truncated, undefined);
    assert.equal(new URL(mock.calls[0].url).searchParams.get("limit"), String(MAX_PAGE_LIMIT));
    assert.equal(new URL(mock.calls[0].url).searchParams.get("offset"), "0");
  } finally { mock.restore(); }
});

test("getAll() does not continue after an oversized page that is not the whole collection", async () => {
  const mock = mockFetch(() => new Response(JSON.stringify({
    items: Array.from({ length: MAX_PAGE_LIMIT + 1 }, (_, id) => ({ id })),
    count: 10000,
  })));
  try {
    await assert.rejects(makeClient().getAll("v2/regions.json"), /limit/);
    assert.equal(mock.calls.length, 1);
  } finally { mock.restore(); }
});

test("getBounded() cancels an oversized streaming response without retrying", async () => {
  let requests = 0;
  let cancelled = false;
  const mock = mockFetch(() => {
    requests++;
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(256 * 1024)); },
      cancel() { cancelled = true; },
    }));
  });
  try {
    await assert.rejects(makeClient({ maxRetries: 3 }).getBounded("v3/search_phrases.json"), /размер/);
    assert.equal(requests, 1);
    assert.equal(cancelled, true);
  } finally { mock.restore(); }
});

test("getBounded() parses UTF-8 split across chunks", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ phrase: "аренда GPU" }));
  const mock = mockFetch(() => new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  })));
  try {
    assert.deepEqual(await makeClient().getBounded("v3/search_phrases/11.json"), { phrase: "аренда GPU" });
  } finally { mock.restore(); }
});
