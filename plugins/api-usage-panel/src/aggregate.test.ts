import { assert, test } from 'orca/testing'
import {
  MESSAGE,
  MODEL,
  PROVIDER,
  classifyLimit,
  encodeEvent,
  labelForFolder,
  matchFolder,
  matchWorkspace,
  p50p90,
  parseRoutingLine,
  parseUsageLine,
  percentile,
  recentTtft,
  summarize,
  upstreamAlerts,
  type Rec,
  type SessionMapping,
  type WorkspaceRef
} from './aggregate'

test('classifies quota before overload and keeps other 429s apart', () => {
  assert.equal(classifyLimit(402, null, ''), 'quota')
  assert.equal(
    classifyLimit(429, 'FreeUsageLimitError', 'Free usage limit reached. Try later.'),
    'quota'
  )
  assert.equal(classifyLimit(429, null, 'insufficient account funds'), 'quota')
  assert.equal(classifyLimit(403, null, 'Your subscription has ended'), 'quota')
  assert.equal(classifyLimit(429, 'server_error', 'The inference service is overloaded.'), 'overload')
  assert.equal(classifyLimit(429, null, 'AT CAPACITY'), 'overload')
  assert.equal(classifyLimit(429, null, 'Too Many Requests'), 'overload')
  assert.equal(classifyLimit(429, null, 'prefill_cap_refused'), 'overload')
  assert.equal(classifyLimit(429, null, 'try another key'), 'other429')
  assert.equal(classifyLimit(200, null, 'quota'), null)
  assert.equal(classifyLimit(200, null, ''), null)
  assert.equal(classifyLimit(500, null, 'boom'), null)
})

test('percentiles use nearest rank and skip empty samples', () => {
  assert.equal(percentile([], 0.5), null)
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2)
  assert.equal(percentile([1, 2, 3, 4], 0.9), 4)
  assert.deepEqual(p50p90([]), { p50: null, p90: null })
  assert.deepEqual(p50p90([5, 1, 9, 3]), { p50: 3, p90: 9 })
})

test('matches the longest workspace path prefix on segment boundaries', () => {
  const workspaces: WorkspaceRef[] = [
    { id: 'root', name: 'repo', path: '/a', kind: 'folder' },
    { id: 'worktree', name: 'wt', path: '/a/b/', kind: 'worktree' },
    { id: 'sibling', name: 'sibling', path: '/a/bc', kind: 'folder' }
  ]
  assert.equal(matchWorkspace('/a/b/src', workspaces)?.id, 'worktree')
  assert.equal(matchWorkspace('/a/b', workspaces)?.id, 'worktree')
  assert.equal(matchWorkspace('/a/bcd/src', workspaces)?.id, 'root')
  assert.equal(matchWorkspace('/a/bc/src', workspaces)?.id, 'sibling')
  assert.equal(matchWorkspace('/tmp/x', workspaces), null)
  assert.equal(matchWorkspace(null, workspaces), null)
})

test('routing folders use suffix matching and surface ambiguity', () => {
  const a: WorkspaceRef = { id: 'a', name: 'a', path: '/x/team/app', kind: 'worktree' }
  const b: WorkspaceRef = { id: 'b', name: 'b', path: '/y/team/app', kind: 'worktree' }
  const c: WorkspaceRef = { id: 'c', name: 'c', path: '/x/team/app2', kind: 'folder' }
  assert.deepEqual(
    matchFolder('team/app', [a, b]).map((workspace) => workspace.id),
    ['a', 'b']
  )
  assert.deepEqual(
    matchFolder('team/app', [a, c]).map((workspace) => workspace.id),
    ['a']
  )
  assert.deepEqual(matchFolder('other/app', [a, b, c]), [])

  assert.deepEqual(
    labelForFolder('team/app', [
      { path: '/one/team/app', name: 'first name' },
      { path: '/two/team/app', name: 'second name' }
    ]),
    { name: 'team/app', path: '' }
  )

  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const snapshot = summarize({
    window: '24h',
    now,
    records: [[now - 1000, 0, 0, 10, 2000, 500, null, null, 200, 0, 5]],
    absorbed: [],
    agents: ['codex'],
    sessions: ['s1'],
    sessionMap: {
      s1: { cwd: '/unrelated', folder: 'team/app', source: 'fallback' }
    },
    workspaces: [a, b, c]
  })
  assert.equal(snapshot.workspaces.length, 1)
  assert.equal(snapshot.workspaces[0].kind, 'ambiguous')
  assert.equal(snapshot.workspaces[0].name, 'team/app')
  assert.equal(snapshot.ambiguousCalls, 1)
  assert.equal(snapshot.coverage, 1)
  assert.equal(snapshot.sources.routing, 1)
})

