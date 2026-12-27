/**
 * AI Subscriptions: plans, live quota and token usage across this PC.
 *
 * Page (/ai-subscriptions) with Overview and Usage tabs, plus a status-bar chip
 * whose popover shows the tightest quota and today's tokens. Page and chip read
 * one view model (buildView), so they cannot disagree about what is current.
 *
 * Backend (plugins/ai-subscriptions/dashboard): GET /subscriptions, GET
 * /usage?days=N, POST /refresh. Token usage covers Hermes, Claude Code,
 * Codex and the Grok CLI. Everything is read-only and theme-variable styled.
 */
import * as sdk from '@hermes/plugin-sdk'
import { useCallback, useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const PLUGIN_ID = 'ai-subscriptions'
const ROUTE = '/ai-subscriptions'
const REFRESH_MS = 5 * 60 * 1000
const LIVE_MS = 45 * 1000
const USAGE_MS = 2 * 60 * 1000
// The first read after a restart parses ~3 GB of logs, which can outlast the app's 30 s default.
const USAGE_TIMEOUT_MS = 3 * 60 * 1000
const HIDDEN_KEY = 'hidden_subs'
const NARROW_PX = 560
const RANGES = [7, 30, 90]
const TABS = [{ id: 'overview', label: 'Overview' }, { id: 'usage', label: 'Usage' }]
const MODEL_PREVIEW = 25
const DAY_MODEL_PREVIEW = 12
const PINNED_IN_TEXT = 2
const SORT_KEYS = ['model', 'requests', 'tokens', 'tps', 'cost']
const DEFAULT_SORT = { key: 'tokens', dir: 'desc' }

const host = sdk.host
const { useQuery, queryClient, ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA, STATUSBAR_AREAS, Button, SegmentedControl, Skeleton, Codicon, Tip, Popover, PopoverContent, PopoverTrigger, atom, useValue } = sdk

let apiCtx = null
// Hidden provider keys. One atom so the page and the mounted chip update together.
const $hidden = atom(new Set())

const SOURCES = [
  { id: 'hermes', label: 'Hermes', color: 'var(--ui-blue)' },
  { id: 'claude', label: 'Claude Code', color: 'var(--ui-orange)' },
  { id: 'codex', label: 'Codex', color: 'var(--ui-cyan)' },
  { id: 'grok', label: 'Grok CLI', color: 'var(--ui-purple)' }
]
const SRC = Object.fromEntries(SOURCES.map(s => [s.id, s]))
const srcOf = id => SRC[id] || { id: String(id), label: String(id), color: 'var(--ui-text-quaternary)' }
const ORDER = ['anthropic', 'xai-oauth', 'nous', 'copilot']
const NAMES = {
  nous: 'Nous Portal',
  anthropic: 'Claude',
  'xai-oauth': 'Grok (xAI)',
  copilot: 'GitHub Copilot',
  'openai-codex': 'OpenAI Codex',
  antigravity: 'Antigravity'
}
const SHORT = { anthropic: 'Claude', 'xai-oauth': 'Grok', nous: 'Nous', copilot: 'Copilot', 'openai-codex': 'Codex' }

// h(type, props, ...children): tiny wrapper so the file reads like markup.
// The key goes to jsx() as its own argument; inside props it warns when spread.
function h(type, props, ...kids) {
  const { key, ...rest } = props || {}
  let make = jsx
  let p = rest
  if (kids.length === 1) p = { ...rest, children: kids[0] }
  else if (kids.length > 1) { make = jsxs; p = { ...rest, children: kids } }
  return key === undefined ? make(type, p) : make(type, p, key)
}

// ── Formatters ──────────────────────────────────────────────────────────────

const trim1 = x => (x.toFixed(1).endsWith('.0') ? x.toFixed(0) : x.toFixed(1))

function fmtNum(n) {
  n = Number(n)
  if (!Number.isFinite(n)) return '-'
  if (n >= 1e9) return trim1(n / 1e9) + 'B'
  if (n >= 1e6) return trim1(n / 1e6) + 'M'
  if (n >= 1e3) return trim1(n / 1e3) + 'K'
  return String(Math.round(n))
}

function fmtMoney(n) {
  n = Number(n)
  if (!Number.isFinite(n)) return '-'
  if (n === 0) return '$0'
  if (n < 0.01) return '<$0.01'
  return '$' + (n >= 100 ? n.toFixed(0) : n.toFixed(2))
}

const parseTime = iso => {
  const t = Date.parse(iso || '')
  return Number.isNaN(t) ? null : t
}

// "1 Dec": the en-GB order is fixed so copy does not depend on the reader's locale.
const fmtDay = t => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })

function fmtReset(iso, now = Date.now()) {
  const t = parseTime(iso)
  if (t == null) return null
  const m = Math.round((t - now) / 60000)
  if (m < 0) return 'reset ' + fmtDay(t)
  if (m < 1) return 'resets now'
  if (m < 60) return 'resets in ' + m + 'm'
  const hrs = Math.round(m / 60)
  if (hrs < 48) return 'resets in ' + hrs + 'h'
  return 'resets in ' + Math.round(hrs / 24) + 'd'
}

function fmtClock(value, seconds = true) {
  const t = value instanceof Date ? value.getTime() : parseTime(value)
  if (t == null) return null
  return new Date(t).toLocaleTimeString([], seconds
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' })
}

function staleAge(stamp) {
  const t = parseTime(stamp)
  if (t == null) return 'last good reading, age unknown'
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000))
  const span = mins < 90 ? mins + 'm' : mins < 2160 ? Math.round(mins / 60) + 'h' : Math.round(mins / 1440) + 'd'
  return 'last good reading, ' + span + ' ago'
}

const fmtTps = v => (v == null || !isFinite(v) ? null : (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) + ' t/s')
const tone = used => (used == null ? 'var(--ui-stroke-secondary)' : used >= 85 ? 'var(--ui-red)' : used >= 60 ? 'var(--ui-yellow)' : 'var(--ui-green)')
const clamp01 = x => Math.min(1, Math.max(0, x))
const txt = x => (x == null || x === '' ? 'unknown error' : String(x).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''))

// Share of tokens that were cache reads, or null when it cannot be stated honestly.
function cacheShare(period) {
  if (!period || !(Number(period.tokens) > 0)) return null
  const read = Number(period.cache_read)
  if (period.cache_read == null || !Number.isFinite(read)) return null
  return Math.round(clamp01(read / Number(period.tokens)) * 100)
}

// Cost cell: '-' when no request in the row has a price, '$1.20+' when some do not.
function costCell(row) {
  const req = Number(row.requests) || 0
  const unpriced = Number(row.unpriced_requests) || 0
  if (unpriced > 0 && unpriced >= req) return { text: '-', note: 'no price recorded' }
  if (unpriced > 0) return { text: fmtMoney(row.cost) + '+', note: 'some calls have no price, so this total is partial' }
  return { text: fmtMoney(row.cost), note: null }
}

// ── Data merge ──────────────────────────────────────────────────────────────

const isFailNote = d => String(d).startsWith('last check failed')

