# DEV and PROD delivery policy

Reviewed `main` pushes deploy automatically to persistent DEV through
GitHub Actions in `deploy-development.yml`. Every published stable
release promotes itself to PROD through `promote-production.yml`, after DEV
has accepted the same commit.
This document specifies source policy and acceptance gates; it does not assert
that provider settings, migrations, deployments or environment protections have
been applied.

## Environment ownership

| Surface | Persistent DEV | PROD |
| --- | --- | --- |
| Core Worker | `atrinik-metaserver-development` | `atrinik-metaserver` |
| Publisher Worker | `atrinik-metaserver-development-publisher` | `atrinik-metaserver-publisher` |
| Rendezvous Worker | `atrinik-metaserver-development-rendezvous` | `atrinik-metaserver-rendezvous` |
| Classic static origin | `https://classic.dev.meta.atrinik.org` | reviewed protected PROD origin |
| Game static origin | `https://game.dev.meta.atrinik.org` | reviewed protected PROD origin |
| Publisher origin | `https://publish.dev.meta.atrinik.org` | reviewed protected PROD origin |
| Rendezvous origin | `https://rendezvous.dev.meta.atrinik.org` | reviewed protected PROD origin |
| Routine authority | exact current-main GitHub Actions run | latest immutable release, planned and fenced in GitHub Actions |
| State lifetime | persistent; never reset to validate code | persistent; forward-only migration history |

These DEV names identify the existing cohort, not permission to create a
replacement cohort. Fresh provider readback must prove its identity and
bindings. DEV retains the existing `DevelopmentMaintenance` Durable Object
alarm scheduler and its constant object name/state. The Free account already
uses all five cron slots: do not add DEV cron, change PROD cron, replace the
scheduler or upgrade the account plan as part of delivery. Keep DEV and PROD
D1 databases, R2 buckets, Durable Object namespaces,
Analytics Engine datasets, rate-limiting namespace IDs, secrets, circuits,
custom domains and service targets fully disjoint. A shared account or zone is
not permission to share state. The core owns state, schedules, purge and
replay/admission secrets. Each public caller owns only its one named Service
Binding and public circuit configuration; no state binding or signing material.
All three Workers disable `workers.dev` and preview URLs.

GitHub Actions is the only PR/source-validation path. Cloudflare Workers
Builds is retired and takes no part in validation or delivery.

## Protect and verify all resource cohorts

Both DEV and PROD execution environments supply protected
`ATRINIK_DELIVERY_RESOURCE_POLICY` and
`ATRINIK_DELIVERY_RESOURCE_READ_TOKEN`. The policy is a canonical private
inventory bounded to 48 KiB. It pins PROD, DEV and any provisioned live-review
cohort with exact binding purposes/resource IDs, stable origins/routes,
configuration and secret **names**. A review cohort is included only when live
resources exist.
Keep the policy outside public artifacts and logs. The inventory-policy digest
is included in the deployable digest planned for promotion; a changed policy
changes that digest, and the next run's plan recalculates it.

The separate read token needs effective GET-only permissions across the
inventoried cohorts' settings and routes, without deployment or cleanup
permission. Every engine phase and the private directory-reconciliation child
freshly read all cohorts and reject resource/configuration drift. A cached
inventory or target-only readback cannot establish isolation. Keep this token
out of secret-free validation jobs and public-canary processes.

Target publisher/rendezvous Workers must have an empty provider secret
inventory. Pin any unchanged non-target legacy secret names as observed; their
presence does not authorize cleanup in another environment. Required core
secret names must match the policy. Provider APIs cannot read their values, so
successful inventory comparison cannot prove secret-value uniqueness. Disjoint
key generation and assignment remain separate provisioning-receipt proof;
never expose values to compare them. This fence grants no migrations, resource
creation, secret rotation, deletion or extra promotion approval mechanism.

After live control-plane, annotation, migration and expected-predecessor checks,
only Workers whose observed `last_deployed_from` is exactly `api` and whose
active version carries no delivery annotation use the API handoff without
Wrangler `--strict`. Annotated predecessors, and Wrangler, dashboard or unknown
provenance, retain `--strict`. The handoff grants no retry or bypass of the
existing source, resource and predecessor fences.

