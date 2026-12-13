import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import malformedObservationFixture from "./fixtures/rendezvous-health-v1-malformed-observation.json";
import noObservationFixture from "./fixtures/rendezvous-health-v1-no-observation.json";

import {
  handleRendezvousHealthRequest,
  INTERNAL_RENDEZVOUS_HEALTH_URL,
  normalizeRendezvousHealthCanary,
  recordRendezvousAuthenticatedAdmission,
  recordRendezvousHealthCanary,
  recordRendezvousSessionObservation,
  readRendezvousHealthSnapshot,
  observeLiveRendezvousControl,
  RENDEZVOUS_HEALTH_FRESHNESS_SECONDS,
  RENDEZVOUS_HEALTH_MAX_PROBED_SERVERS,
} from "../src/rendezvous-health";
import { RENDEZVOUS_TERMINAL_OUTCOMES } from "../src/rendezvous-contract";

const NOW = 1_000;
const TOKEN = "test-rendezvous-health-export-token";

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM rendezvous_health_observations").run();
});

describe("rendezvous health aggregate", () => {
  it("returns an explicit no-usable-observation result when empty", async () => {
    await expect(readRendezvousHealthSnapshot(env.DB, NOW)).resolves.toEqual(
      noObservationFixture,
    );
  });

  it("returns the malformed-observation fixture for a semantically invalid row", async () => {
    await env.DB.prepare(
      `INSERT INTO rendezvous_health_observations (
        singleton,
        observation_generation,
        window_started_at,
        source_timestamp,
        authenticated_admissions,
        session_completed,
        session_client_disconnected,
        session_expired,
        session_protocol_error,
        session_server_unavailable,
        session_server_replaced,
        session_authorization_failed,
        session_internal_error,
        canary_type,
        canary_route,
        canary_authenticated_control,
        canary_recent_admission,
        canary_observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` ,
    ).bind(
      1,
      1,
      NOW,
      NOW + RENDEZVOUS_HEALTH_FRESHNESS_SECONDS + 1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      "none",
      "not_observed",
      "not_observed",
      "not_observed",
      0,
    ).run();

    await expect(readRendezvousHealthSnapshot(env.DB, NOW)).resolves.toEqual(
      malformedObservationFixture,
    );
  });

  it("normalizes bounded admission and terminal-session evidence", async () => {
    await recordRendezvousAuthenticatedAdmission(env.DB, NOW);
    await recordRendezvousSessionObservation(env.DB, "completed", NOW + 1);
    await recordRendezvousSessionObservation(
      env.DB,
      "server=private;ticket=secret",
      NOW + 2,
    );

    const snapshot = await readRendezvousHealthSnapshot(env.DB, NOW + 2);
    expect(snapshot.status).toBe("healthy");
    expect(snapshot.recent_authenticated_admissions).toBe(1);
    expect(snapshot.recent_sessions.total).toBe(2);
    expect(snapshot.recent_sessions.outcomes.completed).toBe(1);
    expect(snapshot.recent_sessions.outcomes.internal_error).toBe(1);
    expect(snapshot.freshness.state).toBe("fresh");
    expect(JSON.stringify(snapshot)).not.toMatch(
      /server_id|room|connection|ticket|candidate|credential|source_address|address/i,
    );
  });

  it("exports every terminal outcome under its contract key", async () => {
    for (const [offset, outcome] of RENDEZVOUS_TERMINAL_OUTCOMES.entries()) {
      await recordRendezvousSessionObservation(env.DB, outcome, NOW + offset);
    }

    const snapshot = await readRendezvousHealthSnapshot(
      env.DB,
      NOW + RENDEZVOUS_TERMINAL_OUTCOMES.length,
    );
    expect(Object.keys(snapshot.recent_sessions.outcomes).sort()).toEqual(
      Object.keys(noObservationFixture.recent_sessions.outcomes).sort(),
    );
    expect(snapshot.recent_sessions.outcomes).toEqual(
      Object.fromEntries(RENDEZVOUS_TERMINAL_OUTCOMES.map((outcome) => [outcome, 1])),
    );
    expect(snapshot.recent_sessions.total).toBe(RENDEZVOUS_TERMINAL_OUTCOMES.length);
    const stored = await env.DB.prepare(
      "SELECT session_expired FROM rendezvous_health_observations",
    ).first<{ session_expired: number }>();
    expect(stored?.session_expired).toBe(1);
  });

  it("does not treat a route-only canary as authenticated health", async () => {
    await recordRendezvousHealthCanary(env.DB, {
      type: "route",
      route: "reachable",
      authenticatedControl: "not_observed",
      recentAdmission: "not_observed",
    }, NOW);

    const snapshot = await readRendezvousHealthSnapshot(env.DB, NOW);
    expect(snapshot.status).toBe("no_usable_observation");
    expect(snapshot.canary).toMatchObject({
      type: "route",
      route: "reachable",
      authenticated_control: "not_observed",
      recent_admission: "not_observed",
    });
  });

  it("accepts the Unix epoch as a bounded observation timestamp", async () => {
    await recordRendezvousHealthCanary(env.DB, {
      type: "route",
      route: "reachable",
      authenticatedControl: "not_observed",
      recentAdmission: "not_observed",
    }, 0);

    await expect(readRendezvousHealthSnapshot(env.DB, 0)).resolves.toMatchObject({
      source_timestamp: 0,
      observation_window: { started_at: 0, ended_at: 300 },
      canary: { type: "route", observed_at: 0 },
    });
  });

  it("reports an explicit route failure and a passing end-to-end canary", async () => {
    await recordRendezvousHealthCanary(env.DB, {
      type: "route",
      route: "failed",
      authenticatedControl: "not_observed",
      recentAdmission: "not_observed",
    }, NOW);
    await expect(readRendezvousHealthSnapshot(env.DB, NOW)).resolves.toMatchObject({
      status: "failed",
      reason: "canary_failed",
    });

    await recordRendezvousHealthCanary(env.DB, {
      type: "end_to_end",
      route: "reachable",
      authenticatedControl: "passed",
      recentAdmission: "passed",
    }, NOW + 1);
    await expect(readRendezvousHealthSnapshot(env.DB, NOW + 1)).resolves.toMatchObject({
      status: "healthy",
      reason: "canary_passed",
      canary: {
        type: "end_to_end",
        authenticated_control: "passed",
        recent_admission: "passed",
      },
    });
  });

  it("marks a source outside the bounded freshness window stale", async () => {
    await recordRendezvousAuthenticatedAdmission(env.DB, NOW);

    const snapshot = await readRendezvousHealthSnapshot(
      env.DB,
      NOW + RENDEZVOUS_HEALTH_FRESHNESS_SECONDS + 1,
    );
    expect(snapshot.status).toBe("stale");
    expect(snapshot.reason).toBe("stale_source");
    expect(snapshot.freshness.state).toBe("stale");
  });
});