test('parses a usage line and only rates successful calls with a positive denominator', () => {
  const event = parseUsageLine(
    JSON.stringify({
      t: '2026-12-08T10:00:00+08:00',
      agent: 'codex',
      session: 's1',
      out: 100,
      ms: 5000,
      ttft_ms: 900,
      first_reasoning_ms: 500,
      status: 200
    })
  )
  assert.ok(event)
  const agents = new Map<string, number>()
  const sessions = new Map<string, number>()
  const record = encodeEvent(event!, agents, sessions)
  assert.equal(record[3], 100)
  assert.equal(record[10], 22.2)
  assert.equal(agents.get('codex'), 0)
  assert.equal(sessions.get('s1'), 0)

  const failed = encodeEvent({ ...event!, status: 429 }, agents, sessions)
  assert.equal(failed[9], 3)
  assert.equal(failed[10], null)

  const zeroWindow = encodeEvent(
    { ...event!, ms: 400, firstReasoning: 500, ttft: 500 },
    agents,
    sessions
  )
  assert.equal(zeroWindow[10], null)
  assert.equal(parseUsageLine('not json'), null)
})

test('counts only non-final 429/402 attempts as absorbed limits', () => {
  const line = (tries: Array<{ status: number }>) =>
    JSON.stringify({ time: '2026-12-08T10:00:00+08:00', session: 's1', tries })
  assert.equal(parseRoutingLine(line([{ status: 429 }, { status: 200 }]))?.absorbed, 1)
  assert.equal(
    parseRoutingLine(line([{ status: 402 }, { status: 429 }, { status: 200 }]))?.absorbed,
    2
  )
  assert.equal(parseRoutingLine(line([{ status: 200 }])), null)
  assert.equal(parseRoutingLine(line([{ status: 429 }])), null)
})

test('lifetime totals ignore the window and fold in every agent of the worktree', () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const workspaces: WorkspaceRef[] = [
    { id: 'a', name: 'alpha', path: '/repo/alpha', kind: 'worktree' }
  ]
  const sessionMap: Record<string, SessionMapping> = {
    s1: { cwd: '/repo/alpha', source: 'codex' },
    s2: { cwd: '/repo/alpha/src', source: 'claude' }
  }
  const records: Rec[] = [
    // Inside the 30 minute window: the only call the window counters may see.
    [now - 1000, 0, 0, 100, 5000, 900, 1000, 500, 200, 0, 22.2, null, null, null, 900, 40],
    // A day and a half older, from another agent: lifetime only.
    [
      now - 40 * 3_600_000,
      1,
      1,
      300,
      6000,
      800,
      1200,
      700,
      200,
      0,
      21.7,
      null,
      null,
      null,
      2000,
      0
    ]
  ]
  const snapshot = summarize({
    window: '30m',
    now,
    records,
    absorbed: [],
    agents: ['codex', 'claude'],
    sessions: ['s1', 's2'],
    sessionMap,
    workspaces
  })
  const card = snapshot.workspaces[0]
  assert.equal(card.calls, 1)
  assert.equal(card.out, 100)
  assert.equal(card.lifetime.calls, 2)
  assert.equal(card.lifetime.input, 2900)
  assert.equal(card.lifetime.out, 400)
  assert.equal(card.lifetime.cacheRead, 40)
  assert.equal(card.lifetime.agents, 2)
})