## Prepare persistent DEV

1. Capture fresh bounded private readback for the exact existing DEV cohort:
   bindings, domains, circuits, versions, database migration ledger, namespace
   IDs, schedules, observability and encrypted secret *names*. Compare the
   selected resources with PROD and stop on overlap or unknown identity.
2. Back up persistent DEV state before a separately reviewed migration. Preserve
   certificate identity and replay lineage. Review and apply every needed
   append-only migration explicitly, then prove the remote ordered ledger
   equals the complete selected source ledger. Automatic delivery never applies
   SQL, resets identity, deletes data or repairs ledger divergence.
3. Review legacy public-caller state during the upgrade. Remove obsolete
   `SOURCE_TAG_KEY_*` secrets/key IDs and state bindings from DEV publisher and
   rendezvous only through a separately authorized exact-target operation.
   Verify their absence after the change. Retain required replay/admission
   secrets on core and its strictly greater than 24-hour overlap rules. A
   deployment that stops declaring a secret does not prove its provider removal.
   PROD cleanup belongs only to the separately approved promotion scope.
4. Supply owner-only protected configs through
   `ATRINIK_DEVELOPMENT_CORE_CONFIG`,
   `ATRINIK_DEVELOPMENT_PUBLISHER_CONFIG`, and
   `ATRINIK_DEVELOPMENT_RENDEZVOUS_CONFIG`, plus `CLOUDFLARE_ACCOUNT_ID`
   in the DEV GitHub environment. Use a newly scoped DEV deployment token or
   an explicitly authorized token transfer; never copy PROD secrets into DEV
   or display token values. DEV credentials belong only in the DEV execution
   step, not the secret-free source-validation job.
   Never commit private IDs/configs or print credentials/provider responses.
5. Prepare the concrete source PR first. DEV automatic activation requires the
   owner-approved merge of the new source PR. The checked-in
   `deployment/workers-builds-development.json` retains its historical filename
   but declares the GitHub Actions provider. `deploy-development.yml` runs on protected main pushes,
   validates selected source without credentials, and deploys through a distinct
   DEV execution job with fixed DEV concurrency and `cancel-in-progress: false`.
   Retain pinned Node/npm, lockfile-resolved Wrangler, isolated dependency
   installation and positive child-environment allowlists. Fresh authenticated
   exact-current-main and current-run validation fences protect each live use.

Local credential-free inspection uses `npm run deploy:development:validate`
and `npm run deploy:development:dry-run`. Live `npm run deploy:development`
requires the exact authenticated automatic GitHub Actions main run, clean source
matching its SHA and successful source validation. A stale run stops before
mutation. A local invocation grants no remote access.

### Read-only resource-fence diagnosis

An owner-authorized manual dispatch of `diagnose-development-resources.yml` on
current protected `main` can diagnose a failed resource fence without deploying.
The workflow has no inputs, rejects other refs and reruns, verifies its exact
repository/run/current-main identity before protected inputs, and repeats that
verification before provider reads. Its only provider inputs are the existing
DEV `CLOUDFLARE_ACCOUNT_ID`, `ATRINIK_DELIVERY_RESOURCE_POLICY`, and
`ATRINIK_DELIVERY_RESOURCE_READ_TOKEN`; it never receives a deployment token.
Do not dispatch merely to validate a source change: review the concrete run and
obtain owner authorization first.

The diagnostic reads the same settings, routes and custom domains for every
inventoried cohort, including PROD and any provisioned review cohort. It permits
only those exact GET endpoints, with no redirects or retries, a 120-second
provider budget, bounded responses and at most 27 requests. It does not invoke
Wrangler, apply migrations, change policy, publish artifacts or deploy. GitHub's
`development` environment still scopes the protected inputs; GitHub may record
environment-run metadata, but the diagnostic performs no provider mutation.

