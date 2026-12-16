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
 * published rendezvous room's instance is constructed (first use, hibernation
 * wake, or a platform reset). `none` shortly after a server's transport error,
 * with no `rendezvous_control_disconnected` from the room, shows the platform
 * dropped the hibernated control without running a close handler.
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