test('summarizes a window into workspaces, unassigned calls and coverage', () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const workspaces: WorkspaceRef[] = [
    { id: 'a', name: 'alpha', path: '/repo/alpha', kind: 'folder' },
    { id: 'b', name: 'beta', path: '/repo/beta', kind: 'worktree', branch: 'feat/x' }
  ]
  const sessionMap: Record<string, SessionMapping> = {
    s1: { cwd: '/repo/alpha/src', source: 'codex' },
    s2: { cwd: '/repo/beta', source: 'opencode' },
    s3: { cwd: '/tmp', source: 'claude' },
    s4: { cwd: null, source: 'fallback' }
  }
  const agents = ['codex', 'opencode', 'claude']
  const sessions = ['s1', 's2', 's3', 's4']
  const records: Rec[] = [
    [now - 1000, 0, 0, 100, 5000, 900, 1000, 500, 200, 0, 22.2],
    [now - 2000, 1, 1, 50, 3000, 800, 1200, 700, 200, 0, 21.7],
    [now - 3000, 2, 2, 0, 200, null, null, null, 429, 1, null],
    [now - 4000, 0, 3, 0, 150, null, null, null, 429, 2, null]
  ]
  const snapshot = summarize({
    window: '2d',
    now,
    records,
    absorbed: [[now - 1000, 0, 3]],
    agents,
    sessions,
    sessionMap,
    workspaces
  })
  assert.equal(snapshot.totals.calls, 4)
  assert.equal(snapshot.totals.quota, 1)
  assert.equal(snapshot.totals.overload, 1)
  assert.equal(snapshot.totals.absorbed, 3)
  assert.equal(snapshot.coverage, 0.75)
  assert.equal(snapshot.workspaces.length, 3)
  // The live groups come first; the closed /tmp history sinks below them even with a quota hit.
  assert.equal(snapshot.workspaces[0].name, 'alpha')
  assert.equal(snapshot.workspaces.find((item) => item.name === 'tmp')?.historical, true)
  assert.equal(snapshot.workspaces.find((item) => item.name === 'alpha')?.absorbed, 3)
  assert.equal(snapshot.unassigned?.calls, 1)
  assert.equal(snapshot.unassigned?.overload, 1)
  assert.equal(snapshot.historicalWorkspaces, 1)
  assert.equal(snapshot.historicalCalls, 1)
  assert.equal(snapshot.agents[0].agent, 'codex')
  assert.equal(snapshot.sources.codex, 1)
  assert.equal(snapshot.sources.fallback, 1)
  const groups = snapshot.unassigned
    ? [...snapshot.workspaces, snapshot.unassigned]
    : snapshot.workspaces
  const bucketTotal = groups.reduce(
    (sum, item) => sum + item.sparkline.reduce((a, bin) => a + bin.calls, 0),
    0
  )
  assert.equal(bucketTotal, 4)
  assert.equal(snapshot.workspaces[0].sparkline.length, 48)
  assert.equal(snapshot.events.length, 2)
  assert.equal(snapshot.events[0].kind, 'quota')
  assert.equal(snapshot.events[0].workspaceName, 'tmp')
  assert.equal(snapshot.events[1].kind, 'overload')
  assert.equal(snapshot.totals.otherErrors, 0)
  assert.equal(snapshot.totals.cancelled, 0)

  const day = summarize({
    window: '24h',
    now,
    records: [...records, [now - 2 * 86400_000, 0, 0, 0, 100, null, null, null, 200, 0, null]],
    absorbed: [],
    agents,
    sessions,
    sessionMap,
    workspaces
  })
  assert.equal(day.totals.calls, 4)
})