Output contains closed outcome/category names, public source SHA,
cohort/role labels, endpoint categories and HTTP status codes. A mismatch lists
at most 128 JSON field paths per role, such as `/resources/0/id`.
The index is in the canonical sorted inventory. `fieldLimitReached` means more
field differences may exist. Independently of that path limit, mismatched
resource, variable and secret collections include `policyCount` and `liveCount`.
Their `publicNames` rows use only the role- and collection-scoped source labels
in `scripts/diagnostic-public-names.json`, tested against the three checked-in
Wrangler configurations. Resources pair by `(binding, type)` and other entries
by binding name, with `policy-only`, `live-only` or `both` membership. Paired
resources expose only `idDiffers`; paired variables expose only `valueDiffers`.
Other resource fields retain indexed paths. Unknown names are aggregated into
`unrecognized.policyCount` and `unrecognized.liveCount`, without pairing or
revealing them. No raw IDs, variable/secret values, hashes, private names,
provider messages or credentials are emitted. Source names are disclosure
labels, not authority to replace the private policy with source configuration.
Total output is bounded to 64 KiB; malformed projections or collections over
4096 entries fail closed. A read or projection failure stops further cohorts.
The diagnostic still reports PROD (non-target) plaintext differences for
information, but the resource fence compares general plaintext for no cohort,
so such a mismatch neither blocks delivery nor needs a policy refresh. Origins
stay pinned. Target plaintext is not compared by this diagnostic. A matched result proves only that resource comparison at
the time of this run, not deployment readiness, migration state or secret-value
uniqueness. A mismatch authorizes no automatic repair or policy update.

## Promote every release to PROD

Release production uses semantic-release's draft mode followed by the trusted
`scripts/release/publish-complete-release.cjs` finalizer. Before publication it
verifies the exact tag/commit, archive plus `SHA256SUMS`, complete upload states,
byte lengths and GitHub asset digests. Missing, partial or mismatched assets
leave the release as a draft. The default inactive publication gate also retains
that verified draft: only repository variable
`ATRINIK_RELEASE_IMMUTABILITY_ACTIVE=enabled` permits final publication. Governance
must first qualify the merged producer/current-main Check, enable immutable
releases for the exact repository, and freshly verify that policy before the
owner activates this variable. The variable does not prove provider policy;
final readback additionally requires `immutable: true` and the locked tag's
exact selected source SHA. A tag race is detected after publication, not
prevented by a GitHub compare-and-swap API. A mismatched immutable release must
never be promoted.

A repository-authorized dispatcher can finalize an existing qualified draft through manual
`finalize-release-draft.yml` with exact `tag`, `source_sha`, `archive_sha256` and
`checksums_sha256` inputs. This trusted current-main controller verifies its own
and the selected source's successful protected-main checks, bounded authenticated
draft inventory (20 records per page, at most 50 pages, each response at most
256 KiB), downloaded asset hashes and checksum binding before using the
same finalizer. Both paths require a terminal short inventory page, reject
repeated identities or ambiguous tags, and never select an early match from an
incomplete inventory. After asset downloads and immediately before publication, it
re-reads current main and its protection, source/controller Check results, and
the original authenticated dispatch run. That run must still be in progress,
on its first attempt, with the exact controller SHA and dispatcher identity.
This uses normal GitHub release authority; it adds no production-owner allowlist
or administration-token requirement. It neither reruns semantic-release nor
executes the draft's code.
A missing/ambiguous draft, source mismatch or failed asset check stops before
publication. An ambiguous publication response requires fresh readback, not an
automatic retry. Existing mutable releases remain historical;
enabling repository immutability applies to future publication and does not
make an old release eligible automatically. Governance activates that policy
only after the reviewed producer is merged and qualified. Release publication
and production promotion remain separate operations.

Every published stable release promotes itself. The trusted protected-main
`promote-production.yml` controller selects the release, computes every
promotion coordinate from GitHub and Cloudflare state, and deploys it. No
coordinate is typed, hand-computed or held outside GitHub and Cloudflare: the
three production configurations, the resource policy and the deployment token
exist only as `production` environment secrets.

### Triggers and candidate selection

