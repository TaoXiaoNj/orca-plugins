// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { ErrorEvent, ModelStats, StatsSnapshot, WorkspaceStats } from './protocol'

let mounted: TestPanel | undefined
afterEach(() => mounted?.unmount())

function workspace(overrides: Partial<WorkspaceStats>): WorkspaceStats {
  return {
    id: 'feat-usage',
    name: 'feat/usage',
    project: 'repo',
    branch: 'feat/usage',
    path: '/repo/workspaces/feat-usage',
    kind: 'worktree',
    calls: 9876,
    success: 9800,
    out: 1_240_000,
    lifetime: { calls: 24_000, input: 8_600_000, out: 3_400_000, cacheRead: 96_000_000, agents: 4 },
    ttftP50: 4200,
    ttftP90: 12_800,
    firstTextP50: 5100,
    durP50: 21_000,
    durP90: 64_000,
    rateP50: 38.4,
    quota: 7,
    overload: 12,
    other429: 1,
    otherErrors: 1,
    cancelled: 0,
    absorbed: 14,
    sparkline: new Array(48).fill(null).map(() => ({ calls: 0, quota: 0, overload: 0 })),
    ...overrides
  }
}

function snapshot(overrides: Partial<StatsSnapshot> = {}): StatsSnapshot {
  return {
    window: '24h',
    generatedAt: Date.now(),
    windowStart: 0,
    windowEnd: Date.now(),
    snapshotAt: Date.now(),
    totals: {
      calls: 9876,
      success: 9800,
      okRate: 0.9923,
      out: 1_240_000,
      ttftP50: 4200,
      ttftP90: 12_800,
      firstTextP50: 5100,
      durP50: 21_000,
      durP90: 64_000,
      rateP50: 38.4,
      quota: 7,
      overload: 12,
      other429: 1,
      otherErrors: 1,
      cancelled: 0,
      absorbed: 14,
      otherErrorSources: []
    },
    workspaces: [
      workspace({
        sparkline: Array.from({ length: 48 }, (_, index) => ({
          calls: index,
          quota: index === 5 ? 1 : 0,
          overload: index === 7 ? 2 : 0
        }))
      }),
      workspace({
        id: 'release',
        name: 'release',
        kind: 'folder',
        branch: null,
        path: '/repo/release',
        calls: 54,
        quota: 0,
        overload: 0,
        other429: 0
      }),
      workspace({
        id: 'folder:team/app',
        name: 'team/app',
        kind: 'ambiguous',
        folder: 'team/app',
        ambiguous: true,
        branch: null,
        path: '',
        calls: 4,
        quota: 0,
        overload: 0,
        other429: 0
      }),
      workspace({
        id: 'folder:yuntong-web/basslet',
        name: 'fix/webrtc',
        kind: 'folder',
        historical: true,
        folder: 'yuntong-web/basslet',
        branch: null,
        path: '/old/yuntong-web/basslet',
        calls: 321,
        quota: 0,
        overload: 0,
        other429: 0
      })
    ],
    unassigned: workspace({
      id: '',
      name: '未归属',
      kind: 'unassigned',
      path: '',
      branch: null,
      calls: 31,
      quota: 0,
      overload: 0,
      other429: 0
    }),
    agents: [{ agent: 'codex', calls: 9000 }],
    models: [
      {
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        calls: 6400,
        success: 6360,
        out: 820_000,
        ttftP50: 4200,
        ttftP90: 12_800,
        durP50: 21_000,
        rateP50: 38.4,
        quota: 7,
        overload: 12,
        otherErrors: 1
      },
      {
        provider: 'ark',
        model: 'gpt-5.3-flash',
        calls: 1200,
        success: 1196,
        out: 210_000,
        ttftP50: 2400,
        ttftP90: 5200,
        durP50: 9000,
        rateP50: 96.2,
        quota: 0,
        overload: 0,
        otherErrors: 0
      }
    ],
    sources: { routing: 9000, codex: 700, opencode: 100, claude: 50, fallback: 26 },
    coverage: 0.996,
    historicalWorkspaces: 1,
    historicalCalls: 321,
    ambiguousCalls: 4,
    events: [],
    recentTtft: [
      { minutes: 2, calls: 4, p50: 900, p90: 1800 },
      { minutes: 5, calls: 11, p50: 1200, p90: 2600 },
      { minutes: 10, calls: 20, p50: 1500, p90: 3200 }
    ],
    alerts: [],
    dataVersion: 3,
    ...overrides
  }
}

