# Keyword and audience reads — Workify #124

Based on merged reporting PR #2 (`c2ce65598fd3218fc0e673714691f78e0f77bac6`). Six read-only tools are available in standalone and managed modes. No write/raw-request capability was added; no app integration or production revision pin is part of this PR.

## Contract and provenance

This uses the same **provisional** [documentation snapshot](https://github.com/metapeka/vk-ads-api-docs/tree/0c01e1db5ee75446e7e8185595d9e91bc3952446) as [the reporting review](./API-CONTRACT.md). Current official pages were not available for verification. Official references to recheck:

- [SearchPhrases](https://ads.vk.com/en/doc/api/info/SearchPhrases): v3 metadata, phrase details and `errors=1`; snapshot examples show status, counts, row-level negative phrases, expires and parsing errors.
- [Segments](https://ads.vk.com/en/doc/api/resource/Segments): v2 listing, `_id__in`, limit maximum 100 and offset.
- [SegmentRelations](https://ads.vk.com/en/doc/api/resource/SegmentRelations) and [relation object](https://ads.vk.com/en/doc/api/object/SegmentRelation): GET relations and source types, including `remarketing_search_phrases` and nested `segment`.
- [Targetings](https://ads.vk.com/en/doc/api/object/Targetings): `segments` is a list of integers. [AdGroups](https://ads.vk.com/en/doc/api/resource/AdGroups) supplies pagination and `_id__in`. Segment `campaign_ids` has a legacy meaning that has not been mapped to modern group IDs; it is deliberately not used.

The snapshot is not a live fixture. Tests synthesize documented shapes and failure/partial cases. Current-cabinet verification stays open, including actual field availability, expiry units, list completeness and segment-reference behavior. `expires` is returned unchanged; the GET examples use numbers while writes use strings such as `12d`, and the snapshot does not establish numeric units explicitly. No conversion to days/seconds or default lookback is invented.

## Calls and boundaries

| Tool | Required identifier | Upstream GET | Pagination |
| --- | --- | --- | --- |
| `list_search_phrase_lists` | Optional `phraseListIds` | `v3/search_phrases.json?ids=...` | Local slice of one bounded response |
| `get_search_phrase_list` | `phraseListId` | `v3/search_phrases/{id}.json` | Local slice |
| `get_search_phrase_errors` | `phraseListId` | Same path with `errors=1` | Local slice |
| `list_audience_segments` | Optional `segmentIds` | `v2/remarketing/segments.json` | Upstream limit/offset; max 100 |
| `get_audience_segment_relations` | `segmentId` | `v2/remarketing/segments/{id}/relations.json` | Local slice |
| `list_audience_ad_groups` | `segmentIds`; optional `adGroupIds` | `v2/ad_groups.json` | Upstream page is scanned; only direct matches returned |

All tools accept limit 1–100 (default 50), offset 0–100000 (default 0). Explicit ID arrays contain 1–100 positive safe integers. Each call makes one GET, subject to the existing bounded GET transport retry policy. There is no automatic page loop or recursive audience traversal.

The new `getBounded` client path limits decoded response bytes to 1 MiB, including error bodies, before JSON parsing. Oversize responses are cancelled and not retried. The serialized tool response is capped at 100000 UTF-8 bytes; oversized rows/results fail with an instruction to reduce limit, rather than being silently cut. Legacy client reads and standalone writes keep their transport behavior. If the upstream unpaged response exceeds 1 MiB, reducing the local page limit will not fix that: narrow metadata IDs where available; detail/error/relations reads of an oversized single object remain blocked pending a verified upstream paging/streaming contract.

Local paging does **not** send undocumented limit/offset to VK. `_page.response_items_count` is the size of this returned response, not an account total. `_page.next_offset` advances within it; completeness of the upstream response remains unverified even when this is null. Repeated local calls refetch the response and are not a snapshot transaction; edits between calls can shift rows.

Group scans advance offsets by the number of groups scanned, not the number of matches. An empty match page can still have a continuation. Missing or malformed `targetings.segments` is reported in `unknown_group_ids`; it is not evidence of no targeting. Negative IDs are not silently treated as positive IDs. Only exact direct references are matched, not nested/transitive membership. Returned matching groups retain unrelated targeting fields. No claim of exhaustive account-wide coverage is made.

## Meaning and errors

VK contextual targeting uses prior searches, rather than a search query at the moment of impression. These tools read advertiser configuration; they do not retrieve individuals' searches. No per-phrase spend, clicks, CPA, conversions or performance tools are exposed.

Metadata preserves `status` verbatim, including unknown future states. The presence of phrases does not imply readiness; read `list_search_phrase_lists` for the API status. Missing counts, negative phrases and lookback fields are not filled with zero/empty/default values. `get_search_phrase_errors` returns the advertiser's source lines and parsing errors, not customer search history.

HTTP failures (including 403, 404 and 410 NOT_READY/DELETED) remain errors, never empty successful lists. Arbitrary upstream error messages/source lines are not copied into failure text or telemetry. Known error codes are retained from a small allowlist. Successful configuration/error-list reads are returned to the caller, not logged or persisted by these tools; managed mode continues to disable telemetry.

Distinct IDs:

- List metadata `id` / `phraseListId`: configured phrase list.
- `segmentId`: audience segment.
- Relation `id`: relationship identifier. Its `object_id` is interpreted only with `object_type`; `params` is preserved, with no guess that every `source_id` is a phrase list.
- `adGroupIds` and returned group `id`: ad groups; `ad_plan_id`: parent campaign.

## Open verification / rollout

- Compare known ready, processing, failed, empty and unavailable lists, including positive/negative phrases, lookback and error records, in an independently authorized read-only cabinet session.
- Confirm metadata/detail/error/relations response completeness, numeric expires units, category permissions and any supported upstream pagination before expanding bounds.
- Check known phrase-list → relation → segment → ad-group links with distinct IDs, inclusion/exclusion semantics, missing targetings and nested segments.
- Keep #123's cabinet-parity checklist open. #125 provides the private app connection; #126 writes and #127 measurement/rollout remain separate. No live account was connected, no mutation endpoints called and no deployment/merge performed.
