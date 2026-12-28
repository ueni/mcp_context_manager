"""Check that the sessionless smoke test cannot reuse stale continuation state."""

import json
import unittest
from unittest.mock import DEFAULT, patch

from scripts import smoke_native_mcp as smoke


class SessionlessContinuationTests(unittest.TestCase):
    def exercise(self, sessions, *, force_reuse=False):
        def exchange(message, _status):
            request_id = message["id"]
            result = {}
            if request_id == 1:
                result = {
                    "supportedVersions": list(smoke.SUPPORTED_VERSIONS),
                    "capabilities": {"tools": {}, "resources": {}},
                }
            elif request_id == 2:
                result = {"tools": []}
            elif request_id == 4:
                result = {
                    "isError": True,
                    "content": [{"text": "unknown project_id"}],
                }
            elif request_id in (8, 9):
                key = message["params"]["arguments"]["memory_session"]
                reused = force_reuse or key in sessions
                sessions.add(key)
                pack = {
                    "id": "pk_fixture",
                    "evidence": [] if reused else [{"path": "source.rs"}],
                    "reuse": {
                        "source": "continuation",
                        "status": "reused" if reused else "missing",
                        "delta_applied": reused,
                        "wire_tokens_avoided_est": 100 if reused else 0,
                    },
                }
                result = {"content": [{"type": "text", "text": json.dumps(pack)}]}
            elif 40 <= request_id <= 46:
                payloads = {
                    40: {"rows": [{"key": "pack:fixture"}]},
                    41: {"found": True, "value": {}},
                    42: {"rows": [{"key": "lookup/fixture"}]},
                    43: {"found": True, "value": {}},
                    44: {"status": "ready"},
                    45: {"results": [{"reference": {"kind": "wiki"}, "page_id": "fixture", "project_id": "default"}]},
                    46: {"status": "resolved"},
                }
                result = {"content": [{"type": "text", "text": json.dumps(payloads[request_id])}]}
            elif request_id == 10:
                return {
                    "error": {
                        "code": -32022,
                        "data": {
                            "requested": "2099-01-01",
                            "supported": list(smoke.SUPPORTED_VERSIONS),
                        },
                    },
                }
            elif request_id in (11, 12):
                return {"error": {"code": -32602}}
            return {"id": request_id, "result": result}

        # Only stub assertions for unrelated smoke-test features.
        with patch.multiple(
            smoke,
            assert_cache_hints=DEFAULT,
            assert_native_tools=DEFAULT,
            assert_pack=DEFAULT,
            assert_resources=DEFAULT,
            assert_summary_resource=DEFAULT,
        ):
            smoke.exercise_sessionless(exchange, {})

    def test_each_exercise_seeds_its_own_session(self):
        sessions = {"smoke-iterative-v1"}
        self.exercise(sessions)
        self.assertEqual(len(sessions), 2)
        self.exercise(sessions)
        self.assertEqual(len(sessions), 3)

    def test_existing_continuation_is_rejected_on_first_request(self):
        with self.assertRaises(AssertionError):
            self.exercise(set(), force_reuse=True)


if __name__ == "__main__":
    unittest.main()
