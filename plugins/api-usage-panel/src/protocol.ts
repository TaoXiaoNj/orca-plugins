// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type WindowKey = '30m' | '1h' | '2h' | '5h' | '24h' | '2d' | 'custom'

/** First-token latency over the last few minutes, independent of the selected tab. */
export interface RecentTtft {
  minutes: number
  calls: number
  p50: number | null
  p90: number | null
}

/** A plain-language warning about one upstream provider/model. */
export interface UpstreamAlert {
  tone: 'danger' | 'warning'
  title: string
  detail: string
  provider: string
  model: string
}

export interface StatsTotals {
  calls: number
  success: number
  okRate: number
  out: number
  ttftP50: number | null
  ttftP90: number | null
  firstTextP50: number | null
  durP50: number | null
  durP90: number | null
  rateP50: number | null
  quota: number
  overload: number
  other429: number
  /** Non-200, non-499 calls outside quota/overload (including other 429s). */
  otherErrors: number
  /** Status 499: the user cancelled; counted, but not an error and never an event. */
  cancelled: number
  absorbed: number
  /** Top other-error buckets in this window, by status + err prefix, biggest first. */
  otherErrorSources: OtherErrorSource[]
}

export interface OtherErrorSource {
  status: number
  /** First 40 characters of the error text, or '' when the log line has none. */
  label: string
  count: number
  /** The agent that produced most of this bucket. */
  agent: string
}

export type ErrorEventKind = 'quota' | 'overload' | 'other'

export interface ErrorEvent {
  t: number
  workspaceId: string
  workspaceName: string
  agent: string
  provider: string
  model: string
  kind: ErrorEventKind
  status: number
  /** Error text, trimmed to 200 characters; the panel can expand it from the 100-char preview. */
  message: string
}

export interface WorkspaceStats {
  id: string
  name: string
  project: string | null
  branch: string | null
  path: string
  kind: 'worktree' | 'folder' | 'unassigned' | 'ambiguous'
  /** A routing folder group that no longer matches a live Orca workspace. */
  historical?: boolean
  /** Routing folder (cwd's last two segments) when that is how the session was mapped. */
  folder?: string | null
  /** The folder suffix matched more than one workspace; it is shown separately, unguessed. */
  ambiguous?: boolean
  calls: number
  success: number
  out: number
  ttftP50: number | null
  ttftP90: number | null
  firstTextP50: number | null
  durP50: number | null
  durP90: number | null
  rateP50: number | null
  quota: number
  overload: number
  other429: number
  absorbed: number
  /** All-time totals for this worktree, independent of the selected window. */
  lifetime: WorkspaceLifetime
  /** 48 buckets covering exactly the selected window, oldest first. */
  sparkline: SparkBin[]
}

/** Everything ever recorded for one worktree, every agent session included. */
export interface WorkspaceLifetime {
  calls: number
  input: number
  out: number
  /** Prompt tokens the provider served from its cache (billed differently, never added to input). */
  cacheRead: number
  /** Distinct agents seen: a worktree keeps its sub-agent sessions in the same total. */
  agents: number
}

export interface SparkBin {
  calls: number
  quota: number
  overload: number
}

export interface AgentCount {
  agent: string
  calls: number
}

/** One upstream provider/model's performance inside the selected window. */
export interface ModelStats {
  provider: string
  model: string
  calls: number
  success: number
  out: number
  ttftP50: number | null
  ttftP90: number | null
  durP50: number | null
  rateP50: number | null
  quota: number
  overload: number
  otherErrors: number
}

export interface SourceCounts {
  routing: number
  codex: number
  opencode: number
  claude: number
  fallback: number
}

export interface StatsSnapshot {
  window: WindowKey
  generatedAt: number
  windowStart: number
  /** End of the window (custom ranges stop at a day boundary, rollups stop at now). */
  windowEnd: number
  /** Timestamp of the newest call the worker parsed; the accounting snapshot. */
  snapshotAt: number
  totals: StatsTotals
  workspaces: WorkspaceStats[]
  unassigned: WorkspaceStats | null
  agents: AgentCount[]
  /** Upstream provider/model performance, biggest call volume first (at most 12). */
  models: ModelStats[]
  sources: SourceCounts
  /** Share of calls outside 「未归属」, 0..1; historical and ambiguous groups count as covered. */
  coverage: number
  /** Fallback folder/cwd groups that no longer match a live workspace. */
  historicalWorkspaces: number
  historicalCalls: number
  /** Calls whose routing folder matched several workspaces and was left unguessed. */
  ambiguousCalls: number
  /** Most recent limit/error calls in the window, newest first (at most 50). */
  events: ErrorEvent[]
  /** p50/p90 first-token latency over the trailing 2, 5 and 10 minutes. */
  recentTtft: RecentTtft[]
  /** Upstream models that look slow, overloaded or error-prone right now. */
  alerts: UpstreamAlert[]
  /** Orca reported a truncated workspace list; some historical groups may be live. */
  workspacesTruncated?: boolean
  dataVersion: number
}

declare module 'orca' {
  interface PluginRequests {
    /** Aggregated usage for one time window. `refresh` re-reads the logs first. */
    'stats.get': {
      input: { window?: WindowKey; from?: number; to?: number; refresh?: boolean }
      output: StatsSnapshot
    }
  }
}
