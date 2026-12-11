// Persistent parse state: a compact record per API call plus a byte cursor per log file.
// Refresh reads only what was appended since the last run and folds it into the stored state.
import {
  AGENT,
  encodeEvent,
  parseRoutingRecord,
  parseUsageLine,
  type Rec,
  type SessionMapping
} from './aggregate'
import {
  buildOpencodeIndex,
  listRoutingFiles,
  readAppended,
  readRoutingFile,
  refreshClaudeIndex,
  refreshCodexIndex,
  type Cursor,
  type SessionIndexes,
  type SourcePaths
} from './sources'
import * as zlib from 'node:zlib'

const MANIFEST_KEY = 'usage.meta.v1'
const CHUNK_PREFIX = 'usage.records.v1.'
const META_PREFIX = 'usage.meta.v2.'
const CHUNK_SIZE = 1500
const META_CHUNK = 200
// v6 stores input and cache-read tokens so the panel can show all-time token totals per
// worktree; v5 stores provider/model on every record (not just errors) so recent latency and
// upstream alerts can be computed per model; v4 added provider/model/message to error records.
const STATE_VERSION = 6
const INDEX_TTL = 5 * 60_000

export interface StoredState {
  v: number
  cursor: Cursor | null
  routing: Record<string, Cursor & { complete: boolean }>
  agents: string[]
  sessions: string[]
  records: Rec[]
  absorbed: Array<[number, number, number]>
  /** session -> the most recent routing folder seen for it. */
  folders: Record<string, { folder: string; t: number }>
  sessionMap: Record<string, SessionMapping>
}

export function emptyState(): StoredState {
  return {
    v: STATE_VERSION,
    cursor: null,
    routing: {},
    agents: [],
    sessions: [],
    records: [],
    absorbed: [],
    folders: {},
    sessionMap: {}
  }
}

function parseState(value: unknown): StoredState {
  if (!value || typeof value !== 'object') return emptyState()
  const state = value as Partial<StoredState>
  if (
    state.v !== STATE_VERSION ||
    !Array.isArray(state.agents) ||
    typeof state.routing !== 'object' ||
    state.routing === null
  ) {
    return emptyState()
  }
  return {
    v: STATE_VERSION,
    cursor: state.cursor ?? null,
    routing: state.routing,
    agents: state.agents,
    sessions: Array.isArray(state.sessions) ? state.sessions : [],
    records: Array.isArray(state.records) ? state.records : [],
    absorbed: Array.isArray(state.absorbed) ? state.absorbed : [],
    folders:
      typeof state.folders === 'object' && state.folders !== null ? state.folders : {},
    sessionMap:
      typeof state.sessionMap === 'object' && state.sessionMap !== null
        ? state.sessionMap
        : {}
  }
}

export interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  keys?(): Promise<string[]>
}

interface Manifest {
  v: number
  cursor: Cursor | null
  routing: Record<string, Cursor & { complete: boolean }>
  agents: string[]
  recordCount: number
  chunks: number
  meta?: {
    version: string
    sessions: number
    sessionMap: number
    folders: number
    absorbed: number
  }
}

/**
 * The plugin store refuses values above 256 KiB, so records live in fixed-size chunks and a
 * small manifest holds the cursor. The manifest is written last: a crash before it leaves the
 * old cursor in place, and the next run rewrites the same chunk indices instead of skipping data.
 */
