// `orca plugin check` renders the panel once per scenario, each with a stand-in host.
// `stats.get` is stubbed so check never reads the real logs.
import { defineCheck } from 'orca/testing'
import type {
  ErrorEvent,
  StatsSnapshot,
  StatsTotals,
  WindowKey,
  WorkspaceStats
} from './protocol'

function sparkline(
  spikes: Array<[number, number]>,
  limits: { quota?: number[]; overload?: number[] } = {}
): WorkspaceStats['sparkline'] {
  const bins = Array.from({ length: 48 }, () => ({ calls: 0, quota: 0, overload: 0 }))
  for (const [index, count] of spikes) {
    if (index >= 0 && index < bins.length) bins[index]!.calls = count
  }
  for (const index of limits.quota ?? []) if (bins[index]) bins[index]!.quota = 1
  for (const index of limits.overload ?? []) if (bins[index]) bins[index]!.overload = 1
  return bins
}

function workspace(
  overrides: Partial<WorkspaceStats> & { id: string; name: string }
): WorkspaceStats {
  return {
    id: overrides.id,
    name: overrides.name,
    project: 'yuntong-web',
    branch: 'feat/usage',
    path: `/home/xt/orca/workspaces/yuntong-web/${overrides.id}`,
    kind: 'worktree',
    calls: 120,
    success: 118,
    out: 48_000,
    lifetime: {
      calls: 6_200,
      input: 4_800_000,
      out: 1_900_000,
      cacheRead: 21_000_000,
      agents: 3
    },
    ttftP50: 4200,
    ttftP90: 12_800,
    firstTextP50: 5100,
    durP50: 21_000,
    durP90: 64_000,
    rateP50: 32.4,
    quota: 0,
    overload: 0,
    other429: 0,
    absorbed: 0,
    sparkline: sparkline(
      [
        [30, 3],
        [31, 7],
        [32, 2],
        [38, 9],
        [39, 5],
        [44, 12]
      ],
      { quota: [5], overload: [44] }
    ),
    ...overrides
  }
}

function upstream(events: ErrorEvent[]): StatsSnapshot['alerts'] {
  const alerts: StatsSnapshot['alerts'] = []
  if (events.some((item) => item.kind === 'overload')) {
    alerts.push({
      tone: 'danger',
      title: 'opencode-go / deepseek-v4.1-flash 上游过载',
      detail: '最近 10 分钟 5 次过载（占 12%），建议切换 API 路由',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash'
    })
  }
  if (events.some((item) => item.kind === 'quota')) {
    alerts.push({
      tone: 'warning',
      title: 'opencode-go / gpt-5.3-flash 配额紧张',
      detail: '最近 10 分钟 2 次配额用尽（占 8%），建议切换 API 路由',
      provider: 'opencode-go',
      model: 'gpt-5.3-flash'
    })
  }
  return alerts
}

function snapshot(
  window: WindowKey,
  workspaces: WorkspaceStats[],
  unassigned: WorkspaceStats | null,
  events: ErrorEvent[] = [],
  otherErrors = 0,
  cancelled = 0
): StatsSnapshot {
  const all = unassigned ? [...workspaces, unassigned] : workspaces
  const totals = all.reduce(
    (sum, item) => ({
      calls: sum.calls + item.calls,
      success: sum.success + item.success,
      out: sum.out + item.out,
      quota: sum.quota + item.quota,
      overload: sum.overload + item.overload,
      other429: sum.other429 + item.other429,
      absorbed: sum.absorbed + item.absorbed
    }),
    { calls: 0, success: 0, out: 0, quota: 0, overload: 0, other429: 0, absorbed: 0 }
  )
  return {
    window,
    generatedAt: Date.now(),
    windowStart: 0,
    windowEnd: Date.now(),
    snapshotAt: Date.now(),
    totals: {
      ...totals,
      otherErrors,
      cancelled,
      otherErrorSources: topOtherSources(events),
      okRate: totals.calls ? totals.success / totals.calls : 0,
      ttftP50: 4300,
      ttftP90: 15_200,
      firstTextP50: 5200,
      durP50: 22_000,
      durP90: 71_000,
      rateP50: 33.2
    },
    workspaces,
    unassigned,
    agents: [
      { agent: 'codex', calls: 180 },
      { agent: 'opencode', calls: 60 }
    ],
    models: [
      {
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        calls: 180,
        success: 174,
        out: 96_000,
        ttftP50: 4300,
        ttftP90: 15_200,
        durP50: 22_000,
        rateP50: 33.2,
        quota: totals.quota,
        overload: totals.overload,
        otherErrors
      },
      {
        provider: 'ark',
        model: 'gpt-5.3-flash',
        calls: 60,
        success: 60,
        out: 28_000,
        ttftP50: 2400,
        ttftP90: 5100,
        durP50: 8600,
        rateP50: 102.4,
        quota: 0,
        overload: 0,
        otherErrors: 0
      }
    ],
    sources: { routing: 220, codex: 12, opencode: 8, claude: 6, fallback: 2 },
    coverage: totals.calls ? (totals.calls - (unassigned?.calls ?? 0)) / totals.calls : 0,
    historicalWorkspaces: workspaces.filter((item) => item.historical === true).length,
    historicalCalls: workspaces
      .filter((item) => item.historical === true)
      .reduce((sum, item) => sum + item.calls, 0),
    ambiguousCalls: 4,
    events,
    recentTtft: [
      { minutes: 2, calls: 6, p50: 980, p90: 2100 },
      { minutes: 5, calls: 15, p50: 1400, p90: 3900 },
      { minutes: 10, calls: 31, p50: 1900, p90: 5200 }
    ],
    alerts: upstream(events),
    dataVersion: 1
  }
}