test('summarizes per-model latency, limits and orders models by call volume', () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const records: Rec[] = [
    [now - 1000, 0, 0, 100, 5000, 900, 1000, 500, 200, 0, 22.2, 'ark', 'gpt-5.3-flash', null],
    [now - 2000, 0, 0, 120, 6000, 1100, 1200, 600, 200, 0, 24, 'ark', 'gpt-5.3-flash', null],
    [now - 3000, 0, 0, 0, 400, null, null, null, 429, 1, null, 'ark', 'gpt-5.3-flash', 'quota'],
    [now - 4000, 1, 1, 80, 4000, 700, 900, 400, 200, 0, 20, 'opencode-go', 'deepseek-v4.1-flash', null],
    [now - 5000, 1, 1, 0, 300, null, null, null, 429, 2, null, 'opencode-go', 'deepseek-v4.1-flash', 'overloaded']
  ]
  const snapshot = summarize({
    window: '2h',
    now,
    records,
    absorbed: [],
    agents: ['codex', 'opencode'],
    sessions: ['s1', 's2'],
    sessionMap: {
      s1: { cwd: '/tmp/a', source: 'codex' },
      s2: { cwd: '/tmp/b', source: 'opencode' }
    },
    workspaces: []
  })
  assert.equal(snapshot.models.length, 2)
  assert.equal(snapshot.models[0].provider, 'ark')
  assert.equal(snapshot.models[0].model, 'gpt-5.3-flash')
  assert.equal(snapshot.models[0].calls, 3)
  assert.equal(snapshot.models[0].success, 2)
  assert.equal(snapshot.models[0].ttftP50, 900)
  assert.equal(snapshot.models[0].ttftP90, 1100)
  assert.equal(snapshot.models[0].durP50, 5000)
  assert.equal(snapshot.models[0].rateP50, 22.2)
  assert.equal(snapshot.models[0].quota, 1)
  assert.equal(snapshot.models[0].overload, 0)
  assert.equal(snapshot.models[0].otherErrors, 0)
  assert.equal(snapshot.models[1].model, 'deepseek-v4.1-flash')
  assert.equal(snapshot.models[1].calls, 2)
  assert.equal(snapshot.models[1].overload, 1)
  assert.equal(snapshot.models[1].ttftP50, 700)
})

test('summarizes the top other-error buckets by status, err prefix and agent', () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const bad = (t: number, agent: number, status: number, message: string): Rec => [
    t,
    agent,
    0,
    0,
    100,
    null,
    null,
    null,
    status,
    0,
    null,
    'opencode-go',
    'deepseek-v4.1-flash',
    message
  ]
  const snapshot = summarize({
    window: '2d',
    now,
    records: [
      bad(now - 1000, 1, 404, 'unknown model deepseek-v4.1-flash'),
      bad(now - 2000, 1, 404, 'unknown model deepseek-v4.1-flash'),
      bad(now - 3000, 1, 404, 'unknown model deepseek-v4.1-flash'),
      bad(now - 4000, 0, 502, 'EOF'),
      bad(now - 5000, 0, 502, 'EOF'),
      bad(now - 6000, 0, 500, 'internal error')
    ],
    absorbed: [],
    agents: ['codex', 'orca'],
    sessions: [],
    sessionMap: {},
    workspaces: []
  })
  assert.equal(snapshot.totals.otherErrors, 6)
  assert.deepEqual(snapshot.totals.otherErrorSources, [
    { status: 404, label: 'unknown model deepseek-v4.1-flash', count: 3, agent: 'orca' },
    { status: 502, label: 'EOF', count: 2, agent: 'codex' }
  ])
})

test('reports first-token latency over the trailing minutes', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0)
  const call = (secondsAgo: number, ttft: number | null, status = 200): Rec => [
    now - secondsAgo * 1000,
    0,
    0,
    10,
    2000,
    ttft,
    null,
    null,
    status,
    0,
    null,
    'ark',
    'm1',
    null
  ]
  const rows = recentTtft(
    [call(30, 800), call(90, 1200), call(200, 2400), call(500, 3000), call(30, null, 502)],
    now
  )
  assert.deepEqual(
    rows.map((row) => [row.minutes, row.calls, row.p50]),
    [
      [2, 2, 800],
      [5, 3, 1200],
      [10, 4, 1200]
    ]
  )
})

