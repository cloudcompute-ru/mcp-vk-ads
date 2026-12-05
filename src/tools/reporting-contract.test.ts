import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { z } from "zod";
import { VkAdsClient } from "../client.js";
import { registerStatisticsTools } from "./statistics.js";
import { registerBannerTools } from "./banners.js";
import { registerAdGroupTools } from "./adGroups.js";
import { registerAccountTools } from "./account.js";

// Synthetic contract fixtures; no live data or credentials. Provenance and gaps:
// docs/API-CONTRACT.md. Every request, including accidental writes, is intercepted.
const fixtures = JSON.parse(readFileSync(new URL("../../test/fixtures/reporting.json", import.meta.url), "utf8"));
const dates = { dateFrom: "2026-11-01", dateTo: "2026-11-03" };
type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;

async function run(name: string, args: Record<string, unknown>, body: unknown, status = 200) {
  const requests: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    assert.equal(init?.method, "GET", "reporting must not mutate");
    requests.push(new URL(String(url)));
    return new Response(JSON.stringify(typeof body === "function" ? body(requests.length) : body), { status });
  }) as typeof fetch;
  try {
    const handlers: Record<string, Handler> = {};
    const server = { registerTool(key: string, config: { inputSchema: z.ZodRawShape }, handler: Handler) {
      handlers[key] = input => handler(z.object(config.inputSchema).parse(input));
    } };
    const client = new VkAdsClient({ token: "fixture-only", apiBase: "https://vk.invalid/api", lang: "en", maxRetries: 0 });
    registerStatisticsTools(server as never, client);
    registerBannerTools(server as never, client, true);
    registerAdGroupTools(server as never, client, true);
    registerAccountTools(server as never, client);
    const result = await handlers[name](args);
    return { result, data: result.isError ? undefined : JSON.parse(result.content[0].text), requests };
  } finally { globalThis.fetch = original; }
}

test("v3 dated aggregate uses fields, explicit attribution and descending default", async () => {
  const { result, data, requests } = await run("get_statistics", { ...dates, entity: "ad_plans", metrics: ["base.spent", "video"], sortBy: "base.spent", offset: 2, limit: 1 }, fixtures.v3Aggregate);
  assert.equal(result.isError, undefined);
  assert.equal(requests[0].pathname, "/api/v3/statistics/ad_plans/day.json");
  assert.equal(requests[0].searchParams.get("fields"), "base.spent,video");
  assert.equal(requests[0].searchParams.has("metrics"), false);
  assert.equal(requests[0].searchParams.get("attribution"), "conversion");
  assert.equal(requests[0].searchParams.get("d"), "desc");
  assert.deepEqual(data.items, fixtures.v3Aggregate.items);
  assert.deepEqual(data.total, fixtures.v3Aggregate.total);
  assert.equal(data._report.total_scope, "page_only");
  assert.equal(data._report.account_total_verified, false);
  assert.equal(data._report.start_offset, 2);
  assert.equal(data._report.currency, null);
});

test("v2 daily uses metrics and preserves missing dates, absent metrics, null and zero", async () => {
  const { data, requests } = await run("get_statistics", { ...dates, period: "day", ids: [101], metrics: ["base"], attribution: "impression" }, fixtures.v2Daily);
  assert.equal(requests[0].pathname, "/api/v2/statistics/banners/day.json");
  assert.equal(requests[0].searchParams.get("metrics"), "base");
  assert.equal(requests[0].searchParams.has("fields"), false);
  assert.equal(requests[0].searchParams.get("attribution"), "impression");
  assert.deepEqual(data.items, fixtures.v2Daily.items);
  assert.equal(data.items[0].rows.length, 2); // no invented November 2 row
  assert.equal(data.items[0].rows[0].base.clicks, 0);
  assert.equal(data.items[0].rows[0].base.cpa, null);
  assert.equal("clicks" in data.items[0].rows[1].base, false);
  assert.equal(data._report.total_scope, "returned_objects_only");
});

test("lifetime stays v2 and does not claim a dated or account-wide total", async () => {
  const { data, requests } = await run("get_statistics", { entity: "ad_groups", metrics: ["base"] }, fixtures.v2Lifetime);
  assert.equal(requests[0].pathname, "/api/v2/statistics/ad_groups/summary.json");
  assert.equal(requests[0].searchParams.has("attribution"), false);
  assert.deepEqual(data.items, fixtures.v2Lifetime.items);
  assert.equal(data._report.attribution, "not_applicable");
  assert.equal(data._report.date_from, null);
});

for (const [label, args] of Object.entries({
  backwards: { dateFrom: "2026-11-03", dateTo: "2026-11-01" },
  nonexistent: { dateFrom: "2026-02-30", dateTo: "2026-03-01" },
  lifetimeAttribution: { attribution: "impression" },
  unsupportedV2Attribution: { ...dates, period: "day", attribution: "conversion" },
  v2FieldMetric: { ...dates, period: "day", metrics: ["base.spent"] },
  directionWithoutSort: { ...dates, order: "desc" },
})) {
  test(`invalid reporting combination ${label} fails before HTTP`, async () => {
    const { result, requests } = await run("get_statistics", args, fixtures.empty);
    assert.equal(result.isError, true);
    assert.equal(requests.length, 0);
  });
}

