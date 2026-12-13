from __future__ import annotations

import contextlib
import http.client
import io
import re
import socket
import ssl
import unittest
from unittest import mock

import dynamic_edge_canary


class FakeResponse:
    status = 401
    body = b'{"error":{"code":"unauthorized"}}'

    def read(self, maximum: int) -> bytes:
        self.maximum = maximum
        return self.body[:maximum]

    def getheader(self, name: str) -> str | None:
        return {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        }.get(name)


def status_response(status: int, body: bytes = b"edge failure") -> FakeResponse:
    response = FakeResponse()
    response.status = status
    response.body = body
    return response


def disabled_response() -> FakeResponse:
    response = status_response(503, b'{"error":{"code":"service_disabled"}}')
    response.getheader = lambda name: {
        "Cache-Control": "no-store",
        "Retry-After": "300",
        "X-Content-Type-Options": "nosniff",
    }.get(name)
    return response


class FakeClock:
    """Monotonic time that a stalled attempt advances by its socket timeout."""

    def __init__(self) -> None:
        self.value = 1_000.0
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.value

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.value += seconds


class FakeConnection:
    """One fresh connection per attempt, replaying a scripted outcome each.

    ``script`` holds one outcome per attempt: a response, or an exception
    raised while connecting (``request``) or awaiting the response.
    """

    response = FakeResponse()
    script: list[object] | None = None
    instances: list["FakeConnection"] = []
    clock: FakeClock | None = None

    def __init__(self, host: str, timeout: float) -> None:
        self.host = host
        self.timeout = timeout
        self.closed = False
        FakeConnection.instances.append(self)
        self.outcome = (
            FakeConnection.response
            if FakeConnection.script is None
            else FakeConnection.script.pop(0)
        )

    def request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.request_value = (method, path, body, headers or {})
        if isinstance(self.outcome, (socket.gaierror, ssl.SSLError)):
            raise self.outcome

    def getresponse(self) -> FakeResponse:
        if isinstance(self.outcome, BaseException):
            if isinstance(self.outcome, TimeoutError) and FakeConnection.clock:
                FakeConnection.clock.value += self.timeout
            raise self.outcome
        return self.outcome

    def close(self) -> None:
        self.closed = True


def scripted(*outcomes: object) -> FakeClock:
    FakeConnection.script = list(outcomes)
    FakeConnection.instances = []
    FakeConnection.clock = FakeClock()
    return FakeConnection.clock