const now = Date.now()

function topOtherSources(events: ErrorEvent[]): StatsTotals['otherErrorSources'] {
  const buckets = new Map<string, { status: number; label: string; count: number; agent: string }>()
  for (const item of events) {
    if (item.kind !== 'other') continue
    const label = item.message.trim().replace(/\s+/g, ' ').slice(0, 40)
    const key = `${item.status}\u0000${label}`
    const bucket = buckets.get(key) ?? { status: item.status, label, count: 0, agent: item.agent }
    bucket.count += 1
    buckets.set(key, bucket)
  }
  return [...buckets.values()].sort((left, right) => right.count - left.count).slice(0, 2)
}

function event(
  kind: ErrorEvent['kind'],
  workspaceName: string,
  status: number,
  message: string,
  ageMs: number
): ErrorEvent {
  return {
    t: now - ageMs,
    workspaceId: `folder:${workspaceName}`,
    workspaceName,
    agent: 'codex',
    provider: 'ark',
    model: 'deepseek-v4.1-flash',
    kind,
    status,
    message
  }
}

function emptySnapshot(): StatsSnapshot {
  return snapshot('30m', [], null)
}

const healthy = [
  workspace({
    id: 'feat-usage',
    name: 'feat/usage',
    calls: 612,
    success: 611,
    out: 284_000,
    ttftP50: 2400,
    rateP50: 118.4,
    durP50: 5200
  }),
  workspace({
    id: 'release',
    name: 'release',
    calls: 54,
    success: 54,
    out: 12_400,
    ttftP50: 2200,
    rateP50: 55.1
  })
]

const overloaded = [
  workspace({
    id: 'fix-token',
    name: 'fix/token-count',
    calls: 188,
    success: 185,
    out: 62_000,
    ttftP50: 6100,
    rateP50: 22.6,
    overload: 3
  }),
  ...healthy
]

const quota = [
  workspace({
    id: 'feat-limit',
    name: 'feat/limit-hit',
    calls: 612,
    success: 598,
    out: 284_000,
    ttftP50: 3900,
    rateP50: 41.8,
    quota: 7,
    overload: 12,
    absorbed: 14
  }),
  ...overloaded
]

const other = [
  workspace({
    id: 'fix-error',
    name: 'fix/server-error',
    calls: 96,
    success: 91,
    out: 21_000,
    ttftP50: 3500,
    rateP50: 48.2
  }),
  ...healthy
]

export default defineCheck({
  empty: {
    requests: { 'stats.get': () => emptySnapshot() }
  },
  'no-limits': {
    requests: { 'stats.get': () => snapshot('30m', healthy, null) }
  },
  'overload-only': {
    requests: {
      'stats.get': () =>
        snapshot(
          '30m',
          overloaded,
          null,
          [
            event(
              'overload',
              'fix/token-count',
              429,
              'The inference service is overloaded. Please retry shortly.',
              90_000
            )
          ],
          0
        )
    }
  },
  quota: {
    requests: {
      'stats.get': () =>
        snapshot(
          '30m',
          quota,
          workspace({
            id: 'unassigned',
            name: '未归属',
            path: '',
            kind: 'unassigned',
            calls: 31,
            success: 30,
            out: 5400,
            ttftP50: 8100,
            rateP50: 18.2
          }),
          [
            event(
              'quota',
              'feat/limit-hit',
              402,
              'Free usage limit reached for this account; subscription required.',
              60_000
            ),
            event(
              'overload',
              'feat/limit-hit',
              429,
              'The inference service is overloaded.',
              180_000
            )
          ],
          2,
          1
        )
    }
  },
  'other-errors': {
    requests: {
      'stats.get': () =>
        snapshot(
          '30m',
          other,
          null,
          [
            event(
              'other',
              'fix/server-error',
              500,
              'upstream connect error or disconnect/reset before headers',
              30_000
            )
          ],
          3
        )
    }
  }
})