export async function loadPersisted(
  storage: StorageLike
): Promise<{ state: StoredState; persisted: number }> {
  await removeLegacyState(storage)
  const manifest = (await storage.get(MANIFEST_KEY)) as Partial<Manifest> | null
  if (!manifest || typeof manifest !== 'object') return { state: emptyState(), persisted: 0 }
  const state = parseState(manifest)
  const chunks = typeof manifest.chunks === 'number' ? manifest.chunks : 0
  const recordCount = typeof manifest.recordCount === 'number' ? manifest.recordCount : 0
  if (state.v !== STATE_VERSION) return { state: emptyState(), persisted: 0 }
  const meta = manifest.meta
  // A manifest without the chunked meta cannot describe its records: loading only the record
  // chunks would leave every session index dangling. Rebuild from the raw logs instead.
  if (!meta) return { state: emptyState(), persisted: 0 }
  const loaded = await loadMetaChunks(storage, meta)
  if (!loaded) return { state: emptyState(), persisted: 0 }
  Object.assign(state, loaded)
  const records: Rec[] = []
  for (let index = 0; index < chunks; index += 1) {
    const chunk = await storage.get(`${CHUNK_PREFIX}${index}`)
    const decoded = typeof chunk === 'string' ? decodeChunk(chunk) : null
    if (!decoded) {
      // A missing chunk means the cursor and the records disagree: rebuild from the raw log.
      return { state: emptyState(), persisted: 0 }
    }
    records.push(...decoded)
  }
  if (records.length < recordCount) return { state: emptyState(), persisted: 0 }
  state.records = records.slice(0, recordCount)
  // Older builds keyed routing cursors by full file name, so a jsonl -> gz rotation read
  // the same day twice. Canonical keys are dates; replay routing once to migrate safely.
  if (Object.keys(state.routing).some((name) => /\.jsonl(\.gz)?$/.test(name))) {
    state.routing = {}
    state.absorbed = []
    state.folders = {}
  }
  await removeOrphanChunks(storage, chunks, meta?.version ?? null, meta ?? null)
  return { state, persisted: state.records.length }
}

export async function savePersisted(
  storage: StorageLike,
  state: StoredState,
  persisted: number
): Promise<number> {
  const total = state.records.length
  const firstChunk = Math.floor(persisted / CHUNK_SIZE)
  const chunks = Math.ceil(total / CHUNK_SIZE)
  for (let index = firstChunk; index < chunks; index += 1) {
    await storage.set(
      `${CHUNK_PREFIX}${index}`,
      encodeChunk(state.records.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE))
    )
  }
  const version = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const meta = await saveMetaChunks(storage, state, version)
  const manifest: Manifest = {
    v: STATE_VERSION,
    cursor: state.cursor,
    routing: state.routing,
    agents: state.agents,
    recordCount: total,
    chunks,
    meta
  }
  await storage.set(MANIFEST_KEY, manifest)
  await removeOrphanChunks(storage, chunks, version, meta)
  return total
}

type MetaCounts = NonNullable<Manifest['meta']>
type MetaState = Pick<StoredState, 'sessions' | 'sessionMap' | 'folders' | 'absorbed'>

function metaKey(version: string, field: keyof Omit<MetaCounts, 'version'>, index: number): string {
  return `${META_PREFIX}${version}.${field}.${index}`
}

async function saveMetaChunks(
  storage: StorageLike,
  state: StoredState,
  version: string
): Promise<MetaCounts> {
  const write = async (
    field: keyof Omit<MetaCounts, 'version'>,
    entries: readonly unknown[]
  ): Promise<number> => {
    const count = Math.ceil(entries.length / META_CHUNK)
    for (let index = 0; index < count; index += 1) {
      await storage.set(
        metaKey(version, field, index),
        JSON.stringify(entries.slice(index * META_CHUNK, (index + 1) * META_CHUNK))
      )
    }
    return count
  }
  return {
    version,
    sessions: await write('sessions', state.sessions),
    sessionMap: await write('sessionMap', Object.entries(state.sessionMap)),
    folders: await write('folders', Object.entries(state.folders)),
    absorbed: await write('absorbed', state.absorbed)
  }
}

