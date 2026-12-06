import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { VkAdsClient } from "../client.js";
import { registerDiscoveryTools } from "./discovery.js";

function harness(body: unknown) {
  const tools = new Map<string, { spec: any; run: (args: any) => Promise<any> }>();
  const calls: unknown[] = [];
  registerDiscoveryTools({ registerTool: (name: string, spec: any, run: any) => tools.set(name, { spec, run }) } as unknown as McpServer,
    { getBounded: async (...args: unknown[]) => { calls.push(args); return body; } } as unknown as VkAdsClient);
  return { tools, calls };
}
const value = (result: any) => JSON.parse(result.content[0].text);
test("package discovery retains eligibility/options and marks local slices incomplete", async () => {
  const { tools, calls } = harness({ items: [{ id: 8, status: "active", options: { defaults: { foo: null } } }, { id: 9 }], count: 99 });
  const result = value(await tools.get("list_ad_packages")!.run({ limit: 1, offset: 0 }));
  assert.equal(result.items[0].options.defaults.foo, null);
  assert.equal(result._page.upstream_count, 99);
  assert.equal(result._page.next_offset, 1);
  assert.equal(result._page.upstream_completeness, "unverified");
  assert.deepEqual(Object.keys((calls[0] as any[])[1]), ["fields"]);
});
test("paged dictionaries reject ignored bounds rather than truncating silently", async () => {
  const { tools } = harness({ items: [{ id: 1 }, { id: 2 }] });
  assert.equal((await tools.get("list_banner_fields")!.run({ limit: 1, offset: 0 })).isError, true);
});
test("goal discovery keeps counter identities and unknown fields without synthesizing IDs", async () => {
  const { tools } = harness({ topmailru: [{ goal: "uss:signup", counter_id: 17, counter_name: "counter" }], mobile_install: [{ goal: "mobile_app" }] });
  const result = value(await tools.get("list_campaign_goals")!.run({ limit: 1, offset: 0 }));
  assert.deepEqual(result.items[0], { type: "topmailru", goal: { goal: "uss:signup", counter_id: 17, counter_name: "counter" } });
  assert.equal(result._page.next_offset, 1);
});
test("missing goals, wrong URL identity and provider error text never become empty success", async () => {
  for (const name of ["list_campaign_goals", "list_ad_packages", "get_campaign_url"]) {
    const { tools } = harness({ error: "secret-token" });
    const result = await tools.get(name)!.run({ limit: 10, offset: 0, urlId: 1 });
    assert.equal(result.isError, true); assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  }
  const { tools } = harness({ id: 2, url: "https://example.test" });
  assert.equal((await tools.get("get_campaign_url")!.run({ urlId: 1 })).isError, true);
});
test("all discovery schemas reject identity overrides and overlarge bounds", () => {
  const { tools } = harness({});
  for (const [name, tool] of tools) {
    assert.equal(tool.spec.annotations.readOnlyHint, true);
    assert.equal(tool.spec.inputSchema.safeParse({ token: "secret" }).success, false);
    if (name !== "get_campaign_url") assert.equal(tool.spec.inputSchema.safeParse({ limit: 101 }).success, false);
  }
});
