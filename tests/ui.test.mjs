// UI tests for desktop/plugin.js. Run from the repo root: node --test tests/ui.test.mjs
//
// The plugin is one drop-in ESM file, so the loader reads it, swaps its three
// imports for stubs, appends an export line, and imports that temp copy. Render
// tests need the desktop app's node_modules (react, react-dom/server); set
// AI_SUBS_APP_NODE_MODULES to point elsewhere. Without them the render and pure
// tests skip with a message and the source checks still run.
//
// AI_SUBS_PREVIEW=<file.html> also writes a static preview of the popover, the
// Overview and the Usage tab at 380, 420 and 1100 px.

import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_SRC = path.join(HERE, '..', 'desktop', 'plugin.js')
const APP_NODE_MODULES = process.env.AI_SUBS_APP_NODE_MODULES ||
  'C:/Users/Rahul/AppData/Local/hermes/hermes-agent/apps/desktop/node_modules'
const RENDER_SKIP = fs.existsSync(APP_NODE_MODULES)
  ? false
  : `app node_modules not found at ${APP_NODE_MODULES} (set AI_SUBS_APP_NODE_MODULES)`

const SRC = fs.readFileSync(PLUGIN_SRC, 'utf8')

// ── Loader ──────────────────────────────────────────────────────────────────

let loaded = null

function swapOnce(src, from, to) {
  const n = src.split(from).length - 1
  if (n !== 1) throw new Error(`expected exactly one ${from} in plugin.js, found ${n}`)
  return src.replace(from, to)
}

async function loadPlugin() {
  if (loaded) return loaded
  const appRequire = createRequire(path.join(APP_NODE_MODULES, '..', 'probe.js'))
  const reactFile = appRequire.resolve('react')
  const jsxFile = appRequire.resolve('react/jsx-runtime')
  const React = appRequire('react')
  const { renderToStaticMarkup } = appRequire('react-dom/server')

  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ai-subs-ui-'))
  const reactUrl = pathToFileURL(reactFile).href
  const jsxUrl = pathToFileURL(jsxFile).href

  const reactStub = path.join(dir, 'stub-react.mjs')
  const jsxStub = path.join(dir, 'stub-jsx.mjs')
  const sdkStub = path.join(dir, 'stub-sdk.mjs')
  fs.writeFileSync(reactStub, [
    `import React from ${JSON.stringify(reactUrl)}`,
    'export default React',
    'export const { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } = React',
    ''
  ].join('\n'))
  fs.writeFileSync(jsxStub, [
    `import J from ${JSON.stringify(jsxUrl)}`,
    'export const jsx = J.jsx',
    'export const jsxs = J.jsxs',
    'export const Fragment = J.Fragment',
    ''
  ].join('\n'))
  fs.writeFileSync(sdkStub, SDK_STUB.replace('__REACT__', JSON.stringify(reactUrl)))

  const copy = swapOnce(
    swapOnce(
      swapOnce(SRC, "from '@hermes/plugin-sdk'", `from ${JSON.stringify(pathToFileURL(sdkStub).href)}`),
      "from 'react/jsx-runtime'", `from ${JSON.stringify(pathToFileURL(jsxStub).href)}`),
    "from 'react'", `from ${JSON.stringify(pathToFileURL(reactStub).href)}`)
  const withExport = copy + `
export const __test = {
  providerState, currentWindows, elapsedShare, buildView, chipModel, headlineOf, costCell,
  legendIds, staleLine, countNotes, buildUsageView, mergePlans, buildPageModel, buildProblems, $hidden,
  UsageTab, OverviewTab, Chip, Page, cacheShare, expiredText, fmtReset
}
`
  const copyPath = path.join(dir, 'plugin-under-test.mjs')
  fs.writeFileSync(copyPath, withExport)
  // ESM modules are read fully at import time, so the temp copy can go once the import resolves.
  const plugin = await import(pathToFileURL(copyPath).href)
  fs.rmSync(dir, { recursive: true, force: true })
  loaded = { plugin, React, renderToStaticMarkup }
  return loaded
}

// Stands in for @hermes/plugin-sdk: host elements, a query map keyed by "subs",
// "live", "usage:30" and so on, and nanostores-shaped atoms.
const SDK_STUB = `
import React from __REACT__
const h = React.createElement
export const host = { navigate(route) { globalThis.__aiSubsNavigated = route } }
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'
export const STATUSBAR_AREAS = { right: 'statusBar.right' }
export const queryClient = { setQueryData() {} }
export function useQuery(opts) {
  const key = opts.queryKey.slice(1).join(':')
  const map = globalThis.__aiSubsQueries || {}
  const q = key in map ? map[key] : { isLoading: true }
  return { data: undefined, isLoading: false, isError: false, error: null, refetch: async () => ({}), ...q }
}
export function atom(initial) {
  let value = initial
  const subs = new Set()
  return {
    get: () => value,
    set(next) { value = next; for (const f of subs) f(next) },
    subscribe(f) { subs.add(f); return () => subs.delete(f) }
  }
}
export function useValue(store) { return store.get() }
export function Popover({ children }) { return h('div', { 'data-popover': '' }, children) }
export function PopoverTrigger({ children }) { return children }
export function PopoverContent({ children, style }) { return h('div', { 'data-popover-content': '', style }, children) }
export function Button({ variant, size, loading, asChild, children, ...rest }) {
  return h('button', { type: 'button', 'data-variant': variant, 'data-size': size, 'aria-busy': loading || undefined, ...rest }, children)
}
export function SegmentedControl({ options, value, onChange }) {
  return h('div', { 'data-slot': 'segmented-control' },
    options.map(o => h('button', { key: o.id, type: 'button', 'aria-pressed': o.id === value, onClick: () => onChange(o.id) }, o.label)))
}
export function Skeleton({ className, style }) { return h('div', { 'data-slot': 'skeleton', className, style }) }
export function Codicon({ name, size, style }) {
  return h('i', { 'aria-hidden': 'true', 'data-codicon': name, style: size ? { ...style, fontSize: size } : style })
}
export function Tip({ label, children }) {
  return label && React.isValidElement(children) ? React.cloneElement(children, { 'data-tip': String(label) }) : children
}
`

