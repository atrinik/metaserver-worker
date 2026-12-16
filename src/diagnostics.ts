import type { HttpErrorCode } from "./http";
import type { RequestControlDependency } from "./rate-limit";

export type DiagnosticRoute =
  | "unclassified"
  | "publish-classic"
  | "publish-game"
  | "rendezvous-client"
  | "rendezvous-server";

export type BlacklistDimension = "server_identity";
export type BlacklistRoute = "publish-classic" | "publish-game";
export type DiagnosticHandler =
  | "fetch"
  | "publisher"
  | "rendezvous-edge"
  | "coordinator"
  | "scheduled"
  | "rendezvous";
export type UnexpectedErrorCode =
  | "request_control_dependency"
  | "request_control_configuration"
  | "source_tag_configuration"
  | "maintenance_failure"
  | "rendezvous_control_disconnected"
  | "rendezvous_control_error"
  | "rendezvous_handler_failure"
  | "unhandled_exception";

/**
 * Emit only closed, low-cardinality fields. Callers must never add request
 * values, actor tags, authentication material, exception text, or candidates.
 */
export function logRequestRejected(
  route: DiagnosticRoute,
  code: HttpErrorCode,
  status: number,
): void {
  console.warn({ event: "request_rejected", route, code, status });
}

export function logBlacklistMatch(
  route: BlacklistRoute,
  dimension: BlacklistDimension,
): void {
  console.warn({
    event: "blacklist_match",
    route,
    dimension,
  });
}

export type RendezvousRoomControl = "live" | "none";

/**
 * Deliberate exception to "do not log routine success": one line each time a
 * published rendezvous room's instance is constructed again (hibernation wake,
 * health probe of an idle room, or a platform reset). Starts that ran teardown
 * recovery report nothing. `none` also follows clean closes, retirement and
 * supersession, so it only identifies a platform reset when correlated with a
 * server-side abrupt drop that has no `rendezvous_control_disconnected` line.
 */
export function logRendezvousRoomStarted(control: RendezvousRoomControl): void {
  console.info({ event: "rendezvous_room_started", control });
}

export function logUnexpectedError(
  handler: DiagnosticHandler,
  code: UnexpectedErrorCode,
  dependency?: RequestControlDependency,
): void {
  const event: {
    event: "unexpected_error";
    handler: DiagnosticHandler;
    code: UnexpectedErrorCode;
    dependency?: RequestControlDependency;
  } = { event: "unexpected_error", handler, code };
  if (dependency !== undefined) {
    event.dependency = dependency;
  }
  console.error(event);
}
