// Pure aggregation: parse one log line, classify limits, match sessions to workspaces and
// turn compact records into the snapshot the panel draws. No Node or Orca APIs here, so it is
// directly unit-testable.
import type {
  AgentCount,
  ErrorEvent,
  ModelStats,
  OtherErrorSource,
  RecentTtft,
  SourceCounts,
  SparkBin,
  StatsSnapshot,
  StatsTotals,
  UpstreamAlert,
  WindowKey,
  WorkspaceStats
} from './protocol'

const OTHER_ERROR_LABEL = 40

/** Top two "other" error buckets, each labelled by the agent that caused most of it. */
export function otherErrorSources(
  buckets: ReadonlyMap<
    string,
    { status: number; label: string; count: number; agents: Map<string, number> }
  >,
  limit = 2
): OtherErrorSource[] {
  return [...buckets.values()]
    .map((bucket) => ({
      status: bucket.status,
      label: bucket.label,
      count: bucket.count,
      agent:
        [...bucket.agents.entries()].sort(
          (left, right) => right[1] - left[1] || left[0].localeCompare(right[0])
        )[0]?.[0] ?? 'unknown'
    }))
    .sort(
      (left, right) =>
        right.count - left.count ||
        left.status - right.status ||
        left.label.localeCompare(right.label)
    )
    .slice(0, limit)
}

/** Compact stored record; null means the log line did not carry the field. */
export type Rec = [
  t: number,
  agent: number,
  session: number,
  out: number,
  ms: number | null,
  ttft: number | null,
  firstText: number | null,
  firstReasoning: number | null,
  status: number,
  limit: number,
  rate: number | null,
  provider?: string | null,
  model?: string | null,
  message?: string | null,
  /** Prompt tokens; absent on records written by earlier state versions, read as 0. */
  input?: number | null,
  /** Prompt tokens the provider served from cache; kept apart from input. */
  cacheRead?: number | null
]

export const T = 0
export const AGENT = 1
export const SESSION = 2
export const OUT = 3
export const MS = 4
export const TTFT = 5
export const FIRST_TEXT = 6
export const FIRST_REASONING = 7
export const STATUS = 8
export const LIMIT = 9
export const RATE = 10
export const PROVIDER = 11
export const MODEL = 12
export const MESSAGE = 13
export const INPUT = 14
export const CACHE_READ = 15

export const LIMIT_NONE = 0
export const LIMIT_QUOTA = 1
export const LIMIT_OVERLOAD = 2
export const LIMIT_OTHER_429 = 3

export type LimitKind = 'quota' | 'overload' | 'other429' | null

export interface UsageEvent {
  t: number
  agent: string
  session: string | null
  out: number
  input: number
  cacheRead: number
  ms: number | null
  ttft: number | null
  firstText: number | null
  firstReasoning: number | null
  status: number
  provider: string
  model: string
  err: string
  errType: string
}

export interface AbsorbedEvent {
  t: number
  session: string | null
  count: number
}

export interface WorkspaceRef {
  id: string
  name: string
  project?: string | null
  branch?: string | null
  path: string
  kind: 'worktree' | 'folder' | 'ambiguous'
  /** True when this is a folder/cwd group built from history, not a live workspace. */
  historical?: boolean
  /** Routing folder (last two cwd segments) behind a historical group. */
  folder?: string | null
}

export interface WorktreeHistoryEntry {
  path: string
  name: string
}