test('alerts on overload, slow first tokens and error storms per upstream model', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0)
  const call = (
    minutesAgo: number,
    status: number,
    ttft: number | null,
    limit: number,
    model = 'm1'
  ): Rec => [
    now - minutesAgo * 60_000,
    0,
    0,
    10,
    2000,
    ttft,
    null,
    null,
    status,
    limit,
    null,
    'ark',
    model,
    status === 200 ? null : 'boom'
  ]
  const records: Rec[] = [
    // Overloaded model: 4 of 5 recent calls are upstream 429s.
    call(1, 429, null, 2),
    call(2, 429, null, 2),
    call(3, 429, null, 2),
    call(4, 429, null, 2),
    call(5, 200, 900, 0),
    // Fast baseline a day earlier, slow now.
    ...Array.from({ length: 6 }, (_, index) => call(200 + index, 200, 800, 0, 'm2')),
    call(1, 200, 5200, 0, 'm2'),
    call(2, 200, 6100, 0, 'm2'),
    call(3, 200, 7300, 0, 'm2')
  ]
  const alerts = upstreamAlerts(records, now)
  assert.equal(alerts[0].tone, 'danger')
  assert.match(alerts[0].title, /上游过载/)
  assert.ok(alerts.some((alert) => alert.tone === 'warning' && /变慢/.test(alert.title)))
  assert.equal(upstreamAlerts([call(1, 200, 900, 0)], now).length, 0)
})

test('custom ranges keep only the requested days', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0)
  const day = 86_400_000
  const records: Rec[] = [
    [now - 1 * day, 0, 0, 10, 1000, 200, null, null, 200, 0, 10],
    [now - 3 * day, 0, 0, 10, 1000, 200, null, null, 200, 0, 10]
  ]
  const snapshot = summarize({
    window: 'custom',
    now,
    range: { from: now - 2 * day, to: now },
    records,
    absorbed: [],
    agents: ['codex'],
    sessions: [],
    sessionMap: {},
    workspaces: []
  })
  assert.equal(snapshot.totals.calls, 1)
  assert.equal(snapshot.windowStart, now - 2 * day)
  assert.equal(snapshot.windowEnd, now)
})

test('a 30m window keeps only calls from the last half hour', () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0)
  const records: Rec[] = [
    [now - 29 * 60_000, 0, 0, 10, 1000, 200, null, null, 200, 0, 10],
    [now - 31 * 60_000, 0, 0, 10, 1000, 200, null, null, 200, 0, 10]
  ]
  const snapshot = summarize({
    window: '30m',
    now,
    records,
    absorbed: [],
    agents: ['codex'],
    sessions: [],
    sessionMap: {},
    workspaces: []
  })
  assert.equal(snapshot.totals.calls, 1)
  assert.equal(snapshot.windowStart, now - 30 * 60_000)
  assert.equal(snapshot.windowEnd, now)
})

test('keeps folders without a live workspace as historical groups', () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const records: Rec[] = [
    [now - 1000, 0, 0, 10, 1000, 100, null, null, 200, 0, 10],
    [now - 2000, 0, 1, 20, 1000, 100, null, null, 200, 0, 10],
    [now - 3000, 0, 2, 30, 1000, 100, null, null, 200, 0, 10],
    [now - 4000, 0, 3, 40, 1000, 100, null, null, 200, 0, 10],
    [now - 4500, 0, 5, 15, 1000, 100, null, null, 200, 0, 10],
    [now - 5000, 0, 4, 0, 100, null, null, null, 429, 1, null]
  ]
  const snapshot = summarize({
    window: '2d',
    now,
    records,
    absorbed: [],
    agents: ['codex'],
    sessions: ['s1', 's2', 's3', 's4', 's5', 's6'],
    sessionMap: {
      s1: { cwd: null, folder: 'yuntong-web/提炼skill', source: 'fallback' },
      s2: { cwd: '/live/repo/src', folder: 'yuntong-web/basslet', source: 'codex' },
      s3: { cwd: null, folder: 'other/app', source: 'fallback' },
      s4: { cwd: '/old/feat-x/src', source: 'codex' },
      s5: { cwd: null, source: 'fallback' },
      s6: { cwd: '/old/feat-x/lib', source: 'codex' }
    },
    workspaces: [{ id: 'live', name: 'live-repo', path: '/live/repo', kind: 'folder' }],
    history: [
      { path: '/old/yuntong-web/basslet', name: 'fix/webrtc' },
      { path: '/old/other/app', name: 'Other App' },
      { path: '/old/feat-x', name: 'Old X' }
    ]
  })
  assert.equal(snapshot.workspaces.length, 4)
  assert.equal(snapshot.historicalWorkspaces, 4)
  assert.equal(snapshot.historicalCalls, 5)
  assert.equal(snapshot.unassigned?.calls, 1)
  assert.equal(snapshot.coverage, 5 / 6)
  const names = Object.fromEntries(
    snapshot.workspaces.map((workspace) => [workspace.folder ?? workspace.name, workspace.name])
  )
  assert.equal(names['yuntong-web/提炼skill'], 'yuntong-web/提炼skill')
  assert.equal(names['yuntong-web/basslet'], 'fix/webrtc')
  assert.equal(names['other/app'], 'Other App')
  assert.equal(snapshot.workspaces.find((workspace) => workspace.name === 'Old X')?.calls, 2)
  assert.ok(snapshot.workspaces.every((workspace) => workspace.historical === true))
})