// ── Fixtures ────────────────────────────────────────────────────────────────

const NOW = Date.now()
const HOUR = 3600e3
const DAY = 24 * HOUR
const iso = ms => new Date(ms).toISOString()
// Local noon, so the calendar day shown is the same in every time zone.
const localNoon = ms => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime() }
const PAST = localNoon(NOW - 5 * DAY)
const PAST_DAY = new Date(PAST).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
const localDay = offset => {
  const d = new Date(NOW + offset * DAY)
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

function claudeWindows() {
  return [
    { label: '5-hour', used_percent: 22, reset_at: iso(NOW + 3 * HOUR), length_s: 18000 },
    { label: 'Weekly', used_percent: 59, reset_at: iso(NOW + 21 * HOUR), length_s: 604800 }
  ]
}

function subsFixture() {
  return {
    generated_at: iso(NOW),
    quota_cached_at: iso(NOW - 10 * 60e3),
    providers: {
      anthropic: {
        name: 'Claude', account: 'rahul@example.com', auth: 'oauth', sources: ['Claude Code'], pool: [],
        quota: { plan: 'Max 5x', windows: claudeWindows(), details: ['extra usage 12.00 of 50.00 USD', 'Top-ups cost $20 each'] }
      },
      copilot: {
        name: 'GitHub Copilot', account: 'rahul-dev', auth: 'oauth', sources: [], pool: [],
        quota: { plan: 'Pro', windows: [{ label: 'Monthly', used_percent: 0, reset_at: iso(PAST) }], details: [] }
      },
      'xai-oauth': {
        name: 'Grok (xAI)', account: null, auth: 'oauth', sources: ['Grok CLI'], pool: [],
        quota: { plan: null, windows: [{ label: 'Monthly', used_percent: 12, reset_at: iso(NOW + 9 * DAY) }], details: [] }
      },
      nous: {
        name: 'Nous Portal', account: null, auth: 'oauth', sources: [], pool: [],
        quota: { plan: 'Plus', windows: [], details: ['free educational plan'] }
      }
    },
    last_good: {}
  }
}

function liveFixture() {
  return {
    generated_at: iso(NOW),
    snapshots: [{ provider: 'anthropic', fetched_at: iso(NOW - 60e3), plan: 'Max 5x', stale: false, windows: claudeWindows(), details: [] }],
    errors: []
  }
}

function usageFixture() {
  const days = []
  for (let i = -29; i <= 0; i++) {
    const n = 1 + ((i + 30) % 5)
    days.push({
      date: localDay(i),
      s: {
        hermes: { tokens: n * 1e6, cost: n * 0.4, requests: n * 9 },
        claude: { tokens: n * 4e6, cost: n * 2.1, requests: n * 22 },
        grok: { tokens: 0, cost: 0, requests: 0 }
      }
    })
  }
  const today = localDay(0)
  const models = []
  for (let i = 0; i < 30; i++) {
    models.push({
      model: 'model-' + String(i).padStart(2, '0'), src: i % 2 ? 'claude' : 'hermes', provider: 'x',
      requests: 10 + i, tokens: (30 - i) * 1e5, cost: i % 3 ? 1.2 : 0,
      // i=0 is fully unpriced, i=1 is partly priced (3 of 11 calls unpriced), the rest fully priced
      unpriced_requests: i === 1 ? 3 : i % 3 ? 0 : 10 + i,
      speed: i % 4 ? { tps: 40 + i, calls: 12, tokens: 900, seconds: 22 } : { tps: null, calls: 1, tokens: 10, seconds: 1 }
    })
  }
  return {
    days: 30,
    generated_at: iso(NOW),
    periods: {
      today: { tokens: 160.5e6, cache_read: 152.5e6, requests: 42, cost: 3.2 },
      d7: { tokens: 812e6, cache_read: 700e6, requests: 300, cost: 22.1 },
      d30: { tokens: 2.4e9, cache_read: 2.1e9, requests: 1200, cost: 80.4 },
      all: { tokens: 5.1e9, cache_read: 4.4e9, requests: 3000, cost: 150 }
    },
    by_day: days,
    day_detail: {
      [today]: {
        models: [
          { model: 'claude-opus', src: 'claude', tokens: 90e6, requests: 40, cost: 14.2, unpriced_requests: 0, speed: { tps: 61, calls: 30 } },
          { model: 'gpt-local', src: 'hermes', tokens: 70e6, requests: 30, cost: 0, unpriced_requests: 30, speed: { tps: null, calls: 0 } }
        ],
        sources: [
          { id: 'hermes', label: 'Hermes', tokens: 70e6, requests: 30, cost: 0, input: 40e6, output: 10e6, cache_read: 15e6, cache_write: 5e6 },
          { id: 'claude', label: 'Claude Code', tokens: 90e6, requests: 40, cost: 14.2, input: 20e6, output: 30e6, cache_read: 35e6, cache_write: 5e6 }
        ],
        hours: Array.from({ length: 24 }, (_, i) => (i === 14 ? 50e6 : i * 1e6)),
        peak_hour: 14,
        tokens: 160e6,
        speed: { tps: 58, calls: 30 }
      }
    },
    by_model: models,
    speed: { tps: 58.2, calls: 90, tokens: 5000, seconds: 86 },
    by_source: [
      { id: 'hermes', label: 'Hermes', requests: 120, input: 4e7, output: 1e7, cache_read: 1.5e7, cache_write: 5e6, reasoning: 0, tokens: 7e7, cost: 0 },
      { id: 'claude', label: 'Claude Code', requests: 300, input: 2e7, output: 3e7, cache_read: 3.5e7, cache_write: 5e6, reasoning: 1e6, tokens: 9e7, cost: 14.2 },
      { id: 'grok', label: 'Grok CLI', requests: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, tokens: 0, cost: 0 }
    ],
    coverage: {
      hermes: { records: 120, first: iso(NOW - 40 * DAY), last: iso(NOW) },
      claude: { records: 300, first: iso(NOW - 30 * DAY), last: iso(NOW) },
      grok: { records: 0, first: null, last: null }
    },
    active_sources: ['hermes', 'claude'],
    scan_errors: [{ source: 'claude', kind: 'usage', error: 'permission denied reading session logs' }],
    not_tracked: [{ name: 'Cursor', why: 'no local logs' }, { name: 'Grok CLI', why: 'no local logs yet' }],
    priced: true
  }
}

// Every key the contract added is missing: the shape an older backend returns.
function oldUsage() {
  const u = usageFixture()
  delete u.active_sources
  delete u.scan_errors
  for (const k of Object.keys(u.periods)) delete u.periods[k].cache_read
  for (const m of u.by_model) delete m.unpriced_requests
  for (const d of Object.values(u.day_detail)) for (const m of d.models) delete m.unpriced_requests
  return u
}

function withoutLengths(subs) {
  const s = JSON.parse(JSON.stringify(subs))
  for (const p of Object.values(s.providers)) for (const w of (p.quota && p.quota.windows) || []) delete w.length_s
  return s
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('source checks', () => {
  test('poll constants are unchanged', () => {
    assert.match(SRC, /const REFRESH_MS = 5 \* 60 \* 1000\b/)
    assert.match(SRC, /const LIVE_MS = 45 \* 1000\b/)
    assert.match(SRC, /const USAGE_MS = 2 \* 60 \* 1000\b/)
  })

  test('force=true appears exactly once, in the Refresh handler', () => {
    const hits = SRC.split('force=true').length - 1
    assert.equal(hits, 1)
    const at = SRC.indexOf('force=true')
    const handler = SRC.indexOf('const refresh = useCallback')
    assert.ok(handler > 0 && at > handler && at < SRC.indexOf('}, [subsQ, usageQ])'))
  })

  test('no role: button on divs (use real buttons)', () => {
    assert.doesNotMatch(SRC, /role:\s*['"]button['"]/)
  })

  test('no em dash or en dash anywhere in the file', () => {
    assert.equal(SRC.split('\u2014').length - 1, 0)
    assert.equal(SRC.split('\u2013').length - 1, 0)
  })

  test('no hex, rgb, rgba or hsl colours', () => {
    assert.doesNotMatch(SRC, /#[0-9a-fA-F]{3,8}\b/)
    assert.doesNotMatch(SRC, /\brgba?\(/)
    assert.doesNotMatch(SRC, /\bhsla?\(/)
  })

  test('text sizes are 11, 12, 13 or 18 only', () => {
    const sizes = [...SRC.matchAll(/fontSize:\s*([0-9.]+)/g)].map(m => Number(m[1]))
    assert.ok(sizes.length > 0)
    for (const s of sizes) assert.ok([11, 12, 13, 18].includes(s), `fontSize ${s} is not allowed`)
  })

  test('no uppercase text transform and no outline: none', () => {
    assert.doesNotMatch(SRC, /textTransform/)
    assert.doesNotMatch(SRC, /outline:\s*['"]none['"]/)
  })

  test('the plans tab is gone; the tab list is Overview and Usage', () => {
    assert.doesNotMatch(SRC, /id:\s*['"]plans['"]/)
    assert.match(SRC, /const TABS = \[\{ id: 'overview'[^\]]*\{ id: 'usage'/)
  })
})

describe('pure view model', { skip: RENDER_SKIP }, () => {
  let m
  before(async () => { m = (await loadPlugin()).plugin.__test })

  const w = (used, reset, extra = {}) => ({ label: 'W', used_percent: used, reset_at: reset, ...extra })
  const future = iso(NOW + 5 * HOUR)
  const past = iso(NOW - 5 * HOUR)

  test('providerState: a current window with a live reading is live', () => {
    assert.equal(m.providerState({ windows: [w(10, future)], live: true, stale: false }, NOW), 'live')
  })

  test('providerState: a stale flag or no live reading is stale', () => {
    assert.equal(m.providerState({ windows: [w(10, future)], live: true, stale: true }, NOW), 'stale')
    assert.equal(m.providerState({ windows: [w(10, future)], live: false, stale: false }, NOW), 'stale')
  })

  test('providerState: every window reset in the past is expired', () => {
    assert.equal(m.providerState({ windows: [w(0, past)], live: false }, NOW), 'expired')
  })

  test('providerState: a window with no reset_at counts as current', () => {
    assert.equal(m.providerState({ windows: [w(40, undefined)], live: true }, NOW), 'live')
  })

  test('providerState: no windows, or no numeric used_percent, is no_quota', () => {
    assert.equal(m.providerState({ windows: [], live: true }, NOW), 'no_quota')
    assert.equal(m.providerState({ windows: [{ label: 'Plan', used_percent: null, reset_at: future }], live: true }, NOW), 'no_quota')
    assert.equal(m.providerState({ windows: [{ label: 'Plan', used_percent: 'high', reset_at: future }], live: true }, NOW), 'no_quota')
  })

  test('providerState: one expired window next to a current one is not expired', () => {
    const p = { windows: [w(90, past), w(20, future)], live: true, stale: false }
    assert.equal(m.providerState(p, NOW), 'live')
    assert.deepEqual(m.currentWindows(p, NOW).map(x => x.used_percent), [20])
  })

  test('elapsedShare: the share of the window that has passed', () => {
    const len = 10 * HOUR / 1000
    assert.ok(Math.abs(m.elapsedShare({ length_s: len, reset_at: iso(NOW + 5 * HOUR) }, NOW) - 0.5) < 1e-9)
  })

  test('elapsedShare: clamped to 0..1', () => {
    assert.equal(m.elapsedShare({ length_s: 18000, reset_at: iso(NOW - HOUR) }, NOW), 1)
    assert.equal(m.elapsedShare({ length_s: 18000, reset_at: iso(NOW + 100 * HOUR) }, NOW), 0)
  })

  test('elapsedShare: null when the length, the reset or both are unusable', () => {
    assert.equal(m.elapsedShare({ reset_at: future }, NOW), null)
    assert.equal(m.elapsedShare({ length_s: null, reset_at: future }, NOW), null)
    assert.equal(m.elapsedShare({ length_s: 0, reset_at: future }, NOW), null)
    assert.equal(m.elapsedShare({ length_s: 18000 }, NOW), null)
    assert.equal(m.elapsedShare({ length_s: 18000, reset_at: 'soon' }, NOW), null)
  })

  test('buildView: quota sorted by highest used percent, expired and no-quota separated', () => {
    const plans = [
      { key: 'a', name: 'Alpha', windows: [w(30, future)], live: true, stale: false, details: [] },
      { key: 'b', name: 'Beta', windows: [w(80, future)], live: false, stale: false, details: [] },
      { key: 'c', name: 'Gamma', windows: [w(0, past)], live: false, stale: false, details: [] },
      { key: 'd', name: 'Delta', windows: [], live: false, stale: false, details: [] }
    ]
    const v = m.buildView(plans, new Set(), NOW)
    assert.deepEqual(v.quota.map(e => e.key), ['b', 'a'])
    assert.deepEqual(v.expired.map(e => e.key), ['c'])
    assert.deepEqual(v.noQuota.map(e => e.key), ['d'])
    assert.equal(v.tightest.key, 'b')
    assert.equal(v.tightest.used, 80)
  })

  test('buildView: hidden providers appear only in hidden, and never set the tightest', () => {
    const plans = [
      { key: 'anthropic', name: 'Claude', windows: [w(99, future, { label: 'Weekly' })], live: true, stale: false, details: [] },
      { key: 'copilot', name: 'GitHub Copilot', windows: [w(12, future, { label: 'Monthly' })], live: false, stale: false, details: [] }
    ]
    const v = m.buildView(plans, new Set(['anthropic']), NOW)
    assert.deepEqual(v.hidden.map(e => e.key), ['anthropic'])
    assert.deepEqual(v.quota.map(e => e.key), ['copilot'])
    assert.equal(v.tightest.key, 'copilot')
    assert.equal(v.tightest.short, 'Copilot')
  })

  test('buildView: an empty plan list has no tightest', () => {
    const v = m.buildView([], new Set(), NOW)
    assert.equal(v.tightest, null)
    assert.deepEqual(v.quota, [])
  })

  test('chipModel: auto shows the tightest percent alone', () => {
    const v = m.buildView(m.mergePlans(subsFixture(), liveFixture()), new Set(), NOW)
    const c = m.chipModel(v, [])
    assert.deepEqual(c.parts, ['59%'])
    assert.deepEqual(c.pinnedKeys, [])
    assert.equal(c.topUsed, 59)
  })

  test('chipModel: a pinned provider with no current reading shows a dash and the reason', () => {
    const v = m.buildView(m.mergePlans(subsFixture(), liveFixture()), new Set(), NOW)
    const c = m.chipModel(v, ['copilot'])
    assert.deepEqual(c.parts, ['Copilot -'])
    assert.match(c.title, /^Copilot: window reset /)
    assert.doesNotMatch(c.parts.join(' '), /0%/)
    assert.equal(c.topUsed, null)
  })

  test('chipModel: at most two pinned providers in the text, then a count', () => {
    const v = m.buildView(m.mergePlans(subsFixture(), liveFixture()), new Set(), NOW)
    const c = m.chipModel(v, ['anthropic', 'copilot', 'xai-oauth'])
    assert.deepEqual(c.parts, ['Claude 59%', 'Copilot -'])
    assert.equal(c.more, 1)
    assert.equal(c.topUsed, 59)
  })

  test('chipModel: a pinned provider that is hidden is dropped', () => {
    const v = m.buildView(m.mergePlans(subsFixture(), liveFixture()), new Set(['anthropic']), NOW)
    assert.deepEqual(m.chipModel(v, ['anthropic']).pinnedKeys, [])
  })

  test('headlineOf: names the tightest window, and says so when used up', () => {
    const v = m.buildView(m.mergePlans(subsFixture(), liveFixture()), new Set(), NOW)
    assert.match(m.headlineOf(v, false), /^Claude weekly is the tightest: 59% used, resets in 2[01]h$/)
    const full = m.buildView([{ key: 'anthropic', name: 'Claude', windows: [w(100, future, { label: 'Weekly' })], live: true, stale: false, details: [] }], new Set(), NOW)
    assert.match(m.headlineOf(full, false), /^Claude weekly is used up, resets in/)
  })

  test('headlineOf: says so when there is no quota data', () => {
    assert.equal(m.headlineOf(m.buildView([], new Set(), NOW), false), 'No quota data yet.')
    assert.equal(m.headlineOf(m.buildView([], new Set(), NOW), true), 'Checking subscriptions...')
    const onlyExpired = m.buildView([{ key: 'copilot', name: 'GitHub Copilot', windows: [w(0, past)], live: false, stale: false, details: [] }], new Set(), NOW)
    assert.equal(m.headlineOf(onlyExpired, false), 'No current quota reading.')
  })

  test('costCell: dash when every request is unpriced, plus when some are', () => {
    assert.deepEqual(m.costCell({ requests: 5, unpriced_requests: 5, cost: 0 }), { text: '-', note: 'no price recorded' })
    assert.equal(m.costCell({ requests: 5, unpriced_requests: 2, cost: 1.2 }).text, '$1.20+')
    assert.equal(m.costCell({ requests: 5, cost: 1.2 }).text, '$1.20')
    assert.equal(m.costCell({ requests: 5, cost: 1.2 }).note, null)
  })

  test('staleLine: the last-check failure is the reason', () => {
    const p = { stamp: iso(NOW - 3 * HOUR), details: ['Max 5x', 'last check failed: Anthropic rate limit, retrying in 300s'] }
    assert.match(m.staleLine(p), /^last good reading, 3h ago\. Last check failed: Anthropic rate limit, retrying in 300s$/)
  })

  test('mergePlans: a live error with a cached reading keeps the reading and marks it stale', () => {
    const live = { snapshots: [], errors: [{ provider: 'anthropic', error: 'timeout' }] }
    const plans = m.mergePlans(subsFixture(), live)
    const a = plans.find(p => p.key === 'anthropic')
    assert.equal(a.error, 'timeout')
    assert.equal(a.live, false)
  })

  test('countNotes: Grok is mentioned only when it is an active source', () => {
    const data = usageFixture()
    assert.ok(!m.countNotes(data, ['hermes', 'claude']).some(t => /Grok/.test(t)))
    assert.ok(m.countNotes(data, ['hermes', 'claude', 'grok']).some(t => /Grok CLI logs every call/.test(t)))
    assert.ok(m.countNotes(data, ['hermes', 'claude']).some(t => /Cursor/.test(t)))
  })

  test('buildUsageView: fresh tokens are input + output + cache write over enabled sources', () => {
    const data = usageFixture()
    const all = m.buildUsageView(data, new Set(['hermes', 'claude', 'grok']), { key: 'tokens', dir: 'desc' })
    // hermes 40M + 10M + 5M, claude 20M + 30M + 5M, grok 0
    assert.equal(all.fresh, 1.1e8)
    assert.equal(all.cacheRead, 5e7)
    const hermesOnly = m.buildUsageView(data, new Set(['hermes']), { key: 'tokens', dir: 'desc' })
    assert.equal(hermesOnly.fresh, 5.5e7)
    assert.ok(all.models.every(x => x.src !== 'grok'))
  })

  test('buildUsageView: sorting puts untimed rows last in both directions', () => {
    const data = usageFixture()
    const on = new Set(['hermes', 'claude'])
    const asc = m.buildUsageView(data, on, { key: 'tps', dir: 'asc' }).models
    const desc = m.buildUsageView(data, on, { key: 'tps', dir: 'desc' }).models
    assert.equal(asc[asc.length - 1].tps, null)
    assert.equal(desc[desc.length - 1].tps, null)
    assert.ok(asc[0].tps <= asc[1].tps)
    assert.ok(desc[0].tps >= desc[1].tps)
  })
})

describe('render', { skip: RENDER_SKIP }, () => {
  let L
  before(async () => { L = await loadPlugin() })

  // Mounts the plugin with canned queries and storage, and renders the page and chip.
  function mount({ subs = subsFixture(), live = liveFixture(), usage = usageFixture(), usage7 = usage, store = {}, queries } = {}) {
    globalThis.__aiSubsQueries = queries || {
      subs: { data: subs },
      live: { data: live },
      'usage:30': { data: usage },
      'usage:7': { data: usage7 }
    }
    const items = []
    const storage = {
      get: (k, d) => (k in store ? store[k] : d),
      set: (k, v) => { store[k] = v },
      remove: k => { delete store[k] }
    }
    L.plugin.default.register({
      storage,
      rest: async () => { throw new Error('network is off in tests') },
      registerMany: list => items.push(...list),
      onDispose() {}
    })
    const find = id => items.find(i => i.id === id)
    return {
      store,
      page: () => L.renderToStaticMarkup(find('page').render()),
      chip: () => L.renderToStaticMarkup(find('chip').render())
    }
  }

  const BAD = /NaN|undefined|\[object Object\]/

  test('collapsed chip: auto percent and today tokens', () => {
    const { chip } = mount()
    const html = chip()
    assert.match(html, /59% · 160\.5M/)
    assert.match(html, /title="Claude Weekly 59% used \(tightest\)"/)
  })

  test('popover: Copilot expired on a past day never shows 0%', () => {
    const html = mount().chip()
    assert.match(html, new RegExp('GitHub Copilot: window reset ' + PAST_DAY + ', no reading since'))
    assert.doesNotMatch(html, />0%</)
  })

  test('popover: providers with no quota are not listed', () => {
    const html = mount().chip()
    assert.doesNotMatch(html, /Nous Portal/)
  })

  test('popover: the today line shows the cache share', () => {
    assert.match(mount().chip(), /Today 160\.5M tokens, 95% cache reads/)
  })

  test('popover and Overview show no dollar signs', () => {
    const { page, chip } = mount()
    assert.doesNotMatch(chip(), /\$/)
    assert.doesNotMatch(page(), /\$/)
  })

  test('settings: closed by default, and open with the native checkboxes', () => {
    const closed = mount().chip()
    assert.doesNotMatch(closed, /type="checkbox"/)
    assert.match(closed, /Status bar settings/)
    const open = mount({ store: { chip_settings_open: true } }).chip()
    // Auto, Claude, Grok (live or stale), Tokens today. Copilot is expired and not pinned.
    assert.equal(open.split('type="checkbox"').length - 1, 4)
    assert.doesNotMatch(open, /Nous Portal/)
  })

  test('settings: a pinned provider with no current reading is listed too', () => {
    const open = mount({ store: { chip_settings_open: true, chip_subs: ['copilot'] } }).chip()
    assert.equal(open.split('type="checkbox"').length - 1, 5)
    assert.match(open, /no current reading/)
  })

  test('pinned chip text: two providers, then a count', () => {
    const html = mount({ store: { chip_subs: ['anthropic', 'copilot', 'xai-oauth'] } }).chip()
    assert.match(html, /Claude 59% · Copilot - · \+1/)
    assert.doesNotMatch(html, /Copilot 0%/)
  })

  test('Overview leads with the headline sentence', () => {
    const html = mount().page()
    assert.match(html, /Claude weekly is the tightest: 59% used, resets in 2[01]h/)
  })

  test('Overview: failed scan text is visible with its source', () => {
    const html = mount().page()
    assert.match(html, /Could not read Claude Code usage logs: permission denied reading session logs\./)
  })

  test('usage read: outlives the app default 30 s limit, and errors drop the IPC prefix', () => {
    assert.match(SRC, /'\/usage\?days=' \+ range, \{ timeoutMs: USAGE_TIMEOUT_MS \}/)
    const q = { isError: false, data: null }
    const usageQ = { isError: true, error: new Error("Error invoking remote method 'hermes:api': Error: Timed out") }
    const [p] = L.plugin.__test.buildPageModel({ subsQ: q, liveQ: q, usageQ, usage: null, staleBackend: false, hidden: new Set() }).problems
    assert.equal(p.text, 'Usage read failed: Timed out.')
  })

  test('Usage: the chart legend leaves out a source with no tokens', () => {
    const P = L.plugin.__test
    const days = [{ date: '2026-12-01', tokens: 5, cost: 0, parts: [{ id: 'claude', tokens: 5 }, { id: 'grok', tokens: 0 }] }]
    assert.deepEqual(P.legendIds(days), ['claude'])
  })

  test('headlineOf: keeps model names in a window label', () => {
    const t = { short: 'Antigravity', label: 'Gemini weekly', used: 18, reset_at: null }
    assert.equal(L.plugin.__test.headlineOf({ tightest: t, expired: [] }), 'Antigravity Gemini weekly is the tightest: 18% used')
  })

  test('buildProblems: a hidden provider reports no problem', () => {
    const ok = { isError: false, data: null }
    const liveQ = { isError: false, data: { snapshots: [], errors: [{ provider: 'copilot', error: 'timeout' }] } }
    const count = hidden => L.plugin.__test.buildPageModel({ subsQ: ok, liveQ, usageQ: ok, usage: null, staleBackend: false, hidden }).problems.length
    assert.equal(count(new Set()), 1)
    assert.equal(count(new Set(['copilot'])), 0)
  })

  test('Overview: hidden providers count and the quota list drops them', () => {
    const html = mount({ store: { hidden_subs: ['anthropic'] } }).page()
    assert.match(html, /Hidden \(1\)/)
    assert.match(html, /Grok monthly is the tightest: 12% used/)
  })

  test('hiding updates a mounted chip at once (shared atom)', () => {
    const { chip } = mount()
    assert.match(chip(), /59% · 160\.5M/)
    L.plugin.__test.$hidden.set(new Set(['anthropic']))
    try {
      assert.match(chip(), /12% · 160\.5M/)
    } finally {
      L.plugin.__test.$hidden.set(new Set())
    }
  })

  test('a quota row carries its pace and tooltip', () => {
    const html = mount().page()
    assert.match(html, /aria-label="Weekly: 59% used, 8[78]% of the window gone, resets in 2[01]h"/)
    assert.match(html, /aria-label="Monthly: 12% used, resets in/)
    assert.match(html, /The mark on a bar shows how much of the window has passed\./)
  })

  test('tabs: Overview and Usage only; a saved plans tab opens Overview', () => {
    const html = mount({ store: { tab: 'plans' } }).page()
    assert.match(html, />Overview</)
    assert.match(html, />Usage</)
    assert.doesNotMatch(html, />Plans</)
    assert.match(html, /Claude weekly is the tightest/)
  })

  test('Usage tab: figures, day chart, model table and the count note', () => {
    const html = mount({ store: { tab: 'usage' } }).page()
    assert.match(html, /Fresh tokens/)
    assert.match(html, /List-price value/)
    assert.match(html, /not money spent/)
    assert.match(html, /Tokens per day/)
    assert.match(html, /role="table"/)
    assert.match(html, /aria-sort="descending"/)
    assert.match(html, /Show all 30 models/)
  })

  test('Usage tab: unpriced rows show a dash, partly priced rows show a plus', () => {
    const html = mount({ store: { tab: 'usage' } }).page()
    assert.match(html, /data-tip="no price recorded"/)
    assert.match(html, /\$1\.20\+|data-tip="some calls have no price/)
  })

  test('Usage tab: the source toggles appear only for more than one active source', () => {
    const html = mount({ store: { tab: 'usage' } }).page()
    assert.match(html, /aria-pressed="true"[^>]*title="Include or exclude Hermes"/)
    assert.doesNotMatch(html, /title="Include or exclude Grok CLI"/)
  })

  test('narrow usage table drops Source and t/s columns, wide keeps them', () => {
    const props = {
      data: usageFixture(), range: 30, setRange() {}, enabled: new Set(['hermes', 'claude', 'grok']), setEnabled() {},
      sort: { key: 'tokens', dir: 'desc' }, setSort() {}, loading: false, problems: []
    }
    const wide = L.renderToStaticMarkup(L.React.createElement(L.plugin.__test.UsageTab, { ...props, narrow: false }))
    const narrow = L.renderToStaticMarkup(L.React.createElement(L.plugin.__test.UsageTab, { ...props, narrow: true }))
    assert.match(wide, />Source</)
    assert.match(wide, />t\/s</)
    assert.doesNotMatch(narrow, />Source</)
    assert.doesNotMatch(narrow, />t\/s</)
    assert.match(narrow, />Calls</)
  })

  test('Usage tab: the count note mentions Grok only when Grok is active', () => {
    const data = usageFixture()
    assert.equal(data.active_sources.includes('grok'), false)
    const m = L.plugin.__test
    assert.ok(m.countNotes(data, ['hermes', 'claude']).every(t => !/Grok/.test(t)))
  })

  test('loading states show skeletons and the first-read message', () => {
    const queries = { subs: { isLoading: true }, live: { isLoading: true }, 'usage:30': { isLoading: true }, 'usage:7': { isLoading: true } }
    const over = mount({ queries }).page()
    assert.match(over, /Checking subscriptions\.\.\./)
    assert.match(over, /Reading Claude Code logs\. The first read after a restart can take a minute or more\./)
    assert.match(over, /data-slot="skeleton"/)
    const usage = mount({ queries, store: { tab: 'usage' } }).page()
    assert.match(usage, /Reading Claude Code logs\. The first read after a restart can take a minute or more\./)
  })

  test('every failed query shows its message', () => {
    const queries = {
      subs: { isError: true, error: new Error('boom-subs') },
      live: { isError: true, error: new Error('boom-live'), data: { generated_at: iso(NOW), snapshots: [], errors: [] } },
      'usage:30': { isError: true, error: new Error('boom-usage') },
      'usage:7': { data: usageFixture() }
    }
    const html = mount({ queries }).page()
    assert.match(html, /Subscription list failed: boom-subs/)
    assert.match(html, /Live poll failed: boom-live/)
    assert.match(html, /Usage read failed: boom-usage/)
    const usageTab = mount({ queries, store: { tab: 'usage' } }).page()
    assert.match(usageTab, /Usage read failed: boom-usage/)
  })

  test('a failed live check for one provider names it', () => {
    const live = { generated_at: iso(NOW), snapshots: [], errors: [{ provider: 'anthropic', error: 'HTTP 429' }] }
    const html = mount({ live }).page()
    assert.match(html, /Claude: live check failed, HTTP 429\./)
  })

  test('old backend payloads (contract keys missing) render without NaN or undefined', () => {
    const cases = [
      { subs: withoutLengths(subsFixture()), usage: oldUsage() },
      { subs: subsFixture(), usage: oldUsage() }
    ]
    for (const c of cases) {
      for (const store of [{}, { tab: 'usage' }, { chip_settings_open: true }, { chip_subs: ['anthropic'] }]) {
        const app = mount({ subs: c.subs, usage: c.usage, usage7: c.usage, store: { ...store } })
        // The Usage tab shows list-price dollars by design; only the popover and Overview are dollar-free.
        const surfaces = store.tab === 'usage' ? [app.page()] : [app.page(), app.chip()]
        for (const html of surfaces) {
          assert.doesNotMatch(html, BAD)
          if (store.tab !== 'usage') assert.doesNotMatch(html, /\$/)
        }
      }
    }
  })

  test('an old backend (no periods) shows the restart notice', () => {
    const html = mount({ usage: { days: 30, generated_at: iso(NOW) }, usage7: { days: 30 } }).page()
    assert.match(html, /still running the previous plugin code/)
    assert.doesNotMatch(html, BAD)
  })

  test('no NaN, undefined or [object Object] in any surface', () => {
    const full = mount({ store: { chip_settings_open: true } })
    const pages = [full.page(), full.chip()]
    const usage = mount({ store: { tab: 'usage', chip_settings_open: true } })
    pages.push(usage.page(), usage.chip())
    for (const html of pages) assert.doesNotMatch(html, BAD)
  })

  test('the Hidden disclosure and Connected list are closed by default', () => {
    const html = mount({ store: { hidden_subs: ['anthropic'] } }).page()
    assert.match(html, /Connected, no quota data \(1\)/)
    assert.doesNotMatch(html, /aria-label="Hide Nous Portal"/)
    assert.doesNotMatch(html, /aria-label="Show Claude"/)
  })

  test('the page root is a scrolling full-height region', () => {
    const html = mount().page()
    assert.match(html, /height:100%;overflow-y:auto/)
  })
})

// ── Preview (only when AI_SUBS_PREVIEW is set) ──────────────────────────────

test('preview: writes a static HTML preview when AI_SUBS_PREVIEW is set', { skip: !process.env.AI_SUBS_PREVIEW || RENDER_SKIP }, async () => {
  const L = await loadPlugin()
  const { plugin, renderToStaticMarkup, React } = L
  const m = plugin.__test
  const subs = subsFixture()
  const live = liveFixture()
  const usage = usageFixture()
  globalThis.__aiSubsQueries = {
    subs: { data: subs }, live: { data: live }, 'usage:30': { data: usage }, 'usage:7': { data: usage }
  }
  const page = buildPreviewPage(m, React, renderToStaticMarkup, subs, live, usage)
  fs.writeFileSync(process.env.AI_SUBS_PREVIEW, page)
  assert.ok(fs.statSync(process.env.AI_SUBS_PREVIEW).size > 1000)

  function buildPreviewPage(mod, R, toHtml, subsData, liveData, usageData) {
    const sections = []
    for (const width of [380, 420, 1100]) {
      const narrow = width < 560
      const model = mod.buildPageModel({
        subsQ: { data: subsData }, liveQ: { data: liveData }, usageQ: { data: usageData },
        usage: usageData, staleBackend: false, hidden: new Set()
      })
      const chip = toHtml(R.createElement(mod.Chip, {}))
      const overview = toHtml(R.createElement(mod.OverviewTab, {
        view: model.view, usage: usageData, problems: model.problems, subsLoading: false, usageLoading: false,
        onHide() {}, onShow() {}
      }))
      const usageTab = toHtml(R.createElement(mod.UsageTab, {
        data: usageData, range: 30, setRange() {}, enabled: new Set(['hermes', 'claude', 'grok']), setEnabled() {},
        sort: { key: 'tokens', dir: 'desc' }, setSort() {}, loading: false, narrow, problems: model.problems
      }))
      sections.push(`<section class="col" style="width:${width}px">
  <h2>${width}px, popover</h2><div class="pop">${chip}</div>
  <h2>${width}px, Overview</h2><div class="page" style="padding:20px">${overview}</div>
  <h2>${width}px, Usage${narrow ? ' (narrow: Source and t/s hidden)' : ''}</h2><div class="page" style="padding:20px">${usageTab}</div>
</section>`)
    }
    return `<!doctype html><html><head><meta charset="utf-8"><title>AI Subscriptions preview</title>
<style>
:root {
  --ui-bg-elevated: #1b1d22; --ui-bg-quaternary: #2a2d35; --ui-bg-tertiary: #23262d;
  --ui-text-primary: #eceef2; --ui-text-secondary: #a9aeb8; --ui-text-tertiary: #8a909b; --ui-text-quaternary: #666c77;
  --ui-stroke-secondary: #3a3e48; --ui-accent: #7aa2f7;
  --ui-green: #4ade80; --ui-yellow: #facc15; --ui-red: #f87171;
  --ui-blue: #60a5fa; --ui-orange: #fb923c; --ui-purple: #c084fc;
}
body { margin: 0; padding: 16px; background: #111317; color: var(--ui-text-primary); font: 13px/1.4 system-ui, sans-serif; }
.wrap { display: flex; gap: 24px; align-items: flex-start; flex-wrap: wrap; }
.col { display: flex; flex-direction: column; gap: 10px; }
h2 { font-size: 11px; font-weight: 400; color: var(--ui-text-quaternary); margin: 12px 0 4px; }
[data-popover-content] { background: var(--ui-bg-elevated); border: 1px solid var(--ui-stroke-secondary); border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.4); }
.page { background: #15171b; width: 100%; box-sizing: border-box; }
[data-variant] { font: inherit; font-size: 12px; padding: 3px 9px; border-radius: 6px; border: 1px solid var(--ui-stroke-secondary); background: transparent; color: var(--ui-text-primary); cursor: pointer; }
[data-variant="secondary"] { background: var(--ui-bg-quaternary); }
[data-slot="segmented-control"] { display: inline-flex; gap: 2px; background: var(--ui-bg-tertiary); padding: 2px; border-radius: 5px; }
[data-slot="segmented-control"] button { font: inherit; font-size: 11px; border: none; background: transparent; color: var(--ui-text-secondary); padding: 2px 10px; border-radius: 3px; }
[data-slot="segmented-control"] button[aria-pressed="true"] { background: #33373f; color: var(--ui-text-primary); }
[data-codicon="warning"]::before { content: "!"; font-weight: 700; }
[data-codicon]{ display: inline-block; width: 13px; text-align: center; }
[data-slot="skeleton"] { background: var(--ui-stroke-secondary); border-radius: 4px; opacity: .5; }
[role="table"] { font-variant-numeric: tabular-nums; }
[role="columnheader"] button { color: inherit; }
.col h2 + div { margin-bottom: 4px; }
</style></head><body>
<p class="faint" style="font-size:11px;color:#8a909b">Static render of desktop/plugin.js (fixture data, dark placeholder colours). Generated by tests/ui.test.mjs with AI_SUBS_PREVIEW set.</p>
<div class="wrap">${sections.join('\n')}</div>
</body></html>`
  }
})
