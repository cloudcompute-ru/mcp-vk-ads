import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { z } from "zod";
import { VkAdsClient } from "../client.js";
import { registerAudienceTools } from "./audiences.js";
const fixtures = JSON.parse(readFileSync(new URL("../../test/fixtures/audiences.json", import.meta.url), "utf8"));
type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
async function run(name: string, input: Record<string, unknown>, body: unknown, status = 200) {
  const requests: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    assert.equal(init?.method, "GET");
    requests.push(new URL(String(url)));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  try {
    const tools: Record<string, Handler> = {};
    registerAudienceTools({ registerTool(key: string, spec: { inputSchema: z.ZodTypeAny }, handler: Handler) {
      tools[key] = args => handler(spec.inputSchema.parse(args));
    } } as never, new VkAdsClient({ token: "fixture", apiBase: "https://vk.invalid/api", lang: "en", maxRetries: 0 }));
    const result = await tools[name](input);
    return { result, requests, data: result.isError ? undefined : JSON.parse(result.content[0].text) };
  } finally { globalThis.fetch = original; }
}

test("phrase-list metadata preserves readiness/unknowns; local pagination never invents API params", async () => {
  const { data, requests } = await run("list_search_phrase_lists", { limit: 1, offset: 1 }, fixtures.lists);
  assert.equal(requests[0].pathname, "/api/v3/search_phrases.json");
  assert.equal(requests[0].search, "");
  assert.deepEqual(data.items, [fixtures.lists.items[1]]);
  assert.equal(data.items[0].errors_cnt, null);
  assert.equal(data._page.next_offset, 2);
  assert.equal(data._page.upstream_count, null);
  const next = await run("list_search_phrase_lists", { offset: 2 }, fixtures.lists);
  assert.equal(next.data.items[0].status, "future_status");
  assert.equal("errors_cnt" in next.data.items[0], false);
});

test("a null items envelope is an empty phrase-list page", async () => {
  const empty = await run("list_search_phrase_lists", { limit: 5, offset: 0 }, { items: null });
  assert.notEqual(empty.result.isError, true);
  assert.deepEqual(empty.data.items, []);
  assert.equal(empty.data._page.returned, 0);
  assert.equal(empty.data._page.response_items_count, 0);
  assert.equal(empty.data._page.upstream_count, null);
  const counted = await run("list_search_phrase_lists", { limit: 5, offset: 0 }, { items: null, count: 0 });
  assert.deepEqual(counted.data.items, []);
  assert.equal(counted.data._page.upstream_count, 0);
  const unknown = await run("list_search_phrase_lists", { limit: 5, offset: 0 }, { items: null, count: 5 });
  assert.equal(unknown.result.isError, true);
});

test("selected phrase-list IDs use ids and reject ignored filters", async () => {
  const good = await run("list_search_phrase_lists", { phraseListIds: [11] }, { items: [fixtures.lists.items[0]] });
  assert.equal(good.requests[0].searchParams.get("ids"), "11");
  const bad = await run("list_search_phrase_lists", { phraseListIds: [11] }, fixtures.lists);
  assert.equal(bad.result.isError, true);
  assert.equal(bad.requests.length, 1);
  const missing = await run("list_search_phrase_lists", { phraseListIds: [11] }, fixtures.empty);
  assert.deepEqual(missing.data._context.requested_ids_not_in_response, [11]);
});

test("phrases preserve positive/negative configuration and raw lookback without invented performance", async () => {
  const { data, requests } = await run("get_search_phrase_list", { phraseListId: 11 }, fixtures.phrases);
  assert.equal(requests[0].pathname, "/api/v3/search_phrases/11.json");
  assert.deepEqual(data.items, fixtures.phrases.items);
  assert.equal(data._context.phrase_list_id, 11);
  assert.equal(data._context.expires_unit, "unverified");
  assert.equal(data._context.performance, "not_available");
  assert.equal(data._context.readiness, "not_inferred");
});

test("error diagnostics use errors=1 and return a bounded local slice", async () => {
  const { data, requests } = await run("get_search_phrase_errors", { phraseListId: 11, limit: 1 }, fixtures.errors);
  assert.equal(requests[0].search, "?errors=1");
  assert.deepEqual(data.items, [fixtures.errors.items[0]]);
  assert.equal(data._page.next_offset, 1);
});

test("segment listing uses a distinct ID filter and its documented server page", async () => {
  const { data, requests } = await run("list_audience_segments", { segmentIds: [21,22], limit: 2, offset: 0 }, fixtures.segments);
  assert.equal(requests[0].pathname, "/api/v2/remarketing/segments.json");
  assert.equal(requests[0].searchParams.get("_id__in"), "21,22");
  assert.equal(requests[0].searchParams.get("limit"), "2");
  assert.equal(data._page.next_offset, 2);
  assert.equal(data._context.id_type, "audience_segment");
});

test("relations retain relation IDs, source type/ID, params and nested IDs without recursion", async () => {
  const { data, requests } = await run("get_audience_segment_relations", { segmentId: 21 }, fixtures.relations);
  assert.equal(requests[0].pathname, "/api/v2/remarketing/segments/21/relations.json");
  assert.equal(requests[0].searchParams.get("fields"), "id,object_id,object_type,params");
  assert.equal(requests[0].searchParams.has("limit"), false);
  assert.deepEqual(data.items, fixtures.relations.items);
  assert.equal(data._context.segment_id, 21);
  assert.equal(data._context.nested_segments, "not_expanded");
  assert.equal(requests.length, 1);
});

