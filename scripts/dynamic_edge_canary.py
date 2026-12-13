#!/usr/bin/env python3
"""Probe one public edge through its governed production request envelope."""

from __future__ import annotations

import argparse
import base64
import http.client
import json
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from static_origin_canary import transient_transport_error


SERVER_ID = "0" * 64
PUBLISH_DOCUMENT = json.loads(
    (
        Path(__file__).parent.parent
        / "test/fixtures/metaserver-classic-publisher-v3.json"
    )
    .read_text(encoding="utf-8")
)
PUBLISH_FIXTURE = PUBLISH_DOCUMENT
PUBLISH_PATH = PUBLISH_FIXTURE["path"]
RENDEZVOUS_PATH = f"/v1/classic/servers/{SERVER_ID}?role=server"
MAXIMUM_RESPONSE_BYTES = 1_024
# One probe is attempted at most this many times when it times out, is reset,
# or receives a 5xx other than the expected status. Each attempt opens a fresh
# connection. Backoff precedes the second and third attempt, every socket
# timeout is clipped to the probe deadline, and no retry starts unless the
# minimum timeout still fits before that deadline after its backoff. The
# delivery engine's 120 s command timeout remains the outer bound.
TRANSPORT_ATTEMPTS = 3
TRANSPORT_RETRY_DELAYS = (0.5, 1.0)
REQUEST_TIMEOUT_SECONDS = 10.0
PROBE_DEADLINE_SECONDS = 30.0
MINIMUM_RETRY_TIMEOUT = 0.25
CHECKED_HEADERS = ("Cache-Control", "Retry-After", "X-Content-Type-Options")


@dataclass(frozen=True)
class Exchange:
    status: int
    headers: dict[str, str | None]
    body: bytes


def request_contract(role: str) -> tuple[str, str, bytes | None, dict[str, str]]:
    if role == "publisher":
        return (
            "POST",
            PUBLISH_PATH,
            PUBLISH_FIXTURE["body"].encode(),
            {
                "Atrinik-Publish-Sequence": PUBLISH_FIXTURE["sequence"],
                "Atrinik-Server-ID": PUBLISH_DOCUMENT["server_id"],
                "Content-Digest": PUBLISH_FIXTURE["content_digest"],
                "Content-Type": PUBLISH_DOCUMENT["content_type"],
                "Signature": f"atrinik=:{base64.b64encode(bytes(64)).decode()}:",
                "Signature-Input": PUBLISH_FIXTURE["signature_input"],
            },
        )
    return (
        "GET",
        RENDEZVOUS_PATH,
        None,
        {
            "Connection": "Upgrade",
            "Sec-WebSocket-Key": "AAAAAAAAAAAAAAAAAAAAAA==",
            "Sec-WebSocket-Version": "13",
            "Upgrade": "websocket",
        },
    )


def exchange(
    role: str,
    host: str,
    method: str,
    path: str,
    body: bytes | None,
    headers: dict[str, str],
    timeout: float,
    expected_status: int,
) -> Exchange:
    """Send one request on a fresh connection and read a bounded response.

    Edge error pages are larger than any proof, so an oversized retryable 5xx
    keeps only its bounded prefix and is retried; it can never pass the
    validator. Any other oversized response fails on first occurrence.
    """
    connection = http.client.HTTPSConnection(host, timeout=timeout)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        response_body = response.read(MAXIMUM_RESPONSE_BYTES + 1)
        if len(response_body) > MAXIMUM_RESPONSE_BYTES:
            if not retryable_status(response.status, expected_status):
                raise RuntimeError(f"{role} canary response exceeds the bound")
            response_body = response_body[:MAXIMUM_RESPONSE_BYTES]
        return Exchange(
            status=response.status,
            headers={name: response.getheader(name) for name in CHECKED_HEADERS},
            body=response_body,
        )
    finally:
        connection.close()


def retryable_status(status: int, expected_status: int) -> bool:
    """An edge 5xx is retried unless it is the expected disabled-circuit 503."""
    return 500 <= status <= 599 and status != expected_status