test('sparkline includes the current partial hour', () => {
  const now = Date.UTC(2026, 11, 8, 10, 25, 0)
  const records: Rec[] = [[now - 5 * 60_000, 0, 0, 10, 1000, 500, 600, 400, 200, 0, 20]]
  const snapshot = summarize({
    window: '2d',
    now,
    records,
    absorbed: [],
    agents: ['codex'],
    sessions: ['s1'],
    sessionMap: { s1: { cwd: '/repo/alpha', source: 'codex' } },
    workspaces: [{ id: 'alpha', name: 'alpha', path: '/repo/alpha', kind: 'folder' }]
  })
  const groups = snapshot.unassigned
    ? [...snapshot.workspaces, snapshot.unassigned]
    : snapshot.workspaces
  const bucketTotal = groups.reduce(
    (sum, item) => sum + item.sparkline.reduce((a, bin) => a + bin.calls, 0),
    0
  )
  assert.equal(bucketTotal, 1)
})

test('sorts live workspaces by overload, then quota, then calls', () => {
  const now = Date.UTC(2026, 11, 8, 10, 25, 0)
  const workspaces: WorkspaceRef[] = [
    { id: 'healthy', name: 'healthy', path: '/repo/healthy', kind: 'folder' },
    { id: 'overload', name: 'overload', path: '/repo/overload', kind: 'folder' },
    { id: 'quota', name: 'quota', path: '/repo/quota', kind: 'folder' }
  ]
  const sessions = ['s1', 's2', 's3']
  const sessionMap: Record<string, SessionMapping> = {
    s1: { cwd: '/repo/healthy', source: 'codex' },
    s2: { cwd: '/repo/overload', source: 'codex' },
    s3: { cwd: '/repo/quota', source: 'codex' }
  }
  const records: Rec[] = [
    [now - 1000, 0, 0, 10, 1000, 100, null, null, 200, 0, 10],
    [now - 2000, 0, 1, 0, 100, null, null, null, 429, 2, null],
    [now - 3000, 0, 2, 0, 100, null, null, null, 402, 1, null]
  ]
  const snapshot = summarize({
    window: '2d',
    now,
    records,
    absorbed: [],
    agents: ['codex'],
    sessions,
    sessionMap,
    workspaces
  })
  // Overload (red) is the more urgent signal, so it sorts ahead of quota (yellow).
  assert.deepEqual(
    snapshot.workspaces.map((item) => item.name),
    ['overload', 'quota', 'healthy']
  )
})