test('renders totals, workspace cards, ambiguity and unassigned', async () => {
  const requests: Array<{ window?: string; refresh?: boolean }> = []
  const host = mockHost({
    requests: {
      'stats.get': (input) => {
        requests.push(input as { window?: string; refresh?: boolean })
        return snapshot({ window: (input?.window as StatsSnapshot['window']) ?? '24h' })
      }
    }
  })
  const view = await mount(panel, { host })
  mounted = view
  assert.ok(view.find({ text: /成功 9,800 \/ 9,876/ }))
  assert.ok(view.find({ text: /模型性能/ }))
  assert.ok(view.find({ text: /deepseek-v4.1-flash/ }))
  assert.ok(view.find({ text: /限流与错误/ }))
  assert.ok(view.find({ text: /最近 0 条异常事件/ }))
  assert.equal(view.find({ label: 'feat/usage' }), null)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].window, '30m')

  await view.select({ label: '视图' }, 'workspaces')
  assert.ok(view.find({ label: 'feat/usage' }))
  assert.ok(view.find({ text: /工作区（当前优先 · Top 10）/ }))
  // Lifetime tokens sit next to the window stats: 8.6M input + 3.4M output = 12.0M total.
  assert.ok(view.find({ text: /累计 12\.00M tok/ }))
  assert.ok(view.find({ text: /入 8\.60M \/ 出 3\.40M \/ 缓存 96\.00M/ }))
  assert.ok(view.find({ text: /4 个 agent · 全时段/ }))
  assert.ok(view.find({ text: /已关闭的历史工作区/ }))
  assert.ok(view.find({ label: 'team/app' }))
  assert.ok(view.find({ text: /folder 末两段匹配到多个 workspace/ }))
  assert.ok(view.find({ label: '未归属' }))
  assert.equal(view.find({ text: /归属覆盖/ }), null)
  assert.equal(view.find({ text: /未归属 = 无 folder 且无 cwd/ }), null)

  await view.select({ label: '时间范围' }, '1h')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].window, '1h')

  await view.select({ label: '时间范围' }, '30m')
  assert.equal(requests.length, 3)
  assert.equal(requests[2].window, '30m')

  await view.press({ label: '刷新' })
  assert.equal(requests.length, 4)
  assert.equal(requests[3].refresh, true)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('sparkline paints each window bucket with its own event tone', async () => {
  const bins = Array.from({ length: 48 }, () => ({ calls: 0, quota: 0, overload: 0 }))
  bins[0] = { calls: 4, quota: 0, overload: 0 }
  bins[1] = { calls: 3, quota: 2, overload: 0 }
  bins[2] = { calls: 2, quota: 0, overload: 1 }
  const view = await mount(panel, {
    host: mockHost({
      requests: { 'stats.get': () => snapshot({ workspaces: [workspace({ sparkline: bins })], unassigned: null }) }
    })
  })
  mounted = view
  await view.select({ label: '视图' }, 'workspaces')
  const bars = panel.sparkBars(bins)
  assert.equal(bars.length, 48)
  assert.deepEqual(
    bars.slice(0, 4).map((bar) => bar.tone),
    ['success', 'warning', 'danger', 'success']
  )
  assert.deepEqual(
    bars.slice(0, 4).map((bar) => bar.rows),
    [panel.SPARK_ROWS, 4, 4, 0]
  )
  const glyphs: Array<{ tone?: string; muted?: boolean; text: string }> = []
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const entry = node as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
    if (entry.type === 'Text') {
      const text = (entry.children ?? []).map(String).join('')
      if (text.length === 1 && '▁▂▃▄▅▆▇█'.includes(text)) {
        glyphs.push({ tone: entry.props?.tone as string, muted: entry.props?.muted === true, text })
      }
    }
    for (const child of entry.children ?? []) walk(child)
  }
  walk(view.tree() as unknown)
  // Every visible block line plus one baseline glyph per bin; the baseline keeps empty bins
  // wide enough that bar positions still line up with the time axis.
  assert.equal(glyphs.length, bars.reduce((sum, bar) => sum + bar.rows, 0) + 48)
  assert.ok(glyphs.some((glyph) => glyph.tone === 'danger'))
  assert.ok(glyphs.some((glyph) => glyph.tone === 'warning'))
  assert.ok(glyphs.some((glyph) => glyph.tone === 'success'))
  assert.equal(glyphs.filter((glyph) => glyph.text === '▁' && glyph.muted === true && !glyph.tone).length, 48)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('model bars scale inside each metric and rank tones mark best and worst', () => {
  assert.equal(panel.barCells(173, 173), 24)
  assert.equal(panel.barCells(61.8, 173), 9)
  assert.equal(panel.barCells(0, 173), 0)
  assert.equal(panel.barCells(null, 173), 0)
  assert.equal(panel.rankTone(0, 3), 'success')
  assert.equal(panel.rankTone(1, 3), 'warning')
  assert.equal(panel.rankTone(2, 3), 'danger')
  assert.equal(panel.rankTone(0, 1), 'success')
  assert.equal(panel.rankMarker(0, 3), '🏆')
  assert.equal(panel.rankMarker(1, 3), '')
  assert.equal(panel.rankMarker(2, 3), '🐢')
  assert.equal(panel.rankMarker(0, 1), '')

  const models = snapshot().models
  assert.deepEqual(
    panel.rankModelMetric(models, 'ttftP50').map((model) => model.model),
    ['gpt-5.3-flash', 'deepseek-v4.1-flash']
  )
  assert.deepEqual(
    panel.rankModelMetric(models, 'rateP50').map((model) => model.model),
    ['gpt-5.3-flash', 'deepseek-v4.1-flash']
  )
})

test('sparkline axis ticks show clock times and add dates beyond one day', () => {
  const start = new Date(2026, 11, 8, 10, 0).getTime()
  const hour = panel.axisTicks(start, start + 3_600_000)
  assert.equal(hour.length, 5)
  assert.deepEqual(
    hour.map((tick) => tick.label),
    ['10:00', '10:15', '10:30', '10:45', '11:00']
  )
  const days = panel.axisTicks(start, start + 48 * 3_600_000)
  assert.equal(days.length, 4)
  assert.deepEqual(
    days.map((tick) => tick.label),
    ['12-08 10:00', '12-09 02:00', '12-09 18:00', '12-10 10:00']
  )
})

test('every metric ranks models from best to worst', () => {
  const model = (
    name: string,
    ttftP50: number,
    rateP50: number,
    durP50: number
  ): ModelStats => ({
    provider: 'p',
    model: name,
    calls: 10,
    success: 10,
    out: 1000,
    ttftP50,
    ttftP90: ttftP50 * 2,
    durP50,
    rateP50,
    quota: 0,
    overload: 0,
    otherErrors: 0
  })
  const models = [
    model('slow', 5000, 20, 30_000),
    model('fast', 1000, 150, 5000),
    model('mid', 3000, 70, 10_000)
  ]
  assert.deepEqual(
    panel.rankModelMetric(models, 'ttftP50').map((item) => item.model),
    ['fast', 'mid', 'slow']
  )
  assert.deepEqual(
    panel.rankModelMetric(models, 'rateP50').map((item) => item.model),
    ['fast', 'mid', 'slow']
  )
  assert.deepEqual(
    panel.rankModelMetric(models, 'durP50').map((item) => item.model),
    ['fast', 'mid', 'slow']
  )
})

test('expands a long error message in place', async () => {
  const message = `upstream failed: ${'x'.repeat(160)}`
  const event: ErrorEvent = {
    t: Date.now(),
    workspaceId: 'feat-usage',
    workspaceName: 'feat/usage',
    agent: 'codex',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    kind: 'other',
    status: 500,
    message
  }
  const view = await mount(panel, {
    host: mockHost({
      requests: { 'stats.get': () => snapshot({ events: [event] }) }
    })
  })
  mounted = view
  assert.ok(view.find({ text: /最近 1 条异常事件/ }))
  assert.equal(view.find({ text: message }), null)
  await view.press({ text: '展开' })
  assert.ok(view.find({ text: panel.breakable(message) }))
  assert.ok(view.find({ text: '收起' }))
  await view.press({ text: '收起' })
  assert.equal(view.find({ text: message }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('labels the incident list with the merged row count', async () => {
  const events: ErrorEvent[] = [
    event({ t: 1_000 }),
    event({ t: 2_000 }),
    event({ t: 3_000 }),
    event({ t: 4_000, workspaceId: 'folder:bots/api', workspaceName: 'bots/api' })
  ]
  const view = await mount(panel, {
    host: mockHost({ requests: { 'stats.get': () => snapshot({ events }) } })
  })
  mounted = view
  assert.ok(view.find({ text: /最近 2 条异常事件/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('custom tab sends a day-precise range', async () => {
  const requests: Array<{ window?: string; from?: number; to?: number }> = []
  const host = mockHost({
    requests: {
      'stats.get': (input) => {
        requests.push(input as { window?: string; from?: number; to?: number })
        return snapshot({ window: (input?.window as StatsSnapshot['window']) ?? '24h' })
      }
    }
  })
  const view = await mount(panel, { host })
  mounted = view
  await view.select({ label: '时间范围' }, 'custom')
  await view.type({ label: '起始日期' }, '2026-12-01', { replace: true })
  await view.type({ label: '结束日期' }, '2026-12-03', { replace: true })
  await view.press({ text: '应用' })
  const last = requests[requests.length - 1]
  assert.equal(last.window, 'custom')
  assert.equal(last.from, new Date(2026, 11, 1).getTime())
  assert.equal(last.to, new Date(2026, 11, 4).getTime())
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('callout counts every anomaly and names the top other-error sources', async () => {
  const busy = snapshot({
    totals: {
      ...snapshot().totals,
      quota: 29,
      overload: 12,
      otherErrors: 134,
      cancelled: 47,
      absorbed: 14,
      otherErrorSources: [
        { status: 404, label: 'unknown model', count: 105, agent: 'orca' },
        { status: 502, label: 'EOF', count: 5, agent: 'codex' }
      ]
    }
  })
  const host = mockHost({ requests: { 'stats.get': () => busy } })
  const view = await mount(panel, { host })
  mounted = view
  assert.ok(view.find({ text: /24 小时 175 次异常/ }))
  assert.ok(view.find({ text: /限流 41（配额 29 · 过载 12）· 其它错误 134 · 取消 47 · 另有 14 次被自动重试吸收/ }))
  assert.ok(view.find({ text: /其它错误主要来自 404 unknown model ×105（orca）、502 EOF ×5（codex）/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows an explicit empty state', async () => {
  const empty = snapshot({
    totals: { ...snapshot().totals, calls: 0, success: 0, okRate: 0, out: 0 },
    workspaces: [],
    unassigned: null,
    coverage: 0,
    ambiguousCalls: 0
  })
  const host = mockHost({ requests: { 'stats.get': () => empty } })
  const view = await mount(panel, { host })
  mounted = view
  assert.ok(view.find({ label: '该时间窗暂无调用' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('caps cards at ten and summarizes the rest', async () => {
  const many = snapshot({
    workspaces: Array.from({ length: 14 }, (_, index) =>
      workspace({
        id: `w${index}`,
        name: `workspace-${index}`,
        calls: 100 - index,
        quota: 0,
        overload: 0,
        other429: 0
      })
    ),
    unassigned: null
  })
  const host = mockHost({ requests: { 'stats.get': () => many } })
  const view = await mount(panel, { host })
  mounted = view
  await view.select({ label: '视图' }, 'workspaces')
  assert.ok(view.find({ text: /另有/ }))
  assert.ok(view.find({ text: /354/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('KPI thresholds map to semantic tones at their boundaries', () => {
  const { higherIsBetterTone, lowerIsBetterTone, KPI_THRESHOLDS } = panel
  assert.equal(
    higherIsBetterTone(KPI_THRESHOLDS.okRate.good, KPI_THRESHOLDS.okRate.good, KPI_THRESHOLDS.okRate.warn),
    'success'
  )
  assert.equal(
    higherIsBetterTone(KPI_THRESHOLDS.okRate.warn, KPI_THRESHOLDS.okRate.good, KPI_THRESHOLDS.okRate.warn),
    'warning'
  )
  assert.equal(
    higherIsBetterTone(KPI_THRESHOLDS.okRate.warn - 0.0001, KPI_THRESHOLDS.okRate.good, KPI_THRESHOLDS.okRate.warn),
    'danger'
  )
  assert.equal(
    lowerIsBetterTone(KPI_THRESHOLDS.ttftMs.good - 1, KPI_THRESHOLDS.ttftMs.good, KPI_THRESHOLDS.ttftMs.warn),
    'success'
  )
  assert.equal(
    lowerIsBetterTone(KPI_THRESHOLDS.ttftMs.good, KPI_THRESHOLDS.ttftMs.good, KPI_THRESHOLDS.ttftMs.warn),
    'warning'
  )
  assert.equal(
    lowerIsBetterTone(KPI_THRESHOLDS.ttftMs.warn, KPI_THRESHOLDS.ttftMs.good, KPI_THRESHOLDS.ttftMs.warn),
    'warning'
  )
  assert.equal(
    lowerIsBetterTone(KPI_THRESHOLDS.ttftMs.warn + 1, KPI_THRESHOLDS.ttftMs.good, KPI_THRESHOLDS.ttftMs.warn),
    'danger'
  )
  assert.equal(
    higherIsBetterTone(KPI_THRESHOLDS.rate.good, KPI_THRESHOLDS.rate.good, KPI_THRESHOLDS.rate.warn),
    'success'
  )
  assert.equal(
    higherIsBetterTone(KPI_THRESHOLDS.rate.warn - 1, KPI_THRESHOLDS.rate.good, KPI_THRESHOLDS.rate.warn),
    'danger'
  )
  assert.equal(
    lowerIsBetterTone(
      KPI_THRESHOLDS.durationMs.warn + 1,
      KPI_THRESHOLDS.durationMs.good,
      KPI_THRESHOLDS.durationMs.warn
    ),
    'danger'
  )
})

test('composition widths stay continuous and keep slivers visible', () => {
  const widths = panel.stackWidths([9800, 29, 12, 134])
  assert.equal(widths.length, 4)
  assert.equal(
    widths.reduce<number>((sum, width) => sum + (width ?? 0), 0),
    100 - Math.round(1.5)
  )
  assert.equal(widths[0], 97)
  assert.ok(widths[1] === null && widths[2] === null)
  assert.deepEqual(panel.stackWidths([0, 0, 0, 0]), [null, null, null, null])
  assert.deepEqual(panel.stackWidths([5]), [100])
})

function event(overrides: Partial<import('./protocol').ErrorEvent> = {}) {
  return {
    t: 1_000,
    workspaceId: 'folder:gitee/ai-helper',
    workspaceName: 'gitee/ai-helper',
    agent: 'codex',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    kind: 'overload' as const,
    status: 429,
    message: 'Opencode GO: The inference service is overloaded. Please try again later.',
    ...overrides
  }
}

test('repeated incidents collapse into one row with a count and a time span', () => {
  const merged = panel.mergeEvents([
    event({ t: 5_000 }),
    event({ t: 3_000 }),
    event({ t: 9_000, message: 'Opencode GO: The inference service is overloaded. Please try again later (2).' }),
    event({ t: 4_000, workspaceId: 'folder:bots/api', workspaceName: 'bots/api' }),
    event({ t: 6_000, kind: 'quota', status: 402, message: 'usage limit exceeded' })
  ])
  assert.equal(merged.length, 3)
  const overload = merged.find((item) => item.event.workspaceName === 'gitee/ai-helper' && item.event.kind === 'overload')!
  assert.equal(overload.count, 3)
  assert.equal(overload.firstT, 3_000)
  assert.equal(overload.lastT, 9_000)
  assert.equal(merged[0].event.kind, 'overload')
  assert.equal(merged[0].lastT, 9_000)
})

test('merged incidents are capped at ten rows', () => {
  const many = Array.from({ length: 20 }, (_, index) =>
    event({ t: 1_000 + index, workspaceId: `folder:w${index}`, workspaceName: `w${index}` })
  )
  assert.equal(panel.mergeEvents(many).length, 10)
  assert.equal(panel.mergeEvents(many, 3).length, 3)
})

function kpiCards(tree: ReturnType<TestPanel['tree']>): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = []
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const entry = node as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
    if (entry.type === 'Box' && entry.props?.minWidth === 140) found.push(entry.props)
    for (const child of entry.children ?? []) walk(child)
  }
  walk(tree)
  return found
}

test('all four KPI cards share one tinted Box and match tones under equal conditions', async () => {
  const good = snapshot({
    totals: {
      ...snapshot().totals,
      okRate: 0.999,
      ttftP50: 2_000,
      rateP50: 120,
      durP50: 5_000
    }
  })
  const host = mockHost({ requests: { 'stats.get': () => good } })
  const view = await mount(panel, { host })
  mounted = view
  const cards = kpiCards(view.tree())
  assert.equal(cards.length, 4)
  assert.deepEqual(new Set(cards.map((card) => card.background)).size, 1)
  assert.equal(cards[0].background, 'success')
  await view.unmount()
})