function mergePlans(subs, live) {
  const map = new Map()
  const slot = key => {
    if (!map.has(key)) {
      map.set(key, { key, name: NAMES[key] || key, account: null, plan: null, windows: [], details: [], sources: [], pool: [], live: false, stale: false, stamp: null, error: null })
    }
    return map.get(key)
  }
  for (const [key, p] of Object.entries((subs && subs.providers) || {})) {
    const e = slot(key)
    e.name = p.name || e.name
    e.account = p.account
    e.sources = p.sources || []
    e.pool = p.pool || []
    if (p.quota) {
      e.plan = p.quota.plan
      e.windows = (p.quota.windows || []).map(w => ({ ...w }))
      e.details = [...(p.quota.details || [])]
      e.stamp = subs.quota_cached_at
    }
  }
  for (const [key, snap] of Object.entries((subs && subs.last_good) || {})) {
    const e = slot(key)
    if (e.windows.length || !snap) continue
    e.plan = snap.plan || e.plan
    e.windows = (snap.windows || []).map(w => ({ ...w }))
    e.details = [...(snap.details || [])]
    e.stamp = snap.fetched_at
    e.stale = true
  }
  const errors = new Map(((live && live.errors) || []).map(x => [x.provider, txt(x.error)]))
  for (const snap of (live && live.snapshots) || []) {
    const e = slot(snap.provider)
    e.live = true
    e.stamp = snap.fetched_at
    e.plan = snap.plan || e.plan
    e.windows = (snap.windows || []).map(w => ({ ...w }))
    e.details = [...(snap.details || [])]
    e.stale = !!snap.stale
  }
  const list = [...map.values()]
  for (const e of list) e.error = !e.live && errors.has(e.key) ? errors.get(e.key) : null
  list.sort((a, b) => {
    const ia = ORDER.indexOf(a.key)
    const ib = ORDER.indexOf(b.key)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name)
  })
  return list
}

// ── View model (pure: used by the page, the chip and the tests) ─────────────

const hasPercent = w => !!w && typeof w.used_percent === 'number' && Number.isFinite(w.used_percent)

// A window is current until its reset passes. An unparseable reset is treated as
// missing, so a bad timestamp never hides a reading.
function currentWindows(p, now = Date.now()) {
  return (p.windows || []).filter(w => {
    if (!hasPercent(w)) return false
    const reset = parseTime(w.reset_at)
    return reset == null || reset > now
  })
}

function providerState(p, now = Date.now()) {
  if (!(p.windows || []).some(hasPercent)) return 'no_quota'
  if (!currentWindows(p, now).length) return 'expired'
  return p.stale || !p.live ? 'stale' : 'live'
}

// How much of the window has passed, 0..1. Null when the window length or the reset is unknown
// (snapshots saved before length_s existed have no length).
function elapsedShare(w, now = Date.now()) {
  const len = Number(w.length_s)
  const reset = parseTime(w.reset_at)
  if (!Number.isFinite(len) || len <= 0 || reset == null) return null
  return clamp01(1 - (reset - now) / (len * 1000))
}

function lastResetOf(p) {
  const times = (p.windows || []).filter(hasPercent).map(w => parseTime(w.reset_at)).filter(t => t != null)
  return times.length ? Math.max(...times) : null
}

function expiredText(p) {
  const t = lastResetOf(p)
  return 'window reset ' + (t == null ? 'time unknown' : fmtDay(t)) + ', no reading since'
}

const worstWindow = e => e.current.reduce((a, w) => (a == null || w.used_percent > a.used_percent ? w : a), null)

function buildView(plans, hidden = new Set(), now = Date.now()) {
  const view = { quota: [], expired: [], noQuota: [], hidden: [], tightest: null }
  for (const p of plans) {
    const state = providerState(p, now)
    const entry = { ...p, state, current: currentWindows(p, now) }
    if (hidden.has(p.key)) view.hidden.push(entry)
    else if (state === 'no_quota') view.noQuota.push(entry)
    else if (state === 'expired') view.expired.push(entry)
    else view.quota.push(entry)
  }
  const top = e => Math.max(...e.current.map(w => w.used_percent))
  view.quota.sort((a, b) => top(b) - top(a) || a.name.localeCompare(b.name))
  for (const e of view.quota) {
    for (const w of e.current) {
      if (!view.tightest || w.used_percent > view.tightest.used) {
        view.tightest = { key: e.key, name: e.name, short: SHORT[e.key] || e.name, label: w.label || 'Window', used: w.used_percent, reset_at: w.reset_at, state: e.state }
      }
    }
  }
  return view
}

// Why a provider has no current reading, as the chip and popover say it.
function unreadableReason(e) {
  if (e.state === 'expired') return expiredText(e)
  if (e.error) return 'live check failed: ' + e.error
  return 'no quota figure'
}

// The chip's text and colour, from the view model and the pinned keys (from storage).
function chipModel(view, pinKeys) {
  const visible = [...view.quota, ...view.expired, ...view.noQuota]
  const byKey = new Map(visible.map(e => [e.key, e]))
  const pinned = [...new Set(pinKeys)].filter(k => byKey.has(k)).map(k => byKey.get(k))
  if (!pinned.length) {
    const t = view.tightest
    return {
      pinnedKeys: [],
      parts: t ? [Math.round(t.used) + '%'] : [],
      more: 0,
      topUsed: t ? t.used : null,
      title: t ? t.short + ' ' + t.label + ' ' + Math.round(t.used) + '% used (tightest)' : 'AI subscription usage'
    }
  }
  const items = pinned.map(e => {
    const name = SHORT[e.key] || e.name
    const reading = e.state === 'live' || e.state === 'stale'
    if (!reading) return { text: name + ' -', used: null, tip: name + ': ' + unreadableReason(e) }
    const w = worstWindow(e)
    return { text: name + ' ' + Math.round(w.used_percent) + '%', used: w.used_percent, tip: name + ' ' + Math.round(w.used_percent) + '% (' + w.label + ')' }
  })
  const shown = items.slice(0, PINNED_IN_TEXT)
  const used = shown.map(x => x.used).filter(x => x != null)
  return {
    pinnedKeys: pinned.map(e => e.key),
    parts: shown.map(x => x.text),
    more: items.length - shown.length,
    topUsed: used.length ? Math.max(...used) : null,
    title: items.map(x => x.tip).join('; ')
  }
}

// The one sentence the Overview leads with.
function headlineOf(view, loading) {
  const t = view.tightest
  if (!t) {
    if (loading) return 'Checking subscriptions...'
    return view.expired.length ? 'No current quota reading.' : 'No quota data yet.'
  }
  const pct = Math.round(t.used)
  // One-word labels are plain periods; longer ones can carry names such as Gemini.
  const label = t.label.includes(' ') ? t.label : t.label.toLowerCase()
  const reset = fmtReset(t.reset_at)
  const tail = reset ? ', ' + reset : ''
  if (pct >= 100) return t.short + ' ' + label + ' is used up' + tail
  return t.short + ' ' + label + ' is the tightest: ' + pct + '% used' + tail
}

function activeSourcesOf(data) {
  if (!data) return []
  if (Array.isArray(data.active_sources)) return data.active_sources.filter(id => SRC[id])
  const cov = data.coverage || {}
  return SOURCES.map(s => s.id).filter(id => cov[id] && (cov[id].records > 0 || cov[id].first))
}

// Everything the page shows as a problem, in the order it is read.
function buildProblems({ subsQ, liveQ, usageQ, usage, staleBackend, view, plans, hidden }) {
  const out = []
  if (staleBackend) {
    out.push({
      key: 'backend',
      text: 'The Hermes backend is still running the previous plugin code, so usage across Claude Code and Grok is not available yet.',
      hint: 'Quit and reopen Hermes once. After that, backend changes load without a restart.'
    })
  }
  if (subsQ.isError) out.push({ key: 'subs', text: 'Subscription list failed: ' + txt(subsQ.error && subsQ.error.message), hint: 'Press Refresh to try again.' })
  if (liveQ.isError) out.push({ key: 'live', text: 'Live poll failed: ' + txt(liveQ.error && liveQ.error.message) + '.', hint: 'Showing cached values. Press Refresh to try again.' })
  const shownErrors = ((liveQ.data && liveQ.data.errors) || []).filter(e => !hidden.has(e.provider))
  for (const e of shownErrors) {
    const p = plans.find(x => x.key === e.provider)
    out.push({
      key: 'provider:' + e.provider,
      text: (NAMES[e.provider] || e.provider) + ': live check failed, ' + txt(e.error) + '.',
      hint: p && p.windows.length ? 'Showing the last good reading.' : 'No reading yet.'
    })
  }
  if (usageQ.isError && !staleBackend) {
    out.push({ key: 'usage', text: 'Usage read failed: ' + txt(usageQ.error && usageQ.error.message) + '.', hint: usage ? 'Showing the last good reading.' : 'No usage numbers yet.' })
  }
  for (const s of (usage && usage.scan_errors) || []) {
    out.push({
      key: 'scan:' + s.source + ':' + s.kind,
      text: 'Could not read ' + srcOf(s.source).label + ' ' + (s.kind === 'speed' ? 'speed timings' : 'usage logs') + ': ' + txt(s.error) + '.',
      hint: 'Totals for that source may be low.'
    })
  }
  for (const e of view.expired) out.push({ key: 'expired:' + e.key, text: e.name + ': ' + expiredText(e) })
  return out
}

