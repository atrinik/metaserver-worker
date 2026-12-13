// Copyright (C) 2026 Atrinik contributors
// The trusted main controller promotes the latest immutable stable release after a
// successful main push has been released and accepted by DEV. No dispatch input,
// local approval file or caller-selected module can grant production authority.
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = "atrinik/metaserver-worker";
const workflow = ".github/workflows/promote-production.yml";
const checkWorkflow = ".github/workflows/check.yml";
const developmentWorkflow = ".github/workflows/deploy-development.yml";
// Only these completed main workflows may start a promotion, each with its own
// event. Semantic-release publishes with the workflow token, which never emits a
// `release` event; the draft finalizer is the manual publication path.
const triggers = Object.freeze({
  ".github/workflows/release.yml": Object.freeze(["push", "workflow_dispatch"]),
  ".github/workflows/finalize-release-draft.yml": Object.freeze(["workflow_dispatch"]),
  [developmentWorkflow]: Object.freeze(["workflow_run"]),
});
const shaPattern = /^[0-9a-f]{40}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const stableTagPattern = /^v\d+\.\d+\.\d+$/u;
// Bounded DEV evidence scan: recent successful runs, and at most this many job reads.
const developmentScan = 20;
const developmentJobReads = 5;
const fields = {
  tag: "ATRINIK_PROMOTION_TAG",
  source_sha: "ATRINIK_PROMOTION_SHA",
  artifact_digest: "ATRINIK_PROMOTION_ARTIFACT_DIGEST",
  configuration_digest: "ATRINIK_PROMOTION_CONFIG_DIGEST",
  migration_digest: "ATRINIK_PROMOTION_MIGRATION_DIGEST",
  expected_predecessor: "ATRINIK_PROMOTION_PREDECESSOR",
};
// Only this module can brand a diagnostic. Formatting never examines thrown values.
const sourceFailures = new WeakMap();
const sourceStages = new Set(["event", "trigger", "evidence-read", "tag-resolution", "inventory", "source-provenance",
  "plan", "output"]);
const sourceCategories = new Set(["missing-credential", "transport", "http-rejected", "body-unavailable", "body-read",
  "body-too-large", "json-invalid", "predicate", "unknown"]);
const sourceEndpoints = new Set(["repository", "main", "run", "latest-release", "tag", "source-ancestry",
  "controller-ancestry", "source-checks", "development-runs", "development-ancestry", "development-jobs", "supersede-ancestry", "environment", "jobs", "approvals",
  "operator-permission", "tag-object", "live-ancestry"]);
const sourcePredicates = new Set(["input-fields", "input-coordinates", "trigger-context", "trigger-run",
  "execution-inputs", "run-identity", "release-provenance", "candidate-changed", "source-check", "development-acceptance",
  "operator-identity", "annotated-tag", "tag-commit", "source-inventory", "development-inventory", "jobs-inventory",
  "live-downgrade", "plan-result", "output-path"]);
const fail = (message, stage, category = "predicate", endpoint, predicate, status) => {
  const error = new Error(`production promotion: ${message}`);
  if (sourceStages.has(stage) && sourceCategories.has(category)) {
    const diagnostic = { stage, category };
    if (sourceEndpoints.has(endpoint)) diagnostic.endpoint = endpoint;
    if (sourcePredicates.has(predicate)) diagnostic.predicate = predicate;
    if (Number.isInteger(status) && status >= 100 && status <= 599) diagnostic.httpStatus = status;
    sourceFailures.set(error, Object.freeze(diagnostic));
  }
  throw error;
};
export const promotionDigest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function validatePromotionInputs(inputs) {
  if (!inputs || Object.keys(inputs).sort().join() !== Object.keys(fields).sort().join())
    fail("promotion must name exactly the planned tag, SHA and four digests", "trigger", "predicate", undefined, "input-fields");
  if (!stableTagPattern.test(inputs.tag ?? "") || !shaPattern.test(inputs.source_sha ?? "") ||
      Object.keys(fields).filter((key) => !["tag", "source_sha"].includes(key))
        .some((key) => !digestPattern.test(inputs[key] ?? "")))
    fail("invalid immutable release coordinates", "trigger", "predicate", undefined, "input-coordinates");
  return inputs;
}

