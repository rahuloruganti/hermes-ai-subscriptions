# Hermes AI Subscriptions

See every AI subscription you pay for and how much of it you have used, inside Hermes Desktop: a page for quota and token usage, plus a status-bar chip where you choose which subscriptions to keep.

![The Plans tab with Claude and Nous Portal quota, and the status-bar picker open](assets/plans-and-picker.png)

There are two editions in this repo.

| | Catalog edition (`catalog/`) | Full edition (repo root) |
| --- | --- | --- |
| Quota source | Hermes's own RPCs | Direct provider calls |
| Providers with quota | whatever Hermes reports (Claude, Nous Plan credits) | Claude, Codex, Antigravity, Grok, Nous, Copilot |
| Reads credentials | no | yes (see below) |
| Token usage | Hermes, Claude Code, Grok CLI | also Codex |
| Status-bar picker, tabs | yes | yes |

## What it does

- Full edition: **Overview** leads with the tightest quota, and a mark on Claude's bars shows how much of the window has passed. Providers can be hidden. The status-bar popover shows quota first and keeps its settings folded away. The screenshots here still show the catalog edition's three-tab layout (**Overview**, **Usage**, **Plans**).
- **Usage** covers 7, 30 or 90 days across Hermes, Claude Code and the Grok CLI, per day, per model and per source, with a list-price estimate and measured tokens/second (per model, per day and overall).
- **Click any day in the chart** for that day's breakdown: tokens, calls, cost, per-source split with the input/output/cache mix, the models that ran, and an hour-by-hour strip with the busiest hour.

<details>
<summary>More screenshots: usage and one day's breakdown</summary>

![The Usage tab with the daily token chart and per-model table](assets/usage.png)

![One day's breakdown with sources, models and the hour-by-hour strip](assets/day-breakdown.png)

</details>

_Captured dashboard views. Usage cost figures are list-price estimates, not invoices._

## Install

The catalog edition is the one in the Hermes plugin catalog. It was accepted into the catalog in [NousResearch/hermes-agent#141121](https://github.com/NousResearch/hermes-agent/pull/141121), reads no credentials and makes no network calls.

```
hermes plugins install ai-subscriptions
```

Then enable it and reload desktop plugins.

The full edition reads local logins, so read [What the full edition reads](#what-the-full-edition-reads) first.

```
hermes plugins install rahuloruganti/hermes-ai-subscriptions
```

Then enable it, restart Hermes once, and reload desktop plugins. After that, edits to `dashboard/core.py` reload on their own.

The catalog edition lives in `catalog/` and the full edition is the repo root. Only the catalog edition is listed in the Hermes plugin catalog. The full edition is installed from this repo and has not been submitted to the catalog.

## What the full edition reads

Everything is read-only. Tokens are used for outbound usage calls only and are never returned by the API or written anywhere.

- `<HERMES_HOME>/auth.json`: which providers you are signed in to, and the OAuth token used for the xAI and Nous usage calls.
- `~/.claude/.credentials.json`: Claude Code's token for Anthropic's usage endpoint. Never written or refreshed.
- `~/.claude.json`, `~/.grok/auth.json`: your account email and plan label.
- `~/.codex/auth.json`: Codex's token, used for its usage endpoint when the Hermes login has expired. Never written or refreshed.
- `agy usage --json`: Antigravity's own quota command, run at most every five minutes unless you press Refresh. No credentials are read.
- `gh auth token`: the GitHub CLI token for Copilot's premium request count.
- Token counts only, from `state.db`, `~/.claude/projects`, `~/.codex/sessions`, `~/.codex/archived_sessions`, `~/.grok/logs`, and `~/.tokentracker/cache/pricing.json`.
- One observer hook, `post_api_request`: after each Hermes model call it appends one line to `$HERMES_HOME/plugin-data/ai-subscriptions/api_speed.jsonl` holding the end time, model, output tokens, duration and time to first chunk. Numbers only. This is what lets the dashboard show a measured tokens/second rate for Hermes' own models; it starts from the first call after a restart and is not backfilled. The file rotates at 5 MB.
- Calls: `api.anthropic.com/api/oauth/usage` (paced to one a minute, rate limits honoured across restarts), `chatgpt.com/backend-api/wham/usage`, `cli-chat-proxy.grok.com/v1/billing`, the Nous portal billing endpoint, `api.github.com/copilot_internal/user`.

The last good reading of each provider is saved to `<HERMES_HOME>/plugin-data/ai-subscriptions/state.json` and shown labelled with its age, never as live.

## Limits

Dollar figures are list-price estimates. Gemini and Antigravity keep no readable token counts on disk. The Copilot endpoint is internal and may change.