function buildPageModel({ subsQ, liveQ, usageQ, usage, staleBackend, hidden }) {
  const plans = mergePlans(subsQ.data, liveQ.data)
  const view = buildView(plans, hidden)
  const problems = buildProblems({ subsQ, liveQ, usageQ, usage, staleBackend, view, plans, hidden })
  return { plans, view, problems }
}

// Usage: the selected range, filtered to the enabled sources.
function sortModels(models, sort) {
  const dir = sort.dir === 'asc' ? 1 : -1
  models.sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key]
    if (typeof av === 'string' || typeof bv === 'string') return String(av).localeCompare(String(bv)) * dir
    // untimed rows sort last in both directions
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    return (av - bv) * dir
  })
}

function buildUsageView(data, enabled, sort) {
  const on = id => enabled.has(id)
  const days = (data.by_day || []).map(d => {
    let tokens = 0, cost = 0, requests = 0
    const parts = []
    for (const s of SOURCES) {
      const v = d.s && d.s[s.id]
      if (!v || !on(s.id)) continue
      tokens += v.tokens; cost += v.cost; requests += v.requests
      parts.push({ id: s.id, tokens: v.tokens })
    }
    return { date: d.date, tokens, cost, requests, parts }
  })
  const total = days.reduce((a, d) => ({ tokens: a.tokens + d.tokens, cost: a.cost + d.cost, requests: a.requests + d.requests }), { tokens: 0, cost: 0, requests: 0 })
  const models = (data.by_model || []).filter(m => on(m.src)).map(m => ({ ...m, tps: m.speed && m.speed.tps != null ? m.speed.tps : null }))
  sortModels(models, sort)
  const sources = (data.by_source || []).filter(s => on(s.id))
  const sum = (xs, f) => xs.reduce((a, x) => a + (Number(f(x)) || 0), 0)
  return {
    days,
    total,
    models,
    sources,
    fresh: sum(sources, s => s.input + s.output + s.cache_write),
    cacheRead: sum(sources, s => s.cache_read),
    calls: sum(sources, s => s.requests),
    cost: sum(sources, s => s.cost),
    unpriced: sum(models, m => m.unpriced_requests),
    speed: data.speed || null
  }
}

// ── Styles ──────────────────────────────────────────────────────────────────

const line = '1px solid var(--ui-stroke-secondary)'
const TEXT = 'var(--ui-text-primary)'
const SECONDARY = 'var(--ui-text-secondary)'
const TERTIARY = 'var(--ui-text-tertiary)'
const QUATERNARY = 'var(--ui-text-quaternary)'

const S = {
  page: { height: '100%', overflowY: 'auto', boxSizing: 'border-box', padding: 20, color: TEXT },
  column: { display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 1040, minWidth: 0 },
  header: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  h1: { fontSize: 18, fontWeight: 600, margin: 0 },
  headline: { fontSize: 18, fontWeight: 600, margin: 0, lineHeight: 1.35 },
  section: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 },
  sectionTitle: { fontSize: 12, fontWeight: 600, color: SECONDARY },
  muted: { fontSize: 12, color: SECONDARY, lineHeight: 1.45 },
  faint: { fontSize: 11, color: TERTIARY },
  quiet: { fontSize: 11, color: QUATERNARY, lineHeight: 1.45 },
  problem: { display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12, lineHeight: 1.45, paddingTop: 8, borderTop: line },
  block: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
  blockHead: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 },
  blockName: { fontSize: 13, fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  rows: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 },
  qrow: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 },
  qlabel: { width: 124, flexShrink: 1, minWidth: 0, fontSize: 12, color: SECONDARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  qpct: { width: 40, flexShrink: 0, textAlign: 'right', fontSize: 12, fontVariantNumeric: 'tabular-nums' },
  qreset: { width: 92, flexShrink: 0, textAlign: 'right', fontSize: 11, color: TERTIARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  figures: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 12 },
  figure: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  figureValue: { fontSize: 18, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  disclosure: { display: 'flex', alignItems: 'center', gap: 6, padding: 0, background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: SECONDARY, textAlign: 'left' },
  caret: { width: 10, display: 'inline-block' },
  wrapLine: { display: 'flex', flexWrap: 'wrap', gap: '6px 16px', alignItems: 'center', fontSize: 12 },
  tableRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', fontSize: 12, minWidth: 0 },
  sortBtn: { width: '100%', padding: 0, margin: 0, border: 'none', borderRadius: 4, background: 'transparent', fontFamily: 'inherit', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', cursor: 'pointer', userSelect: 'none' },
  popHead: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' },
  popData: { display: 'flex', flexDirection: 'column', gap: 10, flex: '1 1 auto', minHeight: 0, overflowY: 'auto' },
  popFooter: { display: 'flex', flexDirection: 'column', gap: 8, flex: 'none', borderTop: line, paddingTop: 8 },
  settings: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 'min(240px, 40vh)', overflowY: 'auto' }
}

// ── Small components ────────────────────────────────────────────────────────

function Section({ title, children }) {
  return h('section', { style: S.section }, h('div', { style: S.sectionTitle }, title), children)
}

function Disclosure({ label, open, onToggle, controls, children }) {
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
    h('button', { type: 'button', 'aria-expanded': open, 'aria-controls': open ? controls : undefined, onClick: onToggle, style: S.disclosure },
      h('span', { 'aria-hidden': 'true', style: S.caret }, open ? '▾' : '▸'),
      label),
    open ? children : null)
}

function Problem({ text, hint }) {
  return h('div', { style: S.problem },
    h(Codicon, { name: 'warning', size: 13, style: { color: SECONDARY, flexShrink: 0, marginTop: 1 } }),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
      h('span', null, text),
      hint ? h('span', { style: S.faint }, hint) : null))
}

function Figure({ label, value, sub }) {
  return h('div', { style: S.figure },
    h('span', { style: S.faint }, label),
    h('span', { style: S.figureValue }, value),
    sub ? h('span', { style: S.faint }, sub) : null)
}

function Skeletons({ text }) {
  return h('div', { style: S.column },
    h(Skeleton, { style: { height: 14, width: 180 } }),
    h(Skeleton, { style: { height: 56 } }),
    h(Skeleton, { style: { height: 56 } }),
    text ? h('div', { style: S.muted }, text) : null)
}

const READING_LOGS = 'Reading Claude Code logs. The first read after a restart can take a minute or more.'

