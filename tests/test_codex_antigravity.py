"""Codex token logs, Codex quota and Antigravity quota. Temp folders and stubbed I/O only."""
import base64
import json
import time
import unittest
from unittest import mock

from test_core import CoreTestCase, core, recent, stamp


def token(exp):
    body = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).decode().rstrip("=")
    return f"h.{body}.s"


def turn(model):
    return json.dumps({"timestamp": stamp(recent()), "type": "turn_context", "payload": {"model": model}})


def count(total, i, cached, o, *, cw=0, rs=0, ts=None):
    last = {"input_tokens": i, "cached_input_tokens": cached, "cache_write_input_tokens": cw,
            "output_tokens": o, "reasoning_output_tokens": rs, "total_tokens": i + o}
    return json.dumps({"timestamp": stamp(ts or recent()), "type": "event_msg", "payload": {
        "type": "token_count", "info": {"total_token_usage": {"total_tokens": total}, "last_token_usage": last}}})


USAGE = {"plan_type": "team",
         "rate_limit": {"primary_window": {"used_percent": 100, "limit_window_seconds": 18000, "reset_at": 1798388098},
                        "secondary_window": {"used_percent": 16, "limit_window_seconds": 604800, "reset_at": 1798974898}},
         "rate_limit_reached_type": {"type": "workspace_owner_credits_depleted"}}

AGY = {"command": {"data": {"groups": [
    {"name": "Gemini Models", "buckets": [
        {"window": "weekly", "remaining_fraction": 0.82, "reset_time": "2027-01-01T21:39:24Z"},
        {"window": "5h", "reset_time": "2026-12-27T16:14:56Z"}]},
    {"name": "Claude and GPT models", "buckets": [{"window": "weekly", "remaining_fraction": 1}, {"window": "5h"}]}]}}}


class CodexTokenTests(CoreTestCase):
    def setUp(self):
        super().setUp()
        core._CODEX_FILES.clear()

    def write(self, rel, lines):
        path = self.home / ".codex" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def test_each_call_counts_once_and_cached_input_is_split_out(self):
        self.write("sessions/2026/12/27/a.jsonl", [
            turn("gpt-x"), count(110, 100, 60, 10, cw=5, rs=4), count(110, 100, 60, 10), count(330, 200, 150, 20)])
        recs = core._scan_codex()
        self.assertEqual([(r["src"], r["model"], r["i"], r["o"], r["cr"], r["cw"], r["rs"]) for r in recs],
                         [("codex", "gpt-x", 35, 10, 60, 5, 4), ("codex", "gpt-x", 50, 20, 150, 0, 0)])

    def test_a_resumed_session_does_not_recount_its_starting_total(self):
        self.write("archived_sessions/b.jsonl", [turn("gpt-x"), count(1_000_110, 100, 0, 10)])
        self.assertEqual(sum(core._tokens(r) for r in core._scan_codex()), 110)

    def test_usage_lists_codex_as_a_source(self):
        self.write("sessions/a.jsonl", [turn("gpt-x"), count(110, 100, 0, 10)])
        data = core.usage(7)
        self.assertEqual(data["active_sources"], ["codex"])
        self.assertEqual(data["periods"]["today"]["tokens"], 110)
        self.assertFalse(any("codex" in n["name"].lower() for n in data["not_tracked"]))


class CodexQuotaTests(CoreTestCase):
    def test_windows_plan_and_reason(self):
        auth = {"providers": {"openai-codex": {"tokens": {"access_token": token(time.time() + 999)}}}}
        with mock.patch.object(core, "_get_json", return_value=USAGE):
            snap = core._fetch_codex(auth)
        self.assertEqual([(w["label"], w["used_percent"], w["length_s"]) for w in snap["windows"]],
                         [("5-hour session", 100, 18000), ("Weekly", 16, 604800)])
        self.assertEqual(snap["plan"], "Team")
        self.assertEqual(snap["details"], ["workspace is out of credits"])

    def test_an_expired_hermes_login_falls_back_to_the_codex_login(self):
        good = token(time.time() + 999)
        (self.home / ".codex").mkdir()
        (self.home / ".codex" / "auth.json").write_text(json.dumps({"tokens": {"access_token": good}}))
        auth = {"providers": {"openai-codex": {"tokens": {"access_token": token(1)}}}}
        with mock.patch.object(core, "_get_json", return_value=USAGE) as get:
            core._fetch_codex(auth)
        self.assertEqual(get.call_args[0][1]["Authorization"], "Bearer " + good)

    def test_no_usable_login_says_so(self):
        with self.assertRaisesRegex(RuntimeError, "Codex login"):
            core._fetch_codex({})


class AntigravityTests(CoreTestCase):
    def test_windows(self):
        rows = [(w["label"], round(w["used_percent"]), w["length_s"]) for w in core._antigravity_windows(AGY)]
        # A spent bucket leaves remaining_fraction out but keeps its reset time; with neither there is no reading.
        self.assertEqual(rows, [("Gemini weekly", 18, 604800), ("Gemini 5-hour", 100, 18000),
                                ("Claude/GPT weekly", 0, 604800)])

    def test_the_cli_runs_at_most_every_five_minutes_unless_forced(self):
        done = mock.Mock(returncode=0, stdout=json.dumps(AGY), stderr="")
        with mock.patch.object(core, "_agy", return_value="agy"), \
                mock.patch.object(core.subprocess, "run", return_value=done) as run:
            core._remember("antigravity", core._fetch_antigravity(False))
            core._fetch_antigravity(False)
            self.assertEqual(run.call_count, 1)
            core._fetch_antigravity(True)
            self.assertEqual(run.call_count, 2)

    def test_a_failed_run_is_an_error(self):
        done = mock.Mock(returncode=1, stdout="", stderr="not signed in")
        with mock.patch.object(core, "_agy", return_value="agy"), \
                mock.patch.object(core.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(RuntimeError, "not signed in"):
                core._fetch_antigravity(False)

    def test_listed_only_when_installed(self):
        with mock.patch.object(core, "_agy", return_value="agy"):
            self.assertIn("antigravity", core.subscriptions()["providers"])
        with mock.patch.object(core, "_agy", return_value=None):
            self.assertNotIn("antigravity", core.subscriptions()["providers"])


if __name__ == "__main__":
    unittest.main()
