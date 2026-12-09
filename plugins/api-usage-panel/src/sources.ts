// Read-only access to the magpie logs and the agent session metadata that maps a session to
// its working directory. Every reader takes a cursor so appends are parsed incrementally.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'

export interface Cursor {
  offset: number
  size: number
  mtimeMs: number
  /** Hex fingerprint of the first bytes; detects a rewrite that is not smaller than offset. */
  head?: string
}

export interface ReadChunk {
  lines: string[]
  cursor: Cursor
  reset: boolean
  changed: boolean
}

export interface SourcePaths {
  usageFile: string
  routingDir: string
  codexSessions: string
  opencodeDb: string
  claudeProjects: string
  worktreeHistory: string
}

export function defaultPaths(): SourcePaths {
  const home = os.homedir()
  const magpie = process.env.ORCA_API_USAGE_MAGPIE_DIR || path.join(home, '.config', 'magpie')
  return {
    usageFile: process.env.ORCA_API_USAGE_FILE || path.join(magpie, 'usage.jsonl'),
    routingDir: process.env.ORCA_API_USAGE_ROUTING_DIR || path.join(magpie, 'routing'),
    codexSessions:
      process.env.ORCA_API_USAGE_CODEX_DIR || path.join(home, '.codex', 'sessions'),
    opencodeDb:
      process.env.ORCA_API_USAGE_OPENCODE_DB ||
      path.join(home, '.local', 'share', 'opencode', 'opencode.db'),
    claudeProjects:
      process.env.ORCA_API_USAGE_CLAUDE_DIR || path.join(home, '.claude', 'projects'),
    worktreeHistory:
      process.env.ORCA_API_USAGE_WORKTREE_HISTORY ||
      path.join(home, '.config', 'orca', 'orca-usage-worktree-history.json')
  }
}

export interface WorktreeHistory {
  path: string
  name: string
}

/**
 * Orca's own worktree history: `worktreeId::path` entries with the display name used in its
 * worktree picker. It survives after a worktree is removed, which makes it the right label
 * source for historical routing folders.
 */
export function readWorktreeHistory(file: string): WorktreeHistory[] {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  const list = (raw as { worktrees?: unknown })?.worktrees
  if (!Array.isArray(list)) return []
  const entries: WorktreeHistory[] = []
  for (const item of list) {
    if (!Array.isArray(item) || item.length < 2) continue
    const key = item[0]
    const name = item[1]
    if (typeof key !== 'string' || typeof name !== 'string') continue
    const at = key.indexOf('::')
    const workspacePath = at >= 0 ? key.slice(at + 2) : key
    if (!workspacePath) continue
    entries.push({ path: workspacePath, name })
  }
  return entries
}