function QuotaRow({ w, now = Date.now() }) {
  const used = Math.round(w.used_percent)
  const share = elapsedShare(w, now)
  const reset = fmtReset(w.reset_at, now)
  const label = w.label || 'Window'
  const summary = label + ': ' + used + '% used' +
    (share != null ? ', ' + Math.round(share * 100) + '% of the window gone' : '') +
    (reset ? ', ' + reset : '')
  return h(Tip, { label: summary },
    h('div', { role: 'group', 'aria-label': summary, style: S.qrow },
      h('span', { style: S.qlabel }, label),
      h('div', { style: { position: 'relative', flex: 1, minWidth: 40, height: 6 } },
        h('div', { style: { position: 'absolute', inset: 0, borderRadius: 3, background: 'var(--ui-stroke-secondary)', overflow: 'hidden' } },
          h('div', { style: { width: clamp01(used / 100) * 100 + '%', height: '100%', borderRadius: 3, background: tone(w.used_percent) } })),
        share != null
          ? h('div', { 'aria-hidden': 'true', style: { position: 'absolute', left: (share * 100).toFixed(2) + '%', top: -3, height: 12, width: 2, marginLeft: -1, borderRadius: 1, background: TEXT } })
          : null),
      h('span', { style: S.qpct }, used + '%'),
      h('span', { style: S.qreset }, reset || '')))
}

function staleLine(p) {
  const note = (p.details || []).map(String).find(isFailNote)
  const reason = note ? 'Last check failed: ' + note.slice('last check failed'.length).replace(/^:\s*/, '') : null
  return reason ? staleAge(p.stamp) + '. ' + reason : staleAge(p.stamp)
}

// Dollar amounts in plan details break the no-dollars rule on the Overview and the popover.
const hasDollar = d => String(d).includes('$')

function ProviderBlock({ entry, compact, onHide }) {
  const details = compact ? [] : (entry.details || []).filter(d => !isFailNote(d) && !hasDollar(d)).slice(0, 6)
  return h('div', { style: S.block },
    h('div', { style: S.blockHead },
      h('span', { style: S.blockName }, entry.name),
      entry.plan ? h('span', { style: S.faint }, String(entry.plan)) : null,
      h('span', { style: { flex: 1 } }),
      onHide ? h(Button, { variant: 'ghost', size: 'xs', 'aria-label': 'Hide ' + entry.name, onClick: onHide }, 'Hide') : null),
    !compact && entry.account ? h('div', { style: S.faint }, String(entry.account)) : null,
    h('div', { style: S.rows }, entry.current.map((w, i) => h(QuotaRow, { key: i, w }))),
    entry.state === 'stale' ? h('div', { style: S.faint }, staleLine(entry)) : null,
    details.length ? h('div', { style: S.muted }, ...details.map((d, i) => h('div', { key: i }, String(d)))) : null)
}

// ── Usage ───────────────────────────────────────────────────────────────────

// Fragment 06: a real button per day in a roving-tabindex row. Arrow keys move the
// selection by one day; the selected day gets an accent ring, and every bar keeps full colour.
function localDateStr(d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return String(d.getFullYear()).padStart(4, '0') + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

// Sources that have tokens in the range, in SOURCES order.
const legendIds = days => SOURCES.map(s => s.id).filter(id => days.some(d => (d.parts || []).some(p => p.id === id && p.tokens > 0)))

function StackChart({ days, selected, onPick }) {
  const max = Math.max(1, ...days.map(d => d.tokens))
  const today = localDateStr(new Date())
  const selectedIdx = days.findIndex(d => d.date === selected)
  const tabStop = selectedIdx >= 0 ? selectedIdx : days.length - 1

  const ids = legendIds(days)

  const totalOf = id => days.reduce((sum, d) => sum + (d.parts || [])
    .filter(p => p.id === id)
    .reduce((x, p) => x + (Number(p.tokens) || 0), 0), 0)

  const onKeyDown = (e, i) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = Math.min(days.length - 1, Math.max(0, i + (e.key === 'ArrowRight' ? 1 : -1)))
    if (next === i) return
    if (days[next].date !== selected) onPick(days[next].date)
    const row = e.currentTarget.parentElement
    if (row && row.children[next]) row.children[next].focus()
  }

  const bars = days.map((d, i) => {
    const on = selected === d.date
    const isToday = d.date === today
    const label = d.date + ', ' + fmtNum(d.tokens) + ' tokens, ' + fmtMoney(d.cost) + ' est.'
    return h('button', {
      key: d.date,
      type: 'button',
      'aria-label': label,
      'aria-pressed': on,
      'aria-current': isToday ? 'date' : undefined,
      title: label,
      tabIndex: i === tabStop ? 0 : -1,
      onClick: () => onPick(on ? null : d.date),
      onKeyDown: e => onKeyDown(e, i),
      style: {
        flex: 1, minWidth: 3, height: '100%', padding: 0, margin: 0, border: 'none',
        font: 'inherit', color: 'inherit', display: 'flex', flexDirection: 'column',
        cursor: 'pointer', borderRadius: 4, outlineOffset: 2, transition: 'background 120ms ease',
        outline: on ? '1.5px solid var(--ui-accent)' : undefined,
        background: on ? 'color-mix(in oklab, var(--ui-accent) 14%, transparent)' : 'transparent'
      }
    },
      h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column-reverse' } },
        d.tokens === 0
          ? h('div', { style: { height: 3, background: 'var(--ui-stroke-secondary)', borderRadius: 2, opacity: 0.6 } })
          : (d.parts || []).filter(p => p.tokens > 0).map(p => h('div', {
            key: p.id,
            style: { height: (p.tokens / max * 100).toFixed(2) + '%', minHeight: 2, background: srcOf(p.id).color }
          }))),
      h('div', {
        'aria-hidden': true,
        style: { flex: 'none', height: 2, marginTop: 3, borderRadius: 1, background: isToday ? 'var(--ui-accent)' : 'transparent' }
      }))
  })

  const legend = ids.length ? h('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 11, color: SECONDARY }
  }, ids.map(id => h('span', {
    key: id,
    style: { display: 'inline-flex', alignItems: 'center', gap: 6 }
  },
    h('span', { 'aria-hidden': true, style: { width: 8, height: 8, borderRadius: 2, flex: 'none', background: srcOf(id).color } }),
    h('span', null, srcOf(id).label),
    h('span', {
      title: 'Total across ' + days.length + ' day' + (days.length === 1 ? '' : 's'),
      style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: TEXT }
    }, fmtNum(totalOf(id)))))) : null

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
    h('div', {
      role: 'group',
      'aria-label': 'Tokens per day',
      style: { display: 'flex', alignItems: 'flex-end', gap: 2, height: 110 }
    }, bars),
    legend)
}

function MiniStat({ label, value, sub }) {
  return h('div', { style: { minWidth: 92 } },
    h('div', { style: S.faint }, label),
    h('div', { style: { fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, value),
    sub ? h('div', { style: S.faint }, sub) : null)
}

function ShareBar({ value, max, color }) {
  const pct = max ? Math.max(1, value / max * 100) : 0
  return h('div', { style: { height: 3, background: 'var(--ui-stroke-secondary)', borderRadius: 2, overflow: 'hidden' } },
    h('div', { style: { width: pct.toFixed(1) + '%', height: '100%', background: color, borderRadius: 2 } }))
}

function HourStrip({ hours, peak }) {
  const max = Math.max(1, ...hours)
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
    h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 2, height: 34 } },
      ...hours.map((v, i) => h('div', {
        key: i,
        title: String(i).padStart(2, '0') + ':00 to ' + String(i + 1).padStart(2, '0') + ':00, ' + fmtNum(v) + ' tokens',
        style: {
          flex: 1, height: Math.max(2, (v / max * 100)).toFixed(1) + '%', borderRadius: 1,
          background: v ? (i === peak ? 'var(--ui-accent)' : 'var(--ui-text-quaternary)') : 'var(--ui-stroke-secondary)'
        } }))),
    h('div', { style: { ...S.faint, display: 'flex', justifyContent: 'space-between' } },
      h('span', null, '00'), h('span', null, '06'), h('span', null, '12'), h('span', null, '18'), h('span', null, '23')))
}