export function readPromotionInputs(environment) {
  return validatePromotionInputs(Object.fromEntries(Object.entries(fields).map(([key, name]) => [key, environment[name]])));
}

// Selected coordinates come from an earlier job of this same run. They are
// optional before selection and must be exact once present.
function selectedCoordinates(environment) {
  const tag = environment.ATRINIK_PROMOTION_TAG, sha = environment.ATRINIK_PROMOTION_SHA;
  if (tag === undefined && sha === undefined) return null;
  if (!stableTagPattern.test(tag ?? "") || !shaPattern.test(sha ?? ""))
    fail("invalid selected release coordinates", "trigger", "predicate", undefined, "input-coordinates");
  return { tag, sha };
}

export function validatePromotionTrigger(environment, event) {
  if (environment.GITHUB_ACTIONS !== "true" || environment.GITHUB_EVENT_NAME !== "workflow_run" ||
      environment.GITHUB_REPOSITORY !== repository || environment.GITHUB_REF !== "refs/heads/main" ||
      environment.GITHUB_RUN_ATTEMPT !== "1" || !/^[1-9][0-9]*$/u.test(environment.GITHUB_RUN_ID ?? "") ||
      !shaPattern.test(environment.GITHUB_SHA ?? "") ||
      environment.GITHUB_WORKFLOW_SHA !== environment.GITHUB_SHA ||
      environment.GITHUB_WORKFLOW_REF !== `${repository}/${workflow}@refs/heads/main` ||
      event?.repository?.full_name !== repository ||
      !Number.isSafeInteger(event.sender?.id) || event.sender.id < 1)
    fail("requires a first-attempt protected main workflow_run", "trigger", "predicate", undefined, "trigger-context");
  const trigger = event.workflow_run;
  if (!trigger || typeof trigger !== "object" || !Object.hasOwn(triggers, trigger.path) ||
      !triggers[trigger.path].includes(trigger.event) || trigger.head_branch !== "main" ||
      !shaPattern.test(trigger.head_sha ?? "") || !Number.isSafeInteger(trigger.id) || trigger.id < 1 ||
      trigger.repository?.full_name !== repository || trigger.head_repository?.full_name !== repository ||
      trigger.status !== "completed" || trigger.conclusion !== "success")
    fail("trigger is not a successful main release or DEV delivery", "trigger", "predicate", undefined, "trigger-run");
  return trigger;
}

export function validatePromotionContext(environment, event, checkoutHead, dirty) {
  validatePromotionTrigger(environment, event);
  const inputs = readPromotionInputs(environment);
  if (checkoutHead !== inputs.source_sha || dirty !== false || !environment.ATRINIK_DELIVERY_SOURCE_ROOT)
    fail("requires a clean selected source checkout");
  return inputs;
}

function ancestor(comparison, sha) {
  return ["ahead", "identical"].includes(comparison?.status) && comparison?.merge_base_commit?.sha === sha;
}

function completedBefore(run, created) {
  return Number.isFinite(Date.parse(run?.updated_at)) && Date.parse(run.updated_at) <= created;
}

// Trigger identity, freshness and release integrity always fail closed.
export function validatePromotionSourceEvidence({ environment, event, evidence, expected = null, now = Date.now() }) {
  const { repo, branch, run, release, tagSha, sourceComparison, controllerComparison, actorPermission } = evidence;
  const created = Date.parse(run?.created_at);
  if (repo?.full_name !== repository || repo.default_branch !== "main" || repo.fork !== false ||
      branch?.name !== "main" || branch.protected !== true ||
      String(run?.id) !== environment.GITHUB_RUN_ID || run.run_attempt !== 1 ||
      run.event !== "workflow_run" || run.head_branch !== "main" ||
      run.head_sha !== environment.GITHUB_SHA || run.path !== workflow ||
      run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
      run.status !== "in_progress" || run.conclusion !== null ||
      run.actor?.id !== event.sender.id || run.triggering_actor?.id !== event.sender.id ||
      actorPermission?.user?.id !== event.sender.id ||
      !["admin", "write", "maintain"].includes(actorPermission.permission) ||
      !Number.isFinite(created) || created > now || now - created > 60 * 60 * 1000)
    fail("run identity, first attempt or one-hour freshness fence failed", "source-provenance", "predicate", undefined, "run-identity");
  if (!stableTagPattern.test(release?.tag_name ?? "") || !shaPattern.test(tagSha ?? "") ||
      release.immutable !== true || release.draft !== false || release.prerelease !== false ||
      !Number.isSafeInteger(release.id) || !Number.isFinite(Date.parse(release.published_at)) ||
      Date.parse(release.published_at) > created ||
      !ancestor(sourceComparison, tagSha) ||
      !ancestor(controllerComparison, environment.GITHUB_SHA))
    fail("latest release lost immutable release or protected source provenance", "source-provenance", "predicate", undefined, "release-provenance");
  // A newer release supersedes the selected one before its next mutation.
  if (expected && (release.tag_name !== expected.tag || tagSha !== expected.sha))
    fail("latest stable release changed after selection", "source-provenance", "predicate", undefined, "candidate-changed");
  return { tag: release.tag_name, sha: tagSha, created };
}