class DynamicEdgeCanaryTest(unittest.TestCase):
    @mock.patch.object(dynamic_edge_canary.http.client, "HTTPSConnection", FakeConnection)
    def test_accepts_enabled_publisher_service_binding_rejection(self) -> None:
        FakeConnection.response = FakeResponse()
        result = dynamic_edge_canary.probe(
            "publisher", "https://publish.meta.atrinik.org", "enabled", 300
        )
        self.assertEqual(result["outcome"], "pass")
        self.assertEqual(
            result["path"],
            dynamic_edge_canary.PUBLISH_PATH,
        )
        self.assertTrue(result["path"].startswith("/v3/classic/servers/"))
        self.assertEqual(FakeConnection.response.maximum, 1_025)

    @mock.patch.object(dynamic_edge_canary.http.client, "HTTPSConnection", FakeConnection)
    def test_accepts_disabled_rendezvous_circuit_proof(self) -> None:
        response = FakeResponse()
        response.status = 503
        response.body = b'{"error":{"code":"service_disabled"}}'
        response.getheader = lambda name: {
            "Cache-Control": "no-store",
            "Retry-After": "300",
            "X-Content-Type-Options": "nosniff",
        }.get(name)
        FakeConnection.response = response
        result = dynamic_edge_canary.probe(
            "rendezvous", "https://rendezvous.meta.atrinik.org", "disabled", 300
        )
        self.assertEqual(result["method"], "GET")
        self.assertEqual(
            result["path"], f"/v1/classic/servers/{'0' * 64}?role=server"
        )

    @mock.patch.object(dynamic_edge_canary.http.client, "HTTPSConnection", FakeConnection)
    def test_accepts_enabled_rendezvous_service_binding_rejection(self) -> None:
        response = FakeResponse()
        response.status = 404
        response.body = b"Server is offline\n"
        FakeConnection.response = response
        result = dynamic_edge_canary.probe(
            "rendezvous", "https://rendezvous.meta.atrinik.org", "enabled", 300
        )
        self.assertEqual(result["outcome"], "pass")
        self.assertEqual(result["method"], "GET")

    def test_rejects_noncanonical_urls(self) -> None:
        for value in (
            "http://publish.meta.atrinik.org",
            "https://publish.meta.atrinik.org:8443",
            "https://publish.meta.atrinik.org/path",
            "https://publish.meta.atrinik.org?private=true",
        ):
            with self.assertRaises(ValueError):
                dynamic_edge_canary.probe("publisher", value, "enabled", 300)

    def test_canary_requests_are_inside_governed_waf_envelopes(self) -> None:
        publisher = dynamic_edge_canary.request_contract("publisher")
        rendezvous = dynamic_edge_canary.request_contract("rendezvous")
        self.assertEqual(publisher[:2], (
            "POST", dynamic_edge_canary.PUBLISH_PATH
        ))
        self.assertEqual(rendezvous[:2], (
            "GET", f"/v1/classic/servers/{'0' * 64}?role=server"
        ))
        self.assertEqual(len(publisher[1]), 92)
        self.assertTrue(publisher[1].startswith("/v3/classic/servers/"))
        self.assertEqual(len(rendezvous[1].split("?", maxsplit=1)[0]), 84)