function DayDetail({ date, detail, enabled, rangeTokens, onClear }) {
  const [showAllModels, setShowAllModels] = useState(false)
  const weekday = new Date(date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long' })
  const sources = ((detail && detail.sources) || []).filter(x => enabled.has(x.id))
  const models = ((detail && detail.models) || []).filter(m => enabled.has(m.src))
  const visibleModels = showAllModels ? models : models.slice(0, DAY_MODEL_PREVIEW)
  const total = sources.reduce((a, x) => a + (Number(x.tokens) || 0), 0)
  const calls = sources.reduce((a, x) => a + (Number(x.requests) || 0), 0)
  const money = costCell({
    cost: sources.reduce((a, x) => a + (Number(x.cost) || 0), 0),
    requests: calls,
    unpriced_requests: models.reduce((a, m) => a + (Number(m.unpriced_requests) || 0), 0)
  })
  const maxSrc = Math.max(1, ...sources.map(x => x.tokens))
  const maxModel = Math.max(1, ...visibleModels.map(m => m.tokens))
  const peak = detail && detail.peak_hour != null ? detail.peak_hour : null
  return h('div', { style: { marginTop: 4, paddingTop: 12, borderTop: line, display: 'flex', flexDirection: 'column', gap: 12 } },
    h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
      h('strong', { style: { fontSize: 13 } }, weekday + ', ' + date),
      total ? null : h('span', { style: S.faint }, 'nothing logged'),
      h('span', { style: { flex: 1 } }),
      onClear ? h('button', { type: 'button', onClick: onClear, title: 'Back to the latest day',
        style: { background: 'transparent', border: 'none', color: TERTIARY, cursor: 'pointer', fontSize: 11, fontFamily: 'inherit' } }, 'close') : null),
    h('div', { style: { display: 'flex', gap: 18, flexWrap: 'wrap' } },
      h(MiniStat, { label: 'Tokens', value: fmtNum(total), sub: rangeTokens ? Math.round(total / rangeTokens * 100) + '% of range' : null }),
      h(MiniStat, { label: 'Calls', value: fmtNum(calls) }),
      h(MiniStat, { label: 'Est. value', value: money.text, sub: money.note || 'list prices' }),
      h(MiniStat, { label: 'Avg speed', value: fmtTps(detail && detail.speed && detail.speed.tps) || 'n/a',
        sub: detail && detail.speed && detail.speed.calls ? fmtNum(detail.speed.calls) + ' timed calls' : 'untimed' }),
      h(MiniStat, { label: 'Busiest hour', value: peak != null ? String(peak).padStart(2, '0') + ':00' : 'none',
        sub: peak != null ? fmtNum((detail.hours || [])[peak]) + ' tokens' : null })),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 } },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 7, minWidth: 0 } },
        h('div', { style: S.faint }, 'By source'),
        ...sources.map(x => h('div', { key: x.id, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
          h('div', { style: { display: 'flex', gap: 6, fontSize: 12 } },
            h('span', { 'aria-hidden': 'true', style: { width: 7, height: 7, borderRadius: 2, background: srcOf(x.id).color, marginTop: 4 } }),
            h('span', { style: { flex: 1 } }, srcOf(x.id).label),
            h('span', { style: { color: SECONDARY, fontVariantNumeric: 'tabular-nums' } }, fmtNum(x.tokens)),
            h('span', { style: { width: 58, textAlign: 'right', ...S.faint } }, fmtNum(x.requests) + ' calls')),
          h(ShareBar, { value: x.tokens, max: maxSrc, color: srcOf(x.id).color }),
          h('div', { style: S.faint }, 'in ' + fmtNum(x.input) + ' | out ' + fmtNum(x.output) +
            ' | cache read ' + fmtNum(x.cache_read) + ' | cache write ' + fmtNum(x.cache_write)))),
        sources.length ? null : h('div', { style: S.faint }, 'No tracked source on this day.')),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 } },
        h('div', { style: S.faint }, 'By model'),
        models.length === 0 ? h('div', { style: S.faint }, 'No models on this day.') : visibleModels.map((m, i) =>
          h('div', { key: m.src + '|' + m.model + '|' + i, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
            h('div', { style: { display: 'flex', gap: 6, fontSize: 12 } },
              h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: m.model }, m.model),
              h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, fmtNum(m.tokens)),
              h('span', { title: m.speed && m.speed.calls ? (m.speed.tps == null ? 'only ' + m.speed.calls + ' timed call(s), too few for a rate' : 'measured over ' + m.speed.calls + ' calls') : 'no timing logged',
                style: { width: 52, textAlign: 'right', color: m.speed && m.speed.tps != null ? SECONDARY : QUATERNARY, fontVariantNumeric: 'tabular-nums' } }, fmtTps(m.speed && m.speed.tps) || '-'),
              h('span', { style: { width: 54, textAlign: 'right', ...S.faint } }, fmtNum(m.requests) + ' calls')),
            h(ShareBar, { value: m.tokens, max: maxModel, color: srcOf(m.src).color }))),
        models.length > DAY_MODEL_PREVIEW
          ? h(Button, { variant: 'ghost', size: 'xs', onClick: () => setShowAllModels(v => !v), style: { alignSelf: 'flex-start', marginTop: 2 } },
            showAllModels ? 'Show fewer' : 'Show all ' + models.length + ' models')
          : null)),
    detail && detail.hours ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('div', { style: S.faint }, 'Through the day'),
      h(HourStrip, { hours: detail.hours, peak })) : null)
}

const MODEL_COLS = [
  { k: 'model', label: 'Model', sort: true, grow: true },
  { k: 'src', label: 'Source', width: 96, narrowHide: true },
  { k: 'requests', label: 'Calls', width: 58, align: 'right', sort: true },
  { k: 'tokens', label: 'Tokens', width: 70, align: 'right', sort: true },
  { k: 'tps', label: 't/s', width: 56, align: 'right', sort: true, narrowHide: true },
  { k: 'cost', label: 'Est. $', width: 72, align: 'right', sort: true }
]

function colStyle(col) {
  if (col.grow) return { flex: '1 1 0', minWidth: 0, overflow: 'hidden' }
  return { width: col.width, flex: 'none', minWidth: 0, textAlign: col.align || 'left' }
}

function HeadCell({ col, sort, setSort }) {
  if (!col.sort) {
    return h('div', { role: 'columnheader', style: { ...colStyle(col), fontSize: 11, fontWeight: 600, color: QUATERNARY } }, col.label)
  }
  const on = sort.key === col.k
  const dirNext = on ? (sort.dir === 'asc' ? 'desc' : 'asc') : (col.k === 'model' ? 'asc' : 'desc')
  return h('div', {
    role: 'columnheader',
    'aria-sort': on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none',
    style: colStyle(col)
  },
    h('button', {
      type: 'button',
      onClick: () => setSort({ key: col.k, dir: dirNext }),
      style: { ...S.sortBtn, textAlign: col.align || 'left', color: on ? TEXT : QUATERNARY }
    }, col.label, h('span', { 'aria-hidden': 'true' }, on ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '')))
}