async function loadMetaChunks(
  storage: StorageLike,
  meta: MetaCounts
): Promise<MetaState | null> {
  const read = async (
    field: keyof Omit<MetaCounts, 'version'>,
    count: number
  ): Promise<unknown[] | null> => {
    const entries: unknown[] = []
    for (let index = 0; index < count; index += 1) {
      const chunk = await storage.get(metaKey(meta.version, field, index))
      if (typeof chunk !== 'string') return null
      try {
        const parsed = JSON.parse(chunk) as unknown
        if (!Array.isArray(parsed)) return null
        entries.push(...parsed)
      } catch {
        return null
      }
    }
    return entries
  }
  const sessions = await read('sessions', meta.sessions)
  const sessionMap = await read('sessionMap', meta.sessionMap)
  const folders = await read('folders', meta.folders)
  const absorbed = await read('absorbed', meta.absorbed)
  if (!sessions || !sessionMap || !folders || !absorbed) return null
  return {
    sessions: sessions as string[],
    sessionMap: Object.fromEntries(sessionMap as Array<[string, SessionMapping]>),
    folders: Object.fromEntries(folders as Array<[string, { folder: string; t: number }]>),
    absorbed: absorbed as Array<[number, number, number]>
  }
}

function encodeChunk(records: readonly Rec[]): string {
  return zlib.gzipSync(Buffer.from(JSON.stringify(records), 'utf8')).toString('base64')
}

function decodeChunk(value: string): Rec[] | null {
  try {
    const parsed = JSON.parse(zlib.gunzipSync(Buffer.from(value, 'base64')).toString('utf8'))
    return Array.isArray(parsed) ? (parsed as Rec[]) : null
  } catch {
    return null
  }
}

async function removeLegacyState(storage: StorageLike): Promise<void> {
  try {
    await storage.delete('usage.state')
  } catch {
    // Nothing to remove.
  }
}

async function removeOrphanChunks(
  storage: StorageLike,
  chunks: number,
  metaVersion: string | null,
  meta: MetaCounts | null
): Promise<void> {
  if (!storage.keys) return
  try {
    const keys = await storage.keys()
    for (const key of keys) {
      if (key.startsWith(CHUNK_PREFIX)) {
        const index = Number(key.slice(CHUNK_PREFIX.length))
        if (Number.isInteger(index) && index >= chunks) await storage.delete(key)
        continue
      }
      if (!key.startsWith(META_PREFIX)) continue
      const parts = key.slice(META_PREFIX.length).split('.')
      if (parts.length !== 3) continue
      const [version, field, rawIndex] = parts
      const index = Number(rawIndex)
      const count =
        meta && field in meta
          ? meta[field as keyof Omit<MetaCounts, 'version'>]
          : 0
      if (version !== metaVersion || !Number.isInteger(index) || index >= count) {
        await storage.delete(key)
      }
    }
  } catch {
    // Cleanup is best effort; the manifest still decides which chunks are read.
  }
}

export interface RefreshContext {
  paths: SourcePaths
  indexes: SessionIndexes
  log: (message: string) => void
  now?: number
}

export interface RefreshResult {
  changed: boolean
  resetUsage: boolean
  newRecords: number
}

function indexMaps(state: StoredState): {
  agentIndex: Map<string, number>
  sessionIndex: Map<string, number>
} {
  const agentIndex = new Map<string, number>()
  state.agents.forEach((name, index) => agentIndex.set(name, index))
  const sessionIndex = new Map<string, number>()
  state.sessions.forEach((id, index) => sessionIndex.set(id, index))
  return { agentIndex, sessionIndex }
}

function ensureSession(state: StoredState, sessionIndex: Map<string, number>, id: string): number {
  const found = sessionIndex.get(id)
  if (found !== undefined) return found
  const index = state.sessions.length
  state.sessions.push(id)
  sessionIndex.set(id, index)
  return index
}