// Check and DEV acceptance can still be pending when the first trigger fires;
// selection waits for a later trigger, while every authority fence requires both.
export function promotionReadiness({ evidence, sha, created }) {
  const checked = Array.isArray(evidence.checks) && evidence.checks.some((check) =>
    check.path === checkWorkflow && check.event === "push" &&
    check.head_branch === "main" && check.head_sha === sha &&
    check.repository?.full_name === repository && check.head_repository?.full_name === repository &&
    check.status === "completed" && check.conclusion === "success" && completedBefore(check, created));
  // DEV accepts only main's tip, so a later main commit can fence the release's own
  // DEV run. The newest successful DEV delivery accepts the release when the
  // release commit is that delivery's commit or one of its ancestors.
  const development = evidence.developmentRun;
  const accepted = Boolean(development) && development.path === developmentWorkflow &&
    development.event === "workflow_run" && development.head_branch === "main" && shaPattern.test(development.head_sha ?? "") &&
    (development.head_sha === sha || ancestor(evidence.developmentComparison, sha)) &&
    development.repository?.full_name === repository && development.head_repository?.full_name === repository &&
    development.status === "completed" && development.conclusion === "success" && completedBefore(development, created) &&
    Array.isArray(evidence.developmentJobs) && evidence.developmentJobs.filter((job) => job.name === "deploy").length === 1 &&
    evidence.developmentJobs.some((job) => job.name === "deploy" && job.run_id === development.id &&
      job.head_sha === development.head_sha && job.status === "completed" && job.conclusion === "success");
  return { checked, accepted, ready: checked && accepted };
}

export function validatePromotionEvidence(context) {
  const selected = validatePromotionSourceEvidence(context);
  const readiness = promotionReadiness({ evidence: context.evidence, ...selected });
  if (!readiness.checked)
    fail("selected source lacks successful protected-main Check before this run", "source-provenance", "predicate", undefined, "source-check");
  if (!readiness.accepted)
    fail("selected source lacks successful DEV delivery before this run", "source-provenance", "predicate", undefined, "development-acceptance");
  const { environment, event, evidence: { protection, jobs, approvals, run } } = context;
  if (protection?.name !== "production" || !Number.isSafeInteger(protection.id) ||
      protection.deployment_branch_policy?.protected_branches !== true ||
      protection.deployment_branch_policy?.custom_branch_policies !== false ||
      !Array.isArray(protection.protection_rules) ||
      protection.protection_rules.some((rule) => !rule || typeof rule !== "object" ||
        Array.isArray(rule) || !["required_reviewers", "wait_timer", "branch_policy"].includes(rule.type)) ||
      new Set(protection.protection_rules.map((rule) => rule.type)).size !== protection.protection_rules.length)
    fail("production environment must restrict deployment to protected branches");
  // The owner's reviewed merge to protected main is promotion approval. Honor an
  // environment reviewer while one is still configured, never require one.
  const reviewers = protection.protection_rules.find((rule) => rule.type === "required_reviewers");
  if (reviewers) {
    if (typeof reviewers.prevent_self_review !== "boolean" ||
        !Array.isArray(reviewers.reviewers) || reviewers.reviewers.length < 1 ||
        reviewers.reviewers.some((entry) => !["User", "Team"].includes(entry?.type) ||
          !Number.isSafeInteger(entry.reviewer?.id) || entry.reviewer.id < 1))
      fail("production reviewer policy is incomplete");
    const reviews = Array.isArray(approvals) ? approvals.filter((approval) =>
      approval.environments?.some((entry) => entry.id === protection.id && entry.name === "production")) : [];
    if (reviews.length !== 1 || reviews[0].state !== "approved" ||
        !Number.isSafeInteger(reviews[0].user?.id) ||
        (reviewers.prevent_self_review === true && reviews[0].user.id === event.sender.id))
      fail("this run lacks its configured production environment approval");
  }
  if (!Array.isArray(jobs) || jobs.filter((job) => job.name === "validate").length !== 1 ||
      !jobs.some((job) => job.name === "validate" && job.run_id === run.id &&
        job.run_attempt === 1 && job.head_sha === environment.GITHUB_SHA &&
        job.status === "completed" && job.conclusion === "success"))
    fail("this first-attempt run lacks successful isolated source validation");
  return selected;
}