function BodyCell({ col, m }) {
  const style = { ...colStyle(col), fontVariantNumeric: 'tabular-nums' }
  if (col.k === 'model') return h('div', { role: 'cell', style: { ...style, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: m.model }, m.model)
  if (col.k === 'src') {
    return h('div', { role: 'cell', style: { ...style, fontSize: 11, color: SECONDARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
      h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: srcOf(m.src).color, marginRight: 5 } }),
      srcOf(m.src).label)
  }
  if (col.k === 'requests') return h('div', { role: 'cell', style }, fmtNum(m.requests))
  if (col.k === 'tokens') return h('div', { role: 'cell', style }, fmtNum(m.tokens))
  if (col.k === 'tps') {
    const title = m.speed && m.speed.calls
      ? (m.speed.tps == null ? 'only ' + m.speed.calls + ' timed call(s), too few for a rate' : 'measured over ' + m.speed.calls + ' calls (' + fmtNum(m.speed.tokens) + ' output tokens in ' + fmtNum(m.speed.seconds) + 's)')
      : 'no timing logged for this model'
    return h('div', { role: 'cell', title, style: { ...style, color: m.tps == null ? QUATERNARY : SECONDARY } }, fmtTps(m.tps) || '-')
  }
  const c = costCell(m)
  return h('div', { role: 'cell', style: { ...style, color: SECONDARY } },
    h(Tip, { label: c.note }, h('span', { style: { cursor: c.note ? 'help' : undefined } }, c.text)))
}

function ModelTable({ models, sort, setSort, narrow }) {
  const [showAll, setShowAll] = useState(false)
  const visible = showAll ? models : models.slice(0, MODEL_PREVIEW)
  const cols = MODEL_COLS.filter(c => !(narrow && c.narrowHide))
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
    h('div', { role: 'table', 'aria-label': 'Models', style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
      h('div', { role: 'rowgroup' },
        h('div', { role: 'row', style: { ...S.tableRow, borderBottom: line } },
          cols.map(c => h(HeadCell, { key: c.k, col: c, sort, setSort })))),
      h('div', { role: 'rowgroup' },
        visible.map((m, i) => h('div', { key: m.src + '|' + m.model + '|' + i, role: 'row', style: S.tableRow },
          cols.map(c => h(BodyCell, { key: c.k, col: c, m }))))) ),
    models.length > MODEL_PREVIEW
      ? h(Button, { variant: 'ghost', size: 'xs', onClick: () => setShowAll(v => !v), style: { alignSelf: 'flex-start' } },
        showAll ? 'Show fewer' : 'Show all ' + models.length + ' models')
      : null)
}

// What the "How this is counted" disclosure says. Grok is mentioned only when it is active.
function countNotes(data, active) {
  const notes = ['Speed is output tokens over the model time each tool records.']
  if (active.includes('hermes')) notes.push("Hermes calls are timed by this plugin's own hook, which starts recording from the first call after a restart.")
  if (active.includes('claude')) notes.push('Claude Code is timed per call from its session log.')
  if (active.includes('codex')) notes.push('Codex records no call times, so it has no speed.')
  if (active.includes('grok')) notes.push('Grok CLI logs every call.')
  const cov = data.coverage || {}
  if (active.length) {
    notes.push('Counts come from local logs: ' + active.map(id => {
      const c = cov[id]
      return srcOf(id).label + ' ' + (c && c.first ? c.first.slice(0, 10) + ' to ' + String(c.last || '').slice(0, 10) : 'none')
    }).join('; ') + '.')
  }
  notes.push('A session left open for several days is spread across its active days by message volume.')
  const untracked = (data.not_tracked || []).filter(n => active.includes('grok') || !/grok/i.test(String(n.name) + ' ' + String(n.why)))
  if (untracked.length) notes.push('Not tracked: ' + untracked.map(n => n.name + ' (' + n.why + ')').join('; ') + '.')
  notes.push('Dollar figures are list-price estimates; subscriptions are not billed per token.')
  return notes
}

function UsageTab({ data, range, setRange, enabled, setEnabled, sort, setSort, loading, narrow, problems }) {
  const [pick, setPick] = useState(null)
  const [showCount, setShowCount] = useState(false)
  const active = activeSourcesOf(data)
  const problemList = problems.map(p => h(Problem, { key: p.key, text: p.text, hint: p.hint }))
  if (!data) {
    return h('div', { style: S.column }, ...problemList,
      loading ? h(Skeletons, { text: READING_LOGS }) : h('div', { style: S.muted }, 'No usage data yet.'))
  }
  const view = buildUsageView(data, enabled, sort)
  const detail = data.day_detail || {}
  const latest = [...view.days].reverse().find(d => d.tokens > 0)
  const shown = pick || (latest ? latest.date : null)
  const toggle = id => {
    const next = new Set(enabled)
    if (next.has(id)) {
      // never switch off the last active source
      if (active.some(x => x !== id && next.has(x))) next.delete(id)
    } else next.add(id)
    setEnabled(next)
  }
  const cacheShareOf = view.fresh + view.cacheRead > 0 ? Math.round(view.cacheRead / (view.fresh + view.cacheRead) * 100) : null
  const money = view.unpriced > 0 ? fmtMoney(view.cost) + '+' : fmtMoney(view.cost)
  const sp = view.speed || {}

  return h('div', { style: S.column },
    ...problemList,
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
      h(SegmentedControl, {
        options: RANGES.map(n => ({ id: String(n), label: n + ' days' })),
        value: String(range),
        onChange: id => setRange(Number(id))
      }),
      active.length > 1 ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        active.map(id => h(Button, {
          key: id,
          variant: enabled.has(id) ? 'secondary' : 'ghost',
          size: 'xs',
          'aria-pressed': enabled.has(id),
          title: 'Include or exclude ' + srcOf(id).label,
          onClick: () => toggle(id)
        },
          h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: 7, height: 7, borderRadius: 2, background: srcOf(id).color, marginRight: 6, opacity: enabled.has(id) ? 1 : 0.35 } }),
          srcOf(id).label))) : null),
    h('div', { style: S.figures },
      h(Figure, { label: 'Fresh tokens', value: fmtNum(view.fresh), sub: 'input, output and cache writes' }),
      h(Figure, { label: 'Cache reads', value: fmtNum(view.cacheRead), sub: cacheShareOf != null ? cacheShareOf + '% of tokens' : null }),
      h(Figure, { label: 'API calls', value: fmtNum(view.calls), sub: 'in this range' }),
      h(Figure, { label: 'List-price value', value: money, sub: 'not money spent' }),
      h(Figure, { label: 'Avg speed', value: fmtTps(sp.tps) || 'n/a', sub: sp.calls ? fmtNum(sp.calls) + ' timed calls' : 'no timed calls yet' })),
    h(Section, { title: 'Tokens per day' },
      h('div', { style: S.quiet }, "Click a bar for that day's breakdown. Arrow keys move between days."),
      h(StackChart, { days: view.days, selected: shown, onPick: setPick }),
      shown ? h(DayDetail, {
        key: shown,
        date: shown,
        detail: detail[shown],
        enabled,
        rangeTokens: view.total.tokens,
        onClear: pick ? () => setPick(null) : null
      }) : null),
    h(Section, { title: 'Models' },
      view.models.length
        ? h(ModelTable, { models: view.models, sort, setSort, narrow })
        : h('div', { style: S.muted }, 'Nothing in this range.')),
    h(Disclosure, { label: 'How this is counted', open: showCount, onToggle: () => setShowCount(v => !v), controls: 'usage-count-notes' },
      h('div', { id: 'usage-count-notes', style: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 } },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          view.sources.map(s => h('div', { key: s.id, style: { display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, alignItems: 'baseline' } },
            h('strong', { style: { minWidth: 96 } }, srcOf(s.id).label),
            ...[['input', s.input], ['output', s.output], ['cache read', s.cache_read], ['cache write', s.cache_write]]
              .map(([k, v]) => h('span', { key: k, style: { color: SECONDARY } }, k + ' ' + fmtNum(v))),
            s.reasoning ? h('span', { style: S.faint }, '(' + fmtNum(s.reasoning) + ' reasoning, included in output)') : null))),
        ...countNotes(data, active).map((t, i) => h('div', { key: i, style: S.muted }, t)))))
}

// ── Overview ────────────────────────────────────────────────────────────────