test("group scan matches direct segments and preserves unrelated targeting", async () => {
  const { data, requests } = await run("list_audience_ad_groups", { segmentIds: [21], limit: 5 }, fixtures.groups);
  assert.equal(requests[0].pathname, "/api/v2/ad_groups.json");
  assert.equal(requests[0].searchParams.has("_segment_id"), false);
  assert.deepEqual(data.items, [fixtures.groups.items[0]]);
  assert.deepEqual(data._context.unknown_group_ids, [44,45]);
  assert.equal(data._page.next_offset, 5); // scanned rows, not matching rows
  assert.equal(data._page.scanned, 5);
  assert.equal(data._context.account_completeness_verified, false);
});

test("no matches on a group page still provides continuation; never interprets plan ID as group ID", async () => {
  const { data, requests } = await run("list_audience_ad_groups", { segmentIds: [99], adGroupIds: [41,42,43,44,45], limit: 5 }, fixtures.groups);
  assert.deepEqual(data.items, []);
  assert.equal(data._page.next_offset, 5);
  assert.equal(requests[0].searchParams.get("_id__in"), "41,42,43,44,45");
  assert.equal(requests[0].searchParams.has("_ad_plan_id__in"), false);
});

const cases = [
  ["list_search_phrase_lists", {}], ["get_search_phrase_list", { phraseListId: 11 }],
  ["get_search_phrase_errors", { phraseListId: 11 }], ["list_audience_segments", {}],
  ["get_audience_segment_relations", { segmentId: 21 }], ["list_audience_ad_groups", { segmentIds: [21] }],
] as const;
for (const [name, args] of cases) {
  test(`${name}: empty is not an error and missing items is not an empty account`, async () => {
    const empty = await run(name, args, fixtures.empty);
    assert.deepEqual(empty.data.items, []);
    assert.equal(empty.data._page.upstream_count, null);
    for (const body of [{}, null, { items: "bad" }]) assert.equal((await run(name, args, body)).result.isError, true);
  });
  test(`${name}: permission failure remains an error without raw upstream text or broadening`, async () => {
    const { result, requests } = await run(name, args, { error: { code: "ERR_ACCESS_DENIED", message: "SECRET_PHRASE token=secret" } }, 403);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /403.*ERR_ACCESS_DENIED/);
    assert.doesNotMatch(result.content[0].text, /SECRET_PHRASE|token|secret/);
    assert.equal(requests.length, 1);
  });
  test(`${name}: page size and offset are bounded before HTTP`, async () => {
    for (const input of [{ limit: 101 }, { limit: 0 }, { offset: -1 }, { offset: 100001 }]) {
      await assert.rejects(run(name, { ...args, ...input }, fixtures.empty), z.ZodError);
    }
  });
}

test("readiness errors remain NOT_READY, not empty/ready", async () => {
  const { result, requests } = await run("get_search_phrase_list", { phraseListId: 11 }, { error: { code: "NOT_READY" } }, 410);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /410 NOT_READY/);
  assert.equal(requests.length, 1);
});

test("empty and invalid ID filters cannot widen a read", async () => {
  for (const [name, key] of [["list_search_phrase_lists","phraseListIds"], ["list_audience_segments","segmentIds"], ["list_audience_ad_groups","segmentIds"]]) {
    for (const value of [[], [0], [-1], [1.2], [Number.MAX_SAFE_INTEGER+1], Array.from({ length: 101 }, (_, i) => i+1)]) {
      await assert.rejects(run(name, { [key]: value }, fixtures.empty), z.ZodError);
    }
  }
  await assert.rejects(run("get_search_phrase_list", { segmentId: 11 }, fixtures.empty), z.ZodError);
  await assert.rejects(run("get_audience_segment_relations", { phraseListId: 21 }, fixtures.empty), z.ZodError);
});

test("overlarge tool payload is an explicit error, not silently shortened phrases", async () => {
  const { result } = await run("get_search_phrase_list", { phraseListId: 11 }, { items: Array.from({ length: 30 }, () => ({ phrase: "x".repeat(5000) })) });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /уменьшите limit/);
});

test("server ignores pagination or IDs: fail rather than returning unrelated segments", async () => {
  assert.equal((await run("list_audience_segments", { limit: 1 }, fixtures.segments)).result.isError, true);
  assert.equal((await run("list_audience_segments", { segmentIds: [99] }, fixtures.segments)).result.isError, true);
  assert.equal((await run("list_audience_ad_groups", { segmentIds: [21], adGroupIds: [99] }, fixtures.groups)).result.isError, true);
});

test("wrong optional ID types and raw extras are rejected, never stripped into an unfiltered read", async () => {
  for (const [name, args] of [
    ["list_search_phrase_lists", { segmentIds: [21] }],
    ["list_audience_segments", { phraseListIds: [11] }],
    ["get_audience_segment_relations", { segmentId: 21, path: "v2/user.json" }],
    ["list_audience_ad_groups", { segmentIds: [21], adPlanIds: [51] }],
  ] as const) {
    await assert.rejects(run(name, args, fixtures.empty), z.ZodError);
  }
});