test('sinks closed historical workspaces below every live workspace', () => {
  const now = Date.UTC(2026, 11, 8, 10, 25, 0)
  const workspaces: WorkspaceRef[] = [
    { id: 'live', name: 'live', path: '/repo/live', kind: 'folder' }
  ]
  const records: Rec[] = [
    [now - 1000, 0, 0, 10, 1000, 100, null, null, 200, 0, 10],
    [now - 2000, 0, 1, 0, 100, null, null, null, 402, 1, null],
    [now - 3000, 0, 1, 0, 100, null, null, null, 402, 1, null],
    [now - 4000, 0, 1, 0, 100, null, null, null, 402, 1, null]
  ]
  const snapshot = summarize({
    window: '2d',
    now,
    records,
    absorbed: [],
    agents: ['codex'],
    sessions: ['s1', 's2'],
    sessionMap: {
      s1: { cwd: '/repo/live', source: 'codex' },
      s2: { cwd: null, folder: 'yuntong-web/closed', source: 'fallback' }
    },
    workspaces
  })
  assert.deepEqual(
    snapshot.workspaces.map((item) => ({ name: item.name, historical: item.historical === true })),
    [
      { name: 'live', historical: false },
      { name: 'yuntong-web/closed', historical: true }
    ]
  )
})

test('classifies error events, excludes 499 and counts other errors', () => {
  const now = Date.UTC(2026, 11, 8, 10, 25, 0)
  const workspaces: WorkspaceRef[] = [
    { id: 'alpha', name: 'alpha', path: '/repo/alpha', kind: 'folder' }
  ]
  const records: Rec[] = [
    [now - 1000, 0, 0, 0, 100, null, null, null, 402, 1, null, 'ark', 'm1', 'quota out'],
    [now - 2000, 0, 0, 0, 100, null, null, null, 429, 2, null, 'ark', 'm1', 'overloaded'],
    [now - 3000, 0, 0, 0, 100, null, null, null, 500, 0, null, 'ark', 'm1', 'boom'],
    [now - 4000, 0, 0, 0, 100, null, null, null, 499, 0, null, 'ark', 'm1', 'cancelled'],
    [now - 5000, 0, 0, 10, 100, 50, null, null, 200, 0, 10, null, null, null]
  ]
  const snapshot = summarize({
    window: '2d',
    now,
    records,
    absorbed: [],
    agents: ['codex'],
    sessions: ['s1'],
    sessionMap: { s1: { cwd: '/repo/alpha', source: 'codex' } },
    workspaces
  })
  assert.equal(snapshot.events.length, 3)
  assert.deepEqual(
    snapshot.events.map((item) => item.kind),
    ['quota', 'overload', 'other']
  )
  assert.equal(snapshot.events[0].workspaceName, 'alpha')
  assert.equal(snapshot.events[0].provider, 'ark')
  assert.equal(snapshot.events[0].model, 'm1')
  assert.equal(snapshot.events[0].message, 'quota out')
  assert.equal(snapshot.totals.quota, 1)
  assert.equal(snapshot.totals.overload, 1)
  assert.equal(snapshot.totals.otherErrors, 1)
  assert.equal(snapshot.totals.cancelled, 1)
})

test('stores provider/model on every record and message only for errors', () => {
  const event = {
    t: 1,
    agent: 'codex',
    session: 's1',
    out: 0,
    input: 0,
    cacheRead: 0,
    ms: 100,
    ttft: null,
    firstText: null,
    firstReasoning: null,
    status: 500,
    provider: 'ark',
    model: 'm1',
    err: `line one\nline two ${'x'.repeat(300)}`,
    errType: ''
  }
  const rec = encodeEvent(event, new Map(), new Map())
  assert.equal(rec[PROVIDER], 'ark')
  assert.equal(rec[MODEL], 'm1')
  assert.equal((rec[MESSAGE] ?? '').length, 200)
  assert.ok(!(rec[MESSAGE] ?? '').includes('\n'))

  const ok = encodeEvent({ ...event, status: 200, err: '' }, new Map(), new Map())
  assert.equal(ok[PROVIDER], 'ark')
  assert.equal(ok[MODEL], 'm1')
  assert.equal(ok[MESSAGE], null)

  const cancelled = encodeEvent({ ...event, status: 499 }, new Map(), new Map())
  assert.equal(cancelled[PROVIDER], 'ark')
  assert.equal(cancelled[MESSAGE], null)
})
