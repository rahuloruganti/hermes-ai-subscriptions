"""Tests for dashboard/core.py. Stdlib unittest only; every test runs against temp folders."""
import importlib.util
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

_CORE = Path(__file__).resolve().parent.parent / "dashboard" / "core.py"
_spec = importlib.util.spec_from_file_location("ai_subscriptions_core_under_test", _CORE)
core = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(core)

T0 = 1_800_000_000  # a whole second, so log timestamps need no sub-millisecond care


def stamp(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def dump(obj):
    # Claude Code writes compact JSON; the scanners look for '"type":"user"' with no space.
    return json.dumps(obj, separators=(",", ":"))


def call_line(ts, mid, out, *, model="claude-sonnet-4-5", stop=None, i=10, cr=0, cw=0,
              thinking=None, typ="assistant", uuid=None):
    usage = {"input_tokens": i, "output_tokens": out, "cache_read_input_tokens": cr,
             "cache_creation_input_tokens": cw}
    if thinking is not None:
        usage["output_tokens_details"] = {"thinking_tokens": thinking}
    message = {"id": mid, "model": model, "usage": usage}
    if stop:
        message["stop_reason"] = stop
    obj = {"type": typ, "timestamp": stamp(ts), "message": message}
    if uuid:
        obj["uuid"] = uuid
    return dump(obj)


def user_line(ts):
    return dump({"type": "user", "timestamp": stamp(ts), "message": {"role": "user", "content": "hi"}})


def recent(seconds_ago=60):
    """A time inside today (local), so it lands in the today/d7/d30 windows."""
    now = time.time()
    midnight = time.mktime(time.localtime(now)[:3] + (0, 0, 0, 0, 0, -1))
    return max(now - seconds_ago, midnight + 1)


class CoreTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        for name, value in (("USER", self.home), ("home", lambda: self.home)):
            patch = mock.patch.object(core, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        core._RECS.update(t=0.0, v=[], errors=[])
        core._SPEED.update(t=0.0, v=[], errors=[])
        core._PRICES.update(mtime=0.0, data={})
        core._CLAUDE_FILES.clear()

    def projects(self):
        return self.home / ".claude" / "projects"

    def write_log(self, rel, lines):
        path = self.projects() / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return path

    def write_prices(self, table):
        path = self.home / ".tokentracker" / "cache" / "pricing.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(table), encoding="utf-8")
        return path

    def make_state_db(self, usage_rows=(), messages=()):
        con = sqlite3.connect(self.home / "state.db")
        con.executescript(
            """
            CREATE TABLE messages (session_id TEXT, timestamp REAL);
            CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT,
              api_call_count INTEGER, input_tokens REAL, output_tokens REAL, cache_read_tokens REAL,
              cache_write_tokens REAL, reasoning_tokens REAL, estimated_cost_usd REAL,
              actual_cost_usd REAL, last_seen REAL, first_seen REAL);
            CREATE TABLE sessions (id TEXT, model TEXT, billing_provider TEXT, api_call_count INTEGER,
              input_tokens REAL, output_tokens REAL, cache_read_tokens REAL, cache_write_tokens REAL,
              reasoning_tokens REAL, estimated_cost_usd REAL, actual_cost_usd REAL,
              last_activity_at REAL, started_at REAL);
            """
        )
        con.executemany("INSERT INTO messages VALUES (?,?)", messages)
        con.executemany("INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", usage_rows)
        con.commit()
        con.close()

    def rglob_order(self):
        return list(self.projects().rglob("*.jsonl"))


# ── 1. One parse per Claude log, cached per file ────────────────────────────


class ClaudeParseTests(CoreTestCase):
    def parse(self, lines):
        path = self.write_log("p/s.jsonl", lines)
        parsed = core._parse_claude_file(path)
        self.assertIsNotNone(parsed)
        return parsed

    def test_largest_output_per_message_wins_and_first_wins_ties(self):
        calls, _ = self.parse([
            call_line(T0, "m1", 50),
            call_line(T0 + 1, "m1", 120, i=10),
            call_line(T0 + 2, "m1", 120, i=99),
            call_line(T0 + 3, "m2", 7),
        ])
        by_key = {c["key"]: c for c in calls}
        self.assertEqual(by_key["m1"]["o"], 120)
        self.assertEqual(by_key["m1"]["ts"], T0 + 1)
        self.assertEqual(by_key["m1"]["i"], 10)
        self.assertEqual(by_key["m2"]["o"], 7)

    def test_token_rule_accepts_any_line_type_with_usage(self):
        calls, timings = self.parse([call_line(T0, "sys1", 33, typ="system")])
        self.assertEqual([c["key"] for c in calls], ["sys1"])
        self.assertEqual(timings, [])

    def test_synthetic_and_unparseable_lines_are_skipped(self):
        calls, timings = self.parse([
            call_line(T0, "syn", 99, model="<synthetic>"),
            '{"type":"assistant","usage": broken',
            call_line(T0 + 1, "ok", 40),
        ])
        self.assertEqual([c["key"] for c in calls], ["ok"])

    def test_timing_uses_last_block_minus_preceding_user(self):
        _, timings = self.parse([
            user_line(T0),
            call_line(T0 + 2, "a", 30),
            call_line(T0 + 5, "a", 40, stop="end_turn"),
            user_line(T0 + 10),
        ])
        self.assertEqual(len(timings), 1)
        self.assertEqual(timings[0]["key"], "a")
        self.assertEqual(timings[0]["out"], 40)
        self.assertEqual(timings[0]["ts"], T0 + 5)
        self.assertAlmostEqual(timings[0]["sec"], 5.0)

    def test_final_flush_at_end_of_file(self):
        _, timings = self.parse([user_line(T0), call_line(T0 + 4, "a", 100, stop="end_turn")])
        self.assertEqual(len(timings), 1)
        self.assertAlmostEqual(timings[0]["sec"], 4.0)

    def test_unfinished_call_is_not_timed(self):
        _, timings = self.parse([user_line(T0), call_line(T0 + 3, "a", 50), user_line(T0 + 10)])
        self.assertEqual(timings, [])

    def test_call_under_20_tokens_is_not_timed(self):
        _, timings = self.parse([user_line(T0), call_line(T0 + 3, "a", 19, stop="end_turn"), user_line(T0 + 10)])
        self.assertEqual(timings, [])

    def test_gap_limit_is_600_seconds_inclusive(self):
        _, ok = self.parse([user_line(T0), call_line(T0 + 600, "a", 100, stop="end_turn")])
        self.assertEqual(len(ok), 1)
        _, too_long = self.parse([user_line(T0), call_line(T0 + 601, "b", 100, stop="end_turn")])
        self.assertEqual(too_long, [])

    def test_call_without_preceding_user_is_not_timed(self):
        _, timings = self.parse([call_line(T0, "a", 100, stop="end_turn"), user_line(T0 + 5)])
        self.assertEqual(timings, [])

    def test_user_line_without_timestamp_does_not_move_the_boundary(self):
        _, timings = self.parse([
            user_line(T0),
            call_line(T0 + 1, "a", 30),
            dump({"type": "user", "message": {"role": "user", "content": "x"}}),
            call_line(T0 + 4, "a", 60, stop="end_turn"),
        ])
        self.assertEqual(len(timings), 1)
        self.assertAlmostEqual(timings[0]["sec"], 4.0)

    def test_missing_file_returns_none(self):
        self.assertIsNone(core._parse_claude_file(self.projects() / "nope.jsonl"))


class ClaudeFileCacheTests(CoreTestCase):
    def spy_parse(self):
        return mock.patch.object(core, "_parse_claude_file", wraps=core._parse_claude_file)

    def test_second_scan_reuses_parsed_files(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])
        self.write_log("b/y.jsonl", [call_line(recent(), "m2", 60)])
        with self.spy_parse() as spy:
            core._scan_claude()
            core._scan_claude()
        self.assertEqual(spy.call_count, 2)

    def test_changed_file_is_reparsed_alone(self):
        path = self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])
        self.write_log("b/y.jsonl", [call_line(recent(), "m2", 60)])
        core._scan_claude()
        with path.open("a", encoding="utf-8") as handle:
            handle.write(call_line(recent(), "m3", 70) + "\n")
        with self.spy_parse() as spy:
            recs = core._scan_claude()
        self.assertEqual(spy.call_count, 1)
        self.assertEqual(sorted(r["o"] for r in recs), [50, 60, 70])

    def test_deleted_file_is_dropped_from_cache_and_results(self):
        gone = self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])
        self.write_log("b/y.jsonl", [call_line(recent(), "m2", 60)])
        core._scan_claude()
        gone.unlink()
        recs = core._scan_claude()
        self.assertEqual([r["o"] for r in recs], [60])
        self.assertEqual(len(core._CLAUDE_FILES), 1)

    def test_unopenable_log_is_skipped_and_not_cached(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])
        # A directory that matches *.jsonl cannot be opened as a file: the scan skips it, as it always did.
        (self.projects() / "bad.jsonl").mkdir(parents=True)
        recs = core._scan_claude()
        self.assertEqual([r["o"] for r in recs], [50])
        self.assertTrue(all("bad.jsonl" not in str(p) for p in core._CLAUDE_FILES))

    def test_log_deleted_between_listing_and_stat_is_skipped(self):
        self.write_log("a/gone.jsonl", [call_line(recent(), "m1", 50)])
        self.write_log("b/kept.jsonl", [call_line(recent(), "m2", 60)])
        real_stat = Path.stat

        def stat(self, *args, **kwargs):
            if self.name == "gone.jsonl":
                raise FileNotFoundError(2, "No such file or directory", str(self))
            return real_stat(self, *args, **kwargs)

        with mock.patch.object(Path, "stat", stat):
            recs = core._scan_claude()
        self.assertEqual([r["o"] for r in recs], [60])

    def test_concurrent_scans_parse_each_file_once(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])
        real = core._parse_claude_file
        count = {"n": 0}
        count_lock = threading.Lock()

        def slow(path):
            with count_lock:
                count["n"] += 1
            time.sleep(0.2)
            return real(path)

        with mock.patch.object(core, "_parse_claude_file", slow):
            threads = [threading.Thread(target=core._scan_claude) for _ in range(2)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(count["n"], 1)

    def test_price_change_is_picked_up_without_reparsing(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 100, i=10)])
        prices = self.write_prices({"claude-sonnet-4-5": {"input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6}})
        with self.spy_parse() as spy:
            first = core._scan_claude()[0]["cost"]
            self.write_prices({"claude-sonnet-4-5": {"input_cost_per_token": 2e-6, "output_cost_per_token": 1e-6}})
            import os
            os.utime(prices, (time.time() + 5, time.time() + 5))
            second = core._scan_claude()[0]["cost"]
        self.assertAlmostEqual(first, 10 * 1e-6 + 100 * 1e-6)
        self.assertAlmostEqual(second, 10 * 2e-6 + 100 * 1e-6)
        self.assertEqual(spy.call_count, 1)

    def test_callers_cannot_corrupt_cached_results(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50), user_line(recent()),
                                     call_line(recent(), "m2", 40, stop="end_turn")])
        recs = core._scan_claude()
        recs[0]["o"] = -1
        self.assertNotEqual(core._scan_claude()[0]["o"], -1)
        samples = core._speed_samples_claude()
        if samples:
            samples[0]["sec"] = 999.0
            self.assertNotEqual(core._speed_samples_claude()[0]["sec"], 999.0)


# ── Cross-file rules: unchanged from the two original loops ─────────────────


class ClaudeCrossFileTests(CoreTestCase):
    def test_larger_output_in_a_later_file_wins(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m", 10, i=1)])
        self.write_log("b/y.jsonl", [call_line(recent(), "m", 99, i=2)])
        recs = core._scan_claude()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["o"], 99)
        self.assertEqual(recs[0]["i"], 2)

    def test_equal_output_keeps_the_earlier_file_in_rglob_order(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m", 50, i=1)])
        self.write_log("b/y.jsonl", [call_line(recent(), "m", 50, i=2)])
        first = Path(self.rglob_order()[0])
        expected_i = 1 if first.name == "x.jsonl" else 2
        recs = core._scan_claude()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]["i"], expected_i)

    def test_timing_copies_that_agree_use_the_one_nearest_the_median(self):
        for name, secs in (("a", 5.0), ("b", 5.2), ("c", 5.1)):
            self.write_log(f"{name}/s.jsonl", [user_line(T0), call_line(T0 + secs, "k", 50, stop="end_turn")])
        samples = core._speed_samples_claude()
        self.assertEqual(len(samples), 1)
        self.assertAlmostEqual(samples[0]["sec"], 5.1, places=3)

    def test_timing_copies_that_disagree_are_dropped(self):
        self.write_log("a/s.jsonl", [user_line(T0), call_line(T0 + 5, "k", 50, stop="end_turn")])
        self.write_log("b/s.jsonl", [user_line(T0), call_line(T0 + 9, "k", 50, stop="end_turn")])
        self.assertEqual(core._speed_samples_claude(), [])