export async function refreshState(
  state: StoredState,
  context: RefreshContext
): Promise<RefreshResult> {
  let changed = false
  let resetUsage = false
  let newRecords = 0

  const usage = readAppended(context.paths.usageFile, state.cursor)
  if (usage?.reset) {
    resetUsage = true
    state.records = []
    state.absorbed = []
    state.agents = []
    state.sessions = []
    // Absorbed counts only exist in the routing logs, so the routing cursor must rewind and
    // replay as well; otherwise the reset silently erases every historical absorbed count.
    state.folders = {}
    state.sessionMap = {}
    state.routing = {}
    state.cursor = null
    changed = true
  }
  if (usage) {
    const { agentIndex, sessionIndex } = indexMaps(state)
    for (const line of usage.lines) {
      if (!line.trim()) continue
      const event = parseUsageLine(line)
      if (!event) continue
      if (!agentIndex.has(event.agent)) {
        agentIndex.set(event.agent, state.agents.length)
        state.agents.push(event.agent)
      }
      if (event.session && !sessionIndex.has(event.session)) {
        sessionIndex.set(event.session, state.sessions.length)
        state.sessions.push(event.session)
      }
      state.records.push(encodeEvent(event, agentIndex, sessionIndex))
      newRecords += 1
    }
    if (usage.changed || newRecords > 0) changed = true
    state.cursor = usage.cursor
  }

  const files = listRoutingFiles(context.paths.routingDir)
  // One cursor per day: the live .jsonl becomes .jsonl.gz at rotation, and both names
  // describe the same day. Prefer the live file if both exist during the handoff.
  const routingFiles = new Map<string, string>()
  for (const name of files) {
    const date = name.slice(0, 10)
    if (!routingFiles.has(date) || name.endsWith('.jsonl')) routingFiles.set(date, name)
  }
  const cursors: Record<string, Cursor & { complete: boolean }> = {}
  const pending: string[] = []
  let routingReset = false
  for (const [date, name] of routingFiles) {
    const previous = state.routing[date] ?? null
    const chunk = readRoutingFile(`${context.paths.routingDir}/${name}`, previous)
    if (!chunk) continue
    if (chunk.reset && previous) {
      routingReset = true
      break
    }
    cursors[date] = chunk.cursor
    pending.push(...chunk.lines)
  }

  if (routingReset) {
    // A daily file was truncated or replaced: replay every routing file from the start so
    // absorbed counts never double up or go missing.
    state.absorbed = []
    state.folders = {}
    state.routing = {}
    for (const [date, name] of routingFiles) {
      const chunk = readRoutingFile(`${context.paths.routingDir}/${name}`, null)
      if (!chunk) continue
      state.routing[date] = chunk.cursor
      applyRoutingLines(state, chunk.lines)
    }
    changed = true
  } else {
    for (const date of routingFiles.keys()) {
      if (cursors[date]) state.routing[date] = cursors[date]
    }
    if (pending.length > 0) {
      applyRoutingLines(state, pending)
      changed = true
    }
  }

  if (await resolveMappings(state, context)) changed = true

  return { changed, resetUsage, newRecords }
}

function applyRoutingLines(state: StoredState, lines: readonly string[]): void {
  if (lines.length === 0) return
  const { sessionIndex } = indexMaps(state)
  for (const line of lines) {
    const record = parseRoutingRecord(line)
    if (!record) continue
    if (record.session && record.folder) {
      const previous = state.folders[record.session]
      if (!previous || record.t >= previous.t) {
        state.folders[record.session] = { folder: record.folder, t: record.t }
      }
    }
    if (record.absorbed > 0) {
      const session =
        record.session === null ? -1 : ensureSession(state, sessionIndex, record.session)
      state.absorbed.push([record.t, session, record.absorbed])
    }
  }
}