export function validatePromotionPlan(inputs, plan) {
  if (plan?.deploy !== inputs.artifact_digest || plan.configDigest !== inputs.configuration_digest ||
      plan.migrationDigest !== inputs.migration_digest)
    fail("selected artifacts, protected configuration or migrations differ from the plan");
}

export function validatePromotionPredecessor(inputs, versions) {
  if (!Array.isArray(versions) || versions.length !== 3 ||
      versions.some((value) => typeof value !== "string" || !value) ||
      promotionDigest(versions) !== inputs.expected_predecessor)
    fail("production predecessor changed after planning");
}

// API results are deliberately bounded, never logged, and never used as authority
// after a cached fence. Each call refreshes dispatch, tag, validation and writer state.
async function requestJson(url, token, fetcher, endpoint) {
  const stop = (category, status) => fail("authority read failed", "evidence-read", category, endpoint, undefined, status);
  if (typeof token !== "string" || !token) stop("missing-credential");
  let response;
  try {
    response = await fetcher(url, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10" },
    });
  } catch { stop("transport"); }
  if (!response.ok) stop("http-rejected", response.status);
  let reader;
  try { reader = response.body?.getReader(); }
  catch { stop("body-unavailable"); }
  if (!reader) stop("body-unavailable");
  let size = 0;
  const chunks = [];
  while (true) {
    let chunk;
    try { chunk = await reader.read(); }
    catch { stop("body-read"); }
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 2_000_000) {
      try { await reader.cancel(); } catch { /* The size bound already denied this response. */ }
      stop("body-too-large");
    }
    chunks.push(Buffer.from(chunk.value));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { stop("json-invalid"); }
}

function boundedPage(page, key, endpoint, predicate) {
  if (!Array.isArray(page?.[key]) || !Number.isSafeInteger(page.total_count) ||
      page.total_count < 0 || Object.is(page.total_count, -0) || page.total_count > 100 ||
      page.total_count !== page[key].length)
    fail(`${endpoint} inventory is incomplete`, "inventory", "predicate", endpoint, predicate);
  return page[key];
}