# ── 2. Scan failures are reported, per source ───────────────────────────────


class ScanErrorTests(CoreTestCase):
    def setUp(self):
        super().setUp()
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])

    def test_broken_source_is_reported_and_others_survive(self):
        with mock.patch.object(core, "_scan_hermes", side_effect=RuntimeError("db locked")):
            d = core.usage(30)
        self.assertEqual(d["scan_errors"], [{"source": "hermes", "kind": "usage", "error": "db locked"}])
        claude = next(s for s in d["by_source"] if s["id"] == "claude")
        self.assertEqual(claude["requests"], 1)

    def test_empty_message_falls_back_to_exception_type(self):
        with mock.patch.object(core, "_scan_grok", side_effect=ValueError()):
            d = core.usage(30)
        self.assertEqual(d["scan_errors"], [{"source": "grok", "kind": "usage", "error": "ValueError"}])

    def test_error_text_is_trimmed_to_160_characters(self):
        with mock.patch.object(core, "_scan_hermes", side_effect=RuntimeError("x" * 500)):
            d = core.usage(30)
        self.assertEqual(len(d["scan_errors"][0]["error"]), 160)

    def test_errors_clear_after_a_later_successful_scan(self):
        with mock.patch.object(core, "_scan_hermes", side_effect=RuntimeError("boom")):
            self.assertTrue(core.usage(30)["scan_errors"])
        core._RECS["t"] = 0.0
        self.assertEqual(core.usage(30)["scan_errors"], [])

    def test_errors_are_still_reported_while_the_cache_is_served(self):
        with mock.patch.object(core, "_scan_hermes", side_effect=RuntimeError("boom")) as scan:
            first = core.usage(30)["scan_errors"]
            second = core.usage(30)["scan_errors"]
        self.assertEqual(scan.call_count, 1)
        self.assertEqual(first, second)
        self.assertEqual(len(second), 1)

    def test_speed_scan_failure_is_reported_with_kind_speed(self):
        with mock.patch.object(core, "_speed_samples_grok", side_effect=OSError("denied")):
            d = core.usage(30)
        self.assertEqual(d["scan_errors"], [{"source": "grok", "kind": "speed", "error": "denied"}])

    def test_no_failures_means_empty_list(self):
        self.assertEqual(core.usage(30)["scan_errors"], [])