def send_with_retry(
    role: str,
    host: str,
    method: str,
    path: str,
    body: bytes | None,
    headers: dict[str, str],
    expected_status: int,
    clock: Callable[[], float],
    sleep: Callable[[float], None],
) -> Exchange:
    """Send the probe with a bounded transient retry.

    Only #240's transient transport failures (timeouts, connection
    resets/refusals/aborts, TLS handshake EOFs, truncated chunked bodies) and
    a 5xx other than the expected status are retried. DNS, TLS verification
    and protocol failures fail on first occurrence, and any other response is
    returned to the validator unchanged. Both probes are rejected requests
    that change no state (the publisher POST carries an invalid signature),
    so repeating one has no side effect.
    """
    deadline = clock() + PROBE_DEADLINE_SECONDS
    request_timeout = REQUEST_TIMEOUT_SECONDS
    attempt = 1
    while True:
        result: Exchange | None = None
        failure: BaseException | None = None
        try:
            result = exchange(
                role, host, method, path, body, headers, request_timeout,
                expected_status,
            )
        except (OSError, http.client.HTTPException) as error:
            if not transient_transport_error(error):
                raise
            failure = error
        if result is not None and not retryable_status(
            result.status, expected_status
        ):
            return result

        retry = (
            attempt < TRANSPORT_ATTEMPTS
            and deadline - clock() - TRANSPORT_RETRY_DELAYS[attempt - 1]
            >= MINIMUM_RETRY_TIMEOUT
        )
        if retry:
            sleep(TRANSPORT_RETRY_DELAYS[attempt - 1])
            # Recheck after sleeping: an overslept backoff must not leave a
            # zero or negative socket timeout.
            request_timeout = min(REQUEST_TIMEOUT_SECONDS, deadline - clock())
            retry = request_timeout >= MINIMUM_RETRY_TIMEOUT
        if not retry:
            if result is not None:
                # The validator rejects the final 5xx as a closed result.
                return result
            raise RuntimeError(
                f"{role} canary request failed after {attempt} attempt(s): "
                f"{type(failure).__name__}"
            ) from failure
        # Name the failure by class only: the delivery engine summarizes a
        # failed canary from diagnostic-looking output, which must stay the
        # final error rather than a retried attempt.
        kind = (
            type(failure).__name__ if result is None else f"HTTP {result.status}"
        )
        print(
            f"warning: {role} canary attempt {attempt} of {TRANSPORT_ATTEMPTS}: "
            f"{kind}; retrying",
            file=sys.stderr,
        )
        attempt += 1


def probe(
    role: str,
    base_url: str,
    expected_circuit: str,
    disabled_retry_seconds: int,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, object]:
    parsed = urlsplit(base_url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.port is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("canary base URL must be one canonical HTTPS authority")
    if expected_circuit not in ("enabled", "disabled"):
        raise ValueError("expected circuit must be enabled or disabled")
    if not 1 <= disabled_retry_seconds <= 86_400:
        raise ValueError("disabled retry seconds are invalid")
    method, path, body, headers = request_contract(role)
    headers.update({
        "Accept": "application/json",
        "User-Agent": "atrinik-deployment-canary/1",
    })
    enabled_proof = {
        "publisher": (401, "unauthorized"),
        "rendezvous": (404, "not_found"),
    }[role]
    expected_status, expected_code = (
        enabled_proof
        if expected_circuit == "enabled"
        else (503, "service_disabled")
    )
    response = send_with_retry(
        role,
        parsed.hostname,
        method,
        path,
        body,
        headers,
        expected_status,
        clock,
        sleep,
    )
    if response.status != expected_status:
        raise RuntimeError(f"{role} canonical envelope returned a closed result")
    if expected_circuit == "enabled" and role == "rendezvous":
        if response.body != b"Server is offline\n":
            raise RuntimeError(f"{role} canonical envelope returned the wrong proof")
    else:
        try:
            payload = json.loads(response.body)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RuntimeError(
                f"{role} canonical envelope returned invalid JSON"
            ) from error
        if payload.get("error", {}).get("code") != expected_code:
            raise RuntimeError(f"{role} canonical envelope returned the wrong proof")
    if response.headers["Cache-Control"] != "no-store":
        raise RuntimeError(f"{role} canonical envelope is cacheable")
    if response.headers["X-Content-Type-Options"] != "nosniff":
        raise RuntimeError(f"{role} canonical envelope lacks response hardening")
    retry_after = response.headers["Retry-After"]
    if expected_circuit == "disabled":
        if retry_after != str(disabled_retry_seconds):
            raise RuntimeError(f"{role} disabled circuit retry policy drifted")
    elif retry_after is not None:
        raise RuntimeError(f"{role} enabled circuit returned a retry policy")
    return {
        "method": method,
        "outcome": "pass",
        "path": path,
        "role": role,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--role", choices=("publisher", "rendezvous"), required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument(
        "--expected-circuit", choices=("enabled", "disabled"), required=True
    )
    parser.add_argument("--disabled-retry-seconds", type=int, required=True)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    result = probe(
        args.role,
        args.base_url.rstrip("/"),
        args.expected_circuit,
        args.disabled_retry_seconds,
    )
    if args.json:
        print(json.dumps(result, sort_keys=True))
    else:
        print(f"{args.role} canonical envelope passed")


if __name__ == "__main__":
    main()