async function resolveMappings(state: StoredState, context: RefreshContext): Promise<boolean> {
  const now = context.now ?? Date.now()
  const agentOf = new Map<string, string>()
  for (const record of state.records) {
    const session = record[2]
    if (session < 0) continue
    const id = state.sessions[session]
    if (!id || agentOf.has(id)) continue
    agentOf.set(id, state.agents[record[AGENT]] ?? 'unknown')
  }

  const need: string[] = []
  const fresh = new Set<string>()
  let changed = false
  for (const id of state.sessions) {
    const mapping = state.sessionMap[id]
    const folder = state.folders[id]?.folder ?? null
    if (!mapping) {
      need.push(id)
      fresh.add(id)
    } else {
      if ((mapping.folder ?? null) !== folder) {
        mapping.folder = folder
        changed = true
      }
      if (mapping.cwd === null && now - (mapping.at ?? 0) > INDEX_TTL) need.push(id)
    }
  }
  if (need.length === 0) return changed

  const codex: string[] = []
  const claude: string[] = []
  const opencode: string[] = []
  for (const id of need) {
    if (id.startsWith('ses_') || agentOf.get(id) === 'opencode') opencode.push(id)
    else if (agentOf.get(id) === 'claude') claude.push(id)
    else codex.push(id)
  }

  const set = (id: string, cwd: string | null, source: SessionMapping['source']) => {
    const folder = state.folders[id]?.folder ?? null
    const previous = state.sessionMap[id]
    if (
      previous &&
      previous.cwd === cwd &&
      previous.source === source &&
      (previous.folder ?? null) === folder
    ) {
      // Keep the retry clock for sessions that still have no cwd, without churning state.
      previous.at = now
      return
    }
    state.sessionMap[id] = { cwd, source, folder, at: now }
    changed = true
  }

  const codexStale =
    context.indexes.codexAt === undefined || now - context.indexes.codexAt > INDEX_TTL
  if (codex.length > 0) {
    if (codexStale || !context.indexes.codex || codex.some((id) => fresh.has(id))) {
      try {
        const refreshed = refreshCodexIndex(
          context.paths.codexSessions,
          context.indexes.codex
            ? {
                index: context.indexes.codex,
                seen: context.indexes.codexSeen ?? new Map<string, number>()
              }
            : undefined
        )
        context.indexes.codex = refreshed.index
        context.indexes.codexSeen = refreshed.seen
      } catch (error) {
        context.log(`codex session index failed: ${String(error)}`)
        context.indexes.codex = new Map()
        context.indexes.codexSeen = new Map()
      }
      context.indexes.codexAt = now
    }
    for (const id of codex) {
      const cwd = context.indexes.codex.get(id.toLowerCase()) ?? null
      set(id, cwd, cwd ? 'codex' : 'fallback')
    }
  }

  if (claude.length > 0) {
    const stale =
      context.indexes.claudeAt === undefined || now - context.indexes.claudeAt > INDEX_TTL
    if (stale || !context.indexes.claude || claude.some((id) => fresh.has(id))) {
      try {
        const refreshed = refreshClaudeIndex(
          context.paths.claudeProjects,
          context.indexes.claude
            ? {
                index: context.indexes.claude,
                seen: context.indexes.claudeSeen ?? new Map<string, number>()
              }
            : undefined
        )
        context.indexes.claude = refreshed.index
        context.indexes.claudeSeen = refreshed.seen
      } catch (error) {
        context.log(`claude session index failed: ${String(error)}`)
        context.indexes.claude = new Map()
        context.indexes.claudeSeen = new Map()
      }
      context.indexes.claudeAt = now
    }
    for (const id of claude) {
      const cwd = context.indexes.claude.get(id) ?? null
      set(id, cwd, cwd ? 'claude' : 'fallback')
    }
  }

  if (opencode.length > 0) {
    const stale =
      context.indexes.opencodeAt === undefined || now - context.indexes.opencodeAt > INDEX_TTL
    if (stale || !context.indexes.opencode || opencode.some((id) => fresh.has(id))) {
      try {
        context.indexes.opencode = await buildOpencodeIndex(context.paths.opencodeDb)
      } catch (error) {
        context.log(`opencode session index failed: ${String(error)}`)
        context.indexes.opencode = new Map()
      }
      context.indexes.opencodeAt = now
    }
    for (const id of opencode) {
      const cwd = context.indexes.opencode.get(id) ?? null
      set(id, cwd, cwd ? 'opencode' : 'fallback')
    }
  }

  return changed
}
