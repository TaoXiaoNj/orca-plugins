// The plugin's own worker: reads magpie's usage and routing logs incrementally, maps sessions
// to Orca workspaces, and answers the panel with one aggregated snapshot.
import type { OrcaWorkerApi } from 'orca/worker'
import { summarize, type WorkspaceRef } from './aggregate'
import type { StatsSnapshot, WindowKey } from './protocol'
import type { SessionIndexes, WorktreeHistory } from './sources'
import { defaultPaths, fileStamp, readWorktreeHistory } from './sources'
import {
  loadPersisted,
  refreshState,
  savePersisted,
  type StoredState,
  type StorageLike
} from './state'

const WORKSPACES_TTL = 60_000

interface HostWorkspace {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  path: string
  branch: string | null
  hostId?: string | null
}

function normalizeWindow(value: unknown): WindowKey {
  return value === '30m' ||
    value === '1h' ||
    value === '2h' ||
    value === '5h' ||
    value === '24h' ||
    value === '2d' ||
    value === 'custom'
    ? value
    : '30m'
}

class StatsService {
  private state: StoredState | null = null
  private indexes: SessionIndexes = {}
  private version = 0
  private workspaceStamp = 0
  private workspaces: WorkspaceRef[] = []
  private workspacesAt = 0
  private workspacesTruncated = false
  private cache = new Map<string, StatsSnapshot>()
  private queue: Promise<unknown> = Promise.resolve()
  private loggedWorkspaceError = false
  private persisted = 0
  private dirty = false
  private readonly paths = defaultPaths()
  private history: WorktreeHistory[] = []

  constructor(private readonly orca: OrcaWorkerApi) {}

  request(window: WindowKey, range: { from: number; to: number } | undefined, force: boolean): Promise<StatsSnapshot> {
    const next = this.queue.then(
      () => this.answer(window, range, force),
      () => this.answer(window, range, force)
    )
    this.queue = next.catch(() => undefined)
    return next
  }

  private async answer(
    requested: WindowKey,
    range: { from: number; to: number } | undefined,
    force: boolean
  ): Promise<StatsSnapshot> {
    if (!this.state) {
      const loaded = await loadPersisted(this.orca.storage as unknown as StorageLike)
      this.state = loaded.state
      this.persisted = loaded.persisted
    }
    const now = Date.now()
    const refreshed = await refreshState(this.state, {
      paths: this.paths,
      indexes: this.indexes,
      log: (message) => this.orca.log(message),
      now
    })
    if (refreshed.changed) {
      this.version += 1
      if (refreshed.resetUsage) this.persisted = 0
      this.dirty = true
    }
    if (this.dirty) {
      try {
        this.persisted = await savePersisted(
          this.orca.storage as unknown as StorageLike,
          this.state,
          this.persisted
        )
        this.dirty = false
      } catch (error) {
        // The stored cursor and records are written together; a failed write leaves the old
        // pair intact, so the next run re-reads the same bytes instead of losing calls.
        this.orca.log(`usage state not saved: ${String(error)}`)
      }
    }

    await this.ensureWorkspaces(force)
    this.history = readWorktreeHistory(this.paths.worktreeHistory)

    // The rolling window moves with wall-clock time even when no new rows arrive, so the
    // cache key includes a minute bucket. An explicit refresh always recomputes.
    const window = requested === 'custom' && !range ? '24h' : requested
    const bucket = Math.floor(now / 60_000)
    const rangeKey = window === 'custom' && range ? `${range.from}-${range.to}` : ''
    const key = `${window}|${rangeKey}|${this.version}|${this.workspaceStamp}|${this.workspacesTruncated ? 1 : 0}|${fileStamp(this.paths.worktreeHistory)}|${bucket}`
    const cached = force ? undefined : this.cache.get(key)
    if (cached) return cached
    const snapshot = summarize({
      window,
      now,
      range: window === 'custom' ? range : undefined,
      records: this.state.records,
      absorbed: this.state.absorbed,
      agents: this.state.agents,
      sessions: this.state.sessions,
      sessionMap: this.state.sessionMap,
      workspaces: this.workspaces,
      history: this.history
    })
    snapshot.dataVersion = this.version
    snapshot.workspacesTruncated = this.workspacesTruncated
    this.cache.set(key, snapshot)
    if (this.cache.size > 24) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    return snapshot
  }

  private async ensureWorkspaces(force: boolean): Promise<void> {
    const now = Date.now()
    if (!force && this.workspacesAt > 0 && now - this.workspacesAt < WORKSPACES_TTL) return
    this.workspacesAt = now
    try {
      const answer = (await this.orca.host.call('workspace.list')) as {
        workspaces?: HostWorkspace[]
        truncated?: boolean
      }
      const list = Array.isArray(answer?.workspaces) ? answer.workspaces : []
      const mapped: WorkspaceRef[] = list
        .filter(
          (workspace) =>
            typeof workspace?.path === 'string' &&
            workspace.path.length > 0 &&
            (workspace.kind === 'worktree' || workspace.kind === 'folder') &&
            (workspace.hostId == null || workspace.hostId === 'local')
        )
        .map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          project: workspace.project ?? null,
          branch: workspace.branch,
          path: workspace.path,
          kind: workspace.kind
        }))
      const stamp = mapped
        .map((workspace) => `${workspace.id}:${workspace.path}`)
        .sort()
        .join('|')
      const previous = this.workspaces
        .map((workspace) => `${workspace.id}:${workspace.path}`)
        .sort()
        .join('|')
      this.workspaces = mapped
      this.workspacesTruncated = answer?.truncated === true
      if (stamp !== previous) {
        this.workspaceStamp += 1
        this.orca.log(
          `workspace.list: ${mapped.length} workspaces${answer?.truncated ? ' (truncated)' : ''}`
        )
      }
      this.loggedWorkspaceError = false
    } catch (error) {
      this.workspacesAt = 0
      if (!this.loggedWorkspaceError) {
        this.orca.log(`workspace.list failed: ${String(error)}`)
        this.loggedWorkspaceError = true
      }
    }
  }
}

let service: StatsService | null = null

export default function activate(orca: OrcaWorkerApi): void {
  service = new StatsService(orca)
  orca.panels.handle('stats.get', async (input) => {
    const window = normalizeWindow(input?.window)
    const from = Number(input?.from)
    const to = Number(input?.to)
    const range =
      Number.isFinite(from) && Number.isFinite(to) && to > from ? { from, to } : undefined
    return service!.request(window, range, input?.refresh === true)
  })
}

export function deactivate(): void {
  service = null
}