const PERIODS = [['Today', 'today'], ['7 days', 'd7'], ['30 days', 'd30'], ['All time', 'all']]

function OverviewTab({ view, usage, problems, subsLoading, usageLoading, onHide, onShow }) {
  const [openNoQuota, setOpenNoQuota] = useState(false)
  const [openHidden, setOpenHidden] = useState(false)
  const anyTick = view.quota.some(e => e.current.some(w => elapsedShare(w) != null))
  const hasPeriods = !!(usage && usage.periods)
  return h('div', { style: S.column },
    h('p', { style: S.headline }, headlineOf(view, subsLoading)),
    ...problems.map(p => h(Problem, { key: p.key, text: p.text, hint: p.hint })),
    h(Section, { title: 'Quota' },
      subsLoading && !view.quota.length
        ? h(Skeletons, {})
        : view.quota.length
          ? view.quota.map((e, i) => h('div', {
            key: e.key,
            style: { display: 'flex', flexDirection: 'column', minWidth: 0, paddingTop: i ? 14 : 0, borderTop: i ? line : 'none' }
          }, h(ProviderBlock, { entry: e, onHide: () => onHide(e.key) })))
          : h('div', { style: S.muted }, 'No subscription reports quota right now.'),
      anyTick ? h('div', { style: S.quiet }, 'The mark on a bar shows how much of the window has passed.') : null),
    hasPeriods
      ? h(Section, { title: 'Tokens' },
        h('div', { style: S.figures },
          PERIODS.map(([label, k]) => {
            const p = usage.periods[k] || {}
            const share = cacheShare(p)
            return h(Figure, { key: k, label, value: fmtNum(p.tokens), sub: 'tokens' + (share != null ? ', ' + share + '% cache reads' : '') })
          })))
      : usageLoading ? h(Section, { title: 'Tokens' }, h(Skeletons, { text: READING_LOGS })) : null,
    view.noQuota.length
      ? h(Disclosure, {
        label: 'Connected, no quota data (' + view.noQuota.length + ')',
        open: openNoQuota, onToggle: () => setOpenNoQuota(v => !v), controls: 'overview-no-quota'
      },
        h('div', { id: 'overview-no-quota', style: S.wrapLine },
          view.noQuota.map(e => h('span', { key: e.key, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('span', { style: { color: SECONDARY } }, e.name),
            h(Button, { variant: 'ghost', size: 'xs', 'aria-label': 'Hide ' + e.name, onClick: () => onHide(e.key) }, 'Hide')))))
      : null,
    view.hidden.length
      ? h(Disclosure, {
        label: 'Hidden (' + view.hidden.length + ')',
        open: openHidden, onToggle: () => setOpenHidden(v => !v), controls: 'overview-hidden'
      },
        h('div', { id: 'overview-hidden', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          view.hidden.map(e => h('div', { key: e.key, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
            h('span', { style: { flex: 1, minWidth: 0, color: SECONDARY } }, e.name),
            h(Button, { variant: 'secondary', size: 'xs', 'aria-label': 'Show ' + e.name, onClick: () => onShow(e.key) }, 'Show')))))
      : null)
}

// ── Page ────────────────────────────────────────────────────────────────────

// Both the page and the chip call this, and get the same model for the same data.
// The usage query keeps the last good payload while a new range loads.
function useSubData(range) {
  const subsQ = useQuery({ queryKey: [PLUGIN_ID, 'subs'], queryFn: () => apiCtx.rest('/subscriptions'), refetchInterval: REFRESH_MS, retry: 1 })
  const liveQ = useQuery({ queryKey: [PLUGIN_ID, 'live'], queryFn: () => apiCtx.rest('/refresh', { method: 'POST', timeoutMs: 45000 }), refetchInterval: LIVE_MS, retry: 1 })
  const usageQ = useQuery({ queryKey: [PLUGIN_ID, 'usage', range], queryFn: () => apiCtx.rest('/usage?days=' + range, { timeoutMs: USAGE_TIMEOUT_MS }), refetchInterval: USAGE_MS, retry: 1 })
  const hidden = useValue($hidden)
  const lastUsage = useRef(null)
  if (usageQ.data) lastUsage.current = usageQ.data
  const rawUsage = usageQ.data || lastUsage.current
  // An older backend (loaded before core.py existed) returns a different shape.
  const staleBackend = !!rawUsage && !rawUsage.periods
  const usage = staleBackend ? null : rawUsage
  const model = buildPageModel({ subsQ, liveQ, usageQ, usage, staleBackend, hidden })
  return { subsQ, liveQ, usageQ, usage, hidden, model }
}

// Storage writes can fail when the store is full or blocked; the value still applies this session.
function storeGet(key, fallback) {
  const v = apiCtx && apiCtx.storage ? apiCtx.storage.get(key, fallback) : fallback
  return v == null ? fallback : v
}

function storeSet(key, value) {
  if (!apiCtx || !apiCtx.storage) return
  try { apiCtx.storage.set(key, value) } catch (e) { /* the in-memory state still applies */ }
}

const readTab = v => (v === 'usage' ? 'usage' : 'overview')
const readRange = v => (RANGES.includes(Number(v)) ? Number(v) : 30)
const readSort = v => (v && SORT_KEYS.includes(v.key) && (v.dir === 'asc' || v.dir === 'desc') ? { key: v.key, dir: v.dir } : DEFAULT_SORT)
const readSubs = v => {
  const list = Array.isArray(v) ? v.filter(x => typeof x === 'string') : []
  return list.length ? list : null
}

function Page() {
  const [tab, setTabState] = useState(() => readTab(storeGet('tab', 'overview')))
  const [range, setRangeState] = useState(() => readRange(storeGet('range', 30)))
  const [sort, setSortState] = useState(() => readSort(storeGet('usage_sort', null)))
  const [enabled, setEnabled] = useState(() => new Set(SOURCES.map(s => s.id)))
  const [busy, setBusy] = useState(false)
  const [refreshError, setRefreshError] = useState(null)
  const [narrow, setNarrow] = useState(false)
  const rootRef = useRef(null)

  const { subsQ, liveQ, usageQ, usage, hidden, model } = useSubData(range)
  const problems = refreshError ? [{ key: 'refresh', text: 'Refresh failed: ' + refreshError + '.' }, ...model.problems] : model.problems

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) setNarrow(entry.contentRect.width < NARROW_PX)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const setTab = t => { setTabState(t); storeSet('tab', t) }
  const setRange = n => { setRangeState(n); storeSet('range', n) }
  const setSort = s => { setSortState(s); storeSet('usage_sort', s) }
  const setHidden = next => { $hidden.set(next); storeSet(HIDDEN_KEY, [...next]) }
  const hideProvider = key => setHidden(new Set([...hidden, key]))
  const showProvider = key => { const next = new Set(hidden); next.delete(key); setHidden(next) }

  // The only place that asks the backend to re-check providers now, bypassing its cache.
  const refresh = useCallback(async () => {
    setBusy(true)
    setRefreshError(null)
    try {
      const live = await apiCtx.rest('/refresh?force=true', { method: 'POST', timeoutMs: 45000 })
      queryClient.setQueryData([PLUGIN_ID, 'live'], live)
      await Promise.allSettled([subsQ.refetch(), usageQ.refetch()])
    } catch (e) {
      setRefreshError(txt(e && e.message))
    }
    setBusy(false)
  }, [subsQ, usageQ])

  const checkedAt = fmtClock(liveQ.data && liveQ.data.generated_at)
  const checkedText = checkedAt ? 'checked ' + checkedAt : (busy || liveQ.isLoading ? 'checking...' : 'not checked yet')

  return h('div', { ref: rootRef, style: S.page },
    h('div', { style: S.column },
      h('div', { style: S.header },
        h('h1', { style: S.h1 }, 'AI Subscriptions'),
        h(SegmentedControl, { options: TABS, value: tab, onChange: setTab }),
        h('span', { style: { flex: 1 } }),
        h('span', { style: S.faint }, checkedText),
        h(Button, { variant: 'secondary', size: 'xs', loading: busy, onClick: refresh }, 'Refresh')),
      tab === 'usage'
        ? h(UsageTab, {
          data: usage, range, setRange, enabled, setEnabled, sort, setSort,
          loading: usageQ.isLoading && !usage, narrow, problems
        })
        : h(OverviewTab, {
          view: model.view,
          usage,
          problems,
          subsLoading: subsQ.isLoading && !subsQ.data,
          usageLoading: usageQ.isLoading && !usage,
          onHide: hideProvider,
          onShow: showProvider
        })))
}

// ── Status bar chip ─────────────────────────────────────────────────────────

function useChipPrefs() {
  const [subs, setSubsState] = useState(() => readSubs(storeGet('chip_subs', null)))
  const [tokens, setTokensState] = useState(() => storeGet('chip_tokens', true) !== false)
  return {
    subs, tokens,
    setSubs: v => { const next = v && v.length ? v : null; setSubsState(next); storeSet('chip_subs', next) },
    setTokens: v => { setTokensState(v); storeSet('chip_tokens', v) }
  }
}

function useStoredFlag(key) {
  const [on, setOn] = useState(() => storeGet(key, false) === true)
  return [on, v => { setOn(v); storeSet(key, v) }]
}

function Check({ checked, onChange, label, sub }) {
  return h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12 } },
    h('input', { type: 'checkbox', checked, onChange: e => onChange(e.target.checked), style: { accentColor: 'var(--ui-accent)', margin: 0 } }),
    h('span', { style: { flex: 1, fontWeight: 600, minWidth: 0 } }, label),
    sub ? h('span', { style: S.faint }, sub) : null)
}