function statOf(file: string): { size: number; mtimeMs: number } | null {
  try {
    const stat = fs.statSync(file)
    return { size: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return null
  }
}

/** Stable cache-key stamp for a small config file; changes when the file is replaced. */
export function fileStamp(file: string): string {
  const stat = statOf(file)
  return stat ? `${stat.size}:${stat.mtimeMs}` : 'none'
}

// Long enough to cover a whole usage line's prefix, so any field rewrite changes the stamp.
const HEAD_BYTES = 256

function headOf(file: string): string {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const buffer = Buffer.allocUnsafe(HEAD_BYTES)
    const read = fs.readSync(fd, buffer, 0, HEAD_BYTES, 0)
    return read > 0 ? buffer.subarray(0, read).toString('hex') : ''
  } catch {
    return ''
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

/**
 * Reads complete lines appended since `prior.offset`. A trailing partial line stays unread
 * until its newline arrives, so the stored offset always points at a line boundary.
 */
export function readAppended(file: string, prior: Cursor | null): ReadChunk | null {
  const before = statOf(file)
  if (!before) return null

  let offset = prior?.offset ?? 0
  let reset = false
  if (!prior || offset > before.size) {
    offset = 0
    reset = true
  } else if (prior.head !== undefined && headOf(file) !== prior.head) {
    // The file was truncated or replaced and has already grown past the old offset; without
    // the fingerprint the first `offset` bytes would be skipped forever.
    offset = 0
    reset = true
  }
  if (!reset && prior && prior.size === before.size && prior.mtimeMs === before.mtimeMs) {
    return { lines: [], cursor: prior, reset: false, changed: false }
  }
  if (offset === before.size) {
    return {
      lines: [],
      cursor: { offset, size: before.size, mtimeMs: before.mtimeMs, head: headOf(file) },
      reset,
      changed: reset
    }
  }

  const fd = fs.openSync(file, 'r')
  const chunks: Buffer[] = []
  let position = offset
  try {
    const buffer = Buffer.allocUnsafe(1 << 20)
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position)
      if (read <= 0) break
      chunks.push(Buffer.from(buffer.subarray(0, read)))
      position += read
    }
  } finally {
    fs.closeSync(fd)
  }

  const data = Buffer.concat(chunks)
  const newline = data.lastIndexOf(0x0a)
  let lines: string[] = []
  let consumed = 0
  if (newline >= 0) {
    const complete = data.subarray(0, newline).toString('utf8')
    lines = complete.split('\n')
    consumed = newline + 1
  }
  const after = statOf(file) ?? before
  return {
    lines,
    cursor: {
      offset: offset + consumed,
      size: after.size,
      mtimeMs: after.mtimeMs,
      head: headOf(file)
    },
    reset,
    changed: lines.length > 0 || reset
  }
}

export function listRoutingFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name: string) => /^\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/.test(name))
      .sort()
  } catch {
    return []
  }
}

export interface RoutingChunk {
  lines: string[]
  cursor: Cursor & { complete: boolean }
  reset: boolean
  changed: boolean
}

export function readRoutingFile(
  file: string,
  prior: (Cursor & { complete?: boolean }) | null
): RoutingChunk | null {
  const stat = statOf(file)
  if (!stat) return null
  if (file.endsWith('.gz')) {
    if (prior?.complete && prior.size === stat.size && prior.mtimeMs === stat.mtimeMs) {
      return {
        lines: [],
        cursor: { ...prior, complete: true },
        reset: false,
        changed: false
      }
    }
    let text = ''
    try {
      text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')
    } catch {
      return null
    }
    const lines = text.length ? text.replace(/\n$/, '').split('\n') : []
    return {
      lines,
      cursor: { offset: stat.size, size: stat.size, mtimeMs: stat.mtimeMs, complete: true },
      reset: true,
      changed: true
    }
  }
  const chunk = readAppended(
    file,
    prior
      ? {
          offset: prior.offset,
          size: prior.size,
          mtimeMs: prior.mtimeMs,
          head: prior.head
        }
      : null
  )
  if (!chunk) return null
  return {
    ...chunk,
    cursor: { ...chunk.cursor, complete: false }
  }
}

function walk(dir: string, out: string[]): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile()) out.push(full)
  }
}