export interface SessionMapping {
  cwd: string | null
  source: 'codex' | 'opencode' | 'claude' | 'fallback'
  /** cwd's last two segments, from the most recent routing record that carried one. */
  folder?: string | null
  at?: number
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Quota first: a 429 whose text says the free/subscription quota ran out is a quota problem,
 * not upstream overload. Only then 429 overload text, and every other 429 counts as "other".
 */
export function classifyLimit(
  status: number,
  errType: string | null | undefined,
  err: string | null | undefined
): LimitKind {
  const text = (err ?? '').toLowerCase()
  const type = (errType ?? '').toLowerCase()
  const failed = status !== 200
  if (
    status === 402 ||
    (failed &&
      (type === 'freeusagelimiterror' ||
        text.includes('free usage limit reached') ||
        text.includes('usage limit exceeded') ||
        text.includes('insufficient account funds') ||
        (text.includes('subscription') && (text.includes('ended') || text.includes('required'))) ||
        text.includes('quota') ||
        text.includes('insufficient')))
  ) {
    return 'quota'
  }
  if (
    status === 429 &&
    (text.includes('overloaded') ||
      text.includes('at capacity') ||
      text.includes('prefill_cap_refused') ||
      text.includes('rate limit') ||
      text.includes('too many requests'))
  ) {
    return 'overload'
  }
  if (status === 429) return 'other429'
  return null
}

export function limitCode(kind: LimitKind): number {
  if (kind === 'quota') return LIMIT_QUOTA
  if (kind === 'overload') return LIMIT_OVERLOAD
  if (kind === 'other429') return LIMIT_OTHER_429
  return LIMIT_NONE
}

export function parseUsageLine(line: string): UsageEvent | null {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const t = typeof raw.t === 'string' ? Date.parse(raw.t) : Number.NaN
  if (!Number.isFinite(t)) return null
  const agent = typeof raw.agent === 'string' && raw.agent ? raw.agent : 'unknown'
  const status = num(raw.status) ?? 0
  const session = typeof raw.session === 'string' && raw.session ? raw.session : null
  return {
    t,
    agent,
    session,
    out: num(raw.out) ?? 0,
    input: num(raw.in) ?? 0,
    cacheRead: num(raw.cache_read) ?? 0,
    ms: num(raw.ms),
    ttft: num(raw.ttft_ms),
    firstText: num(raw.first_text_ms),
    firstReasoning: num(raw.first_reasoning_ms),
    status,
    provider:
      typeof raw.provider === 'string' && raw.provider
        ? raw.provider
        : typeof raw.served === 'string' && raw.served
          ? raw.served
          : '',
    model:
      typeof raw.model === 'string' && raw.model
        ? raw.model
        : typeof raw.served === 'string' && raw.served
          ? raw.served
          : '',
    err: typeof raw.err === 'string' ? raw.err : '',
    errType: typeof raw.err_type === 'string' ? raw.err_type : ''
  }
}

export function encodeEvent(
  event: UsageEvent,
  agentIndex: Map<string, number>,
  sessionIndex: Map<string, number>
): Rec {
  let agent = agentIndex.get(event.agent)
  if (agent === undefined) {
    agent = agentIndex.size
    agentIndex.set(event.agent, agent)
  }
  let session = -1
  if (event.session) {
    const found = sessionIndex.get(event.session)
    if (found === undefined) {
      session = sessionIndex.size
      sessionIndex.set(event.session, session)
    } else {
      session = found
    }
  }
  const limit = limitCode(classifyLimit(event.status, event.errType, event.err))

  let rate: number | null = null
  if (event.status === 200 && event.out > 0 && event.ms !== null) {
    const startedAt = event.firstReasoning ?? event.ttft
    const denominator = startedAt === null ? event.ms : event.ms - startedAt
    if (denominator > 0) rate = Math.round((event.out / (denominator / 1000)) * 10) / 10
  }

  return [
    event.t,
    agent,
    session,
    event.out,
    event.ms,
    event.ttft,
    event.firstText,
    event.firstReasoning,
    event.status,
    limit,
    rate,
    event.provider || null,
    event.model || null,
    event.status === 200 || event.status === 499
      ? null
      : event.err.replace(/\s+/g, ' ').trim().slice(0, 200),
    event.input,
    event.cacheRead
  ]
}

export interface RoutingRecord {
  t: number
  session: string | null
  folder: string | null
  absorbed: number
}

export function parseRoutingRecord(line: string): RoutingRecord | null {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const t =
    typeof raw.time === 'string'
      ? Date.parse(raw.time)
      : typeof raw.t === 'string'
        ? Date.parse(raw.t)
        : Number.NaN
  if (!Number.isFinite(t)) return null
  const tries = Array.isArray(raw.tries) ? (raw.tries as Record<string, unknown>[]) : []
  let absorbed = 0
  for (let i = 0; i < tries.length - 1; i += 1) {
    const status = tries[i]?.status
    if (status === 429 || status === 402) absorbed += 1
  }
  const session = typeof raw.session === 'string' && raw.session ? raw.session : null
  const folder = typeof raw.folder === 'string' && raw.folder ? raw.folder : null
  return { t, session, folder, absorbed }
}

export function parseRoutingLine(
  line: string
): { t: number; session: string | null; absorbed: number } | null {
  const record = parseRoutingRecord(line)
  if (!record || record.absorbed === 0) return null
  return { t: record.t, session: record.session, absorbed: record.absorbed }
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[index]
}

export function p50p90(values: readonly number[]): { p50: number | null; p90: number | null } {
  if (values.length === 0) return { p50: null, p90: null }
  const sorted = [...values].sort((a, b) => a - b)
  return {
    p50: Math.round(percentile(sorted, 0.5) ?? 0),
    p90: Math.round(percentile(sorted, 0.9) ?? 0)
  }
}

function normalizePath(value: string): string {
  const trimmed = value.replace(/\/+$/, '')
  return trimmed || '/'
}

function isInside(cwd: string, root: string): boolean {
  if (root === '/') return cwd.startsWith('/')
  return cwd === root || cwd.startsWith(`${root}/`)
}

/** Longest path prefix wins, so a worktree beats the repository folder that contains it. */
export function matchWorkspace(
  cwd: string | null,
  workspaces: readonly WorkspaceRef[]
): WorkspaceRef | null {
  if (!cwd) return null
  const target = normalizePath(cwd)
  let best: WorkspaceRef | null = null
  let bestLength = -1
  for (const workspace of workspaces) {
    const root = normalizePath(workspace.path)
    if (!isInside(target, root)) continue
    if (root.length > bestLength) {
      best = workspace
      bestLength = root.length
    }
  }
  return best
}

/**
 * Routing folders hold a cwd's last two segments. Match every workspace whose path ends with
 * that suffix; exactly one is a clean hit, more than one is left for the caller to show as
 * ambiguous rather than guessing.
 */
export function matchFolder(
  folder: string | null | undefined,
  workspaces: readonly WorkspaceRef[]
): WorkspaceRef[] {
  if (!folder) return []
  const suffix = `/${normalizePath(folder).replace(/^\/+/, '')}`
  const seen = new Set<string>()
  const matches: WorkspaceRef[] = []
  for (const workspace of workspaces) {
    const root = normalizePath(workspace.path)
    if (!root.endsWith(suffix)) continue
    if (seen.has(root)) continue
    seen.add(root)
    matches.push(workspace)
  }
  return matches
}

function tailFolder(value: string): string {
  const parts = normalizePath(value).split('/').filter(Boolean)
  return parts.slice(-2).join('/') || value
}

/**
 * Worktree history is keyed by full path. A routing folder is only the cwd's last two
 * segments, so match it as a path suffix and use the recorded display name when it has one.
 */
export function labelForFolder(
  folder: string,
  history: readonly WorktreeHistoryEntry[]
): { name: string; path: string } {
  const suffix = `/${normalizePath(folder).replace(/^\/+/, '')}`
  let match: WorktreeHistoryEntry | null = null
  let ambiguous = false
  for (const entry of history) {
    if (!entry.name) continue
    if (!normalizePath(entry.path).endsWith(suffix)) continue
    if (!match) {
      match = entry
    } else if (match.name !== entry.name) {
      // The same two-segment folder can survive under different worktree paths. When their
      // display names disagree, show the folder text instead of picking one arbitrarily.
      ambiguous = true
      break
    }
  }
  return ambiguous || !match ? { name: folder, path: '' } : { name: match.name, path: match.path }
}

/** Match a cwd against history with the same longest-prefix rule as live workspaces. */
export function labelForCwd(
  cwd: string,
  history: readonly WorktreeHistoryEntry[]
): { name: string; path: string } {
  const target = normalizePath(cwd)
  let best: WorktreeHistoryEntry | null = null
  let bestLength = -1
  for (const entry of history) {
    if (!entry.name) continue
    const root = normalizePath(entry.path)
    if (!isInside(target, root)) continue
    if (root.length > bestLength) {
      best = entry
      bestLength = root.length
    }
  }
  return best ? { name: best.name, path: best.path } : { name: tailFolder(cwd), path: cwd }
}

interface Accumulator {
  ref: WorkspaceRef | null
  calls: number
  success: number
  out: number
  /** All-time counters, filled from every record before the window filter. */
  lifetime: { calls: number; input: number; out: number; cacheRead: number; agents: Set<string> }
  quota: number
  overload: number
  other429: number
  otherErrors: number
  cancelled: number
  absorbed: number
  ttft: number[]
  firstText: number[]
  dur: number[]
  rate: number[]
  sparkline: SparkBin[]
}

function emptyAccumulator(ref: WorkspaceRef | null): Accumulator {
  return {
    ref,
    calls: 0,
    success: 0,
    out: 0,
    lifetime: { calls: 0, input: 0, out: 0, cacheRead: 0, agents: new Set<string>() },
    quota: 0,
    overload: 0,
    other429: 0,
    otherErrors: 0,
    cancelled: 0,
    absorbed: 0,
    ttft: [],
    firstText: [],
    dur: [],
    rate: [],
    sparkline: emptySparkline()
  }
}

function emptySparkline(): SparkBin[] {
  return Array.from({ length: SPARK_BINS }, () => ({ calls: 0, quota: 0, overload: 0 }))
}

function addRecord(acc: Accumulator, rec: Rec, bin: number): void {
  acc.calls += 1
  const bucket = acc.sparkline[bin]
  if (bucket) {
    bucket.calls += 1
    if (rec[LIMIT] === LIMIT_QUOTA) bucket.quota += 1
    else if (rec[LIMIT] === LIMIT_OVERLOAD) bucket.overload += 1
  }
  if (rec[STATUS] === 200) acc.success += 1
  acc.out += rec[OUT] ?? 0
  if (rec[LIMIT] === LIMIT_QUOTA) acc.quota += 1
  else if (rec[LIMIT] === LIMIT_OVERLOAD) acc.overload += 1
  else if (rec[LIMIT] === LIMIT_OTHER_429) acc.other429 += 1
  if (rec[STATUS] === 499) acc.cancelled += 1
  else if (rec[STATUS] !== 200 && rec[LIMIT] !== LIMIT_QUOTA && rec[LIMIT] !== LIMIT_OVERLOAD)
    acc.otherErrors += 1
  if (rec[TTFT] !== null) acc.ttft.push(rec[TTFT])
  if (rec[FIRST_TEXT] !== null) acc.firstText.push(rec[FIRST_TEXT])
  if (rec[MS] !== null) acc.dur.push(rec[MS])
  if (rec[RATE] !== null) acc.rate.push(rec[RATE])
}

function finish(acc: Accumulator): WorkspaceStats {
  const ttft = p50p90(acc.ttft)
  const dur = p50p90(acc.dur)
  return {
    id: acc.ref?.id ?? '',
    name: acc.ref?.name ?? '未归属',
    project: acc.ref?.project ?? null,
    branch: acc.ref?.branch ?? null,
    path: acc.ref?.path ?? '',
    kind: acc.ref?.kind ?? 'unassigned',
    historical: acc.ref?.historical === true,
    folder: acc.ref?.folder ?? null,
    ambiguous: acc.ref?.kind === 'ambiguous',
    calls: acc.calls,
    success: acc.success,
    out: acc.out,
    lifetime: {
      calls: acc.lifetime.calls,
      input: acc.lifetime.input,
      out: acc.lifetime.out,
      cacheRead: acc.lifetime.cacheRead,
      agents: acc.lifetime.agents.size
    },
    ttftP50: ttft.p50,
    ttftP90: ttft.p90,
    firstTextP50: p50p90(acc.firstText).p50,
    durP50: dur.p50,
    durP90: dur.p90,
    rateP50: acc.rate.length
      ? Math.round(((percentile([...acc.rate].sort((a, b) => a - b), 0.5) ?? 0) as number) * 10) / 10
      : null,
    quota: acc.quota,
    overload: acc.overload,
    other429: acc.other429,
    absorbed: acc.absorbed,
    sparkline: acc.sparkline
  }
}

export interface SummarizeInput {
  window: WindowKey
  now: number
  records: readonly Rec[]
  absorbed: readonly (readonly [number, number, number])[]
  agents: readonly string[]
  sessions: readonly string[]
  sessionMap: Readonly<Record<string, SessionMapping>>
  workspaces: readonly WorkspaceRef[]
  /** `orca-usage-worktree-history.json`: full path -> display name for old worktrees. */
  history?: readonly WorktreeHistoryEntry[]
  /** Custom day range in epoch ms (inclusive start, exclusive end); used by window 'custom'. */
  range?: { from: number; to: number }
}

const HOUR = 3_600_000
export const SPARK_BINS = 48
export const RECENT_TTFT_MINUTES = [2, 5, 10] as const
export const MODEL_LIMIT = 12
export const ALERT_WINDOW_MS = 10 * 60_000
export const BASELINE_WINDOW_MS = 24 * HOUR

function formatDelay(value: number): string {
  if (value < 1000) return `${Math.round(value)}ms`
  if (value < 10_000) return `${(value / 1000).toFixed(2)}s`
  return `${(value / 1000).toFixed(1)}s`
}

/** p50/p90 first-token latency over the trailing minutes, ignoring calls without a TTFT. */
export function recentTtft(
  records: readonly Rec[],
  now: number,
  minutes: readonly number[] = RECENT_TTFT_MINUTES
): RecentTtft[] {
  return minutes.map((span) => {
    const from = now - span * 60_000
    const values: number[] = []
    for (const record of records) {
      if (record[T] < from || record[T] > now) continue
      if (record[STATUS] !== 200) continue
      const ttft = record[TTFT]
      if (ttft !== null) values.push(ttft)
    }
    const { p50, p90 } = p50p90(values)
    return { minutes: span, calls: values.length, p50, p90 }
  })
}

interface UpstreamBucket {
  calls: number
  overload: number
  errors: number
  ttft: number[]
  baseline: number[]
}

/**
 * Turns the last ten minutes into plain-language advice: which upstream model is overloaded,
 * slower than its own 24h baseline, or failing often enough to be worth re-routing.
 */
export function upstreamAlerts(
  records: readonly Rec[],
  now: number,
  limit = 3
): UpstreamAlert[] {
  const buckets = new Map<string, UpstreamBucket>()
  for (const record of records) {
    const t = record[T]
    if (t > now || t < now - BASELINE_WINDOW_MS) continue
    const provider = record[PROVIDER] ?? ''
    const model = record[MODEL] ?? ''
    if (!provider && !model) continue
    const key = `${provider}\u0000${model}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { calls: 0, overload: 0, errors: 0, ttft: [], baseline: [] }
      buckets.set(key, bucket)
    }
    const status = record[STATUS]
    if (status === 200 && record[TTFT] !== null) bucket.baseline.push(record[TTFT]!)
    if (t < now - ALERT_WINDOW_MS) continue
    bucket.calls += 1
    if (status === 200 && record[TTFT] !== null) bucket.ttft.push(record[TTFT]!)
    if (record[LIMIT] === LIMIT_OVERLOAD) bucket.overload += 1
    if (status !== 200 && status !== 499) bucket.errors += 1
  }

  const alerts: Array<UpstreamAlert & { calls: number }> = []
  for (const [key, bucket] of buckets) {
    if (bucket.calls < 3) continue
    const [provider, model] = key.split('\u0000')
    const name = `${provider || '未知供应商'} / ${model || '未知模型'}`
    const share = (value: number) => `${Math.round((value / bucket.calls) * 100)}%`
    if (bucket.overload >= 3 || bucket.overload / bucket.calls >= 0.2) {
      alerts.push({
        tone: 'danger',
        title: `${name} 上游过载`,
        detail: `最近 10 分钟 ${bucket.overload} 次过载（占 ${share(bucket.overload)}），建议切换 API 路由`,
        provider,
        model,
        calls: bucket.calls
      })
    }
    const recent = p50p90(bucket.ttft).p50
    const baseline = p50p90(bucket.baseline).p50
    if (recent !== null && baseline !== null && recent >= 3000 && recent >= baseline * 1.8) {
      alerts.push({
        tone: 'warning',
        title: `${name} 首 token 变慢`,
        detail: `最近 10 分钟 p50 ${formatDelay(recent)}，是 24 小时基线 ${formatDelay(baseline)} 的 ${(recent / baseline).toFixed(1)} 倍`,
        provider,
        model,
        calls: bucket.calls
      })
    }
    if (bucket.errors >= 3 && bucket.errors / bucket.calls >= 0.2) {
      alerts.push({
        tone: 'warning',
        title: `${name} 错误偏多`,
        detail: `最近 10 分钟 ${bucket.errors} 次失败（占 ${share(bucket.errors)}），建议检查或切换路由`,
        provider,
        model,
        calls: bucket.calls
      })
    }
  }
  return alerts
    .sort(
      (left, right) =>
        (left.tone === right.tone ? 0 : left.tone === 'danger' ? -1 : 1) ||
        right.calls - left.calls ||
        left.title.localeCompare(right.title)
    )
    .slice(0, limit)
    .map(({ calls: _calls, ...alert }) => alert)
}

const WINDOW_MS: Record<Exclude<WindowKey, 'custom'>, number> = {
  '30m': 30 * 60_000,
  '1h': HOUR,
  '2h': 2 * HOUR,
  '5h': 5 * HOUR,
  '24h': 24 * HOUR,
  '2d': 2 * 24 * HOUR
}

export function summarize(input: SummarizeInput): StatsSnapshot {
  const { window, now, records, agents, sessions, sessionMap, workspaces } = input
  const history = input.history ?? []
  const range = input.range
  const cut = window === 'custom' && range ? range.from : now - WINDOW_MS[window as Exclude<WindowKey, 'custom'>]
  const end = window === 'custom' && range ? range.to : now
  // End at the current hour so the newest partial hour is visible; starting at "now - 7d"
  // floored to the hour silently dropped up to an hour of the freshest calls.
  const span = end - cut
  const binMs = span > 0 ? span / SPARK_BINS : 1
  const binOf = (t: number) =>
    Math.min(SPARK_BINS - 1, Math.max(0, Math.floor((t - cut) / binMs)))

  type Resolution = {
    ref: WorkspaceRef | null
    folder?: string | null
    ambiguous?: boolean
    source: SessionMapping['source'] | 'routing'
  }

  const keyOf = (session: string | null): Resolution => {
    if (!session) return { ref: null, source: 'fallback' }
    const mapping = sessionMap[session]
    if (!mapping) return { ref: null, source: 'fallback' }
    if (mapping.folder) {
      const matches = matchFolder(mapping.folder, workspaces)
      if (matches.length === 1) return { ref: matches[0], source: 'routing' }
      if (matches.length > 1) {
        return { ref: null, folder: mapping.folder, ambiguous: true, source: 'routing' }
      }
      // A folder is the grouping key: do not fall through to the session cwd, or many
      // deleted worktrees that share one repository cwd collapse into that repository.
      const label = labelForFolder(mapping.folder, history)
      return {
        ref: {
          id: `folder:${mapping.folder}`,
          name: label.name,
          project: null,
          branch: null,
          path: label.path,
          kind: 'folder',
          historical: true,
          folder: mapping.folder
        },
        folder: mapping.folder,
        source: 'routing'
      }
    }
    if (!mapping.cwd) return { ref: null, source: mapping.source }
    const byCwd = matchWorkspace(mapping.cwd, workspaces)
    if (byCwd) return { ref: byCwd, source: mapping.source }
    const label = labelForCwd(mapping.cwd, history)
    return {
      ref: {
        // Group every cwd under the same historical worktree instead of emitting one
        // identically named card per subdirectory.
        id: `cwd:${label.path || mapping.cwd}`,
        name: label.name,
        project: null,
        branch: null,
        path: label.path,
        kind: 'folder',
        historical: true
      },
      source: mapping.source
    }
  }

  const cache = new Map<string, Resolution>()
  const resolve = (session: string | null) => {
    const key = session ?? '\u0000none'
    let value = cache.get(key)
    if (!value) {
      value = keyOf(session)
      cache.set(key, value)
    }
    return value
  }

  const groups = new Map<string, Accumulator>()
  const unassigned = emptyAccumulator(null)
  const total = emptyAccumulator(null)
  const sourceCounts: SourceCounts = {
    routing: 0,
    codex: 0,
    opencode: 0,
    claude: 0,
    fallback: 0
  }
  const agentCounts = new Map<string, number>()
  const modelGroups = new Map<string, Accumulator>()
  const events: ErrorEvent[] = []
  let ambiguousCalls = 0
  let snapshotAt = 0
  const errorBuckets = new Map<
    string,
    { status: number; label: string; count: number; agents: Map<string, number> }
  >()

  const groupKeyOf = (resolved: Resolution): string | null => {
    if (resolved.ref) return resolved.ref.id
    if (resolved.ambiguous) return `folder:${resolved.folder ?? ''}`
    return null
  }
  const groupOf = (resolved: Resolution): Accumulator | null => {
    const key = groupKeyOf(resolved)
    if (!key) return null
    let acc = groups.get(key)
    if (!acc) {
      const ref: WorkspaceRef =
        resolved.ref ??
        ({
          id: key,
          name: resolved.folder || '未知 folder',
          project: null,
          branch: null,
          path: '',
          kind: 'ambiguous',
          folder: resolved.folder ?? null
        } satisfies WorkspaceRef)
      acc = emptyAccumulator(ref)
      groups.set(key, acc)
    }
    return acc
  }

  for (const rec of records) {
    const t = rec[T]
    if (t > snapshotAt) snapshotAt = t
    const session = rec[SESSION] >= 0 ? (sessions[rec[SESSION]] ?? null) : null
    const resolved = resolve(session)
    const agent = agents[rec[AGENT]] ?? 'unknown'

    // Lifetime totals ignore the window on purpose: the card answers "how much has this
    // worktree used in total", so every agent session ever mapped to it is folded in here,
    // before the window filter drops the record below.
    const lifetime = groupOf(resolved) ?? unassigned
    lifetime.lifetime.calls += 1
    lifetime.lifetime.input += rec[INPUT] ?? 0
    lifetime.lifetime.out += rec[OUT] ?? 0
    lifetime.lifetime.cacheRead += rec[CACHE_READ] ?? 0
    lifetime.lifetime.agents.add(agent)

    if (t < cut || t >= end) continue
    const bin = binOf(t)

    agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1)
    sourceCounts[resolved.source] += 1
    if (rec[PROVIDER] || rec[MODEL]) {
      const modelKey = `${rec[PROVIDER] ?? ''}\u0000${rec[MODEL] ?? ''}`
      let model = modelGroups.get(modelKey)
      if (!model) {
        model = emptyAccumulator(null)
        modelGroups.set(modelKey, model)
      }
      addRecord(model, rec, bin)
    }

    if (
      rec[STATUS] !== 200 &&
      rec[STATUS] !== 499 &&
      rec[LIMIT] !== LIMIT_QUOTA &&
      rec[LIMIT] !== LIMIT_OVERLOAD
    ) {
      const label = (rec[MESSAGE] ?? '').trim().replace(/\s+/g, ' ').slice(0, OTHER_ERROR_LABEL)
      const key = `${rec[STATUS]}\u0000${label}`
      const bucket =
        errorBuckets.get(key) ??
        { status: rec[STATUS], label, count: 0, agents: new Map<string, number>() }
      bucket.count += 1
      bucket.agents.set(agent, (bucket.agents.get(agent) ?? 0) + 1)
      errorBuckets.set(key, bucket)
    }

    if (rec[STATUS] !== 200 && rec[STATUS] !== 499) {
      events.push({
        t,
        workspaceId: resolved.ref?.id ?? (resolved.folder ? `folder:${resolved.folder}` : ''),
        workspaceName:
          resolved.ref?.name ??
          (resolved.ambiguous ? (resolved.folder ?? '未归属') : '未归属'),
        agent,
        provider: rec[PROVIDER] ?? '',
        model: rec[MODEL] ?? '',
        kind:
          rec[LIMIT] === LIMIT_QUOTA
            ? 'quota'
            : rec[LIMIT] === LIMIT_OVERLOAD
              ? 'overload'
              : 'other',
        status: rec[STATUS],
        message: rec[MESSAGE] ?? ''
      })
    }

    addRecord(total, rec, bin)
    const group = groupOf(resolved)
    if (!group) {
      addRecord(unassigned, rec, bin)
    } else {
      if (resolved.ambiguous) ambiguousCalls += 1
      addRecord(group, rec, bin)
    }

  }

  for (const [t, sessionIndex, count] of input.absorbed) {
    if (t < cut || t >= end) continue
    const session = sessionIndex >= 0 ? (sessions[sessionIndex] ?? null) : null
    const resolved = resolve(session)
    total.absorbed += count
    const group = groupOf(resolved)
    if (group) {
      group.absorbed += count
    } else {
      unassigned.absorbed += count
    }
  }

  const totals: StatsTotals = (() => {
    const ttft = p50p90(total.ttft)
    const dur = p50p90(total.dur)
    const sortedRate = [...total.rate].sort((a, b) => a - b)
    return {
      calls: total.calls,
      success: total.success,
      okRate: total.calls ? total.success / total.calls : 0,
      out: total.out,
      ttftP50: ttft.p50,
      ttftP90: ttft.p90,
      firstTextP50: p50p90(total.firstText).p50,
      durP50: dur.p50,
      durP90: dur.p90,
      rateP50:
        sortedRate.length > 0
          ? Math.round(((percentile(sortedRate, 0.5) ?? 0) as number) * 10) / 10
          : null,
      quota: total.quota,
      overload: total.overload,
      other429: total.other429,
      otherErrors: total.otherErrors,
      cancelled: total.cancelled,
      absorbed: total.absorbed,
      otherErrorSources: otherErrorSources(errorBuckets)
    }
  })()

  const workspaceStats = [...groups.values()]
    .filter((acc) => acc.calls > 0 || acc.absorbed > 0)
    .map(finish)
    .sort((a, b) => {
      // Live workspaces always outrank closed history: the person is working in them now.
      // Health and volume only order the cards inside each of those two blocks.
      const closed = (workspace: WorkspaceStats) => (workspace.historical === true ? 1 : 0)
      const health = (workspace: WorkspaceStats) =>
        workspace.overload > 0 ? 2 : workspace.quota > 0 ? 1 : 0
      return (
        closed(a) - closed(b) ||
        health(b) - health(a) ||
        b.calls - a.calls ||
        a.name.localeCompare(b.name)
      )
    })
  const historicalGroups = workspaceStats.filter((workspace) => workspace.historical === true)
  const historicalCalls = historicalGroups.reduce((sum, workspace) => sum + workspace.calls, 0)
  const agentList: AgentCount[] = [...agentCounts.entries()]
    .map(([agent, calls]) => ({ agent, calls }))
    .sort((a, b) => b.calls - a.calls)
  const modelList: ModelStats[] = [...modelGroups.entries()]
    .map(([key, acc]) => {
      const [provider, model] = key.split('\u0000')
      const stats = finish(acc)
      return {
        provider,
        model,
        calls: stats.calls,
        success: stats.success,
        out: stats.out,
        ttftP50: stats.ttftP50,
        ttftP90: stats.ttftP90,
        durP50: stats.durP50,
        rateP50: stats.rateP50,
        quota: stats.quota,
        overload: stats.overload,
        otherErrors: acc.otherErrors
      }
    })
    .sort(
      (a, b) =>
        b.calls - a.calls ||
        `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`)
    )
    .slice(0, MODEL_LIMIT)

  return {
    window,
    generatedAt: now,
    windowStart: cut,
    windowEnd: end,
    snapshotAt,
    totals,
    workspaces: workspaceStats,
    unassigned: unassigned.calls > 0 || unassigned.absorbed > 0 ? finish(unassigned) : null,
    agents: agentList,
    models: modelList,
    sources: sourceCounts,
    coverage: total.calls ? (total.calls - unassigned.calls) / total.calls : 0,
    historicalWorkspaces: historicalGroups.length,
    historicalCalls,
    ambiguousCalls,
    events: events.sort((a, b) => b.t - a.t).slice(0, 50),
    recentTtft: recentTtft(records, now),
    alerts: upstreamAlerts(records, now),
    dataVersion: 0
  }
}
