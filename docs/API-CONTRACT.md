# VK reporting contract review — Workify #123

Reviewed on 2026-12-05 against fork base `d5f7f82628135ce2692d35b6fec5452f98c53764` (PR #1 merged). No VK account was connected. Tests use synthetic responses and intercepted HTTP only. This is the reporting dependency for tasks #124–127, not approval for a production pin or rollout.

## Evidence and limits

Current official documentation could not be retrieved in this environment. The official URLs below identify the contract to recheck; **this review does not claim current live-documentation or cabinet verification**.

A third-party copy of VK's documentation, pinned at [metapeka/vk-ads-api-docs@0c01e1d](https://github.com/metapeka/vk-ads-api-docs/tree/0c01e1db5ee75446e7e8185595d9e91bc3952446), was inspected as provisional evidence. Its README dates the capture to 2026-06-03. It contains both legacy `campaigns` wording and modern `ad_plans` / `ad_groups` objects, and has malformed escaped examples. It is neither a current authoritative publication nor a recorded live fixture. Do not infer modern ID equivalence from legacy names.

| Area | Evidence | Implementation / remaining uncertainty |
| --- | --- | --- |
| Metric selector | [Statistics](https://ads.vk.com/en/doc/api/info/Statistics), snapshot sections “General statistics” and “General statistics with pagination” | v2 sends `metrics`; v3 sends `fields`. Public tool input remains `metrics`. v2 accepts metric groups; v3 also accepts individual fields. |
| Date shape | Same source | Retain fork routing: dated summary → v3 `day.json` (`items[].total`); daily series → v2 `day.json` (`items[].rows`); lifetime → v2 `summary.json`. Validate real dates and their order; end date is inclusive. Modern entity aliases still need cabinet confirmation. |
| Attribution | Same source | v3 explicitly defaults to `conversion`, optionally `impression`. v2 daily permits explicit `impression`; omission is labelled `api_default`, not guessed. Reject attribution for lifetime and unsupported v2 `conversion`. This selects event timing, not a guaranteed click/view window. |
| Totals | Snapshot calls top-level total an aggregate; inherited fork notes describe page totals from earlier live checks | Conservatively label v3 `total` as page-only; never account total. Drop top-level total when merging pages. Keep per-object totals untouched. No sums of ratios, unique reach, currencies or incomplete data. Current scope requires comparison. |
| Pagination | Snapshot documents limit 1–250 and offset; count wording is ambiguous | Page at 250, cap merged output at 1000. Follow full pages even if count is absent or page-sized; never fabricate count. Flag short/empty responses with an advertised remainder. A cap flag is conservative, even at an exact boundary. A nonzero offset omits preceding objects. Repeated IDs fail rather than being counted twice. |
| Banner parents | [Banners](https://ads.vk.com/en/doc/api/resource/Banners) snapshot lists `_campaign_id`; [Banner](https://ads.vk.com/en/doc/api/object/Banner) exposes modern `ad_group_id` | No proven mapping between these filter contracts. Retain `_ad_group_id__in`, require `ad_group_id` in returned rows and fail if missing/outside the requested groups. Never substitute plan IDs or retry without the filter. Empty results do not prove support. **Modern parent filtering remains unverified.** |
| Group parents | [AdGroups](https://ads.vk.com/en/doc/api/resource/AdGroups), [AdGroup](https://ads.vk.com/en/doc/api/object/AdGroup) | The object documents `ad_plan_id`, but the resource snapshot does not establish `_ad_plan_id__in`. Retain the fork filter and require matching `ad_plan_id` in each returned row. Filter support/completeness remain unverified; plans, groups and banners stay distinct. |
| Balance / currency | [User resource](https://ads.vk.com/en/doc/api/resource/User), [User object](https://ads.vk.com/en/doc/api/object/User) | Keep `v3/user.json?fields=id,username,account,currency`. Raw decimals/currency are unchanged, with no RUB assumption or unit conversion. Exact wallet subfields, permissions and relation to available funds remain unverified. |

## Output and compatibility

Tool names and standalone login/write/raw tools are unchanged. Managed mode remains read-only. No app code, credentials, deployment configuration or existing advertising integrations were changed.

`get_statistics` adds `_report`: endpoint, entity, period, inclusive date range, attribution, total scope, starting offset and an explicit `account_total_verified: false`. `currency: null` means the report has not resolved the currency; retrieve and verify it separately with `get_balance`. A valid zero is kept, as are explicit nulls, decimal strings and missing fields. Missing days are not filled. Missing `items` is an error, not an empty account. An empty explicitly filtered statistics result or a result outside the requested IDs is an error and never triggers a wider request.

Explicit ID arrays are nonempty, positive safe integers and capped at 200. Metric selectors are bounded. Invalid combinations are rejected before HTTP. Supplying `sortBy` defaults `order` to descending as previously documented; an order without a sort field is rejected. Auto-pagination in v2 remains a single request for compatibility, and is **not** proof that every account object was returned. VK may impose additional range/retention/permission limits; errors propagate without invented data.

The new `test/fixtures/reporting.json` contains **synthetic** shapes derived from the provisional contract plus intentionally incomplete/conflicting responses. It contains no cabinet exports, real identifiers, credentials or search text. Tests exercise schema → handler → real HTTP client with fetch intercepted, in addition to client pagination and existing managed/standalone smoke tests.

## Cabinet-parity checklist — still open

Only perform these in a separately authorized read-only session; implementation tests cannot close them.

- [ ] Confirm advertiser/agency-client identity, wallet currency, timezone, permissions and current official endpoint/field contracts.
- [ ] Select identical inclusive dates, entity IDs, statuses and attribution timing in API and cabinet. Record click/view windows separately; do not equate platform goals with first paid rentals.
- [ ] Compare v3 dated aggregates with v2 daily rows for `ad_plans`, `ad_groups` and `banners`; separately compare lifetime totals. Include a zero-activity object and a missing/denied object.
- [ ] Compare spend as returned (including tax/credits adjustments and reporting lag), without unit or currency assumptions. Check decimal precision and available versus total balance.
- [ ] Compare at least two pages: top-level total, per-object totals, count meaning, stable ordering, archived/deleted objects and nonzero offset. Check the 1000-object cap and narrow IDs to cover omitted records. Do not sum reach or average rates.
- [ ] Verify modern group-to-plan and banner-to-group filters using known group and plan IDs that differ. Confirm both that unrelated groups are excluded **and that all expected banners are present**. Returned-row validation alone cannot prove completeness.
- [ ] Check date-boundary/timezone behavior, maximum date range/retention, attribution defaults and conversion lag. Missing observations remain unknown.

Until these boxes are checked, task #123 stays open for review/parity. Tasks #124–127, live verification, immutable production pinning and rollout remain separate work. Rollback for this fork PR is a revert; no database or account state was changed.