class ScanCacheTests(CoreTestCase):
    def test_records_are_cached_for_30_seconds(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "m1", 50)])
        with mock.patch.object(core, "_scan_hermes", wraps=core._scan_hermes) as scan:
            core.usage(30)
            core.usage(30)
        self.assertEqual(scan.call_count, 1)

    def test_speed_samples_are_cached_for_30_seconds(self):
        # An empty result is never cached (the `and v` guard), so the fixture needs one timed call.
        self.write_log("a/x.jsonl", [user_line(T0), call_line(T0 + 5, "k", 50, stop="end_turn")])
        with mock.patch.object(core, "_speed_samples_hermes", wraps=core._speed_samples_hermes) as scan:
            core._speed_samples()
            core._speed_samples()
        self.assertEqual(scan.call_count, 1)


# ── 3. active_sources, cache_read, uncapped by_model ────────────────────────


class UsageShapeTests(CoreTestCase):
    def test_active_sources_counts_records_of_any_age_in_fixed_order(self):
        self.write_log("a/x.jsonl", [call_line(T0, "old", 50)])  # January 2027, well outside 30 days
        grok_dir = self.home / ".grok" / "logs"
        grok_dir.mkdir(parents=True)
        (grok_dir / "unified.jsonl").write_text(dump({
            "msg": "shell.turn.inference_done", "ts": stamp(recent()), "sid": "g1",
            "ctx": {"prompt_tokens": 100, "cached_prompt_tokens": 0, "completion_tokens": 5}}) + "\n",
            encoding="utf-8")
        self.make_state_db(usage_rows=[("h1", "gpt-x", "openai", 1, 100, 5, 0, 0, 0, 0.1, 0.0,
                                        recent(), recent())])
        self.assertEqual(core.usage(30)["active_sources"], ["hermes", "claude", "grok"])

    def test_active_sources_empty_without_any_logs(self):
        self.assertEqual(core.usage(30)["active_sources"], [])

    def test_periods_report_cache_read_for_every_window(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "t", 5, cr=500),
                                     call_line(time.time() - 40 * 86400, "old", 5, cr=300)])
        periods = core.usage(30)["periods"]
        self.assertEqual(periods["today"]["cache_read"], 500)
        self.assertEqual(periods["d7"]["cache_read"], 500)
        self.assertEqual(periods["d30"]["cache_read"], 500)
        self.assertEqual(periods["all"]["cache_read"], 800)

    def test_by_model_is_not_capped_at_40_rows(self):
        self.write_log("a/x.jsonl", [call_line(recent(), f"m{n}", 50, model=f"claude-model-{n}")
                                     for n in range(45)])
        self.assertEqual(len(core.usage(30)["by_model"]), 45)

    def test_cache_read_field_on_each_period_is_a_number(self):
        for name, period in core.usage(30)["periods"].items():
            self.assertIsInstance(period["cache_read"], (int, float), name)