The workflow runs only on `workflow_run` completion on `main` of
`Semantic Release` (a push, or its own dispatch), `Finalize verified release
draft` (the manual draft-publication path) or `Deploy development` (itself
started by main-push `Check`) in this repository. It has no dispatch and no
input.

Semantic-release publishes with the workflow token, which deliberately
cannot start a `release` event, so release completion is observed through
`workflow_run`. Every run ignores what triggered it and selects the
**candidate**: GitHub's latest stable release (`/releases/latest`). The
candidate is eligible only when it is published, immutable, not a draft or
prerelease, its tag resolves to a commit that is an ancestor of current main,
that commit has a successful main-push `Check`, and DEV has already accepted
it. DEV delivers only main's tip, so a later main commit can fence the
release's own DEV run. DEV acceptance is the newest first-attempt
`Deploy development` run, among the 20 most recent successful ones (at most
five job reads), that completed before this run was created and whose `deploy`
job succeeded; its commit must be the release commit or a descendant of it.
A delivery finishing mid-run never changes the evidence between fences. A
release that is waiting on Check or DEV ends the run as a clean skip:
whichever of those workflows completes later triggers another run. A draft
left by the inactive publication gate is not yet the latest release, so the
previous release stays the candidate. An integrity failure (mutable or
prerelease latest release, moved tag, source not on main) fails the run. A
release cut on a maintenance branch that GitHub marks latest is not on main,
so it fails closed until the next main release; none exist today.

### Plan, then promote exactly the plan

1. `validate` (no credentials) authenticates the candidate, checks out its
   exact commit and runs its own `npm ci` and `npm run check` under its own
   pinned Node.
2. `promote` (environment `production`) runs two controller steps:
   - **Plan** materializes the three protected configurations and the resource
     policy from environment secrets, resolves the candidate's deployable plan,
     and reads the three live production versions from Cloudflare. It emits
     only the artifact, configuration and migration digests and the
     predecessor digest (SHA-256 of the JSON array of core, publisher and
     rendezvous version IDs); version IDs themselves are never printed. If a
     live version's delivery annotation names a source that is not an
     ancestor of the candidate, it stops (no downgrade).
   - **Promote** receives exactly those four digests plus tag and SHA and runs
     the existing engine. All fail-closed fences are unchanged: the fresh plan
     must equal the planned digests, the live predecessor must still equal the
     planned predecessor at the point of use, the authority is re-read at every
     mutation fence, migrations must match the ledger, and staging,
     disabled-cohort proof, reconciliation and canaries run as before.

When production already runs the candidate, the engine's existing no-op path
runs: it uploads nothing, then still performs private directory reconciliation
and the production canaries. Every main push therefore exercises production
read paths once DEV has accepted it.

### What replaces owner approval

Owner approval moves from the dispatch to the source: the owner's reviewed
merge to protected `main` is the approval. Production authority requires, at
every fence: the protected-main controller on its first attempt within one
hour of run creation; a trigger that is a successful same-repository main
`Semantic Release` or `Deploy development` run; a triggering actor with write
access; the candidate still
being the latest stable release; the immutable release, Check and DEV
evidence above; and the production environment's protected-branch policy.
Removing the environment's required reviewer is a separate GitHub settings
change that follows merge of this controller. While a reviewer is still
configured the controller keeps honoring it, so runs wait for approval; an
approval later than the one-hour run freshness window fails that run, and the
next main push tries again. The triggering actor must be a human collaborator
with write access: a bot or merge-queue push fails closed. The resource policy
secrets must no longer contain `productionBootstrap` (they did not when this
controller merged: DEV deliveries and the v4.53–v4.66 promotions passed
validation that rejects a stale record).

### Concurrency and ordering

One fixed `metaserver-production-promotion` concurrency group with
`cancel-in-progress: false` serializes every writer. GitHub keeps at most one
pending run and replaces it with a newer one; since each run re-selects the
latest release, a superseded run loses nothing. An older release never
overwrites a newer one because (a) only the latest stable release is ever a
candidate, re-checked at each authority fence, so a release published
mid-run stops the older run before its next mutation; (b) the live source must
be an ancestor of the candidate; and (c) the predecessor fence detects any
writer that ran between plan and promote.