describe("private rendezvous health entrypoint", () => {
  it("requires the exact private URL, token, and header envelope", async () => {
    const wrongToken = await healthRequest("GET", undefined, "wrong-token");
    expect((await handleRendezvousHealthRequest(
      wrongToken,
      { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN },
      NOW,
    )).status).toBe(403);

    const publicRoute = new Request(
      "https://rendezvous.meta.atrinik.org/v1/classic/health",
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    );
    expect((await handleRendezvousHealthRequest(
      publicRoute,
      { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN },
      NOW,
    )).status).toBe(403);

    const alternateHeaders = await healthRequest("GET", undefined, TOKEN, {
      "X-Forwarded-For": "192.0.2.1",
    });
    expect((await handleRendezvousHealthRequest(
      alternateHeaders,
      { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN },
      NOW,
    )).status).toBe(403);
  });

  it("exports the bounded snapshot and accepts only normalized canary input", async () => {
    const get = await handleRendezvousHealthRequest(
      await healthRequest("GET"),
      { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN },
      NOW,
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("Cache-Control")).toBe("no-store");
    expect(await get.json()).toMatchObject({
      schema: "rendezvous-health-v1",
      status: "no_usable_observation",
    });

    const post = await handleRendezvousHealthRequest(
      await healthRequest(
        "POST",
        JSON.stringify({
          type: "end_to_end",
          route: "reachable",
          authenticated_control: "passed",
          recent_admission: "passed",
        }),
      ),
      { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN },
      NOW,
    );
    expect(post.status).toBe(204);
    await expect(readRendezvousHealthSnapshot(env.DB, NOW)).resolves.toMatchObject({
      status: "healthy",
      canary: { type: "end_to_end" },
    });

    const malformed = await handleRendezvousHealthRequest(
      await healthRequest(
        "POST",
        JSON.stringify({
          type: "route",
          route: "reachable",
          ticket: "must-not-be-accepted",
        }),
      ),
      { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN },
      NOW,
    );
    expect(malformed.status).toBe(400);
  });

  it("rejects malformed canary values before persistence", () => {
    expect(normalizeRendezvousHealthCanary({
      type: "route",
      route: "reachable",
      authenticated_control: "passed",
      recent_admission: "passed",
    })).toBeNull();
    expect(normalizeRendezvousHealthCanary({
      type: "end_to_end",
      route: "reachable",
      authenticated_control: "passed",
      recent_admission: "not_observed",
    })).toBeNull();
    expect(normalizeRendezvousHealthCanary({
      type: "end_to_end",
      route: "failed",
      authenticated_control: "not_observed",
      recent_admission: "not_observed",
      extra: true,
    })).toBeNull();
  });
});