function Chip() {
  const [open, setOpen] = useState(false)
  const sub = useSubData(7)
  const { view } = sub.model
  const prefs = useChipPrefs()
  const [showSettings, setShowSettings] = useStoredFlag('chip_settings_open')
  const today = sub.usage && sub.usage.periods ? sub.usage.periods.today : null
  const model = chipModel(view, prefs.subs || [])
  const label = (model.parts.length ? model.parts.join(' · ') + (model.more ? ' · +' + model.more : '') : 'usage') +
    (prefs.tokens && today ? ' · ' + fmtNum(today.tokens) : '')
  const trigger = h('button', {
    type: 'button', 'aria-label': 'AI subscription usage', title: model.title,
    style: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '0 6px', height: '100%', maxWidth: '100%', background: 'transparent', border: 'none', cursor: 'pointer', fontSize: 11, color: TERTIARY, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
  },
    h('span', { style: { width: 7, height: 7, borderRadius: '50%', background: tone(model.topUsed), flexShrink: 0 } }),
    h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, label))
  if (!Popover || !PopoverTrigger || !PopoverContent) return trigger

  const pinned = new Set(model.pinnedKeys)
  const togglePin = (key, on) => {
    const next = on ? [...new Set([...model.pinnedKeys, key])] : model.pinnedKeys.filter(k => k !== key)
    prefs.setSubs(next)
  }
  // Settings list: live and stale providers, plus any pinned one that has no current reading.
  const listed = [...view.quota, ...[...view.expired, ...view.noQuota].filter(e => pinned.has(e.key))]
  const quotaSub = e => {
    if (e.state !== 'live' && e.state !== 'stale') return 'no current reading'
    const w = worstWindow(e)
    return Math.round(w.used_percent) + '% ' + String(w.label).toLowerCase()
  }
  const data = []
  if (view.quota.length) data.push(...view.quota.map(e => h(ProviderBlock, { key: e.key, entry: e, compact: true })))
  else data.push(h('div', { key: 'none', style: S.muted }, sub.subsQ.isLoading && !sub.subsQ.data ? 'Checking subscriptions...' : 'No subscription reports quota right now.'))
  const cs = cacheShare(today)
  if (today) data.push(h('div', { key: 'today', style: S.muted }, 'Today ' + fmtNum(today.tokens) + ' tokens' + (cs != null ? ', ' + cs + '% cache reads' : '')))
  data.push(...view.expired.map(e => h('div', { key: 'x:' + e.key, style: S.faint }, e.name + ': ' + expiredText(e))))

  const checkedClock = fmtClock(sub.liveQ.data && sub.liveQ.data.generated_at, false)
  return h(Popover, { open, onOpenChange: setOpen },
    h(PopoverTrigger, { asChild: true }, trigger),
    h(PopoverContent, {
      side: 'top', align: 'end', sideOffset: 8,
      style: { width: 'min(380px, 100vw - 24px)', maxHeight: 'min(560px, calc(100vh - 48px))', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 10, padding: 14, color: TEXT }
    },
      h('div', { style: S.popHead },
        h('strong', { style: { fontSize: 13, flexShrink: 0 } }, 'AI usage'),
        h('span', { style: { ...S.faint, flex: 1, minWidth: 0 } }, checkedClock ? 'checked ' + checkedClock : ''),
        h(Button, { variant: 'secondary', size: 'xs', onClick: () => { setOpen(false); host.navigate(ROUTE) } }, 'Open page')),
      h('div', { style: S.popData }, ...data),
      h('div', { style: S.popFooter },
        h('button', {
          type: 'button', 'aria-expanded': showSettings, 'aria-controls': showSettings ? 'chip-settings-panel' : undefined,
          onClick: () => setShowSettings(!showSettings),
          style: S.disclosure
        },
          h('span', { 'aria-hidden': 'true', style: S.caret }, showSettings ? '▾' : '▸'),
          'Status bar settings'),
        showSettings ? h('div', { id: 'chip-settings-panel', style: S.settings },
          h(Check, { checked: !model.pinnedKeys.length, onChange: on => { if (on) prefs.setSubs(null) }, label: 'Auto', sub: 'tightest quota' }),
          ...listed.map(e => h(Check, {
            key: e.key,
            checked: pinned.has(e.key),
            onChange: on => togglePin(e.key, on),
            label: e.name,
            sub: quotaSub(e)
          })),
          h(Check, { checked: prefs.tokens, onChange: prefs.setTokens, label: 'Tokens today', sub: today ? fmtNum(today.tokens) : '' })) : null)))
}

// ── Registration ────────────────────────────────────────────────────────────

export default {
  id: PLUGIN_ID,
  name: 'AI Subscriptions',
  description: 'Plans, live quota and token usage across this PC.',
  defaultEnabled: true,
  register(ctx) {
    apiCtx = ctx
    const hiddenStored = ctx.storage ? ctx.storage.get(HIDDEN_KEY, []) : []
    $hidden.set(new Set(Array.isArray(hiddenStored) ? hiddenStored.filter(x => typeof x === 'string') : []))
    const items = [
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => jsx(Page, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, order: 70, data: { path: ROUTE, label: 'AI Subscriptions', codicon: 'credit-card' } },
      { id: 'open', area: PALETTE_AREA, data: { id: 'ai-subscriptions.open', label: 'AI Subscriptions: Open', keywords: ['subscription', 'usage', 'quota', 'tokens', 'claude', 'grok'], run: () => host.navigate(ROUTE) } }
    ]
    const bar = (STATUSBAR_AREAS && STATUSBAR_AREAS.right) || 'statusBar.right'
    items.push({ id: 'chip', area: bar, order: 90, render: () => jsx(Chip, {}) })
    ctx.registerMany(items)
    if (typeof ctx.onDispose === 'function') ctx.onDispose(() => { apiCtx = null })
  }
}