function readHead(file: string, maxBytes = 256 * 1024, maxLines = 40): string[] {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    const buffer = Buffer.allocUnsafe(maxBytes)
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
    if (read <= 0) return []
    return buffer
      .subarray(0, read)
      .toString('utf8')
      .split('\n')
      .slice(0, maxLines)
  } catch {
    return []
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

export interface IndexCache {
  index: Map<string, string>
  /** File path -> mtime; unchanged files are not re-read on the next refresh. */
  seen: Map<string, number>
}

/**
 * Refresh the codex session index. `prior` makes this incremental: only new or modified
 * rollout files have their heads read, so a periodic refresh does not rescan 300+ files.
 */
export function refreshCodexIndex(dir: string, prior?: IndexCache): IndexCache {
  const index = prior?.index ?? new Map<string, string>()
  const seen = prior?.seen ?? new Map<string, number>()
  const files: string[] = []
  walk(dir, files)
  for (const file of files) {
    if (!path.basename(file).startsWith('rollout-') || !file.endsWith('.jsonl')) continue
    let mtime: number
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      continue
    }
    if (seen.get(file) === mtime) continue
    seen.set(file, mtime)
    const name = path.basename(file)
    const match = UUID.exec(name)
    const ids = new Set<string>()
    if (match) ids.add(match[1].toLowerCase())
    let cwd: string | null = null
    for (const line of readHead(file, 256 * 1024, 5)) {
      let raw: Record<string, unknown>
      try {
        raw = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const payload = (raw.payload ?? {}) as Record<string, unknown>
      if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
      for (const key of ['session_id', 'id', 'parent_thread_id']) {
        if (typeof payload[key] === 'string') ids.add((payload[key] as string).toLowerCase())
      }
      if (cwd) break
    }
    if (!cwd) continue
    for (const id of ids) index.set(id, cwd)
  }
  return { index, seen }
}

export function buildCodexIndex(dir: string): Map<string, string> {
  return refreshCodexIndex(dir).index
}

export function refreshClaudeIndex(dir: string, prior?: IndexCache): IndexCache {
  const index = prior?.index ?? new Map<string, string>()
  const seen = prior?.seen ?? new Map<string, number>()
  const files: string[] = []
  walk(dir, files)
  for (const file of files) {
    if (!file.endsWith('.jsonl')) continue
    let mtime: number
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      continue
    }
    if (seen.get(file) === mtime) continue
    seen.set(file, mtime)
    const id = path.basename(file, '.jsonl')
    for (const line of readHead(file, 128 * 1024, 60)) {
      let raw: Record<string, unknown>
      try {
        raw = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (typeof raw.cwd === 'string' && raw.cwd) {
        index.set(id, raw.cwd)
        break
      }
    }
  }
  return { index, seen }
}

export function buildClaudeIndex(dir: string): Map<string, string> {
  return refreshClaudeIndex(dir).index
}

const OPENCODE_PYTHON = `
import json, sqlite3, sys
conn = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
out = {}
for table in ('session_v2', 'session'):
    try:
        for sid, directory in conn.execute('select id, directory from ' + table):
            if sid and directory:
                out.setdefault(sid, directory)
    except Exception:
        pass
print(json.dumps(out))
`

export async function buildOpencodeIndex(dbPath: string): Promise<Map<string, string>> {
  const index = new Map<string, string>()
  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => {
        prepare(sql: string): { all(): Record<string, unknown>[] }
        close(): void
      }
    }
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      for (const table of ['session_v2', 'session']) {
        try {
          for (const row of db.prepare(`select id, directory from ${table}`).all()) {
            const id = row.id
            const directory = row.directory
            if (typeof id === 'string' && typeof directory === 'string' && directory) {
              if (!index.has(id)) index.set(id, directory)
            }
          }
        } catch {
          // Older databases only have one of the two tables.
        }
      }
    } finally {
      db.close()
    }
    return index
  } catch {
    // node:sqlite is unavailable or refused the file: ask python3 for the same two columns.
  }
  try {
    const output = execFileSync('python3', ['-c', OPENCODE_PYTHON, dbPath], {
      encoding: 'utf8',
      timeout: 10_000
    })
    const parsed = JSON.parse(output) as Record<string, string>
    for (const [id, directory] of Object.entries(parsed)) {
      if (directory) index.set(id, directory)
    }
  } catch {
    // No session database: those calls stay in "未归属".
  }
  return index
}

export interface SessionIndexes {
  codex?: Map<string, string>
  claude?: Map<string, string>
  opencode?: Map<string, string>
  codexSeen?: Map<string, number>
  claudeSeen?: Map<string, number>
  codexAt?: number
  claudeAt?: number
  opencodeAt?: number
}