export async function readPromotionEvidence(environment, fetcher = fetch) {
  const github = (endpoint, path) => requestJson(`https://api.github.com/repos/${repository}${path}`,
    environment.GITHUB_TOKEN, fetcher, endpoint);
  const [repo, branch, run, release, controllerComparison, protection, jobPage, approvals] = await Promise.all([
    github("repository", ""), github("main", "/branches/main"), github("run", `/actions/runs/${environment.GITHUB_RUN_ID}`),
    github("latest-release", "/releases/latest"),
    github("controller-ancestry", `/compare/${environment.GITHUB_SHA}...main`),
    github("environment", "/environments/production"),
    github("jobs", `/actions/runs/${environment.GITHUB_RUN_ID}/attempts/1/jobs?per_page=100`),
    github("approvals", `/actions/runs/${environment.GITHUB_RUN_ID}/approvals`),
  ]);
  if (typeof run.actor?.login !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/u.test(run.actor.login))
    fail("triggering operator identity is invalid", "evidence-read", "predicate", "run", "operator-identity");
  if (typeof release?.tag_name !== "string" || !stableTagPattern.test(release.tag_name))
    fail("latest release is not a stable tag", "source-provenance", "predicate", "latest-release", "release-provenance");
  const tag = await github("tag", `/git/ref/tags/${encodeURIComponent(release.tag_name)}`);
  let object = tag.object;
  for (let depth = 0; object?.type === "tag" && depth < 4; depth += 1) {
    if (!shaPattern.test(object.sha ?? "")) fail("invalid annotated tag", "tag-resolution", "predicate", "tag-object", "annotated-tag");
    object = (await github("tag-object", `/git/tags/${object.sha}`)).object;
  }
  if (tag.ref !== `refs/tags/${release.tag_name}` || object?.type !== "commit" || !shaPattern.test(object.sha ?? ""))
    fail("tag cannot resolve to commit", "tag-resolution", "predicate", "tag", "tag-commit");
  const sha = object.sha;
  const [actorPermission, sourceComparison, checkPage, developmentPage] = await Promise.all([
    github("operator-permission", `/collaborators/${encodeURIComponent(run.actor.login)}/permission`),
    github("source-ancestry", `/compare/${sha}...main`),
    github("source-checks", `/actions/workflows/check.yml/runs?head_sha=${sha}&event=push&branch=main&status=success&per_page=100`),
    github("development-runs", `/actions/workflows/deploy-development.yml/runs?branch=main&event=workflow_run&status=success&per_page=${developmentScan}`),
  ]);
  const checks = boundedPage(checkPage, "workflow_runs", "source-checks", "source-inventory");
  const jobs = boundedPage(jobPage, "jobs", "jobs", "jobs-inventory");
  if (!Array.isArray(developmentPage?.workflow_runs) || developmentPage.workflow_runs.length > developmentScan ||
      !Number.isSafeInteger(developmentPage.total_count) || developmentPage.total_count < developmentPage.workflow_runs.length)
    fail("development-runs inventory is incomplete", "inventory", "predicate", "development-runs", "development-inventory");
  // Newest first. Only first-attempt deliveries that completed before this run
  // was created count, so a DEV delivery finishing mid-run never changes the
  // evidence between fences. Take the newest whose deploy job succeeded.
  const created = Date.parse(run.created_at);
  const candidates = developmentPage.workflow_runs.filter((value) => value?.path === developmentWorkflow &&
    shaPattern.test(value.head_sha ?? "") && Number.isSafeInteger(value.id) && value.id > 0 && value.run_attempt === 1 &&
    completedBefore(value, created)).slice(0, developmentJobReads);
  let developmentRun = null, developmentJobs = [], developmentComparison = null;
  for (const candidate of candidates) {
    const page = await github("development-jobs", `/actions/runs/${candidate.id}/attempts/1/jobs?per_page=100`);
    const candidateJobs = boundedPage(page, "jobs", "development-jobs", "development-inventory");
    if (!candidateJobs.some((job) => job.name === "deploy" && job.conclusion === "success")) continue;
    developmentRun = candidate; developmentJobs = candidateJobs;
    if (candidate.head_sha !== sha)
      developmentComparison = await github("development-ancestry", `/compare/${sha}...${candidate.head_sha}`);
    break;
  }
  return { repo, branch, run, release, tagSha: sha, sourceComparison, controllerComparison, checks,
    developmentRun, developmentComparison, developmentJobs, protection, jobs, approvals, actorPermission };
}

async function readEventFile(environment, readEvent) {
  let eventText;
  try { eventText = await readEvent(environment.GITHUB_EVENT_PATH); }
  catch { fail("GitHub workflow_run event is unavailable", "event", "body-read"); }
  try { return JSON.parse(eventText); }
  catch { fail("GitHub workflow_run event is missing or invalid", "event", "json-invalid"); }
}