### Failure and recovery

A failed run never retries itself and reruns are rejected. The engine's
existing recovery is unchanged: it stops before mutation on any fence, and a
failed stage or canary leaves core circuits disabled and reports recovery
`not-needed`, `proven` or `failed`. If a release whose commit descends from the
selected one becomes latest between the `validate` job and the promote job's
re-authentication, the older run ends cleanly as `release-superseded` before
any credentialed step; any other change of the latest release fails. The next main push starts a fresh attempt
with a fresh plan and predecessor; it promotes only the latest release, so the
fix is a new release (fix forward). There is no rollback to an older tag through
this workflow.
To stop automatic promotion, disable the `Promote production` workflow in
GitHub; enable it again to resume.

### Bootstrap

The one-use `productionBootstrap` transition (core native rate namespace `1008`
and retirement of the two legacy caller signing secrets) completed in October
2026, and its code is removed: the policy extension, the caller-retirement
secrets PATCH, its provider qualification and the encrypted recovery artifacts.
A resource policy that still contains `productionBootstrap` fails closed as
schema drift before any provider access. A future transition of that kind needs
its own reviewed design. The `ATRINIK_PRODUCTION_RECOVERY_PUBLIC_KEY`
environment variable is no longer read.

### Local tools

`node scripts/production-promotion.mjs --dry-run` validates the six promotion
coordinates in `ATRINIK_PROMOTION_*` without credentials or network. `npm run deploy:production:dry-run`
provides local bundle and configuration checks. `--plan` and `--execute` run
only inside the authenticated workflow; there is no local deployment shortcut.

## Ordered deployment and acceptance

The production controller shares a single GET scheduler across its account API
resource inventories and native control-plane reads. Starts are at least 334
milliseconds apart, without burst credits, regardless of credential. At most 128
outstanding governed calls are admitted. Queue waits count against the original
request signal; no request deadline is renewed. All PROD/DEV peers remain
required. The 30-minute workflow and 60-minute authority caps remain.

