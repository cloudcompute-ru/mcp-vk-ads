# Campaign discovery

Five bounded read-only tools are available in standalone and managed modes:
`list_ad_packages`, `list_banner_patterns`, `list_banner_fields`,
`list_campaign_goals`, `get_campaign_url`. They do not upload media, register
websites, create tracking counters or mutate a campaign. Existing standalone tools
and managed restrictions are unchanged.

Use package eligibility/objectives/options first, then creative patterns and field
requirements. Package IDs, banner format IDs, pattern IDs, field IDs, URL IDs and
counter IDs are different namespaces. In particular, no undocumented mapping from
`package.banner_format_id` to a pattern ID is assumed. Goals retain their native
type, counter ID and name; the tool never guesses a `priced_goal`.

All reads use the client's 1 MiB bounded method. Output has at most 100 rows.
Packages and goals are local slices of one upstream response, with completeness
explicitly unverified. Patterns/fields use server limit/offset and reject ignored
limits. Absent/error/malformed responses are errors, never empty successful lists.

Contract evidence: the official resource paths Packages, BannerPatterns,
BannerFields, Goals and ReadUrl at `https://ads.vk.com/en/doc/api/resource/`.
These pages were inaccessible during implementation; endpoint/field evidence was
cross-checked against `metapeka/vk-ads-api-docs` at
`0c01e1db5ee75446e7e8185595d9e91bc3952446`. Fixtures are synthetic, not cabinet
recordings. Package availability, goal requirements and format compatibility must
still be checked against the intended account. No live calls were made.
