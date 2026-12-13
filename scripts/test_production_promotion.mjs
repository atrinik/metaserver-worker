// Copyright (C) 2026 Atrinik contributors
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runPinnedPromotion } from "./production-promotion-action.mjs";
import {
  createProductionAuthority, promotionDigest, readPromotionEvidence, sourceAuthenticationFailureRecord,
  validatePromotionContext, validatePromotionEvidence, validatePromotionInputs, validatePromotionTrigger,
  validatePromotionPlan, validatePromotionPredecessor, validatePromotionSource, runPromotionDelivery, runPromotionPlan,
} from "./production-promotion.mjs";

const source = "a".repeat(40);
const controller = "b".repeat(40);
const currentMain = "c".repeat(40);
const digest = "d".repeat(64);
const repository = "atrinik/metaserver-worker";
const now = Date.parse("2026-10-11T20:00:00Z");
const versions = ["core-version", "publisher-version", "rendezvous-version"];
const older = "9".repeat(40);
function fixture() {
  const inputs = { tag: "v4.31.0", source_sha: source, artifact_digest: digest,
    configuration_digest: digest, migration_digest: digest, expected_predecessor: promotionDigest(versions) };
  const environment = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_run", GITHUB_REPOSITORY: repository,
    GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "1234",
    GITHUB_SHA: controller, GITHUB_WORKFLOW_SHA: controller,
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/promote-production.yml@refs/heads/main`,
    GITHUB_EVENT_PATH: "/provider/event.json", GITHUB_TOKEN: "fixture-only-secret",
    ATRINIK_DELIVERY_SOURCE_ROOT: "/selected", ATRINIK_PROMOTION_TAG: inputs.tag,
    ATRINIK_PROMOTION_SHA: source, ATRINIK_PROMOTION_ARTIFACT_DIGEST: digest,
    ATRINIK_PROMOTION_CONFIG_DIGEST: digest, ATRINIK_PROMOTION_MIGRATION_DIGEST: digest,
    ATRINIK_PROMOTION_PREDECESSOR: inputs.expected_predecessor,
  };
  const event = { repository: { full_name: repository }, sender: { id: 123 },
    workflow_run: { id: 777, name: "Deploy development", path: ".github/workflows/deploy-development.yml",
      event: "workflow_run", head_branch: "main", head_sha: controller, status: "completed", conclusion: "success",
      repository: { full_name: repository }, head_repository: { full_name: repository } } };
  const evidence = {
    repo: { full_name: repository, default_branch: "main", fork: false },
    branch: { name: "main", protected: true, commit: { sha: currentMain } },
    run: { id: 1234, run_attempt: 1, event: "workflow_run", head_branch: "main",
      head_sha: controller, path: ".github/workflows/promote-production.yml",
      repository: { full_name: repository }, head_repository: { full_name: repository },
      status: "in_progress", conclusion: null, actor: { id: 123, login: "operator" }, triggering_actor: { id: 123 },
      created_at: "2026-10-11T19:30:00Z" },
    release: { id: 7, tag_name: inputs.tag, immutable: true, draft: false, prerelease: false,
      published_at: "2026-10-10T12:00:00Z" }, tagSha: source,
    sourceComparison: { status: "ahead", merge_base_commit: { sha: source } },
    controllerComparison: { status: "ahead", merge_base_commit: { sha: controller } },
    checks: [{ path: ".github/workflows/check.yml", event: "push", head_branch: "main", head_sha: source,
      repository: { full_name: repository }, head_repository: { full_name: repository },
      status: "completed", conclusion: "success", updated_at: "2026-10-10T11:00:00Z" }],
    developmentRuns: [{ id: 555, run_attempt: 1, path: ".github/workflows/deploy-development.yml", event: "workflow_run",
      head_branch: "main", head_sha: source, repository: { full_name: repository }, head_repository: { full_name: repository },
      status: "completed", conclusion: "success", updated_at: "2026-10-10T11:05:00Z" }],
    developmentComparison: { status: "ahead", merge_base_commit: { sha: source } },
    developmentJobs: [{ name: "validate", run_id: 555, head_sha: source, status: "completed", conclusion: "success" },
      { name: "deploy", run_id: 555, head_sha: source, status: "completed", conclusion: "success" }],
    actorPermission: { permission: "admin", user: { id: 123 } },
    jobs: [{ name: "validate", run_id: 1234, run_attempt: 1, head_sha: controller,
      status: "completed", conclusion: "success" }],
    approvals: [{ state: "approved", user: { id: 456 }, environments: [{ id: 999, name: "production" }] }],
    protection: { id: 999, name: "production",
      deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
      protection_rules: [{ type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "User", reviewer: { id: 456 } }] }] },
  };
  return { inputs, environment, event, evidence, now, expected: { tag: inputs.tag, sha: source } };
}
// Evidence as returned by readPromotionEvidence: the newest DEV run is selected.
const read = (f) => ({ ...f.evidence, developmentRun: f.evidence.developmentRuns[0] ?? null,
  developmentComparison: f.evidence.developmentRuns[0]?.head_sha === f.evidence.tagSha ? null : f.evidence.developmentComparison });
// A later main commit fenced the release's own DEV run; DEV then delivered it.
function laterDevelopment(f, comparison = { status: "ahead", merge_base_commit: { sha: source } }) {
  const later = "e".repeat(40);
  f.evidence.developmentRuns[0].head_sha = later;
  for (const job of f.evidence.developmentJobs) job.head_sha = later;
  f.evidence.developmentComparison = comparison;
  return later;
}
const context = (f) => ({ environment: f.environment, event: f.event, evidence: read(f), expected: f.expected, now: f.now });

function fakeFetch(f, mutate = () => {}) {
  return async (url, options) => {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer fixture-only-secret");
    assert(!url.includes("fixture-only-secret"));
    const path = new URL(url).pathname.replace(`/repos/${repository}`, "");
    const { evidence: e } = f;
    const routes = {
      "": e.repo, "/branches/main": e.branch, "/actions/runs/1234": e.run,
      "/releases/latest": e.release,
      [`/git/ref/tags/${e.release.tag_name}`]: { ref: `refs/tags/${e.release.tag_name}`, object: { type: "commit", sha: e.tagSha } },
      [`/compare/${e.tagSha}...main`]: e.sourceComparison,
      [`/compare/${controller}...main`]: e.controllerComparison,
      [`/compare/${e.tagSha}...${e.developmentRuns[0]?.head_sha}`]: e.developmentComparison,
      "/actions/workflows/check.yml/runs": { total_count: e.checks.length, workflow_runs: e.checks },
      "/actions/workflows/deploy-development.yml/runs": { total_count: e.developmentRuns.length, workflow_runs: e.developmentRuns },
      "/actions/runs/555/attempts/1/jobs": { total_count: e.developmentJobs.length, jobs: e.developmentJobs },
      "/actions/runs/556/attempts/1/jobs": { total_count: (e.newerJobs ?? []).length, jobs: e.newerJobs ?? [] },
      [`/compare/${older}...${e.tagSha}`]: e.supersedeComparison,
      "/environments/production": e.protection,
      "/actions/runs/1234/attempts/1/jobs": { total_count: e.jobs.length, jobs: e.jobs },
      "/actions/runs/1234/approvals": e.approvals,
      "/collaborators/operator/permission": e.actorPermission,
    };
    assert(Object.hasOwn(routes, path), path);
    let value = structuredClone(routes[path]);
    value = mutate(path, value) ?? value;
    return new Response(JSON.stringify(value), { status: 200 });
  };
}
const options = (f, extra = {}) => ({ environment: f.environment, readEvent: async () => JSON.stringify(f.event),
  fetcher: fakeFetch(f), now: () => now, ...extra });

test("selected source can lag both controller and newer main without replacement", () => {
  const f = fixture();
  assert.equal(validatePromotionContext(f.environment, f.event, source, false).source_sha, source);
  assert.deepEqual(validatePromotionEvidence(context(f)), { tag: "v4.31.0", sha: source, created: Date.parse(f.evidence.run.created_at) });
  validatePromotionPlan(f.inputs, { deploy: digest, configDigest: digest, migrationDigest: digest });
  validatePromotionPredecessor(f.inputs, versions);
});

test("release, draft finalization and DEV completion triggers are accepted; nothing else starts a promotion", () => {
  const f = fixture();
  validatePromotionTrigger(f.environment, f.event);
  for (const [path, event] of [[".github/workflows/release.yml", "push"], [".github/workflows/release.yml", "workflow_dispatch"],
    [".github/workflows/finalize-release-draft.yml", "workflow_dispatch"]])
    validatePromotionTrigger(f.environment, { ...f.event, workflow_run: { ...f.event.workflow_run, path, event } });
  f.event.workflow_run = { ...f.event.workflow_run, name: "Semantic Release", path: ".github/workflows/release.yml", event: "push" };
  for (const change of [
    (w) => { w.event = "workflow_run"; },
    (w) => { w.path = ".github/workflows/check.yml"; },
    (w) => { w.path = ".github/workflows/finalize-release-draft.yml"; w.event = "push"; },
    (w) => { w.path = ".github/workflows/deploy-development.yml"; w.event = "push"; },
    (w) => { w.conclusion = "failure"; },
    (w) => { w.status = "in_progress"; },
    (w) => { w.head_branch = "4.70.x"; },
    (w) => { w.head_repository.full_name = "attacker/metaserver-worker"; },
    (w) => { w.id = 0; },
  ]) {
    const changed = structuredClone(f.event); change(changed.workflow_run);
    assert.throws(() => validatePromotionTrigger(f.environment, changed), /successful main release or DEV/u);
  }
});

for (const [name, modify] of [
  ["manual dispatch", (f) => { f.environment.GITHUB_EVENT_NAME = "workflow_dispatch"; }],
  ["tag push", (f) => { f.environment.GITHUB_EVENT_NAME = "push"; }],
  ["fork", (f) => { f.environment.GITHUB_REPOSITORY = "attacker/metaserver-worker"; }],
  ["pull request", (f) => { f.environment.GITHUB_REF = "refs/pull/1/merge"; }],
  ["run replay", (f) => { f.environment.GITHUB_RUN_ATTEMPT = "2"; }],
  ["controller mismatch", (f) => { f.environment.GITHUB_WORKFLOW_SHA = source; }],
  ["missing trigger", (f) => { delete f.event.workflow_run; }],
  ["prerelease coordinates", (f) => { f.environment.ATRINIK_PROMOTION_TAG = "v4.31.0-rc.1"; }],
  ["missing planned digest", (f) => { delete f.environment.ATRINIK_PROMOTION_CONFIG_DIGEST; }],
]) test(`rejects context: ${name}`, () => {
  const f = fixture(); modify(f);
  assert.throws(() => validatePromotionContext(f.environment, f.event, source, false));
});

test("rejects wrong or dirty selected checkout", () => {
  const f = fixture();
  assert.throws(() => validatePromotionContext(f.environment, f.event, controller, false));
  assert.throws(() => validatePromotionContext(f.environment, f.event, source, true));
});

for (const [name, modify] of [
  ["moved tag", (e) => { e.tagSha = controller; }],
  ["mutable release", (e) => { e.release.immutable = false; }],
  ["draft release", (e) => { e.release.draft = true; }],
  ["prerelease", (e) => { e.release.prerelease = true; }],
  ["newer release published", (e) => { e.release.tag_name = "v4.32.0"; }],
  ["release after run", (e) => { e.release.published_at = "2026-10-11T19:45:00Z"; }],
  ["unvalidated source", (e) => { e.checks = []; }],
  ["PR-only validation", (e) => { e.checks[0].event = "pull_request"; }],
  ["validation after run", (e) => { e.checks[0].updated_at = "2026-10-11T19:45:00Z"; }],
  ["no DEV delivery", (e) => { e.developmentRuns = []; }],
  ["DEV delivery of an unrelated commit", (e) => { e.developmentRuns[0].head_sha = controller; }],
  ["newest DEV delivery predates the release", (e) => { e.developmentRuns[0].head_sha = currentMain;
    for (const job of e.developmentJobs) job.head_sha = currentMain;
    e.developmentComparison = { status: "behind", merge_base_commit: { sha: currentMain } }; }],
  ["newest DEV delivery diverged", (e) => { e.developmentRuns[0].head_sha = currentMain;
    for (const job of e.developmentJobs) job.head_sha = currentMain;
    e.developmentComparison = { status: "diverged", merge_base_commit: { sha: controller } }; }],
  ["DEV job of another commit", (e) => { e.developmentJobs[1].head_sha = controller; }],
  ["DEV delivery after run", (e) => { e.developmentRuns[0].updated_at = "2026-10-11T19:45:00Z"; }],
  ["DEV deploy job skipped", (e) => { e.developmentJobs[1].conclusion = "skipped"; }],
  ["DEV deploy job missing", (e) => { e.developmentJobs.pop(); }],
  ["DEV deploy job duplicated", (e) => { e.developmentJobs.push(structuredClone(e.developmentJobs[1])); }],
  ["source outside protected history", (e) => { e.sourceComparison.status = "diverged"; }],
  ["unprotected branch", (e) => { e.branch.protected = false; }],
  ["cancelled run", (e) => { e.run.status = "completed"; e.run.conclusion = "cancelled"; }],
  ["API run replay", (e) => { e.run.run_attempt = 2; }],
  ["wrong run", (e) => { e.run.id = 5678; }],
  ["manual run", (e) => { e.run.event = "workflow_dispatch"; }],
  ["different workflow", (e) => { e.run.path = ".github/workflows/release.yml"; }],
  ["stale queued run", (e) => { e.run.created_at = "2026-10-11T18:00:00Z"; }],
  ["future run", (e) => { e.run.created_at = "2026-10-11T21:00:00Z"; }],
  ["environment confusion", (e) => { e.protection.name = "development"; }],
  ["unprotected environment branches", (e) => { e.protection.deployment_branch_policy.protected_branches = false; }],
  ["configured reviewer without approval", (e) => { e.approvals = []; }],
  ["wrong environment approval", (e) => { e.approvals[0].environments[0].id = 998; }],
  ["self-approved run", (e) => { e.approvals[0].user.id = 123; }],
  ["rejected environment", (e) => { e.approvals[0].state = "rejected"; }],
  ["replayed validation", (e) => { e.jobs[0].run_attempt = 2; }],
  ["failed selected validation", (e) => { e.jobs[0].conclusion = "failure"; }],
  ["missing selected validation", (e) => { e.jobs = []; }],
  ["read-only triggering actor", (e) => { e.actorPermission.permission = "read"; }],
]) test(`rejects live authority: ${name}`, () => {
  const f = fixture(); modify(f.evidence);
  assert.throws(() => validatePromotionEvidence(context(f)));
});

test("a later main commit's DEV delivery accepts a release whose own DEV run was fenced", async () => {
  const f = fixture(); laterDevelopment(f);
  validatePromotionEvidence(context(f));
  for (const name of Object.keys(f.environment).filter((key) => key.startsWith("ATRINIK_"))) delete f.environment[name];
  f.evidence.jobs[0].status = "in_progress"; f.evidence.jobs[0].conclusion = null;
  assert.deepEqual(await validatePromotionSource(options(f)), { eligible: true, tag: "v4.31.0", sourceSha: source });
});

test("the reviewed merge is approval: no environment reviewer is required, a configured one is honored", () => {
  const f = fixture();
  f.evidence.protection.protection_rules = [{ type: "branch_policy" }];
  f.evidence.approvals = [];
  validatePromotionEvidence(context(f));
  f.evidence.protection.protection_rules = [{ type: "required_reviewers", prevent_self_review: false,
    reviewers: [{ type: "User", reviewer: { id: 123 } }] }];
  f.evidence.approvals = [{ state: "approved", user: { id: 123 }, environments: [{ id: 999, name: "production" }] }];
  validatePromotionEvidence(context(f));
});

test("each artifact dimension and the planned predecessor are independently fenced", () => {
  const f = fixture();
  for (const key of ["deploy", "configDigest", "migrationDigest"]) {
    const plan = { deploy: digest, configDigest: digest, migrationDigest: digest };
    plan[key] = "e".repeat(64);
    assert.throws(() => validatePromotionPlan(f.inputs, plan));
  }
  assert.throws(() => validatePromotionPredecessor(f.inputs, [...versions].reverse()));
  assert.throws(() => validatePromotionPredecessor(f.inputs, ["new-version", ...versions.slice(1)]));
});

test("fresh authority is fetched on every fence; moved tag prevents the next mutation", async () => {
  const f = fixture();
  const authority = await createProductionAuthority(options(f, { checkoutHead: source, dirty: false }));
  assert.equal(authority.sourceSha, source);
  assert.equal(authority.executionId, "1234");
  await authority.fence();
  f.evidence.tagSha = controller;
  await assert.rejects(authority.fence(), /provenance|changed after selection/);
});

test("a newer release published mid-run stops the older run before its next mutation", async () => {
  const f = fixture();
  const authority = await createProductionAuthority(options(f, { checkoutHead: source, dirty: false }));
  f.evidence.release = { ...f.evidence.release, id: 8, tag_name: "v4.32.0" };
  f.evidence.tagSha = controller;
  f.evidence.sourceComparison.merge_base_commit.sha = controller;
  let mutations = 0;
  await assert.rejects(async () => { await authority.fence(); mutations += 1; }, /changed after selection/);
  assert.equal(mutations, 0);
});

test("run expiry stops initial and subsequent authority handoff", async () => {
  const f = fixture();
  const created = Date.parse(f.evidence.run.created_at);
  let clock = created + 60 * 60 * 1000 + 1000;
  const base = options(f, { checkoutHead: source, dirty: false, now: () => clock });
  await assert.rejects(createProductionAuthority(base), /freshness/);

  clock = created + 60 * 60 * 1000 - 1000;
  const authority = await createProductionAuthority(base);
  clock += 2000;
  let mutations = 0;
  await assert.rejects(async () => { await authority.fence(); mutations += 1; }, /freshness/);
  assert.equal(mutations, 0);
});

for (const [name, change] of [
  ["tag moved", (f) => { f.evidence.tagSha = controller; }],
  ["run cancelled", (f) => { f.evidence.run.status = "completed"; f.evidence.run.conclusion = "cancelled"; }],
  ["actor permission revoked", (f) => { f.evidence.actorPermission.permission = "read"; }],
  ["DEV evidence lost", (f) => { f.evidence.developmentRuns = []; }],
]) test(`refreshes GitHub authority before each mutation: ${name}`, async () => {
  const f = fixture();
  for (const method of ["fence", "authorize"]) {
    const authority = await createProductionAuthority(options(f, { checkoutHead: source, dirty: false }));
    const saved = structuredClone(f.evidence);
    change(f);
    let mutations = 0;
    await assert.rejects(async () => { await authority[method](); mutations += 1; });
    assert.equal(mutations, 0);
    f.evidence = saved;
  }
});

test("annotated tags are peeled with a bounded exact commit check", async () => {
  const f = fixture(); const base = fakeFetch(f, (path, value) => path.startsWith("/git/ref/") ?
    { ...value, object: { type: "tag", sha: controller } } : value);
  const fetcher = async (url, options) => url.endsWith(`/git/tags/${controller}`) ?
    new Response(JSON.stringify({ object: { type: "commit", sha: source } })) : base(url, options);
  const evidence = await readPromotionEvidence(f.environment, fetcher);
  assert.equal(evidence.tagSha, source);
  assert.equal(evidence.developmentRun.id, 555);
  await assert.rejects(readPromotionEvidence(f.environment, async (url, options) =>
    url.endsWith(`/git/tags/${controller}`) ? new Response(JSON.stringify({ object: { type: "tag", sha: controller } })) :
      base(url, options)), /resolve/);
});

test("API errors do not reflect credential contents; oversized/incomplete responses fail", async () => {
  const f = fixture();
  await assert.rejects(readPromotionEvidence(f.environment, async () => {
    throw new Error(f.environment.GITHUB_TOKEN);
  }), (error) => !error.message.includes(f.environment.GITHUB_TOKEN));
  await assert.rejects(readPromotionEvidence(f.environment, async () => new Response("x".repeat(2_000_001))));
  await assert.rejects(readPromotionEvidence(f.environment, fakeFetch(f, (path, value) =>
    path === "/actions/workflows/check.yml/runs" ? { ...value, total_count: 101 } : value)), /incomplete/);
});

test("a prerelease or malformed latest release is never selected", async () => {
  for (const tag of ["v4.31.0-rc.1", "4.31.0", "v4.31", "$(false)"]) {
    const f = fixture(); f.evidence.release.tag_name = tag;
    await assert.rejects(readPromotionEvidence(f.environment, fakeFetch(f)), /stable/);
  }
});

for (const [name, rules] of [["missing", undefined], ["null", null], ["object", {}],
  ["null entry", [null]], ["array entry", [[]]], ["missing type", [{}]],
  ["unknown type", [{ type: "unknown" }]], ["duplicate rule", [{ type: "branch_policy" }, { type: "branch_policy" }]]])
  test(`rejects incomplete environment protection rules: ${name}`, () => {
    const f = fixture(); f.evidence.protection.protection_rules = rules;
    assert.throws(() => validatePromotionEvidence(context(f)));
  });

for (const [name, modify] of [
  ["missing self-review flag", (rule) => { delete rule.prevent_self_review; }],
  ["null self-review flag", (rule) => { rule.prevent_self_review = null; }],
  ["string self-review flag", (rule) => { rule.prevent_self_review = "false"; }],
  ["missing reviewers", (rule) => { delete rule.reviewers; }],
  ["empty reviewers", (rule) => { rule.reviewers = []; }],
  ["malformed reviewer", (rule) => { rule.reviewers = [null]; }],
]) test(`rejects malformed configured reviewer policy: ${name}`, () => {
  const f = fixture(); modify(f.evidence.protection.protection_rules[0]);
  f.evidence.approvals[0].user.id = f.event.sender.id;
  assert.throws(() => validatePromotionEvidence(context(f)));
});

test("DEV evidence is bounded and ignores deliveries that finish after this run was created", async () => {
  for (const change of [(value) => ({ ...value, workflow_runs: Array(21).fill(value.workflow_runs[0]), total_count: 21 }),
    (value) => ({ ...value, total_count: 0 }), (value) => ({ ...value, workflow_runs: undefined })]) {
    const f = fixture();
    await assert.rejects(readPromotionEvidence(f.environment, fakeFetch(f, (path, value) =>
      path === "/actions/workflows/deploy-development.yml/runs" ? change(value) : value)), /incomplete/);
  }
  // A newer DEV delivery of another commit completes mid-run: evidence is unchanged.
  const f = fixture();
  f.evidence.developmentRuns.unshift({ ...structuredClone(f.evidence.developmentRuns[0]), id: 556,
    head_sha: "e".repeat(40), updated_at: "2026-10-11T19:40:00Z" });
  f.evidence.newerJobs = [{ name: "deploy", run_id: 556, head_sha: "e".repeat(40), status: "completed", conclusion: "success" }];
  const evidence = await readPromotionEvidence(f.environment, fakeFetch(f));
  assert.equal(evidence.developmentRun.id, 555);
  validatePromotionEvidence({ ...context(f), evidence });
});

test("a newer DEV run whose deploy job did not succeed does not hide an older accepting delivery", async () => {
  const f = fixture();
  f.evidence.developmentRuns.unshift({ ...structuredClone(f.evidence.developmentRuns[0]), id: 556 });
  f.evidence.newerJobs = [{ name: "deploy", run_id: 556, head_sha: source, status: "completed", conclusion: "skipped" }];
  const evidence = await readPromotionEvidence(f.environment, fakeFetch(f));
  assert.equal(evidence.developmentRun.id, 555);
  // A rerun is never DEV evidence.
  const rerun = fixture(); rerun.evidence.developmentRuns[0].run_attempt = 2;
  assert.equal((await readPromotionEvidence(rerun.environment, fakeFetch(rerun))).developmentRun, null);
});

for (const path of ["/actions/workflows/check.yml/runs",
  "/actions/runs/555/attempts/1/jobs", "/actions/runs/1234/attempts/1/jobs"])
  for (const [name, count] of [["missing", undefined], ["null", null], ["negative", -1],
    ["negative zero", -0], ["string", "1"], ["fractional", 1.5], ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["underreported", 0], ["overreported", 3], ["truncated", 101]])
    test(`rejects malformed or incomplete inventory ${path}: ${name}`, async () => {
      const f = fixture();
      // JSON.stringify canonicalizes -0 to 0, which still contradicts the returned rows.
      await assert.rejects(readPromotionEvidence(f.environment,
        fakeFetch(f, (actualPath, value) => actualPath === path ? { ...value, total_count: count } : value)), /incomplete/);
    });

test("selection reports the latest ready release before selected checkout or execution", async () => {
  const f = fixture();
  // Nothing is selected yet; the validation job is in progress and no deployment
  // secret or planned coordinate is present.
  for (const name of Object.keys(f.environment).filter((key) => key.startsWith("ATRINIK_"))) delete f.environment[name];
  f.evidence.jobs[0].status = "in_progress";
  f.evidence.jobs[0].conclusion = null;
  f.evidence.approvals = [];
  assert.deepEqual(await validatePromotionSource(options(f)), { eligible: true, tag: "v4.31.0", sourceSha: source });
});

for (const [name, modify] of [
  ["Check still running", (f) => { f.evidence.checks = []; }],
  ["DEV still running", (f) => { f.evidence.developmentRuns = []; }],
  ["DEV deploy job not finished", (f) => { f.evidence.developmentJobs[1].status = "in_progress"; f.evidence.developmentJobs[1].conclusion = null; }],
]) test(`selection waits for a later trigger when ${name}`, async () => {
  const f = fixture(); modify(f);
  delete f.environment.ATRINIK_PROMOTION_TAG; delete f.environment.ATRINIK_PROMOTION_SHA;
  assert.deepEqual(await validatePromotionSource(options(f)), { eligible: false, tag: "v4.31.0", sourceSha: source });
  // Once selected, the same gap is a failure rather than a skip.
  const selected = fixture(); modify(selected);
  await assert.rejects(validatePromotionSource(options(selected)), /Check or DEV/);
});

for (const [name, modify] of [
  ["arbitrary revision", (f) => { f.evidence.sourceComparison.status = "diverged"; }],
  ["mutable release", (f) => { f.evidence.release.immutable = false; }],
  ["tag and selection mismatch", (f) => { f.evidence.tagSha = controller; f.evidence.sourceComparison.merge_base_commit.sha = controller; }],
  ["unauthorized actor", (f) => { f.evidence.actorPermission.permission = "read"; }],
  ["invalid selected coordinates", (f) => { f.environment.ATRINIK_PROMOTION_SHA = "SECRET"; }],
]) test(`source preflight denies untrusted release before npm execution: ${name}`, async () => {
  const f = fixture(); modify(f);
  await assert.rejects(validatePromotionSource(options(f)));
});

function planEngine(result, calls = []) {
  return async () => ({
    runDelivery: async (value) => { calls.push(value); return result; },
    currentDeliveryFailureRecord: () => ({ outcome: "production-delivery-stopped", reason: "fixture" }),
  });
}
const plannedResult = () => ({ outcome: "planned", sourceSha: source, deployableDigest: "1".repeat(64),
  configDigest: "2".repeat(64), migrationDigest: "3".repeat(64), predecessorVersions: [...versions],
  liveSources: [controller, controller, null] });
function liveFetch(f, comparison = { status: "ahead", merge_base_commit: { sha: controller } }) {
  const base = fakeFetch(f);
  return async (url, request) => new URL(url).pathname.endsWith(`/compare/${controller}...${source}`) ?
    new Response(JSON.stringify(comparison)) : base(url, request);
}

test("a newer descendant latest release cleanly supersedes the selection before any credentialed step", async () => {
  const f = fixture();
  f.environment.ATRINIK_PROMOTION_TAG = "v4.30.0"; f.environment.ATRINIK_PROMOTION_SHA = older;
  f.evidence.supersedeComparison = { status: "ahead", merge_base_commit: { sha: older } };
  assert.deepEqual(await validatePromotionSource(options(f)),
    { eligible: false, superseded: true, tag: "v4.30.0", sourceSha: older });
  // Planning and every authority fence still fail closed on the same change.
  f.environment.GITHUB_OUTPUT = "/provider/output";
  await assert.rejects(runPromotionPlan(options(f, { loadDelivery: async () => assert.fail("no engine") })), /exact selected release/);
  await assert.rejects(createProductionAuthority(options(f, { checkoutHead: older, dirty: false })), /changed after selection/);
});

for (const [name, comparison] of [["older", { status: "behind", merge_base_commit: { sha: source } }],
  ["diverged", { status: "diverged", merge_base_commit: { sha: currentMain } }]])
  test(`a latest release that is ${name} than the selection fails instead of superseding`, async () => {
    const f = fixture();
    f.environment.ATRINIK_PROMOTION_TAG = "v4.32.0"; f.environment.ATRINIK_PROMOTION_SHA = older;
    f.evidence.supersedeComparison = comparison;
    await assert.rejects(validatePromotionSource(options(f)), /changed after selection/);
  });

test("plan emits exactly the four planned digests and never the private version IDs", async () => {
  const f = fixture(); const calls = []; let written = "";
  f.environment.GITHUB_OUTPUT = "/provider/output";
  const outputs = await runPromotionPlan(options(f, { fetcher: liveFetch(f), loadDelivery: planEngine(plannedResult(), calls),
    writeOutput: async (text) => { written += text; } }));
  assert.deepEqual(calls, [{ target: "production", sourceRoot: "/selected", mode: "plan" }]);
  assert.deepEqual(outputs, { artifact_digest: "1".repeat(64), configuration_digest: "2".repeat(64),
    migration_digest: "3".repeat(64), expected_predecessor: promotionDigest(versions) });
  assert.equal(written, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
  for (const version of versions) assert(!written.includes(version));
  validatePromotionInputs({ tag: f.inputs.tag, source_sha: source, ...outputs });
});

for (const [name, comparison] of [["newer live source", { status: "behind", merge_base_commit: { sha: source } }],
  ["diverged live source", { status: "diverged", merge_base_commit: { sha: currentMain } }]])
  test(`plan refuses to overwrite a ${name}`, async () => {
    const f = fixture(); let written = false;
    f.environment.GITHUB_OUTPUT = "/provider/output";
    await assert.rejects(runPromotionPlan(options(f, { fetcher: liveFetch(f, comparison),
      loadDelivery: planEngine(plannedResult()), writeOutput: async () => { written = true; } })), /not an ancestor/);
    assert.equal(written, false);
  });

for (const [name, change] of [
  ["different source", (r) => { r.sourceSha = controller; }],
  ["missing digest", (r) => { delete r.configDigest; }],
  ["missing predecessor", (r) => { r.predecessorVersions.pop(); }],
  ["malformed live source", (r) => { r.liveSources[0] = "SECRET"; }],
  ["no-op outcome", (r) => { r.outcome = "dry-run"; }],
]) test(`plan rejects an incomplete engine result: ${name}`, async () => {
  const f = fixture(); const result = plannedResult(); change(result);
  f.environment.GITHUB_OUTPUT = "/provider/output";
  await assert.rejects(runPromotionPlan(options(f, { fetcher: liveFetch(f), loadDelivery: planEngine(result),
    writeOutput: async () => assert.fail("no output") })));
});

test("plan requires the exact still-ready selection before loading the engine", async () => {
  const f = fixture(); f.environment.GITHUB_OUTPUT = "/provider/output"; f.evidence.developmentRuns = [];
  let loaded = false;
  await assert.rejects(runPromotionPlan(options(f, { loadDelivery: async () => { loaded = true; } })));
  assert.equal(loaded, false);
});

test("promotion wrapper preserves bounded engine failure and recovery evidence", async () => {
  const records = [];
  const underlying = new Error("SECRET-CREDENTIAL private-provider-id raw command output");
  const safe = { outcome: "production-delivery-stopped", reason: "unexpected-internal-error",
    sourceSha: source, deployableDigest: digest, failedRole: "active:publisher",
    completedRoles: ["staged:core", "staged:publisher", "staged:rendezvous"], recoveryOutcome: "disabled-core-proven" };
  const exitCode = await runPromotionDelivery({ environment: { ATRINIK_DELIVERY_SOURCE_ROOT: "/selected" },
    loadDelivery: async () => ({
      runDelivery: async (options) => {
        assert.deepEqual(options, { target: "production", sourceRoot: "/selected", mode: "deploy" });
        throw underlying;
      },
      currentDeliveryFailureRecord: (error) => { assert.equal(error, underlying); return safe; },
    }), reportFailure: (record) => records.push(record) });
  assert.equal(exitCode, 1);
  assert.deepEqual(records.map((record) => JSON.parse(record)), [safe]);
  assert.doesNotMatch(records[0], /SECRET|private-provider|raw command/u);
});

test("promotion wrapper fails closed without a trusted engine failure reporter", async () => {
  let deliveries = 0; const records = [];
  assert.equal(await runPromotionDelivery({ loadDelivery: async () => ({ runDelivery: () => { deliveries += 1; } }),
    reportFailure: (record) => records.push(JSON.parse(record)) }), 1);
  assert.equal(deliveries, 0);
  assert.equal(records[0].reason, "authority-or-delivery-verification-failed");
  assert.equal(await runPromotionDelivery({ loadDelivery: async () => { throw new Error("SECRET import failure"); },
    reportFailure: (record) => assert.doesNotMatch(record, /SECRET/u) }), 1);
});

test("dry run is credential-free and cannot invoke deployment or network", () => {
  const f = fixture();
  const env = Object.fromEntries(Object.entries(f.environment).filter(([name]) => name.startsWith("ATRINIK_PROMOTION_")));
  const result = spawnSync(process.execPath, ["scripts/production-promotion.mjs", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).mutation, false);
  assert.throws(() => validatePromotionInputs({ ...f.inputs, tag: "$(false)" }));
});

test("workflow is one automatic serialized writer with credentials only in plan and execution steps", async () => {
  const workflow = await readFile(new URL("../.github/workflows/promote-production.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on:\n  workflow_run:\n    workflows: \[Semantic Release, Finalize verified release draft, Deploy development\]\n    types: \[completed\]\n    branches: \[main\]\n/mu);
  assert.doesNotMatch(workflow, /^  (?:push|release|pull_request|workflow_call|workflow_dispatch|schedule):/mu);
  assert.doesNotMatch(workflow, /inputs\./u);
  assert.match(workflow, /group: metaserver-production-promotion\n  cancel-in-progress: false/u);
  assert.match(workflow, /environment: production/u);
  const [validation, promotion] = workflow.split("  promote:");
  assert.doesNotMatch(validation, /secrets\.|CLOUDFLARE_API_TOKEN/u);
  assert.match(promotion, /needs\.validate\.outputs\.eligible == 'true'/u);
  const [preparation, credentialed] = promotion.split("      - name: Plan promotion");
  assert.doesNotMatch(preparation, /secrets\./u);
  const [plan, execution] = credentialed.split("      - name: Verify authority and promote");
  assert.match(plan, /run: node controller\/scripts\/production-promotion\.mjs --plan/u);
  assert.doesNotMatch(plan, /RESOURCE_READ_TOKEN|uses:/u);
  for (const [name, output] of [["ARTIFACT_DIGEST", "artifact_digest"], ["CONFIG_DIGEST", "configuration_digest"],
    ["MIGRATION_DIGEST", "migration_digest"], ["PREDECESSOR", "expected_predecessor"]])
    assert.match(execution, new RegExp(`ATRINIK_PROMOTION_${name}: \\$\\{\\{ steps\\.plan\\.outputs\\.${output} \\}\\}`, "u"));
  assert.match(execution, /ATRINIK_DELIVERY_RESOURCE_POLICY: \$\{\{ secrets\.ATRINIK_DELIVERY_RESOURCE_POLICY \}\}/u);
  assert.match(execution, /ATRINIK_DELIVERY_RESOURCE_READ_TOKEN: \$\{\{ secrets\.ATRINIK_DELIVERY_RESOURCE_READ_TOKEN \}\}/u);
  assert.match(execution, /uses: \.\/controller\/\.github\/actions\/promote-production/u);
  assert.doesNotMatch(workflow, /RECOVERY_PUBLIC_KEY/u);
  const action = await readFile(new URL("../.github/actions/promote-production/action.yml", import.meta.url), "utf8");
  assert.match(action, /using: node24/u);
  assert.match(action, /main: \.\.\/\.\.\/\.\.\/scripts\/production-promotion-action\.mjs/u);
  const entry = await readFile(new URL("./production-promotion-action.mjs", import.meta.url), "utf8");
  assert.match(entry, /process\.exitCode = await runPinnedPromotion\(\)/u);
  assert.doesNotMatch(entry, /import\s.*(?:production-promotion|production-delivery)\.mjs/u);
  assert.doesNotMatch(credentialed, /npm (?:ci|run check)/u);
  assert.match(promotion, /path: controller/u);
  assert.match(promotion, /path: selected/u);
  for (const job of [validation, promotion]) {
    assert.match(job, /package-manager-cache: false/u);
    assert.match(job, /ref: \$\{\{ steps\.source\.outputs\.source_sha \}\}/u);
    const preflight = job.indexOf("run: node controller/scripts/production-promotion.mjs --validate-source");
    assert(preflight >= 0 && preflight < job.indexOf("path: selected"));
    assert(preflight < job.indexOf("run: npm install"));
  }
  // Every selected-source step of the validation job is gated on eligibility.
  for (const step of validation.split("      - name: ").slice(3))
    assert.match(step, /if: steps\.source\.outputs\.eligible == 'true'/u, step);
  assert.doesNotMatch(promotion, /contents: write|id-token: write/u);
  const selectedNode = validation.indexOf("node-version-file: selected/.nvmrc");
  assert(selectedNode > validation.indexOf("path: selected"));
  assert(selectedNode < validation.indexOf("run: npm install"));
  assert.match(promotion, /node-version-file: controller\/\.nvmrc/u);
  assert.doesNotMatch(promotion, /selected\/\.nvmrc/u);
});

async function launcherFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "promotion-node-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const version = (await readFile(new URL("../.nvmrc", import.meta.url), "utf8")).trim();
  const cache = join(root, "cache");
  const bin = join(cache, "node", version, process.arch, "bin");
  await mkdir(bin, { recursive: true });
  const node = join(bin, "node");
  await writeFile(node, "fixture executable", { mode: 0o700 });
  return { root, cache, node, version, environment: { RUNNER_TOOL_CACHE: cache } };
}

test("action launcher selects the pinned cache Node and passes capabilities only to the trusted controller", async (t) => {
  const f = await launcherFixture(t);
  const environment = { ...f.environment, PATH: "/untrusted-path", NODE_OPTIONS: "--require /private/preload",
    NODE_PATH: "/private/modules", ACTIONS_RUNTIME_TOKEN: "artifact-secret", ACTIONS_RUNTIME_URL: "artifact-url",
    ACTIONS_RESULTS_URL: "results-url", GITHUB_TOKEN: "github-secret", CLOUDFLARE_API_TOKEN: "cloudflare-secret",
    ATRINIK_DELIVERY_SOURCE_ROOT: "/selected", ATRINIK_DELIVERY_RESOURCE_POLICY: "private-policy" };
  let calls = 0;
  assert.equal(await runPinnedPromotion({ environment, run: (executable, args, options) => {
    calls++;
    assert.equal(executable, f.node);
    assert.equal(options.shell, false);
    assert.equal(options.cwd, fileURLToPath(new URL("../", import.meta.url)));
    if (calls === 1) {
      assert.deepEqual(args, ["--version"]);
      assert.deepEqual(options.env, {});
      assert.equal(options.timeout, 5_000);
      assert.equal(options.maxBuffer, 1024);
      assert.equal(options.killSignal, "SIGKILL");
      assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
      return { status: 0, stdout: `v${f.version}\n`, stderr: "" };
    }
    assert.deepEqual(args, [fileURLToPath(new URL("./production-promotion.mjs", import.meta.url)), "--execute"]);
    const expected = { ...environment }; delete expected.NODE_OPTIONS; delete expected.NODE_PATH;
    assert.deepEqual(options.env, expected);
    assert.equal(options.stdio, "inherit");
    assert.equal(options.timeout, 30 * 60 * 1000);
    assert.equal(options.killSignal, "SIGKILL");
    return { status: 0 };
  } }), 0);
  assert.equal(calls, 2);
});

for (const [name, mutate] of [
  ["missing cache", async (f) => { delete f.environment.RUNNER_TOOL_CACHE; }],
  ["relative cache", async (f) => { f.environment.RUNNER_TOOL_CACHE = "cache"; }],
  ["noncanonical cache", async (f) => { f.environment.RUNNER_TOOL_CACHE += "/../cache"; }],
  ["symlinked cache", async (f) => { const link = join(f.root, "alias"); await symlink(f.cache, link); f.environment.RUNNER_TOOL_CACHE = link; }],
  ["missing binary", async (f) => { await rm(f.node); }],
  ["nonregular binary", async (f) => { await rm(f.node); await mkdir(f.node); }],
  ["nonexecutable binary", async (f) => { await chmod(f.node, 0o600); }],
  ["binary outside cache", async (f) => {
    const outside = join(f.root, "outside"); await writeFile(outside, "private", { mode: 0o700 });
    await rm(f.node); await symlink(outside, f.node);
  }],
  ["symlinked version directory", async (f) => {
    const directory = join(f.cache, "node", f.version); const outside = join(f.root, "outside");
    await rm(directory, { recursive: true }); await mkdir(join(outside, process.arch, "bin"), { recursive: true });
    await writeFile(join(outside, process.arch, "bin", "node"), "private", { mode: 0o700 });
    await symlink(outside, directory);
  }],
]) test(`launcher rejects ${name} before probing or loading the engine`, async (t) => {
  const f = await launcherFixture(t); await mutate(f); let calls = 0; const records = [];
  assert.equal(await runPinnedPromotion({ environment: f.environment,
    run: () => { calls++; throw new Error("SECRET"); }, reportFailure: (record) => records.push(record) }), 1);
  assert.equal(calls, 0);
  assert.deepEqual(records.map(JSON.parse), [{ outcome: "production-promotion-stopped", reason: "pinned-node-launch-failed" }]);
});

// Each probe below is otherwise valid, so it must fail only for its named defect.
const pinnedNode = (await readFile(new URL("../.nvmrc", import.meta.url), "utf8")).trim();
for (const [name, result] of [
  ["wrong version", { status: 0, stdout: "v24.0.0\n", stderr: "" }],
  ["empty version", { status: 0, stdout: "", stderr: "" }],
  ["extra output", { status: 0, stdout: `v${pinnedNode}\nSECRET`, stderr: "" }],
  ["stderr", { status: 0, stdout: `v${pinnedNode}\n`, stderr: "SECRET" }],
  ["nonzero status", { status: 1, stdout: `v${pinnedNode}\n`, stderr: "" }],
  ["signal", { status: null, signal: "SIGKILL", stdout: "", stderr: "" }],
  ["timeout or oversized output", { error: new Error("SECRET private path"), status: null }],
]) test(`launcher rejects probe ${name} without starting the controller`, async (t) => {
  const f = await launcherFixture(t); let calls = 0; const records = [];
  assert.equal(await runPinnedPromotion({ environment: f.environment, run: () => { calls++; return result; },
    reportFailure: (record) => records.push(record) }), 1);
  assert.equal(calls, 1);
  assert.deepEqual(records.map(JSON.parse), [{ outcome: "production-promotion-stopped", reason: "pinned-node-launch-failed" }]);
});

test("launcher propagates controller exit status and signals and redacts execution failures", async (t) => {
  const f = await launcherFixture(t);
  for (const [result, expected, reported] of [[{ status: 7 }, 7, 0], [{ status: null, signal: "SIGTERM" }, 143, 0],
    [{ status: null }, 1, 1], [{ error: new Error("SECRET launch path") }, 1, 1]]) {
    let calls = 0; const records = [];
    assert.equal(await runPinnedPromotion({ environment: f.environment,
      run: () => ++calls === 1 ? { status: 0, stdout: `v${f.version}\n`, stderr: "" } : result,
      reportFailure: (record) => records.push(record) }), expected);
    assert.equal(calls, 2);
    assert.equal(records.length, reported);
    for (const record of records) assert.equal(JSON.parse(record).reason, "pinned-node-launch-failed");
  }
});

test("a mismatched action-host version still selects and probes the actual pinned Node", async (t) => {
  const f = await launcherFixture(t);
  // Copy the actual pinned binary, then model the independently versioned
  // action host. The child version check still runs in a real subprocess.
  assert.equal(process.versions.node, f.version);
  await copyFile(process.execPath, f.node); await chmod(f.node, 0o700);
  const hostVersion = Object.getOwnPropertyDescriptor(process.versions, "node");
  Object.defineProperty(process.versions, "node", { ...hostVersion, value: "0.0.0" });
  t.after(() => Object.defineProperty(process.versions, "node", hostVersion));
  let launched = false;
  assert.equal(await runPinnedPromotion({ environment: { ...f.environment, PATH: "/absent" },
    run: (executable, args, options) => {
      if (args[0] === "--version") return spawnSync(executable, args, options);
      // Exercise the chosen binary without executing the production controller.
      const actual = spawnSync(executable, ["-p", "process.versions.node"], { env: {}, encoding: "utf8" });
      assert.equal(actual.status, 0); assert.equal(actual.stdout, `${f.version}\n`); launched = true;
      return { status: 0 };
    } }), 0);
  assert(launched);
});

const diagnosticEndpoints = [
  ["repository", ""], ["main", "/branches/main"], ["run", "/actions/runs/1234"],
  ["latest-release", "/releases/latest"], ["tag", "/git/ref/tags/v4.31.0"],
  ["source-ancestry", `/compare/${source}...main`], ["controller-ancestry", `/compare/${controller}...main`],
  ["source-checks", "/actions/workflows/check.yml/runs"], ["environment", "/environments/production"],
  ["development-runs", "/actions/workflows/deploy-development.yml/runs"],
  ["development-jobs", "/actions/runs/555/attempts/1/jobs"],
  ["jobs", "/actions/runs/1234/attempts/1/jobs"], ["approvals", "/actions/runs/1234/approvals"],
  ["operator-permission", "/collaborators/operator/permission"], ["tag-object", `/git/tags/${controller}`],
];
const genericPromotionFailure = { outcome: "production-promotion-stopped", reason: "authority-or-delivery-verification-failed" };
const diagnosticPath = (url) => new URL(url).pathname.replace(`/repos/${repository}`, "");
async function rejectedSourceRecord(f, fetcher) {
  let caught;
  await assert.rejects(validatePromotionSource({ environment: f.environment,
    readEvent: async () => JSON.stringify(f.event), fetcher, now: () => now }), (error) => {
    caught = error; return true;
  });
  return sourceAuthenticationFailureRecord(caught);
}

for (const [endpoint, path] of diagnosticEndpoints) for (const status of [401, 403, 404, 429, 500, 503])
  test(`source diagnostics attribute HTTP ${status} to ${endpoint}`, async () => {
    const f = fixture();
    const base = fakeFetch(f, (actual, value) => endpoint === "tag-object" && actual.startsWith("/git/ref/") ?
      { ...value, object: { type: "tag", sha: controller } } : value);
    const record = await rejectedSourceRecord(f, async (url, options) => diagnosticPath(url) === path ?
      new Response("SECRET body and private identity", { status }) : base(url, options));
    assert.deepEqual(record, { ...genericPromotionFailure,
      sourceAuthentication: { stage: "evidence-read", category: "http-rejected", endpoint, httpStatus: status } });
  });

for (const status of ["403 SECRET", NaN, Infinity, 99, 600, 403.5, undefined])
  test(`source diagnostic omits invalid HTTP status ${String(status)}`, async () => {
    const record = await rejectedSourceRecord(fixture(), async () => ({ ok: false, status }));
    assert.deepEqual(record.sourceAuthentication, { stage: "evidence-read", category: "http-rejected", endpoint: "repository" });
  });

test("source failure formatter ignores unknown values without reading properties", () => {
  let reads = 0;
  const hostile = new Proxy({}, { get() { reads++; throw new Error("SECRET getter"); },
    ownKeys() { reads++; throw new Error("SECRET keys"); }, getPrototypeOf() { reads++; throw new Error("SECRET prototype"); } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  const getters = Object.defineProperties({}, Object.fromEntries(["name", "message", "stack", "sourceAuthentication"].map(key =>
    [key, { get() { reads++; throw new Error("SECRET getter"); } }])));
  for (const value of [undefined, null, "SECRET", 403, Symbol("SECRET"), new Error("SECRET"), hostile, revoked.proxy, getters,
    { sourceAuthentication: { stage: "evidence-read", category: "http-rejected", endpoint: "repository", httpStatus: 403 } }])
    assert.deepEqual(sourceAuthenticationFailureRecord(value), genericPromotionFailure);
  assert.equal(reads, 0);
});

test("source read diagnostics distinguish bounded transport and body failures without reflecting exceptions", async () => {
  const secret = new Proxy({}, { get() { throw new Error("SECRET property read"); } });
  let cancelled = 0;
  const cases = [
    ["transport", async () => { throw secret; }],
    ["body-unavailable", async () => new Response(null)],
    ["body-unavailable", async () => ({ ok: true, body: { getReader() { throw secret; } } })],
    ["body-read", async () => ({ ok: true, body: { getReader: () => ({ read: async () => { throw secret; } }) } })],
    ["body-too-large", async () => ({ ok: true, body: { getReader: () => ({
      read: async () => ({ done: false, value: new Uint8Array(2_000_001) }),
      cancel: async () => { cancelled++; throw secret; },
    }) } })],
    ["json-invalid", async () => new Response("SECRET malformed JSON")],
  ];
  for (const [category, fetcher] of cases) {
    const f = fixture(), base = fakeFetch(f);
    const record = await rejectedSourceRecord(f, (url, options) => diagnosticPath(url) === "/branches/main" ?
      fetcher() : base(url, options));
    assert.deepEqual(record.sourceAuthentication, { stage: "evidence-read", category, endpoint: "main" });
  }
  assert.equal(cancelled, 1);
  const f = fixture(); delete f.environment.GITHUB_TOKEN;
  let calls = 0;
  const record = await rejectedSourceRecord(f, async () => { calls++; throw secret; });
  assert.equal(calls, 0);
  assert.deepEqual(record.sourceAuthentication, { stage: "evidence-read", category: "missing-credential", endpoint: "repository" });
});

test("concurrent source reads retain their own failure attribution", async () => {
  const f = fixture(), base = fakeFetch(f);
  let rejectRepository, rejectMain;
  const waiting = new Promise(resolve => { rejectRepository = resolve; });
  const firstFailure = new Promise(resolve => { rejectMain = resolve; });
  const pending = rejectedSourceRecord(f, async (url, options) => {
    const path = diagnosticPath(url);
    if (path === "") { await waiting; return new Response("SECRET", { status: 401 }); }
    if (path === "/branches/main") { await firstFailure; return new Response("SECRET", { status: 403 }); }
    return base(url, options);
  });
  rejectMain();
  const record = await pending;
  rejectRepository();
  await waiting;
  assert.deepEqual(record.sourceAuthentication, { stage: "evidence-read", category: "http-rejected", endpoint: "main", httpStatus: 403 });
});

for (const [predicate, stage, mutate] of [
  ["input-coordinates", "trigger", f => { f.environment.ATRINIK_PROMOTION_TAG = "SECRET"; }],
  ["trigger-context", "trigger", f => { f.environment.GITHUB_RUN_ATTEMPT = "2"; }],
  ["trigger-run", "trigger", f => { f.event.workflow_run.conclusion = "failure"; }],
  ["run-identity", "source-provenance", f => { f.evidence.actorPermission.permission = "read"; }],
  ["release-provenance", "source-provenance", f => { f.evidence.release.immutable = false; }],
  ["source-check", "source-provenance", f => { f.evidence.checks = []; }],
  ["development-acceptance", "source-provenance", f => { f.evidence.developmentRuns = []; }],
  ["operator-identity", "evidence-read", f => { f.evidence.run.actor.login = "SECRET invalid"; }],
]) test(`source predicate diagnostic: ${predicate}`, async () => {
  const f = fixture(); mutate(f);
  const record = await rejectedSourceRecord(f, fakeFetch(f));
  assert.equal(record.sourceAuthentication.stage, stage);
  assert.equal(record.sourceAuthentication.category, "predicate");
  assert.equal(record.sourceAuthentication.predicate, predicate);
  assert.doesNotMatch(JSON.stringify(record), /SECRET/u);
});

test("event diagnostics distinguish read and JSON failures", async () => {
  for (const [category, readEvent] of [["body-read", async () => { throw new Error("SECRET path"); }],
    ["json-invalid", async () => "SECRET invalid JSON"]]) {
    await assert.rejects(validatePromotionSource({ environment: fixture().environment, readEvent }), error => {
      assert.deepEqual(sourceAuthenticationFailureRecord(error).sourceAuthentication, { stage: "event", category });
      return true;
    });
  }
});

test("rejected source CLI writes no selected output and never loads the Cloudflare delivery engine", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "promotion-source-diagnostics-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = fixture(), eventPath = join(root, "event.json"), outputPath = join(root, "output");
  await writeFile(eventPath, JSON.stringify(f.event));
  await writeFile(outputPath, "existing-output\n");
  // This isolated copy cannot import any delivery/provider module. An invalid
  // trigger must stop before even a GitHub read, and must preserve step output.
  const entry = join(root, "production-promotion.mjs");
  await copyFile(new URL("./production-promotion.mjs", import.meta.url), entry);
  const result = spawnSync(process.execPath, [entry, "--validate-source"], { encoding: "utf8",
    env: { ...f.environment, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath, GITHUB_RUN_ATTEMPT: "2" } });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), { ...genericPromotionFailure,
    sourceAuthentication: { stage: "trigger", category: "predicate", predicate: "trigger-context" } });
  assert.equal(await readFile(outputPath, "utf8"), "existing-output\n");
  const missingOutput = spawnSync(process.execPath, [entry, "--validate-source"], { encoding: "utf8", env: {} });
  assert.equal(missingOutput.status, 1);
  assert.deepEqual(JSON.parse(missingOutput.stderr).sourceAuthentication,
    { stage: "output", category: "predicate", predicate: "output-path" });
});