async function healthRequest(
  method: "GET" | "POST",
  body?: string,
  token = TOKEN,
  extraHeaders: Record<string, string> = {},
): Promise<Request> {
  return new Request(INTERNAL_RENDEZVOUS_HEALTH_URL, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body }),
  });
}

describe("rendezvous health live-control probe", () => {
  const ids = (count: number, offset = 0) =>
    Array.from({ length: count }, (_, index) => (index + offset + 1).toString(16).padStart(64, "0"));
  async function present(serverIds: string[], lastSeen: number, profile = "classic-v3") {
    for (const serverId of serverIds) {
      // Presence references the publisher identity row.
      await env.DB.prepare(
        `INSERT OR IGNORE INTO publisher_replay
           (server_id, profile, last_sequence, last_nonce, commit_token, updated_at)
         VALUES (?, ?, '1', ?, ?, 0)`,
      ).bind(serverId, profile, "1".repeat(32), "1".repeat(64)).run();
      await env.DB.prepare(
        `INSERT INTO server_presence
           (profile, server_id, last_seen, rendezvous_token_hash,
            rendezvous_generation, certificate, name, access_required)
         VALUES (?, ?, ?, ?, ?, 'AA==', 'Live control test', 0)`,
      ).bind(profile, serverId, lastSeen, "e".repeat(64), "f".repeat(64)).run();
    }
  }
  const probeEnv = () => env as unknown as Parameters<typeof observeLiveRendezvousControl>[0];
  const ttl = 86_400; // config.ts default listing TTL

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM server_denials").run();
    await env.DB.prepare("DELETE FROM server_presence").run();
    await env.DB.prepare("DELETE FROM publisher_replay").run();
  });

  it("records a fresh authenticated admission when a listed server holds a live control", async () => {
    const [live, idle] = ids(2);
    await present([live, idle], NOW);
    const asked: string[] = [];
    await expect(observeLiveRendezvousControl(probeEnv(), NOW, (serverId) => {
      asked.push(serverId);
      return { hasLiveServerControl: async () => serverId === live };
    })).resolves.toBe(true);
    expect(asked.sort()).toEqual([live, idle].sort());
    const snapshot = await readRendezvousHealthSnapshot(env.DB, NOW);
    expect(snapshot).toMatchObject({ status: "healthy", reason: "authenticated_admission",
      recent_authenticated_admissions: 1, freshness: { state: "fresh" } });
  });

  it("leaves the aggregate unchanged without a live control, and on failing or hanging rooms", async () => {
    await present(ids(3), NOW);
    let call = 0;
    await expect(observeLiveRendezvousControl(probeEnv(), NOW, () => {
      call += 1;
      if (call === 1) return { hasLiveServerControl: async () => false };
      if (call === 2) return { hasLiveServerControl: async () => { throw new Error("SECRET room failure"); } };
      return { hasLiveServerControl: () => new Promise<boolean>(() => {}) };
    }, 10)).resolves.toBe(false);
    expect(call).toBe(3);
    await expect(readRendezvousHealthSnapshot(env.DB, NOW)).resolves.toMatchObject({ reason: "no_observation" });
  });

  it("probes only recent, non-denied Classic v3 presence, newest first and bounded", async () => {
    const later = NOW + 2 * ttl;
    const recent = ids(RENDEZVOUS_HEALTH_MAX_PROBED_SERVERS + 2);
    await present(recent, later);
    const [expired] = ids(1, 100);
    await present([expired], later - ttl);
    const [game] = ids(1, 200);
    await present([game], later, "game-v2");
    await env.DB.prepare("INSERT INTO server_denials (server_id, created_at) VALUES (?, ?)").bind(recent[0], later).run();
    const asked: string[] = [];
    await observeLiveRendezvousControl(probeEnv(), later, (serverId) => {
      asked.push(serverId);
      return { hasLiveServerControl: async () => false };
    });
    expect(asked).toHaveLength(RENDEZVOUS_HEALTH_MAX_PROBED_SERVERS);
    expect(asked).not.toContain(recent[0]);
    expect(asked).not.toContain(expired);
    expect(asked).not.toContain(game);
  });

  it("the authenticated read probes once; an unauthorized read or a failing probe never changes the result", async () => {
    let probes = 0;
    const probe = async () => { probes += 1; };
    const read = (token: string) => new Request(INTERNAL_RENDEZVOUS_HEALTH_URL, {
      headers: { Authorization: `Bearer ${token}` } });
    const healthEnv = { DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN };
    expect((await handleRendezvousHealthRequest(read("wrong"), healthEnv, NOW, probe)).status).toBe(403);
    expect(probes).toBe(0);
    expect((await handleRendezvousHealthRequest(read(TOKEN), healthEnv, NOW, probe)).status).toBe(200);
    expect(probes).toBe(1);
    const failing = await handleRendezvousHealthRequest(read(TOKEN), healthEnv, NOW,
      async () => { throw new Error("SECRET probe failure"); });
    expect(failing.status).toBe(200);
    expect(await failing.text()).not.toContain("SECRET");
  });
});