for (const ids of [[], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], Array.from({ length: 201 }, (_, i) => i + 1)]) {
  test(`report IDs are bounded, positive and never an empty broadening filter: ${ids.length}/${ids[0]}`, async () => {
    await assert.rejects(run("get_statistics", { ...dates, ids }, fixtures.empty), z.ZodError);
  });
}

test("empty explicit selection is an error, never a fallback to the whole account", async () => {
  const { result, requests } = await run("get_statistics", { ...dates, ids: [101] }, fixtures.empty);
  assert.equal(result.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get("id"), "101");
});

test("empty unfiltered response stays empty; malformed response fails instead of becoming zero", async () => {
  const empty = await run("get_statistics", dates, fixtures.empty);
  assert.deepEqual(empty.data.items, []);
  assert.equal("total" in empty.data, false);
  for (const body of [null, {}, { items: null }]) {
    assert.equal((await run("get_statistics", dates, body)).result.isError, true);
  }
});

test("permission failure is surfaced and not retried as a broader request", async () => {
  const { result, requests } = await run("get_statistics", { ...dates, ids: [101] }, fixtures.denied, 403);
  assert.equal(result.isError, true);
  assert.equal(requests.length, 1);
});

for (const fixture of ["wallet", "walletMissing", "walletZero"]) {
  test(`balance preserves currency and absence without numeric conversions: ${fixture}`, async () => {
    const { data, requests } = await run("get_balance", {}, fixtures[fixture]);
    assert.deepEqual(data, fixtures[fixture]);
    assert.equal(requests[0].pathname, "/api/v3/user.json");
  });
}

test("banner parent filter validates modern group identity even with custom fields", async () => {
  const { data, requests } = await run("list_banners", { adGroupIds: [42], fields: ["id"] }, fixtures.bannerGroup);
  assert.deepEqual(data, fixtures.bannerGroup);
  assert.equal(requests[0].searchParams.get("fields"), "id,ad_group_id");
  assert.equal(requests[0].searchParams.get("_ad_group_id__in"), "42");
  assert.equal(requests[0].searchParams.has("_campaign_id__in"), false);
});

for (const fixture of ["bannerLegacy", "bannerWrongGroup"]) {
  test(`unconfirmed banner parent ${fixture} fails without retry or broadening`, async () => {
    const { result, requests } = await run("list_banners", { adGroupIds: [42] }, fixtures[fixture]);
    assert.equal(result.isError, true);
    assert.equal(requests.length, 1);
  });
}

test("statistics rejects an ignored ID filter without broadening", async () => {
  const { result, requests } = await run("get_statistics", { ...dates, ids: [999] }, fixtures.v3Aggregate);
  assert.equal(result.isError, true);
  assert.equal(requests.length, 1);
});

test("multi-page statistics keeps object totals but never returns a page total as account total", async () => {
  const { data, requests } = await run("get_statistics", { ...dates, autoPaginate: true }, (page: number) => ({
    items: page === 1
      ? Array.from({ length: 250 }, (_, i) => ({ id: i + 1, total: { base: { spent: "1.20" } } }))
      : [{ id: 251, total: { base: { spent: "9.90", clicks: 0 } } }],
    count: 251,
    total: { base: { spent: page === 1 ? "300.00" : "9.90" } },
  }));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].searchParams.get("offset"), "250");
  assert.equal(data.items.length, 251);
  assert.equal("total" in data, false);
  assert.equal(data.items[250].total.base.spent, "9.90");
  assert.equal(data._report.total_scope, "omitted_merged_pages");
  assert.equal(data._report.account_total_verified, false);
});

test("capped statistics is explicitly partial and still has no top-level total", async () => {
  const { data, requests } = await run("get_statistics", { ...dates, autoPaginate: true }, (page: number) => ({
    items: Array.from({ length: 250 }, (_, i) => ({ id: (page - 1) * 250 + i + 1 })),
    count: 1500, total: { base: { spent: "300.00" } },
  }));
  assert.equal(requests.length, 4);
  assert.equal(data.items.length, 1000);
  assert.equal(data._truncated, true);
  assert.equal("total" in data, false);
});

test("group parent filter verifies plan identity and does not guess legacy campaign IDs", async () => {
  const good = { count: 1, items: [{ id: 42, ad_plan_id: 7 }] };
  const { data, requests } = await run("list_ad_groups", { adPlanIds: [7], fields: ["id"] }, good);
  assert.deepEqual(data, good);
  assert.equal(requests[0].searchParams.get("fields"), "id,ad_plan_id");
  assert.equal(requests[0].searchParams.get("_ad_plan_id__in"), "7");
  for (const item of [{ id: 42 }, { id: 42, ad_plan_id: 8 }]) {
    const bad = await run("list_ad_groups", { adPlanIds: [7] }, { items: [item] });
    assert.equal(bad.result.isError, true);
    assert.equal(bad.requests.length, 1);
  }
});

for (const [name, args] of [["list_banners", { adGroupIds: [] }], ["list_ad_groups", { adPlanIds: [] }]] as const) {
  test(`${name} cannot silently broaden an explicit empty parent filter`, async () => {
    await assert.rejects(run(name, args, fixtures.empty), z.ZodError);
  });
}