class WindowLengthTests(CoreTestCase):
    def test_every_claude_window_carries_its_length(self):
        payload = {key: {"utilization": 40, "resets_at": T0}
                   for key in ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet")}
        windows = {w["label"]: w for w in core._claude_windows(payload)}
        self.assertEqual(windows["5-hour session"]["length_s"], 18000)
        self.assertEqual(windows["Weekly"]["length_s"], 604800)
        self.assertEqual(windows["Opus weekly"]["length_s"], 604800)
        self.assertEqual(windows["Sonnet weekly"]["length_s"], 604800)

    def test_absent_claude_window_is_skipped(self):
        windows = core._claude_windows({"five_hour": {"utilization": 10, "resets_at": T0}})
        self.assertEqual([w["label"] for w in windows], ["5-hour session"])

    def test_one_percent_is_not_read_as_full_when_another_window_shows_percent_units(self):
        windows = core._claude_windows({"five_hour": {"utilization": 1.0, "resets_at": T0},
                                        "seven_day": {"utilization": 70.0, "resets_at": T0}})
        self.assertEqual([w["used_percent"] for w in windows], [1.0, 70.0])

    def test_fraction_utilization_is_still_scaled_to_percent(self):
        windows = core._claude_windows({"seven_day": {"utilization": 0.4, "resets_at": T0}})
        self.assertAlmostEqual(windows[0]["used_percent"], 40.0)


# ── 5. Missing prices ───────────────────────────────────────────────────────


class MissingPriceTests(CoreTestCase):
    def test_cost_is_none_without_a_price_entry(self):
        self.assertIsNone(core._cost("claude-unknown", 1, 1, 0, 0))
        self.write_prices({"other-model": {"input_cost_per_token": 1.0}})
        self.assertIsNone(core._cost("claude-unknown", 1, 1, 0, 0))

    def test_cost_with_a_price_entry_is_a_number(self):
        self.write_prices({"claude-sonnet-4-5": {"input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6}})
        self.assertAlmostEqual(core._cost("claude-sonnet-4-5", 10, 100, 0, 0), 10e-6 + 200e-6)

    def test_unpriced_claude_requests_are_counted_and_add_no_cost(self):
        self.write_prices({"claude-sonnet-4-5": {"input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6}})
        self.write_log("a/x.jsonl", [call_line(recent(), "u1", 50, model="claude-unknown"),
                                     call_line(recent(), "u2", 50, model="claude-unknown"),
                                     call_line(recent(), "p1", 100, i=10)])
        d = core.usage(30)
        rows = {r["model"]: r for r in d["by_model"]}
        self.assertEqual(rows["claude-unknown"]["unpriced_requests"], 2)
        self.assertEqual(rows["claude-unknown"]["cost"], 0)
        self.assertEqual(rows["claude-sonnet-4-5"]["unpriced_requests"], 0)
        self.assertAlmostEqual(rows["claude-sonnet-4-5"]["cost"], 10e-6 + 200e-6)
        self.assertIsInstance(rows["claude-unknown"]["cost"], (int, float))

    def test_unpriced_requests_appear_in_day_detail_too(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "u1", 50, model="claude-unknown")])
        day = core._local_day(recent())
        models = core.usage(30)["day_detail"][day]["models"]
        self.assertEqual(models[0]["unpriced_requests"], 1)
        self.assertEqual(models[0]["cost"], 0)

    def test_hermes_zero_cost_with_tokens_counts_as_unpriced(self):
        self.make_state_db(usage_rows=[("h1", "gpt-x", "openai", 3, 100, 50, 0, 0, 0, 0.0, 0.0,
                                        recent(), recent())])
        rows = {r["model"]: r for r in core.usage(30)["by_model"]}
        self.assertEqual(rows["gpt-x"]["unpriced_requests"], 3)
        self.assertEqual(rows["gpt-x"]["cost"], 0)

    def test_hermes_zero_cost_with_no_tokens_is_not_unpriced(self):
        self.make_state_db(usage_rows=[("h1", "gpt-x", "openai", 0, 0, 0, 0, 0, 0, 0.0, 0.0,
                                        recent(), recent())])
        rows = {r["model"]: r for r in core.usage(30)["by_model"]}
        self.assertEqual(rows["gpt-x"]["unpriced_requests"], 0)

    def test_hermes_cost_split_across_days_still_sums_to_the_session_cost(self):
        first, last = time.time() - 3 * 86400, time.time() - 86400
        self.make_state_db(
            usage_rows=[("h1", "gpt-x", "openai", 8, 800, 80, 0, 0, 0, 10.0, 0.0, last, first)],
            messages=[("h1", first)] * 2 + [("h1", last)] * 6)
        recs = [r for r in core._scan_hermes() if r["src"] == "hermes"]
        self.assertGreater(len(recs), 1)
        self.assertAlmostEqual(sum(r["cost"] for r in recs), 10.0)
        self.assertTrue(all(r["cost"] is not None for r in recs))

    def test_periods_cost_ignores_unpriced_requests(self):
        self.write_log("a/x.jsonl", [call_line(recent(), "u1", 50, model="claude-unknown")])
        self.assertEqual(core.usage(30)["periods"]["today"]["cost"], 0)


if __name__ == "__main__":
    unittest.main()