@mock.patch.object(dynamic_edge_canary.http.client, "HTTPSConnection", FakeConnection)
class DynamicEdgeCanaryRetryTest(unittest.TestCase):
    def tearDown(self) -> None:
        FakeConnection.script = None
        FakeConnection.clock = None
        FakeConnection.instances = []

    def probe(
        self, clock: FakeClock, role: str = "publisher", circuit: str = "enabled"
    ) -> tuple[dict[str, object], str]:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            result = dynamic_edge_canary.probe(
                role,
                f"https://{role}.meta.atrinik.org",
                circuit,
                300,
                clock=clock,
                sleep=clock.sleep,
            )
        return result, stderr.getvalue()

    def assert_fresh_closed_connections(self, count: int) -> None:
        self.assertEqual(len(FakeConnection.instances), count)
        self.assertEqual(len({id(item) for item in FakeConnection.instances}), count)
        self.assertTrue(all(item.closed for item in FakeConnection.instances))

    def test_timeout_then_rejection_passes_on_a_fresh_connection(self) -> None:
        clock = scripted(TimeoutError("private read detail"), FakeResponse())
        result, warnings = self.probe(clock)
        self.assertEqual(result["outcome"], "pass")
        self.assert_fresh_closed_connections(2)
        self.assertEqual(clock.sleeps, [0.5])
        self.assertEqual(
            [item.timeout for item in FakeConnection.instances], [10.0, 10.0]
        )
        # The publisher probe is resent unchanged; it is always rejected.
        first, second = (item.request_value for item in FakeConnection.instances)
        self.assertEqual(first, second)
        self.assertEqual(
            warnings,
            "warning: publisher canary attempt 1 of 3: TimeoutError; retrying\n",
        )
        self.assertNotIn("private", warnings)

    def test_connection_reset_then_offline_proof_passes(self) -> None:
        response = status_response(404, b"Server is offline\n")
        clock = scripted(ConnectionResetError("reset detail"), response)
        result, warnings = self.probe(clock, "rendezvous")
        self.assertEqual(result["outcome"], "pass")
        self.assert_fresh_closed_connections(2)
        self.assertIn("ConnectionResetError; retrying", warnings)
        self.assertNotIn("detail", warnings)

    def test_persistent_timeouts_fail_within_the_deadline(self) -> None:
        clock = scripted(*(TimeoutError("stall") for _ in range(3)))
        started = clock.value
        with self.assertRaisesRegex(
            RuntimeError,
            r"^publisher canary request failed after 3 attempt\(s\): TimeoutError$",
        ) as raised:
            self.probe(clock)
        self.assertIsInstance(raised.exception.__cause__, TimeoutError)
        self.assert_fresh_closed_connections(3)
        self.assertEqual(clock.sleeps, [0.5, 1.0])
        # The third socket timeout is clipped to what remains of the deadline.
        self.assertEqual(
            [item.timeout for item in FakeConnection.instances], [10.0, 10.0, 8.5]
        )
        self.assertLessEqual(
            clock.value - started, dynamic_edge_canary.PROBE_DEADLINE_SECONDS
        )

    def test_no_retry_starts_without_the_minimum_timeout_left(self) -> None:
        clock = scripted(TimeoutError("stall"), FakeResponse())
        original = clock.sleep

        def oversleep(seconds: float) -> None:
            original(seconds)
            clock.value += 25.0

        clock.sleep = oversleep  # type: ignore[method-assign]
        with self.assertRaisesRegex(RuntimeError, "after 1 attempt"):
            self.probe(clock)
        self.assert_fresh_closed_connections(1)

    def test_edge_5xx_then_rejection_passes(self) -> None:
        clock = scripted(status_response(502), FakeResponse())
        result, warnings = self.probe(clock)
        self.assertEqual(result["outcome"], "pass")
        self.assert_fresh_closed_connections(2)
        self.assertEqual(
            warnings,
            "warning: publisher canary attempt 1 of 3: HTTP 502; retrying\n",
        )

    def test_persistent_edge_5xx_fails_as_a_closed_result(self) -> None:
        clock = scripted(*(status_response(503) for _ in range(3)))
        with self.assertRaisesRegex(RuntimeError, "returned a closed result"):
            self.probe(clock)
        self.assert_fresh_closed_connections(3)
        self.assertEqual(clock.sleeps, [0.5, 1.0])

    def test_disabled_circuit_proof_is_accepted_without_retry(self) -> None:
        clock = scripted(disabled_response())
        result, warnings = self.probe(clock, "rendezvous", "disabled")
        self.assertEqual(result["outcome"], "pass")
        self.assert_fresh_closed_connections(1)
        self.assertEqual(clock.sleeps, [])
        self.assertEqual(warnings, "")

    def test_wrong_disabled_503_fails_without_retry(self) -> None:
        clock = scripted(status_response(503, b"<html>edge</html>"))
        with self.assertRaisesRegex(RuntimeError, "invalid JSON"):
            self.probe(clock, "publisher", "disabled")
        self.assert_fresh_closed_connections(1)
        self.assertEqual(clock.sleeps, [])

    def test_disabled_circuit_retries_other_edge_5xx(self) -> None:
        clock = scripted(status_response(504), disabled_response())
        result, _ = self.probe(clock, "publisher", "disabled")
        self.assertEqual(result["outcome"], "pass")
        self.assert_fresh_closed_connections(2)

    def test_contract_mismatch_fails_without_retry(self) -> None:
        clock = scripted(status_response(403, b'{"error":{"code":"forbidden"}}'))
        with self.assertRaisesRegex(RuntimeError, "returned a closed result"):
            self.probe(clock)
        self.assert_fresh_closed_connections(1)
        self.assertEqual(clock.sleeps, [])

    def test_dns_and_tls_verification_failures_fail_first_try(self) -> None:
        for failure in (
            socket.gaierror(socket.EAI_NONAME, "name unknown"),
            ssl.SSLCertVerificationError("certificate verify failed"),
        ):
            with self.subTest(failure=type(failure).__name__):
                clock = scripted(failure, FakeResponse())
                with self.assertRaises(type(failure)):
                    self.probe(clock)
                self.assert_fresh_closed_connections(1)
                self.assertEqual(clock.sleeps, [])

    def test_oversized_edge_error_page_is_retried(self) -> None:
        clock = scripted(status_response(502, b"<html>" * 1_000), FakeResponse())
        result, warnings = self.probe(clock)
        self.assertEqual(result["outcome"], "pass")
        self.assert_fresh_closed_connections(2)
        self.assertIn("HTTP 502; retrying", warnings)

    def test_final_oversized_edge_error_page_fails_as_a_closed_result(self) -> None:
        clock = scripted(*(status_response(520, b"x" * 4_096) for _ in range(3)))
        with self.assertRaisesRegex(RuntimeError, "returned a closed result"):
            self.probe(clock)
        self.assert_fresh_closed_connections(3)

    def test_oversized_nonretryable_response_fails_without_retry(self) -> None:
        for response, circuit in (
            (status_response(401, b"x" * 2_048), "enabled"),
            (status_response(503, b"x" * 2_048), "disabled"),
        ):
            with self.subTest(status=response.status):
                clock = scripted(response, FakeResponse())
                with self.assertRaisesRegex(RuntimeError, "exceeds the bound"):
                    self.probe(clock, "publisher", circuit)
                self.assert_fresh_closed_connections(1)

    def test_handshake_eof_disconnect_and_truncated_chunks_are_retried(self) -> None:
        class TruncatedResponse(FakeResponse):
            def read(self, maximum: int) -> bytes:
                raise http.client.IncompleteRead(b'{"err', 10)

        for failure in (
            ssl.SSLEOFError("handshake closed"),
            http.client.RemoteDisconnected("closed"),
            TruncatedResponse(),
        ):
            with self.subTest(failure=type(failure).__name__):
                clock = scripted(failure, FakeResponse())
                result, _ = self.probe(clock)
                self.assertEqual(result["outcome"], "pass")
                self.assert_fresh_closed_connections(2)

    def test_no_backoff_starts_once_the_deadline_has_no_room(self) -> None:
        for outcome in (TimeoutError("stall"), status_response(502)):
            with self.subTest(outcome=type(outcome).__name__):
                clock = scripted(outcome, FakeResponse())
                original = FakeConnection.__init__

                def stall(connection, host, timeout):  # noqa: ANN001
                    original(connection, host, timeout)
                    clock.value += 29.6

                with mock.patch.object(FakeConnection, "__init__", stall):
                    if isinstance(outcome, BaseException):
                        with self.assertRaisesRegex(RuntimeError, "after 1 attempt"):
                            self.probe(clock)
                    else:
                        with self.assertRaisesRegex(RuntimeError, "closed result"):
                            self.probe(clock)
                self.assertEqual(clock.sleeps, [])
                self.assert_fresh_closed_connections(1)

    def test_retry_warnings_never_look_like_engine_diagnostics(self) -> None:
        # Mirrors of production-delivery.mjs diagnosticLinePattern and
        # providerErrorCodePattern: a warning must match neither.
        diagnostic = re.compile(
            r"(?:✘|\[\s*error\s*\]|\berror\s*[:]|\bfatal\s*[:]|"
            r"\b(?:unauthori[sz]ed|forbidden|permission|authentication|not found)\b|"
            r"\b(?:could not|cannot|must match|requires|failed to|invalid)\b)",
            re.IGNORECASE,
        )
        provider = re.compile(
            r"(?:\b(?:code|status(?:\s+code)?|http)\s*[:=]\s*)(\d{3,6})\b",
            re.IGNORECASE,
        )
        warnings = []
        for role in ("publisher", "rendezvous"):
            for outcome in (
                TimeoutError("x"), ConnectionResetError("x"),
                ssl.SSLEOFError("x"), status_response(502), status_response(599),
            ):
                success = (
                    FakeResponse() if role == "publisher"
                    else status_response(404, b"Server is offline\n")
                )
                clock = scripted(outcome, success)
                warnings.append(self.probe(clock, role)[1])
        self.assertEqual(len(warnings), 10)
        for warning in warnings:
            self.assertTrue(warning.startswith("warning: "), warning)
            self.assertIsNone(diagnostic.search(warning), warning)
            self.assertIsNone(provider.search(warning), warning)


if __name__ == "__main__":
    unittest.main()