// Run from the trusted controller before checkout or execution of the selected
// revision. Selection grants no deployment authority. Without selected
// coordinates it reports whether the latest release is ready; with them it
// requires that exact release to still be latest and ready.
export async function validatePromotionSource({ environment = process.env, fetcher = fetch,
  readEvent = (path) => readFile(path, "utf8"), now = () => Date.now() } = {}) {
  const event = await readEventFile(environment, readEvent);
  validatePromotionTrigger(environment, event);
  const expected = selectedCoordinates(environment);
  const evidence = await readPromotionEvidence(environment, fetcher);
  // Before any credentialed step, a different latest release only supersedes
  // this run: its own later run promotes it. A moved tag, and any change seen by
  // a later authority fence, still fails closed.
  const latest = validatePromotionSourceEvidence({ environment, event, evidence, now: now() });
  if (expected && latest.tag !== expected.tag && latest.sha !== expected.sha) {
    const comparison = await requestJson(`https://api.github.com/repos/${repository}/compare/${expected.sha}...${latest.sha}`,
      environment.GITHUB_TOKEN, fetcher, "supersede-ancestry");
    if (comparison?.status === "ahead" && comparison.merge_base_commit?.sha === expected.sha)
      return { eligible: false, superseded: true, tag: expected.tag, sourceSha: expected.sha };
  }
  const selected = validatePromotionSourceEvidence({ environment, event, evidence, expected, now: now() });
  const { ready, checked } = promotionReadiness({ evidence, ...selected });
  if (expected && !ready)
    fail("selected source lost Check or DEV acceptance", "source-provenance", "predicate", undefined,
      checked ? "development-acceptance" : "source-check");
  return { eligible: ready, tag: selected.tag, sourceSha: selected.sha };
}

export async function createProductionAuthority({ environment = process.env, checkoutHead, dirty,
  fetcher = fetch, readEvent = (path) => readFile(path, "utf8"), now = () => Date.now() } = {}) {
  const event = await readEventFile(environment, readEvent);
  const inputs = validatePromotionContext(environment, event, checkoutHead, dirty);
  const expected = { tag: inputs.tag, sha: inputs.source_sha };
  const authorize = async () => {
    const evidence = await readPromotionEvidence(environment, fetcher);
    validatePromotionEvidence({ environment, event, evidence, expected, now: now() });
  };
  const fence = authorize;
  await fence();
  return {
    sourceSha: inputs.source_sha, executionId: environment.GITHUB_RUN_ID, fence, authorize,
    validatePlan: async (plan) => validatePromotionPlan(inputs, plan),
    validatePredecessor: async (_annotations, { versions }) => validatePromotionPredecessor(inputs, versions),
  };
}

// A live production source newer than, or diverged from, the selected release
// is never overwritten by it. Unannotated API-managed predecessors carry no source.
export async function validateLiveAncestry(environment, sha, liveSources, fetcher = fetch) {
  if (!Array.isArray(liveSources) || liveSources.length !== 3 ||
      liveSources.some((value) => value !== null && !shaPattern.test(value)))
    fail("plan did not report live production sources", "plan", "predicate", undefined, "plan-result");
  for (const live of new Set(liveSources.filter(Boolean))) {
    const comparison = await requestJson(`https://api.github.com/repos/${repository}/compare/${live}...${sha}`,
      environment.GITHUB_TOKEN, fetcher, "live-ancestry");
    if (!ancestor(comparison, live))
      fail("live production source is not an ancestor of the selected release", "plan", "predicate", "live-ancestry", "live-downgrade");
  }
}

