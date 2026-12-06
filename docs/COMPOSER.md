# Composer distribution

This repository supplies `cloudcompute/vk-ads-mcp`, a library containing the
prebuilt `runtime/managed-stdio.mjs` bundle and a SHA-256 manifest. Node 20+ is
still required. Composer installation runs no scripts, npm, build, daemon or
provider requests. The application's existing Composer deployment installs the
locked files; no extra Envoyer hook is required.

The bundle always selects managed read-only mode, requires an explicit token,
disables telemetry and excludes chat credentials, raw requests and mutations
from its tool registry. Standalone npm entry points keep their existing behavior.
The host starts one private process per request and supplies/renews the token.

Build with `npm ci --ignore-scripts`, `npm run build:composer`, then
`npm run typecheck`, `npm test`, `npm run check:composer` and
`npm run test:composer` and `npm run test:composer-install` (requires Composer/PHP). Generated files and third-party license notices are
committed with their source. CI checks deterministic rebuilding.

Review and merge before creating a release tag or approving a consuming app pin.
Register this repository on Packagist as `cloudcompute/vk-ads-mcp`, or add its
GitHub URL as a Composer VCS repository; Packagist is optional. Require the reviewed
tag and commit composer.lock. This PR does not publish or mark a candidate commit
as reviewed. Do not publish this fork under the upstream npm/MCP identity.

The application must compare Composer InstalledVersions::getReference() to its
reviewed immutable commit, then validate the manifest and executable hash before
launch. The manifest hashes source inputs rather than embedding its own commit
SHA (which would be circular). Changing the app pin requires review; a matching
manifest alone is not authorization. Rollback uses the previous release's vendor
package. Installation never connects an account or enables campaign writes.
