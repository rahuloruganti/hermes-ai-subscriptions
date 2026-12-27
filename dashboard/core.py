"""AI Subscriptions core: everything the dashboard routes return.

plugin_api.py reloads this file whenever it changes on disk, so edits here take
effect on the next request with no Hermes restart.

Read-only. Tokens are used for outbound usage calls and never returned.
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

USER = Path.home()

SRC_LABELS = {"hermes": "Hermes", "claude": "Claude Code", "codex": "Codex", "grok": "Grok CLI"}
ALIASES = {"grok": "xai-oauth", "xai": "xai-oauth", "claude": "anthropic"}
NAMES = {
    "nous": "Nous Portal",
    "anthropic": "Claude",
    "xai-oauth": "Grok (xAI)",
    "copilot": "GitHub Copilot",
    "openai-codex": "OpenAI Codex",
    "antigravity": "Antigravity",
    "gemini": "Google Gemini",
    "openrouter": "OpenRouter",
}


# ── Paths and small helpers ─────────────────────────────────────────────────


def home() -> Path:
    candidates: list[Path] = []
    try:
        from hermes_constants import get_hermes_home

        candidates.append(Path(get_hermes_home()))
    except Exception:
        pass
    env = os.environ.get("HERMES_HOME")
    if env:
        candidates.append(Path(env))
    for candidate in candidates:
        try:
            if candidate.is_dir():
                return candidate
        except OSError:
            continue
    local = os.environ.get("LOCALAPPDATA")
    if os.name == "nt" and local:
        return Path(local) / "hermes"
    return USER / ".hermes"


def _json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception:
        return None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _num(value: Any) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


_FRACTION = re.compile(r"(\.\d{6})\d+")


def _ts(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        v = float(value)
        return v / 1000.0 if v > 1e12 else v
    text = _FRACTION.sub(r"\1", str(value).strip())
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _iso_from_ts(value: Any) -> Optional[str]:
    t = _ts(value)
    return datetime.fromtimestamp(t, tz=timezone.utc).isoformat() if t else None


def _claims(token: str) -> dict:
    try:
        part = token.split(".")[1]
        part += "=" * (-len(part) % 4)
        data = json.loads(base64.urlsafe_b64decode(part))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


# ── Pricing (list prices, only to put a dollar value on token counts) ───────

_PRICES: dict = {"mtime": 0.0, "data": {}}


def _pricing() -> dict:
    path = USER / ".tokentracker" / "cache" / "pricing.json"
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return {}
    if mtime != _PRICES["mtime"]:
        data = _json(path)
        _PRICES["data"] = data if isinstance(data, dict) else {}
        _PRICES["mtime"] = mtime
    return _PRICES["data"]


def _cost(model: str, i: float, o: float, cr: float, cw: float) -> Optional[float]:
    prices = _pricing()
    entry = None
    for key in (model, "anthropic/" + model, "xai/" + model, model.split("/")[-1]):
        candidate = prices.get(key)
        if isinstance(candidate, dict):
            entry = candidate
            break
    # None, not 0: a model with no list price is unpriced, and must not read as free.
    if not entry:
        return None
    in_c = _num(entry.get("input_cost_per_token"))
    out_c = _num(entry.get("output_cost_per_token"))
    cr_c = _num(entry.get("cache_read_input_token_cost")) or in_c
    cw_c = _num(entry.get("cache_creation_input_token_cost")) or in_c
    return i * in_c + o * out_c + cr * cr_c + cw * cw_c


# ── Usage scan: Hermes + Claude Code + Codex + Grok CLI ─────────────────────


def _rec(src, ts, model, provider, req, i, o, cr, cw, rs, cost, est):
    return {
        "src": src, "ts": ts, "model": model or "unknown", "provider": provider or src,
        "req": req, "i": i, "o": o, "cr": cr, "cw": cw, "rs": rs, "cost": cost, "est": est,
    }


def _scan_hermes() -> list:
    """Hermes usage, spread over the days each session was actually active.

    state.db keeps one aggregate row per (session, model) with ``first_seen`` and
    ``last_seen``, not a row per call. Counting a whole row on ``last_seen`` made
    a session left open for days look like one day's usage: a single 4-day chat
    reported 40M tokens "today" when almost all of it was earlier. Rows that span
    days are therefore split by the number of messages the session logged on each
    day, which tracks turns (and so cache reads) closely enough to be honest.
    """
    db = home() / "state.db"
    if not db.is_file():
        return []
    out: list = []
    con = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True)
    try:
        weights: dict = {}
        last_message: dict = {}
        for sid, day, count, stamp in con.execute(
            """SELECT session_id, date(timestamp, 'unixepoch', 'localtime'), COUNT(*), MAX(timestamp)
               FROM messages WHERE timestamp IS NOT NULL GROUP BY 1, 2"""
        ):
            weights.setdefault(sid, {})[day] = _num(count)
            last_message[(sid, day)] = _num(stamp)
        now = time.time()

        def emit(sid, model, provider, calls, i, o, cr, cw, rs, cost, first, last):
            start_day, end_day = _local_day(first), _local_day(last)
            per_day = (weights.get(sid) or {}) if start_day != end_day else {}
            days = sorted(d for d in per_day if start_day <= d <= end_day)
            total = sum(per_day[d] for d in days) if days else 0.0
            if not days or total <= 0:
                out.append(_rec("hermes", min(last, now), model, provider, calls, i, o, cr, cw, rs, cost, False))
                return
            for day in days:
                share = per_day[day] / total
                stamp = min(last_message.get((sid, day)) or last, now)
                out.append(_rec("hermes", stamp, model, provider, int(round(calls * share)),
                                i * share, o * share, cr * share, cw * share, rs * share, cost * share, False))

        have = set()
        for r in con.execute(
            """SELECT session_id, model, billing_provider, api_call_count, input_tokens,
                      output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
                      estimated_cost_usd, actual_cost_usd, last_seen, first_seen FROM session_model_usage"""
        ):
            have.add(r[0])
            last = _ts(r[11])
            if last is None:
                continue
            emit(r[0], r[1], r[2], int(_num(r[3])), _num(r[4]), _num(r[5]), _num(r[6]), _num(r[7]),
                 _num(r[8]), _num(r[10]) or _num(r[9]), _ts(r[12]) or last, last)
        for r in con.execute(
            """SELECT id, model, billing_provider, api_call_count, input_tokens, output_tokens,
                      cache_read_tokens, cache_write_tokens, reasoning_tokens,
                      estimated_cost_usd, actual_cost_usd, last_activity_at, started_at FROM sessions"""
        ):
            if r[0] in have:
                continue
            last = _ts(r[11])
            if last is None or not (_num(r[4]) or _num(r[5])):
                continue
            emit(r[0], r[1], r[2], int(_num(r[3])), _num(r[4]), _num(r[5]), _num(r[6]), _num(r[7]),
                 _num(r[8]), _num(r[10]) or _num(r[9]), _ts(r[12]) or last, last)
    finally:
        con.close()
    return out


# ── Claude Code session logs ────────────────────────────────────────────────
# The logs total ~3 GB over ~900 files. Each file is read once into per-message calls and
# timing samples, and the result is kept until the file's mtime or size changes. Only
# per-file facts are cached: the cross-file rules and dollar costs are applied per request,
# so a price-table change shows up without re-reading any log.

_CLAUDE_FILES: dict = {}  # path -> ((st_mtime_ns, st_size), calls, timings)
_CLAUDE_LOCK = threading.Lock()  # one scan at a time, so concurrent requests do not each read every log


def _parse_claude_file(path: Path) -> Optional[tuple]:
    """One pass over a session log. Returns (calls, timings), or None if it cannot be opened.

    Two rules share the pass and do not overlap. The token rule takes any line with a
    "usage" key whatever its type. The timing rule takes "user" lines as call boundaries and
    assistant lines with usage as the blocks of a call.
    """
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        # Usually the log was pruned after it was listed. Either way it cannot be read, so it is skipped.
        return None
    calls: dict = {}
    timings: list = []
    last_user = None
    cur = None

    def flush():
        nonlocal cur
        # An unfinished call (no stop_reason) still carries the message_start placeholder
        # for output_tokens, so its rate would be meaningless. Anthropic documents this.
        if cur and cur["done"] and cur["start"] and cur["start"] <= cur["first"]:
            spent = cur["last"] - cur["start"]
            if 0 < spent <= 600 and cur["out"] >= 20:
                timings.append({"key": cur["key"], "src": "claude", "ts": cur["last"], "model": cur["model"],
                                "out": cur["out"], "sec": spent})
        cur = None

    with handle:
        for line in handle:
            has_usage = '"usage"' in line
            if not has_usage and '"type":"user"' not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if has_usage:
                msg = obj.get("message")
                if isinstance(msg, dict) and isinstance(msg.get("usage"), dict):
                    model = str(msg.get("model") or "")
                    ts = _ts(obj.get("timestamp")) if model and not model.startswith("<") else None
                    if ts is not None:
                        u = msg["usage"]
                        # message.id is unique per response; some Anthropic-compatible providers (and Claude Code's
                        # sub-agent paths) omit requestId, which would defeat a (id, requestId) key.
                        key = msg.get("id") or obj.get("uuid")
                        o = _num(u.get("output_tokens"))
                        prev = calls.get(key)
                        # One API call is logged once per content block; keep the final (largest) one.
                        if prev is None or o > prev["o"]:
                            details = u.get("output_tokens_details")
                            calls[key] = {
                                "key": key, "ts": ts, "model": model, "i": _num(u.get("input_tokens")), "o": o,
                                "cr": _num(u.get("cache_read_input_tokens")),
                                "cw": _num(u.get("cache_creation_input_tokens")),
                                "rs": _num(details.get("thinking_tokens")) if isinstance(details, dict) else 0.0,
                            }
            stamp = _ts(obj.get("timestamp"))
            if not stamp:
                continue
            kind = obj.get("type")
            if kind == "user":
                flush()
                last_user = stamp
                continue
            msg = obj.get("message")
            if kind != "assistant" or not isinstance(msg, dict) or not isinstance(msg.get("usage"), dict):
                continue
            model = str(msg.get("model") or "")
            if not model or model.startswith("<"):
                continue
            key = msg.get("id") or obj.get("uuid")
            tokens = _num(msg["usage"].get("output_tokens"))
            if cur and cur["key"] == key:
                cur["last"] = stamp
                cur["out"] = max(cur["out"], tokens)
                cur["done"] = cur["done"] or bool(msg.get("stop_reason"))
            else:
                flush()
                cur = {"key": key, "model": model, "start": last_user, "first": stamp,
                       "last": stamp, "out": tokens, "done": bool(msg.get("stop_reason"))}
        flush()
    return list(calls.values()), timings


def _claude_files() -> list:
    """(path, (signature, calls, timings)) for every session log, in rglob order."""
    return _parsed_logs([USER / ".claude" / "projects"], _CLAUDE_FILES, _CLAUDE_LOCK, _parse_claude_file)


def _parsed_logs(roots: list, cache: dict, lock: Any, parse: Any) -> list:
    """(path, (signature, *parsed)) for every *.jsonl under roots.

    A log is parsed again only when its mtime or size changed, and cache entries for logs
    that no longer exist are dropped. The lock makes concurrent callers wait for one scan
    instead of each reading the whole tree.
    """
    with lock:
        fresh: dict = {}
        out: list = []
        for path in (p for root in roots if root.is_dir() for p in root.rglob("*.jsonl")):
            try:
                st = path.stat()
            except OSError:
                # Old sessions are pruned while this walk runs, so a log listed a moment ago
                # can be gone. An unreadable log is skipped, as an unopenable one always was.
                continue
            sig = (st.st_mtime_ns, st.st_size)
            entry = cache.get(path)
            if entry is None or entry[0] != sig:
                parsed = parse(path)
                if parsed is None:
                    continue  # not cached: the next scan tries the file again
                entry = (sig, *parsed)
            fresh[path] = entry
            out.append((path, entry))
        cache.clear()
        cache.update(fresh)
    return out


def _scan_claude() -> list:
    best: dict = {}
    for _path, (_sig, calls, _timings) in _claude_files():
        for call in calls:
            prev = best.get(call["key"])
            # Across files the largest output wins. An equal one from an earlier file keeps its place.
            if prev is None or call["o"] > prev["o"]:
                best[call["key"]] = call
    return [_rec("claude", c["ts"], c["model"], "anthropic", 1, c["i"], c["o"], c["cr"], c["cw"], c["rs"],
                 _cost(c["model"], c["i"], c["o"], c["cr"], c["cw"]), True)
            for c in best.values()]


_CODEX_FILES: dict = {}
_CODEX_LOCK = threading.Lock()


def _parse_codex_file(path: Path) -> Optional[tuple]:
    """One pass over a Codex session log. Returns (calls,), or None if it cannot be opened."""
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return None
    calls: list = []
    model = ""
    seen_total = None
    with handle:
        for line in handle:
            if '"token_count"' not in line and '"turn_context"' not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            payload = obj.get("payload")
            if not isinstance(payload, dict):
                continue
            if obj.get("type") == "turn_context":
                model = str(payload.get("model") or model)
                continue
            info, ts = payload.get("info"), _ts(obj.get("timestamp"))
            if payload.get("type") != "token_count" or not isinstance(info, dict) or ts is None:
                continue
            # Codex repeats the event when only the rate limits changed; the running total then stays put.
            # The total itself is not summed: a resumed session starts from its parent's.
            total = (info.get("total_token_usage") or {}).get("total_tokens")
            if total == seen_total:
                continue
            seen_total = total
            last = info.get("last_token_usage") or {}
            cr, cw = _num(last.get("cached_input_tokens")), _num(last.get("cache_write_input_tokens"))
            calls.append({"ts": ts, "model": model, "i": max(_num(last.get("input_tokens")) - cr - cw, 0.0),
                          "o": _num(last.get("output_tokens")), "cr": cr, "cw": cw,
                          "rs": _num(last.get("reasoning_output_tokens"))})
    return (calls,)


def _scan_codex() -> list:
    """Codex CLI, Codex Desktop and tools that drive Codex (such as T3 Code) share these logs."""
    roots = [USER / ".codex" / "sessions", USER / ".codex" / "archived_sessions"]
    return [_rec("codex", c["ts"], c["model"], "openai-codex", 1, c["i"], c["o"], c["cr"], c["cw"], c["rs"],
                 _cost(c["model"], c["i"], c["o"], c["cr"], c["cw"]), True)
            for _path, (_sig, calls) in _parsed_logs(roots, _CODEX_FILES, _CODEX_LOCK, _parse_codex_file)
            for c in calls]


def _scan_grok() -> list:
    log = USER / ".grok" / "logs" / "unified.jsonl"
    if not log.is_file():
        return []
    models: dict = {}
    for summary in (USER / ".grok" / "sessions").glob("*/*/summary.json"):
        data = _json(summary)
        if isinstance(data, dict):
            info = data.get("info") or {}
            if info.get("id") and data.get("current_model_id"):
                models[info["id"]] = data["current_model_id"]
    out: list = []
    with open(log, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if "inference_done" not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if obj.get("msg") != "shell.turn.inference_done":
                continue
            ts = _ts(obj.get("ts"))
            ctx = obj.get("ctx") or {}
            if ts is None:
                continue
            prompt, cached = _num(ctx.get("prompt_tokens")), _num(ctx.get("cached_prompt_tokens"))
            comp, rs = _num(ctx.get("completion_tokens")), _num(ctx.get("reasoning_tokens"))
            model = models.get(obj.get("sid")) or "grok-4.7"
            fresh_in = max(prompt - cached, 0.0)
            out.append(_rec("grok", ts, model, "xai-oauth", 1, fresh_in, comp, cached, 0.0, rs,
                            _cost(model, fresh_in, comp, cached, 0.0), True))
    return out


_RECS: dict = {"t": 0.0, "v": [], "errors": []}


def _scan_error(source: str, kind: str, exc: BaseException) -> dict:
    return {"source": source, "kind": kind, "error": (str(exc) or type(exc).__name__)[:160]}


def _records() -> list:
    if time.time() - _RECS["t"] < 30 and _RECS["v"]:
        return _RECS["v"]
    records: list = []
    errors: list = []
    # Each source is isolated: one that fails is reported in scan_errors and the others still count.
    # The catch is broad because these read files other tools write, which can fail in any way.
    for source, scan in (("hermes", _scan_hermes), ("claude", _scan_claude), ("codex", _scan_codex),
                         ("grok", _scan_grok)):
        try:
            records.extend(scan())
        except Exception as exc:
            errors.append(_scan_error(source, "usage", exc))
    _RECS["t"], _RECS["v"], _RECS["errors"] = time.time(), records, errors
    return records


def _tokens(r: dict) -> float:
    # Reasoning tokens are a subset of output tokens for every source, so they are not added.
    return r["i"] + r["o"] + r["cr"] + r["cw"]


def _local_day(ts: float) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(ts))


# ── Generation speed (output tokens per second of measured model time) ──────
# Only sources that record timing contribute. Grok logs every call, Claude Code
# logs a turn summary, and Hermes is timed by this plugin's own post_api_request
# hook (plugin-data/ai-subscriptions/api_speed.jsonl). A provider with no timing
# is left untimed rather than estimated.


MIN_SPEED_CALLS = 3


def _speed_sum(samples: list) -> dict:
    if not samples:
        return {"tps": None, "calls": 0, "tokens": 0, "seconds": 0.0}
    tok = sum(s["out"] for s in samples)
    sec = sum(s["sec"] for s in samples)
    # One or two calls is noise (a single 38-token call once read 3 t/s), so a rate
    # is only reported from MIN_SPEED_CALLS timed calls; the counts are still returned.
    ok = sec > 0 and len(samples) >= MIN_SPEED_CALLS
    return {"tps": round(tok / sec, 1) if ok else None, "calls": len(samples),
            "tokens": round(tok), "seconds": round(sec, 1)}


def _speed_samples_claude() -> list:
    """Time every Claude Code API call from its own session log.

    A call is logged once per content block (thinking, text, tool_use), each with a
    timestamp, and the request goes out right after the preceding ``user`` record
    (a tool result or the prompt). So a call took ``last block - preceding user
    record`` seconds and produced the largest ``output_tokens`` its blocks report.
    That is the same definition the other sources use (output tokens over the time
    from request to end of stream, first-token wait included).

    Checked against Claude Code's own ``cost-state`` API durations: the rate agrees
    (about 96 vs 102 t/s). Calls under 20 output tokens are skipped, as they are
    mostly time-to-first-token, and so are gaps over 10 minutes.
    """
    # Resumed sessions replay earlier history into a new file, so the same call can sit
    # in up to a dozen files, and the replays are re-stamped (about half of repeated
    # calls disagree on duration). Key on the message id like the token scan,
    # gather every copy, and below decide which calls are trustworthy.
    best: dict = {}
    for _path, (_sig, _calls, timings) in _claude_files():
        for sample in timings:
            best.setdefault(sample["key"], []).append(sample)
    out: list = []
    for copies in best.values():
        if len(copies) == 1:
            out.append(_speed_row(copies[0]))
            continue
        secs = sorted(c["sec"] for c in copies)
        median = secs[len(secs) // 2]
        # Copies that disagree on how long the call took can't all be right and none
        # can be told apart, so the call is left out rather than guessed.
        if (secs[-1] - secs[0]) <= 0.25 * median:
            out.append(_speed_row(min(copies, key=lambda c: abs(c["sec"] - median))))
    return out


def _speed_row(sample: dict) -> dict:
    """A copy of a cached timing sample without its internal grouping key, so callers get a fresh dict."""
    return {k: v for k, v in sample.items() if k != "key"}


def _speed_samples_grok() -> list:
    log = USER / ".grok" / "logs" / "unified.jsonl"
    if not log.is_file():
        return []
    models: dict = {}
    for summary in (USER / ".grok" / "sessions").glob("*/*/summary.json"):
        data = _json(summary)
        if isinstance(data, dict):
            info = data.get("info") or {}
            if info.get("id") and data.get("current_model_id"):
                models[info["id"]] = data["current_model_id"]
    out: list = []
    with open(log, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if "inference_done" not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if obj.get("msg") != "shell.turn.inference_done":
                continue
            ctx = obj.get("ctx") or {}
            ts = _ts(obj.get("ts"))
            spent, tokens = _num(ctx.get("model_elapsed_ms")), _num(ctx.get("completion_tokens"))
            if ts is None or spent <= 0 or tokens <= 0:
                continue
            out.append({"src": "grok", "ts": ts, "model": models.get(obj.get("sid")) or "grok-4.7",
                        "out": tokens, "sec": spent / 1000.0})
    return out


def _speed_samples_hermes() -> list:
    """Hermes' own calls, timed by this plugin's ``post_api_request`` hook.

    The hook is what makes these exist: state.db records tokens but no duration,
    so the file fills up from the first call after Hermes restarts.
    """
    path = home() / "plugin-data" / "ai-subscriptions" / "api_speed.jsonl"
    if not path.is_file():
        return []
    out: list = []
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return []
    with handle:
        for line in handle:
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            ts, spent, tokens = _num(row.get("ts")), _num(row.get("sec")), _num(row.get("out"))
            model = str(row.get("model") or "")
            # Replies under 20 output tokens are mostly time-to-first-token, so they
            # would read as an absurdly slow rate for a fast model.
            if ts <= 0 or spent <= 0 or tokens < 20 or not model:
                continue
            out.append({"src": "hermes", "ts": ts, "model": model, "out": tokens, "sec": spent})
    return out


_SPEED: dict = {"t": 0.0, "v": [], "errors": []}


def _speed_samples() -> list:
    """Timed samples from all sources, cached like _records(). The Claude pass is cached per
    file, but combining the files still walks every call, so the 30 s cache is kept."""
    if time.time() - _SPEED["t"] < 30 and _SPEED["v"]:
        return _SPEED["v"]
    samples: list = []
    errors: list = []
    for source, scan in (("claude", _speed_samples_claude), ("grok", _speed_samples_grok),
                         ("hermes", _speed_samples_hermes)):
        try:
            samples.extend(scan())
        except Exception as exc:
            errors.append(_scan_error(source, "speed", exc))
    _SPEED["t"], _SPEED["v"], _SPEED["errors"] = time.time(), samples, errors
    return samples


def _not_tracked() -> list:
    """Tools on this PC whose tokens cannot be counted."""
    return [{"name": "Gemini / Antigravity", "why": "keeps no readable token counts on disk"}]


def _day_detail(detail: dict, by_model: dict, by_day: dict) -> dict:
    out: dict = {}
    for date, d in detail.items():
        rows = sorted(d["models"].values(), key=lambda m: m["tokens"], reverse=True)
        for row in rows:
            row["speed"] = _speed_sum(by_model.get((date, row["src"], row["model"]), []))
        out[date] = {
            "date": date,
            "models": rows,
            "sources": sorted(d["sources"].values(), key=lambda x: x["tokens"], reverse=True),
            "hours": [round(v) for v in d["hours"]],
            "peak_hour": max(range(24), key=lambda i: d["hours"][i]) if any(d["hours"]) else None,
            "tokens": round(sum(v for v in d["hours"])),
            "speed": _speed_sum(by_day.get(date, [])),
        }
    return out


def _priced(r: dict) -> float:
    """Dollar cost of a record; an unpriced record (cost None) contributes 0."""
    return r["cost"] or 0.0


def _unpriced(r: dict) -> bool:
    """True when the record has no dollar figure. Hermes stores no cost for some calls, which it
    writes as 0 against real tokens, so that also counts as unpriced rather than free."""
    if r["cost"] is None:
        return True
    return r["src"] == "hermes" and r["cost"] == 0 and _tokens(r) > 0


def _period(records: list, since: float) -> dict:
    sel = [r for r in records if r["ts"] >= since]
    return {
        "tokens": sum(_tokens(r) for r in sel),
        "cost": sum(_priced(r) for r in sel),
        "requests": sum(r["req"] for r in sel),
        "cache_read": sum(r["cr"] for r in sel),
    }


def usage(days: int = 30) -> dict:
    days = max(1, min(int(days), 365))
    records = _records()
    now = time.time()
    midnight = time.mktime(time.localtime(now)[:3] + (0, 0, 0, 0, 0, -1))
    cutoff = midnight - (days - 1) * 86400
    window = [r for r in records if r["ts"] >= cutoff]

    samples = [s for s in _speed_samples() if s["ts"] >= cutoff]
    speed_model: dict = {}
    speed_day_model: dict = {}
    speed_day: dict = {}
    for sample in samples:
        speed_model.setdefault((sample["src"], sample["model"]), []).append(sample)
        day = _local_day(sample["ts"])
        speed_day_model.setdefault((day, sample["src"], sample["model"]), []).append(sample)
        speed_day.setdefault(day, []).append(sample)

    by_day: dict = {}
    for k in range(days):
        day = _local_day(midnight - (days - 1 - k) * 86400 + 3600)
        by_day[day] = {"date": day, "s": {s: {"tokens": 0.0, "cost": 0.0, "requests": 0} for s in SRC_LABELS}}
    # Per-day detail for the Usage tab: which models ran, and when in the day.
    detail: dict = {}
    models: dict = {}
    by_source = {
        s: {"id": s, "label": lbl, "requests": 0, "input": 0.0, "output": 0.0, "cache_read": 0.0,
            "cache_write": 0.0, "reasoning": 0.0, "tokens": 0.0, "cost": 0.0, "estimated": s != "hermes"}
        for s, lbl in SRC_LABELS.items()
    }
    for r in window:
        cell = by_day.get(_local_day(r["ts"]))
        total = _tokens(r)
        cost = _priced(r)
        unpriced = r["req"] if _unpriced(r) else 0
        if cell is not None:
            c = cell["s"][r["src"]]
            c["tokens"] += total
            c["cost"] += cost
            c["requests"] += r["req"]
            day = detail.setdefault(cell["date"], {"models": {}, "hours": [0.0] * 24, "sources": {}})
            day["hours"][time.localtime(r["ts"]).tm_hour] += total
            dm = day["models"].setdefault((r["src"], r["model"]), {
                "model": r["model"], "src": r["src"], "tokens": 0.0, "requests": 0, "cost": 0.0,
                "unpriced_requests": 0})
            dm["tokens"] += total
            dm["requests"] += r["req"]
            dm["cost"] += cost
            dm["unpriced_requests"] += unpriced
            ds = day["sources"].setdefault(r["src"], {
                "id": r["src"], "label": SRC_LABELS[r["src"]], "tokens": 0.0, "requests": 0, "cost": 0.0,
                "input": 0.0, "output": 0.0, "cache_read": 0.0, "cache_write": 0.0})
            ds["tokens"] += total
            ds["requests"] += r["req"]
            ds["cost"] += cost
            ds["input"] += r["i"]
            ds["output"] += r["o"]
            ds["cache_read"] += r["cr"]
            ds["cache_write"] += r["cw"]
        m = models.setdefault((r["src"], r["model"]), {
            "model": r["model"], "src": r["src"], "provider": r["provider"],
            "requests": 0, "tokens": 0.0, "cost": 0.0, "unpriced_requests": 0})
        m["requests"] += r["req"]
        m["tokens"] += total
        m["cost"] += cost
        m["unpriced_requests"] += unpriced
        b = by_source[r["src"]]
        b["requests"] += r["req"]
        b["input"] += r["i"]
        b["output"] += r["o"]
        b["cache_read"] += r["cr"]
        b["cache_write"] += r["cw"]
        b["reasoning"] += r["rs"]
        b["tokens"] += total
        b["cost"] += cost

    coverage: dict = {}
    for s in SRC_LABELS:
        mine = [r["ts"] for r in records if r["src"] == s]
        coverage[s] = {
            "records": len(mine),
            "first": datetime.fromtimestamp(min(mine), tz=timezone.utc).isoformat() if mine else None,
            "last": datetime.fromtimestamp(max(mine), tz=timezone.utc).isoformat() if mine else None,
        }
    seen_sources = {r["src"] for r in records}
    return {
        "days": days,
        "generated_at": _now_iso(),
        "periods": {
            "today": _period(records, midnight),
            "d7": _period(records, midnight - 6 * 86400),
            "d30": _period(records, midnight - 29 * 86400),
            "all": _period(records, 0),
        },
        "by_day": list(by_day.values()),
        "day_detail": _day_detail(detail, speed_day_model, speed_day),
        "by_model": [
            dict(row, speed=_speed_sum(speed_model.get((row["src"], row["model"]), [])))
            for row in sorted(models.values(), key=lambda x: x["tokens"], reverse=True)
        ],
        # Any age, not just the window: a source that once had logs stays listed.
        "active_sources": [s for s in SRC_LABELS if s in seen_sources],
        # Failed scans, per source and kind. Errors ride with the 30 s caches, so they are reported until a scan succeeds.
        "scan_errors": list(_RECS["errors"]) + list(_SPEED["errors"]),
        "speed": _speed_sum(samples),
        "by_source": list(by_source.values()),
        "coverage": coverage,
        "not_tracked": _not_tracked(),
        # False when the TokenTracker price table is missing: Claude and Grok dollar
        # estimates are then 0 and the UI must say so instead of showing "$0".
        "priced": bool(_pricing()),
    }


# ── Subscription inventory (who is signed in) ───────────────────────────────


def _canon(key: str) -> str:
    k = str(key or "").strip().lower()
    return ALIASES.get(k, k)


def subscriptions() -> dict:
    h = home()
    auth = _json(h / "auth.json") or {}
    if not isinstance(auth, dict):
        auth = {}
    providers: dict = {}

    def slot(key: str) -> dict:
        return providers.setdefault(_canon(key), {
            "name": NAMES.get(_canon(key), _canon(key).replace("-", " ").title()),
            "account": None, "auth": None, "pool": [], "quota": None, "sources": []})

    for prov, data in (auth.get("providers") or {}).items():
        if isinstance(data, dict):
            s = slot(prov)
            s["auth"] = {"mode": data.get("auth_mode"),
                         "expires_at": data.get("expires_at") or data.get("agent_key_expires_at"),
                         "last_refresh": data.get("last_refresh") or data.get("obtained_at")}
            if "hermes login" not in s["sources"]:
                s["sources"].append("hermes login")
    for prov, entries in (auth.get("credential_pool") or {}).items():
        if not isinstance(entries, list) or not entries:
            continue
        s = slot(prov)
        for e in entries:
            if not isinstance(e, dict):
                continue
            s["pool"].append({"label": e.get("label") or e.get("source"), "status": e.get("last_status"),
                              "failure": e.get("failure_reason"), "requests": e.get("request_count")})
            if "@" in str(e.get("label") or "") and not s["account"]:
                s["account"] = e.get("label")
        if "hermes login" not in s["sources"]:
            s["sources"].append("hermes login")

    claude_cfg = _json(USER / ".claude.json") or {}
    oauth = claude_cfg.get("oauthAccount") if isinstance(claude_cfg, dict) else None
    if (USER / ".claude" / ".credentials.json").is_file() or oauth:
        s = slot("anthropic")
        s["sources"].append("Claude Code login")
        if isinstance(oauth, dict):
            s["account"] = oauth.get("emailAddress") or s["account"]
    grok_auth = _json(USER / ".grok" / "auth.json")
    if isinstance(grok_auth, dict) and grok_auth:
        s = slot("xai-oauth")
        s["sources"].append("Grok CLI login")
        first = next(iter(grok_auth.values()), None)
        if isinstance(first, dict):
            s["account"] = first.get("email") or s["account"]

    if (USER / ".codex" / "auth.json").is_file():
        slot("openai-codex")["sources"].append("Codex login")
    if _agy():
        slot("antigravity")["sources"].append("Antigravity CLI")

    quota = _json(h / "quota_cache.json") or {}
    cached_at = quota.get("fetched_at") if isinstance(quota, dict) else None
    for prov, data in ((quota.get("providers") or {}) if isinstance(quota, dict) else {}).items():
        key = _canon(prov)
        # A cached plan for a provider that is no longer signed in must not show as a subscription.
        if key not in providers or not isinstance(data, dict):
            continue
        cached_ts = _ts(cached_at)
        fresh_enough = cached_ts is not None and time.time() - cached_ts < 6 * 3600
        if fresh_enough and (data.get("windows") or data.get("plan") or data.get("details")):
            providers[key]["quota"] = {"plan": data.get("plan"), "windows": data.get("windows") or [],
                                       "details": data.get("details") or []}
    return {"generated_at": _now_iso(), "quota_cached_at": cached_at, "providers": providers,
            "last_good": _load_state().get("snaps") or {}}


# ── Live provider polls ─────────────────────────────────────────────────────


def _get_json(url: str, headers: dict, timeout: float = 20.0) -> Any:
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _snap(provider: str, plan: Optional[str], windows: list, details: list) -> dict:
    return {"provider": provider, "source": "live", "fetched_at": _now_iso(), "plan": plan,
            "windows": windows, "details": details}


def _money(value: Any) -> str:
    try:
        return f"{float(value):.2f}".rstrip("0").rstrip(".")
    except (TypeError, ValueError):
        return str(value)


# ── Persistent state: last good readings and the Anthropic cooldown ─────────
# Kept on disk so a restart or a core.py reload neither forgets a rate-limit
# lockout nor falls back to the days-old quota_cache.json.


def _state_file() -> Path:
    d = home() / "plugin-data" / "ai-subscriptions"
    d.mkdir(parents=True, exist_ok=True)
    return d / "state.json"


def _load_state() -> dict:
    data = _json(_state_file())
    return data if isinstance(data, dict) else {}


def _save_state(state: dict) -> None:
    try:
        path = _state_file()
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def _remember(provider: str, snap: dict) -> None:
    state = _load_state()
    state.setdefault("snaps", {})[provider] = snap
    _save_state(state)


def _last_good(provider: str, note: str) -> Optional[dict]:
    snap = (_load_state().get("snaps") or {}).get(provider)
    if not isinstance(snap, dict):
        return None
    out = dict(snap)
    out["details"] = [d for d in (out.get("details") or []) if not str(d).startswith("last check failed")]
    out["details"].append(note)
    out["stale"] = True
    return out


def _claude_token() -> str:
    """Claude Code's own OAuth token, read-only.

    Hermes' resolve_anthropic_token() reads secrets through a profile scope that
    does not exist inside plugin routes on the multiplexed gateway (it raises
    UnscopedSecretError), and it may also refresh the token. This reads the file
    Claude Code already maintains and never writes to it.
    """
    creds = _json(USER / ".claude" / ".credentials.json")
    oauth = creds.get("claudeAiOauth") if isinstance(creds, dict) else None
    token = str((oauth or {}).get("accessToken") or "").strip()
    if not token:
        raise RuntimeError("no Claude Code login found; run `claude` once to sign in")
    expires = _num((oauth or {}).get("expiresAt"))
    if expires and expires / 1000.0 < time.time():
        raise RuntimeError("Claude Code login has expired; open Claude Code once and it refreshes itself")
    return token


# Anthropic's usage endpoint answers 429 (Retry-After 300) after about five calls
# in under a minute, so Claude is called at most once a minute and a lockout is
# honoured across restarts.
CLAUDE_MIN_GAP = 60.0


# (payload key, label, window length in seconds)
_CLAUDE_WINDOWS = (("five_hour", "5-hour session", 18000), ("seven_day", "Weekly", 604800),
                   ("seven_day_opus", "Opus weekly", 604800), ("seven_day_sonnet", "Sonnet weekly", 604800))


def _claude_windows(payload: dict) -> list:
    """Windows from Anthropic's /api/oauth/usage payload. Kept local on purpose:
    the Hermes helper this mirrored is a private symbol that may move."""
    out: list = []
    # Anthropic does not document whether utilization is 0-1 or 0-100. One value well above 1
    # settles it for the whole reply, so a real 1% is not shown as 100%.
    percent = any(_num(payload[key].get("utilization")) > 2 for key, _, _ in _CLAUDE_WINDOWS
                  if isinstance(payload.get(key), dict))
    for key, label, length_s in _CLAUDE_WINDOWS:
        window = payload.get(key) if isinstance(payload.get(key), dict) else {}
        used = window.get("utilization")
        if used is None:
            continue
        used = _num(used)
        if used <= 1 and not percent:
            used *= 100
        out.append({"label": label, "used_percent": used, "reset_at": _iso_from_ts(window.get("resets_at")),
                    "detail": None, "length_s": length_s})
    return out


def _fetch_anthropic(auth: dict) -> dict:
    state = _load_state()
    gate = state.get("claude_gate") or {}
    now = time.time()
    last = (state.get("snaps") or {}).get("anthropic")
    if now < _num(gate.get("until")):
        note = f"last check failed: Anthropic rate limit, retrying in {int(_num(gate.get('until')) - now) + 1}s"
        cached = _last_good("anthropic", note)
        if cached:
            return cached
        raise RuntimeError(note.replace("last check failed: ", ""))
    if last and now - _num(gate.get("last_call")) < CLAUDE_MIN_GAP:
        return dict(last)

    token = _claude_token()
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json",
               "Content-Type": "application/json", "anthropic-beta": "oauth-2025-04-20",
               "User-Agent": "claude-code/2.1.0"}
    state["claude_gate"] = {"until": _num(gate.get("until")), "last_call": now}
    _save_state(state)
    try:
        payload = _get_json("https://api.anthropic.com/api/oauth/usage", headers, timeout=15.0)
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            try:
                retry = int(exc.headers.get("Retry-After") or 300)
            except ValueError:
                retry = 300
            state = _load_state()
            state["claude_gate"] = {"until": time.time() + retry, "last_call": now}
            _save_state(state)
            note = f"last check failed: Anthropic rate limit, retrying in {retry}s"
            cached = _last_good("anthropic", note)
            if cached:
                return cached
            raise RuntimeError(f"Anthropic rate limit, retrying in {retry}s")
        raise
    windows = _claude_windows(payload if isinstance(payload, dict) else {})
    if not windows:
        raise RuntimeError("Claude usage API returned no windows")
    details: list = []
    extra = payload.get("extra_usage") or {}
    if extra.get("is_enabled") and extra.get("monthly_limit"):
        details.append(f"extra usage {_money(extra.get('used_credits'))} of {_money(extra.get('monthly_limit'))} {extra.get('currency') or 'USD'}")
    cfg = _json(USER / ".claude.json") or {}
    acct = cfg.get("oauthAccount") if isinstance(cfg, dict) else None
    plan = None
    if isinstance(acct, dict):
        kind = str(acct.get("organizationType") or "")
        plan = {"claude_pro": "Pro", "claude_max": "Max", "claude_team": "Team"}.get(kind) or (
            kind.replace("claude_", "").title() or None)
    snap = _snap("anthropic", plan, windows, details)
    _remember("anthropic", snap)
    return snap


def _fetch_xai(auth: dict) -> dict:
    tokens = ((auth.get("providers") or {}).get("xai-oauth") or {}).get("tokens") or {}
    token = str(tokens.get("access_token") or "").strip()
    if not token:
        for e in (auth.get("credential_pool") or {}).get("xai-oauth") or []:
            token = str((e or {}).get("access_token") or "").strip()
            if token:
                break
    if not token:
        raise RuntimeError("no xAI token")
    claims = _claims(token)
    user_id = str(claims.get("principal_id") or claims.get("sub") or "")
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json",
               "User-Agent": "hermes-ai-subscriptions", "X-XAI-Token-Auth": "xai-grok-cli",
               "x-userid": user_id, "x-grok-client-mode": "cli"}
    try:
        payload = _get_json("https://cli-chat-proxy.grok.com/v1/billing?format=credits", headers)
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            raise RuntimeError("xAI token expired; Hermes refreshes it the next time it uses Grok")
        raise
    cfg = payload.get("config") if isinstance(payload.get("config"), dict) else payload

    def cents(v: Any) -> Optional[float]:
        v = v.get("val") if isinstance(v, dict) else v
        try:
            return float(v)
        except (TypeError, ValueError):
            return None

    period = cfg.get("currentPeriod") if isinstance(cfg.get("currentPeriod"), dict) else {}
    reset = period.get("end") or cfg.get("billingPeriodEnd")
    kind = str(period.get("type") or "").upper()
    label = "Monthly" if "MONTH" in kind else "Daily" if "DAY" in kind else "Weekly"
    windows: list = []
    pct = cfg.get("creditUsagePercent")
    if isinstance(pct, (int, float)) and not isinstance(pct, bool):
        windows.append({"label": f"{label} credits", "used_percent": float(pct), "reset_at": _iso_from_ts(reset)})
    products = cfg.get("productUsage") if isinstance(cfg.get("productUsage"), list) else []
    pretty = {"GrokBuild": "Grok Build", "GrokChat": "Grok Chat"}
    for item in products:
        if not isinstance(item, dict) or not isinstance(item.get("usagePercent"), (int, float)):
            continue
        if len(products) == 1 and windows and item["usagePercent"] == pct:
            continue  # same number as the overall row
        name = str(item.get("product") or "Usage")
        windows.append({"label": pretty.get(name, name), "used_percent": float(item["usagePercent"]),
                        "reset_at": _iso_from_ts(reset)})
    details: list = []
    prepaid = cents(cfg.get("prepaidBalance"))
    if prepaid and prepaid > 0:
        details.append(f"prepaid balance ${prepaid / 100:.2f}")
    cap, used = cents(cfg.get("onDemandCap")), cents(cfg.get("onDemandUsed"))
    if cap and cap > 0:
        windows.append({"label": "On demand", "used_percent": (used or 0) / cap * 100.0,
                        "reset_at": _iso_from_ts(reset), "detail": f"${(used or 0) / 100:.2f} of ${cap / 100:.2f}"})
    if not windows:
        details.append("xAI returned no usage figure for this period")
    return _snap("xai-oauth", None, windows, details)


_WINDOW_LABELS = {18000: "5-hour session", 604800: "Weekly"}


def _codex_token(auth: dict) -> str:
    """Hermes's Codex login, or Codex's own when that one has expired. Read-only, never refreshed."""
    hermes = (auth.get("providers") or {}).get("openai-codex") or {}
    for login in (hermes, _json(USER / ".codex" / "auth.json") or {}):
        token = str((login.get("tokens") or {}).get("access_token") or "").strip()
        if token and _num(_claims(token).get("exp")) > time.time():
            return token
    raise RuntimeError("Codex login missing or expired; open Codex once and it refreshes itself")


def _fetch_codex(auth: dict) -> dict:
    token = _codex_token(auth)
    account = (_claims(token).get("https://api.openai.com/auth") or {}).get("chatgpt_account_id") or ""
    data = _get_json("https://chatgpt.com/backend-api/wham/usage", {
        "Authorization": f"Bearer {token}", "ChatGPT-Account-Id": account, "Accept": "application/json",
        "User-Agent": "codex_cli_rs/0.0.0"}, timeout=15.0)
    limits = data.get("rate_limit") or {}
    windows: list = []
    for key in ("primary_window", "secondary_window"):
        w = limits.get(key)
        if not isinstance(w, dict) or w.get("used_percent") is None:
            continue
        length = int(_num(w.get("limit_window_seconds")))
        # Labelled by length: when only the weekly limit applies, it arrives as the primary window.
        windows.append({"label": _WINDOW_LABELS.get(length, "Window"), "used_percent": _num(w["used_percent"]),
                        "reset_at": _iso_from_ts(w.get("reset_at")), "detail": None, "length_s": length or None})
    reached = (data.get("rate_limit_reached_type") or {}).get("type")
    details = ["workspace is out of credits"] if reached == "workspace_owner_credits_depleted" else []
    return _snap("openai-codex", str(data.get("plan_type") or "").replace("_", " ").title() or None, windows, details)


# Each check starts the full Antigravity CLI for a few seconds, so it runs less often than the other polls.
ANTIGRAVITY_MIN_GAP = 300.0
_AGY_GROUPS = {"Gemini Models": "Gemini", "Claude and GPT models": "Claude/GPT"}
_AGY_WINDOWS = {"5h": ("5-hour", 18000), "weekly": ("weekly", 604800)}


def _agy() -> Optional[str]:
    # The app's PATH can predate the install, so the default location is checked too.
    default = Path(os.environ.get("LOCALAPPDATA") or USER) / "agy" / "bin" / "agy.exe"
    return shutil.which("agy") or (str(default) if default.is_file() else None)


def _antigravity_windows(payload: dict) -> list:
    out: list = []
    for group in ((payload.get("command") or {}).get("data") or {}).get("groups") or []:
        for b in group.get("buckets") or []:
            left, reset = b.get("remaining_fraction"), b.get("reset_time")
            if left is None and not reset:
                continue
            name, length = _AGY_WINDOWS.get(b.get("window"), (str(b.get("window") or ""), None))
            # Antigravity leaves out fields that are zero, so a spent limit has a reset time and no fraction.
            out.append({"label": f"{_AGY_GROUPS.get(group.get('name'), group.get('name'))} {name}".strip(),
                        "used_percent": (1 - _num(left)) * 100, "reset_at": _iso_from_ts(reset),
                        "detail": None, "length_s": length})
    return out


def _fetch_antigravity(force: bool) -> dict:
    last = (_load_state().get("snaps") or {}).get("antigravity")
    if last and not force and time.time() - (_ts(last.get("fetched_at")) or 0) < ANTIGRAVITY_MIN_GAP:
        return dict(last)
    run = subprocess.run([_agy(), "usage", "--json"], stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8",
                         errors="replace", timeout=25, creationflags=0x08000000 if os.name == "nt" else 0)
    if run.returncode:
        raise RuntimeError("agy usage failed: " + (run.stderr.strip() or f"exit code {run.returncode}"))
    windows = _antigravity_windows(json.loads(run.stdout))
    if not windows:
        raise RuntimeError("agy usage returned no limits")
    return _snap("antigravity", None, windows, [])


def _fetch_copilot(auth: dict) -> dict:
    gh = shutil.which("gh")
    if not gh:
        raise RuntimeError("GitHub CLI (gh) not found")
    flags = 0x08000000 if os.name == "nt" else 0
    token = subprocess.run([gh, "auth", "token"], capture_output=True, text=True, timeout=10,
                           creationflags=flags).stdout.strip()
    if not token:
        raise RuntimeError("gh is not signed in")
    data = _get_json("https://api.github.com/copilot_internal/user", {
        "Authorization": f"token {token}", "Accept": "application/json",
        "Editor-Version": "vscode/1.99.0", "User-Agent": "GitHubCopilotChat/0.26.0"})
    windows: list = []
    unlimited: list = []
    reset = data.get("quota_reset_date_utc") or data.get("quota_reset_date")
    for name, q in (data.get("quota_snapshots") or {}).items():
        if not isinstance(q, dict):
            continue
        if q.get("unlimited"):
            unlimited.append(name.replace("_", " "))
            continue
        ent, rem = _num(q.get("entitlement")), _num(q.get("remaining"))
        used = 100.0 - _num(q.get("percent_remaining")) if q.get("percent_remaining") is not None else (
            (ent - rem) / ent * 100.0 if ent else None)
        windows.append({"label": name.replace("_", " ").capitalize(), "used_percent": used,
                        "reset_at": _iso_from_ts(reset),
                        "detail": f"{int(rem)} of {int(ent)} left" if ent else None})
    details = []
    sku = str(data.get("access_type_sku") or "")
    if "educational" in sku:
        details.append("free educational plan")
    if unlimited:
        details.append("unlimited: " + ", ".join(unlimited))
    plan = str(data.get("copilot_plan") or "").title() or None
    return _snap("copilot", plan, windows, details)


_NOUS_GAUGE_TITLES = {"day": "Today", "week": "This week", "month": "This month",
                      "top_tier": "Large models"}


def _nous_gauges(window: Any) -> list:
    """Validated usage-window gauges from the portal account payload.

    Same acceptance rule Hermes applies (agent/credits_tracker.py): ids are unique strings,
    used_bp is a number (basis points; a bool is not one), and there must be at least one
    all-scope gauge. Anything else means "not a window plan" and the caller falls back.
    """
    out, seen = [], set()
    for g in (window or {}).get("gauges") or []:
        if not isinstance(g, dict) or not isinstance(g.get("id"), str) or g["id"] in seen:
            continue
        bp = g.get("used_bp")
        if isinstance(bp, bool) or not isinstance(bp, (int, float)):
            continue
        seen.add(g["id"])
        ms = g.get("resets_at_ms")
        # A reset more than a year out (or not a positive number) is bad data, not a date.
        ok_ms = (not isinstance(ms, bool) and isinstance(ms, (int, float)) and 0 < ms <= (time.time() + 366 * 86400) * 1000)
        out.append({"id": g["id"], "scope": g.get("scope") or "all",
                    "label": _NOUS_GAUGE_TITLES.get(g["id"]) or str(g.get("label") or g["id"]),
                    "used": min(100.0, max(0.0, bp / 100.0)),
                    "reset_at": datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat() if ok_ms else None})
    return out if any(g["scope"] == "all" for g in out) else []


def _nous_window_plan(acct: dict, gauges: list) -> dict:
    window = acct.get("usage_window") or {}
    sub = acct.get("subscription") or {}
    paid = acct.get("paid_service_access") or {}
    topup = acct.get("purchased_credits_remaining", paid.get("purchased_credits_remaining"))
    try:
        topup = float(topup)
    except (TypeError, ValueError):
        topup = None
    keep_going = window.get("keep_going_on_credits")
    windows = [{"label": g["label"], "used_percent": g["used"], "reset_at": g["reset_at"]} for g in gauges]
    details = []
    if sub.get("monthly_charge") is not None:
        details.append(f"${_money(sub['monthly_charge'])}/month")
    if sub.get("current_period_end"):
        details.append(f"renews {str(sub['current_period_end'])[:10]}")
    if topup is not None and topup > 0:
        details.append(f"top-up credits ${_money(topup)}")
    if window.get("paused_reason"):
        details.append(f"included usage paused ({window['paused_reason']})")
    # What a full allowance means depends on "Keep going on credits"; say it only when one is full.
    for g in gauges:
        if g["used"] < 100.0:
            continue
        large = g["scope"] != "all"
        if keep_going and topup:
            details.append(f"{g['label']} used up: " + ("large models now bill" if large else "now spending") + " top-up credits")
        elif keep_going is False:
            details.append(f"{g['label']} used up: " + ("large models wait" if large else "waits") + " for the reset")
        else:
            details.append(f"{g['label']} used up")
    return _snap("nous", sub.get("plan"), windows, details)


def _nous_credit_plan(base: str, headers: dict) -> dict:
    data = _get_json(f"{base}/api/billing/subscription", headers)
    cur = data.get("current") or {}
    price = cur.get("dollarsPerMonthDisplay")
    if price is None:
        for tier in data.get("tiers") or []:
            if isinstance(tier, dict) and tier.get("tierId") == cur.get("tierId"):
                price = tier.get("dollarsPerMonthDisplay")
    cycle = cur.get("cycleEndsAt")
    monthly, left = cur.get("monthlyCredits"), cur.get("creditsRemaining")
    windows, details = [], []
    if price is not None:
        details.append(f"${price}/month")
    try:
        if monthly and float(monthly) > 0 and left is not None:
            windows.append({"label": "Credits", "used_percent": max(0.0, (1 - float(left) / float(monthly)) * 100.0),
                            "reset_at": cycle, "detail": f"{_money(left)} of {_money(monthly)} left"})
    except (TypeError, ValueError):
        pass
    if cycle:
        details.append(f"renews {str(cycle)[:10]}")
    if cur.get("pendingDowngradeTierName"):
        details.append(f"downgrades to {cur['pendingDowngradeTierName']} on {str(cur.get('pendingDowngradeAt') or '')[:10]}")
    elif cur.get("cancelAtPeriodEnd"):
        details.append("cancels at period end")
    return _snap("nous", cur.get("tierName"), windows, details)


def _fetch_nous(auth: dict) -> dict:
    prov = (auth.get("providers") or {}).get("nous") or {}
    token = str(prov.get("access_token") or "").strip()
    if not token:
        raise RuntimeError("not signed in to Nous")
    base = str(prov.get("portal_base_url") or "").rstrip("/") or "https://portal.nousresearch.com"
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    # Window plans (Hermes Plus etc.) carry monthlyCredits 0 on the subscription route, so the
    # account route is asked first, like Hermes does. Credit plans have no usage_window.
    try:
        acct = _get_json(f"{base}/api/oauth/account", headers)
    except urllib.error.HTTPError as exc:
        # Only a portal that lacks the route falls back; auth and server errors surface.
        if exc.code != 404:
            raise
        acct = {}
    gauges = _nous_gauges((acct or {}).get("usage_window"))
    if gauges:
        return _nous_window_plan(acct, gauges)
    return _nous_credit_plan(base, headers)


_REFRESH: dict = {"t": 0.0, "v": None}


def refresh(force: bool = False) -> dict:
    """Poll every signed-in provider that has a usage API. Cached 30s unless forced."""
    if not force and _REFRESH["v"] and time.time() - _REFRESH["t"] < 30:
        return _REFRESH["v"]
    auth = _json(home() / "auth.json") or {}
    inventory = subscriptions()["providers"]
    jobs = {"anthropic": _fetch_anthropic, "xai-oauth": _fetch_xai,
            "copilot": _fetch_copilot, "nous": _fetch_nous, "openai-codex": _fetch_codex,
            "antigravity": lambda _auth: _fetch_antigravity(force)}
    snapshots: list = []
    errors: list = []
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        futures = {p: pool.submit(fn, auth) for p, fn in jobs.items() if p in inventory}
        for provider, future in futures.items():
            try:
                snap = future.result(timeout=30)
                snapshots.append(snap)
                if provider != "anthropic" and not snap.get("stale"):
                    _remember(provider, snap)
            except Exception as exc:
                import traceback
                msg = (str(exc) or type(exc).__name__)[:160]
                st = _load_state()
                st.setdefault("errors", {})[provider] = {
                    "at": _now_iso(), "type": type(exc).__name__, "message": msg,
                    "trace": traceback.format_exc()[-1200:]}
                _save_state(st)
                cached = _last_good(provider, "last check failed: " + msg)
                if cached:
                    snapshots.append(cached)
                else:
                    errors.append({"provider": provider, "error": msg})
    result = {"generated_at": _now_iso(), "snapshots": snapshots, "errors": errors}
    _REFRESH["t"], _REFRESH["v"] = time.time(), result
    return result