[Cloudflare documents a cumulative 1,200-request five-minute API limit](https://developers.cloudflare.com/fundamentals/api/reference/limits/).
The controller's budget covers fewer than 900 GET starts in that interval.
Wrangler subprocess traffic, the separate private-reconciliation process and
other clients sharing an identity remain outside this controller's budget.
Private reconciliation shares one local scheduler between its own resource and
writer readers. Neither local budget nor spare capacity guarantees the global
quota when other clients are active. Read volume alone does not establish a 429
as the cause of an earlier failure.

An observed 429 closes the scheduler to pending and new account GETs. It does not
retry, drain, honor a response header as authority to continue, or reuse a cached
fence. Other failed reads also fail their operation. This can prevent proof of
disabled-core recovery; retain the uncertain state, and the next release's run
starts from a fresh plan. Mutation methods and GitHub requests retain their
existing transport, and no write retries are introduced.

The trusted controller owns the Wrangler executable, its working directory and
validated toolchain pins. The selected release supplies absolute application
entrypoints, migrations and application dependency inputs. An older release's
unused development-tool pins do not override the controller toolchain. The
resolved deployable digest binds both selected-source and controller lockfile
digests.

Protected configurations are written to a private temporary directory, never
into either checkout: a temporary directory that resolves inside one fails
closed before anything is written. Wrangler bundles from that directory, so
esbuild names each module by its real path from there, in `// <path>` comments
and in CommonJS/ESM wrapper keys, and that path contains the checkout's absolute
location. The engine therefore plans from the selected root's real path, and
each bundle digest hashes the dry-run bundle with those module paths made
relative to the selected source root or, for Wrangler-injected polyfills, the
controller root, as configuration digests already do for `main`. A checkout path
whose relative module prefix contains a double quote, backslash, control or
non-ASCII character, which esbuild may requote, rewrite or escape, or a bundle
that still names a module outside both roots fails closed rather than produce a
path-dependent digest. The same controller, selected source and protected inputs
therefore plan the same deployable digest from any supported checkout path,
temporary directory or symlinked route to either.

This rule changed every bundle digest, and therefore every deployable digest,
once. A version annotated by an earlier controller never matches a new plan, so
the first run after the change deploys its candidate even when that release is
already active, instead of taking the no-op path. For example, a promotion run
started by `Deploy development` before the merge's own release is published can
redeploy the already-active latest release through the usual disabled-circuit
staging.

Selected-source eligibility also requires the canonical checked-in
`deployment/directory-reconciliation-interface.json` contract for the
zero-argument RPC and bounded `directory-reconciliation-v1` receipt. Before
provider access, the controller compares the regular file with the exact blob
in the selected Git commit and rejects a missing or unsupported interface.
Its digest is part of the deployable plan. A compatible older tag can still be
promoted while main is ahead; a historical fetch-only tag cannot be uploaded
by this controller. Uncommitted compatibility declarations grant no eligibility.

Both environments validate exact source/configuration/migration identity,
read back the remote ledger and resolve desired plus disabled bundles before
mutation. If the complete deployable digest is already active, retain the
verified no-upload result; maintenance/reconciliation and canaries still run.
A no-op is not proof that no directory alias or purge was updated.

Stage core, publisher, then rendezvous at 100% with every public circuit
forced disabled. Read back exact version, bindings, domains, schedules,
observability, role and phase after each upload. Prove the disabled cohort is
coherent, restore desired publisher then rendezvous while core stays disabled,
and restore core last. Use strict direct deployments; gradual versions upload
and rollback across exports or schema lifecycle boundaries are unsupported.
Authority and expected predecessor checks must occur at the point of use,
including after awaits; cached preflight evidence cannot authorize a write.

Reconcile the two fixed directory profiles through the private
`DirectoryReconciliation.reconcile()` Service Binding RPC with zero arguments,
retaining bounded receipts and purge completion. The Worker constructs the fixed
empty internal POST, keeping Node Request types and proxy HTTP headers outside
the strict request envelope. Deadline expiry disposes the proxy and stops
acceptance; it cannot undo core work already accepted. Then prove
static-origin formats/freshness/conditional behavior and
canonical credential-free publisher/rendezvous envelopes, followed by coherent
final topology and source/authority readback. Report the exact selected SHA,
digests, phase prefix, no-op/deployment result and recovery outcome without
publishing resource IDs or raw evidence. A green build or successful collection
alone is not application acceptance.

## Failure and recovery

A `delivery-resource-policy-rejected` record also carries a closed
`resourcePolicy` object: the fixed check that failed (for example
`fresh provider resource inventory drift` or `resource readback rejected`) and,
where known, the cohort `environment`, `role`, the first differing inventory
`field` (`resources`, `services`, `origins`, `routes`, `secrets`), the read
`endpoint` (`settings`, `routes`, `domains`) and `httpStatus`. It never
contains a value, identifier, token or provider text.

A pending/divergent schema, drifted binding/secret/domain, wrong account, stale
source, unmatched predecessor or ambiguous write stops mutation. Preserve
owner-only phase and version evidence. A failed stage/canary must retain or
restore core breakers disabled and separately report whether recovery is
`not-needed`, `proven` or `failed`; inability to prove recovery is a blocker.
Never guess the active phase, repeat an ambiguous upload, reverse an applied
migration or reopen core before coherent readback.

DEV may fix forward from the exact current main after the separately
authorized prerequisite and exact ledger readback. PROD does not reuse an old
run: the next main push plans a fresh attempt against the current predecessor,
and promotes only the latest stable release.
During outages preserve the journal, leave the safest circuit state, and
continue unrelated repository validation. Emergency manual production action
requires separate incident authorization and the same exact-source, schema,
phase/readback and canary proofs.

The Lightsail Classic server is an external consumer, not a deployment target
of this repository. Preserve its certificate identity and confirmed human
login behavior while the publisher remains confined pending the directory-v6
compatibility decision. A paused bot or protocol observation is not authority
to restart bots, change live game state, publish compatibility listings or
modify certificates. Retain bounded runtime evidence privately and perform any
follow-up only under its separately granted scope.