// The plan reads protected inputs and live production but never mutates. Its four
// digests are the only coordinates the promote step receives.
export async function runPromotionPlan({ environment = process.env, fetcher = fetch,
  readEvent = (path) => readFile(path, "utf8"), now = () => Date.now(),
  loadDelivery = () => import("./production-delivery.mjs"), writeOutput = (text) => appendFile(environment.GITHUB_OUTPUT, text) } = {}) {
  if (!environment.GITHUB_OUTPUT) fail("GitHub step output path is missing", "output", "predicate", undefined, "output-path");
  const selected = await validatePromotionSource({ environment, fetcher, readEvent, now });
  if (!selected.eligible || selected.tag !== environment.ATRINIK_PROMOTION_TAG || selected.sourceSha !== environment.ATRINIK_PROMOTION_SHA)
    fail("plan requires the exact selected release", "plan", "predicate", undefined, "execution-inputs");
  const engine = await loadDelivery();
  let plan;
  try {
    plan = await engine.runDelivery({ target: "production", sourceRoot: environment.ATRINIK_DELIVERY_SOURCE_ROOT, mode: "plan" });
  } catch (error) {
    // Only the fixed trusted engine formats its closed failure evidence.
    if (typeof engine.currentDeliveryFailureRecord === "function")
      console.error(JSON.stringify(engine.currentDeliveryFailureRecord(error)));
    fail("production plan stopped", "plan", "unknown");
  }
  if (plan?.outcome !== "planned" || plan.sourceSha !== selected.sourceSha ||
      ![plan.deployableDigest, plan.configDigest, plan.migrationDigest].every((value) => digestPattern.test(value ?? "")) ||
      !Array.isArray(plan.predecessorVersions) || plan.predecessorVersions.length !== 3 ||
      plan.predecessorVersions.some((value) => typeof value !== "string" || !value))
    fail("plan result is incomplete", "plan", "predicate", undefined, "plan-result");
  await validateLiveAncestry(environment, selected.sourceSha, plan.liveSources, fetcher);
  const outputs = { artifact_digest: plan.deployableDigest, configuration_digest: plan.configDigest,
    migration_digest: plan.migrationDigest, expected_predecessor: promotionDigest(plan.predecessorVersions) };
  try { await writeOutput(Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join("")); }
  catch { fail("GitHub step output write failed", "output", "unknown"); }
  return outputs;
}

const promotionFailure = () => ({ outcome: "production-promotion-stopped", reason: "authority-or-delivery-verification-failed" });

export function sourceAuthenticationFailureRecord(error) {
  const record = promotionFailure();
  const diagnostic = sourceFailures.get(error);
  if (diagnostic) record.sourceAuthentication = { ...diagnostic };
  return record;
}

export async function runPromotionDelivery({ environment = process.env, mode = "deploy",
  loadDelivery = () => import("./production-delivery.mjs"), reportFailure = (record) => console.error(record) } = {}) {
  let failureRecord = promotionFailure;
  try {
    const engine = await loadDelivery();
    if (typeof engine.currentDeliveryFailureRecord !== "function") fail("delivery failure reporter is unavailable");
    failureRecord = engine.currentDeliveryFailureRecord;
    await engine.runDelivery({ target: "production", sourceRoot: environment.ATRINIK_DELIVERY_SOURCE_ROOT, mode });
    return 0;
  } catch (error) {
    // Only the fixed trusted engine formats delivery evidence. Never print raw
    // error messages, command output, provider response bodies or credentials.
    reportFailure(JSON.stringify(failureRecord(error)));
    return 1;
  }
}

async function main() {
  if (process.argv.length !== 3 || !["--dry-run", "--plan", "--execute", "--validate-source"].includes(process.argv[2]))
    fail("usage: production-promotion.mjs --dry-run|--plan|--execute|--validate-source");
  if (process.argv[2] === "--validate-source") {
    if (!process.env.GITHUB_OUTPUT) fail("GitHub step output path is missing", "output", "predicate", undefined, "output-path");
    const { eligible, superseded, tag, sourceSha } = await validatePromotionSource();
    try { await appendFile(process.env.GITHUB_OUTPUT, `eligible=${eligible}\ntag=${tag}\nsource_sha=${sourceSha}\n`); }
    catch { fail("GitHub step output write failed", "output", "unknown"); }
    console.log(JSON.stringify({ outcome: eligible ? "release-selected" : superseded ? "release-superseded" : "release-not-ready",
      tag, sourceSha }));
    return;
  }
  if (process.argv[2] === "--plan") {
    const outputs = await runPromotionPlan();
    console.log(JSON.stringify({ outcome: "promotion-planned", mutation: false, ...outputs }));
    return;
  }
  if (process.argv[2] === "--dry-run") {
    const inputs = readPromotionInputs(process.env);
    console.log(JSON.stringify({ outcome: "promotion-inputs-valid", mutation: false, ...inputs }));
    return;
  }
  process.exitCode = await runPromotionDelivery({ mode: "deploy" });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(JSON.stringify(["--validate-source", "--plan"].includes(process.argv[2]) ?
      sourceAuthenticationFailureRecord(error) : promotionFailure()));
    process.exitCode = 1;
  });