describe("rendezvous health probe never masks fresh evidence", () => {
  const read = () => new Request(INTERNAL_RENDEZVOUS_HEALTH_URL, {
    headers: { Authorization: `Bearer ${TOKEN}` } });
  const healthEnv = () => ({ DB: env.DB, RENDEZVOUS_HEALTH_EXPORT_TOKEN: TOKEN });

  it("keeps a fresh failed canary failed across the window boundary", async () => {
    await recordRendezvousHealthCanary(env.DB, { type: "route", route: "failed",
      authenticatedControl: "not_observed", recentAdmission: "not_observed" }, NOW);
    let probes = 0;
    const later = NOW + 299;
    const response = await handleRendezvousHealthRequest(read(), healthEnv(), later,
      async (now) => { probes += 1; await recordRendezvousAuthenticatedAdmission(env.DB, now); });
    expect(probes).toBe(0);
    expect(await response.json()).toMatchObject({ status: "failed", reason: "canary_failed" });
  });

  it("probes a stale aggregate and reports the live control as healthy", async () => {
    await recordRendezvousAuthenticatedAdmission(env.DB, NOW);
    let probes = 0;
    const later = NOW + RENDEZVOUS_HEALTH_FRESHNESS_SECONDS + 1;
    const response = await handleRendezvousHealthRequest(read(), healthEnv(), later,
      async (now) => { probes += 1; await recordRendezvousAuthenticatedAdmission(env.DB, now); });
    expect(probes).toBe(1);
    expect(await response.json()).toMatchObject({ status: "healthy", reason: "authenticated_admission",
      freshness: { state: "fresh" } });
  });
});
