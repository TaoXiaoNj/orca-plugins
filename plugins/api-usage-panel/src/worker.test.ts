import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { gzipSync } from 'node:zlib'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { StatsSnapshot } from './protocol'
import * as main from './worker'

const ENV_KEYS = [
  'ORCA_API_USAGE_MAGPIE_DIR',
  'ORCA_API_USAGE_FILE',
  'ORCA_API_USAGE_ROUTING_DIR',
  'ORCA_API_USAGE_CODEX_DIR',
  'ORCA_API_USAGE_OPENCODE_DB',
  'ORCA_API_USAGE_CLAUDE_DIR',
  'ORCA_API_USAGE_WORKTREE_HISTORY'
]

function usageLine(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    t: new Date(Date.now() - 60_000).toISOString(),
    agent: 'codex',
    session: 'codex-session',
    out: 100,
    ms: 5000,
    ttft_ms: 900,
    status: 200,
    ...overrides
  })
}

test('aggregates usage, routing folders and absorbed limits with an incremental cursor', async () => {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-usage-panel-'))
  const magpie = path.join(root, 'magpie')
  const routing = path.join(magpie, 'routing')
  const codex = path.join(root, 'codex-sessions')
  const claude = path.join(root, 'claude-projects')
  const opencodeDb = path.join(root, 'opencode.db')
  const historyFile = path.join(root, 'worktree-history.json')
  const usageFile = path.join(magpie, 'usage.jsonl')
  fs.mkdirSync(routing, { recursive: true })
  fs.mkdirSync(path.join(codex, '2026', '12', '01'), { recursive: true })
  fs.mkdirSync(path.join(claude, '-repo-beta'), { recursive: true })

  const codexId = '11111111-1111-4111-8111-111111111111'
  fs.writeFileSync(
    path.join(
      codex,
      '2026',
      '12',
      '01',
      `rollout-2026-12-01T00-00-00-${codexId}.jsonl`
    ),
    `${JSON.stringify({
      type: 'session_meta',
      payload: { session_id: codexId, id: codexId, cwd: '/repo/alpha' }
    })}\n`
  )
  fs.writeFileSync(
    path.join(claude, '-repo-beta', 'claude-session.jsonl'),
    `${JSON.stringify({ cwd: '/repo/beta' })}\n`
  )

  const sqlite = await import('node:sqlite')
  const db = new sqlite.DatabaseSync(opencodeDb)
  db.exec('create table session_v2 (id text, directory text)')
  db.exec("insert into session_v2 values ('ses_test', '/repo/beta')")
  db.close()
  fs.writeFileSync(
    historyFile,
    JSON.stringify({
      schemaVersion: 1,
      worktrees: [['repo::/repo/alpha', 'Alpha History']]
    })
  )

  fs.writeFileSync(
    usageFile,
    [
      usageLine({
        session: codexId,
        out: 120,
        first_reasoning_ms: 400
      }),
      usageLine({
        agent: 'opencode',
        session: 'ses_test',
        status: 429,
        out: 0,
        ms: 300,
        err_type: 'FreeUsageLimitError',
        err: 'Free usage limit reached'
      }),
      usageLine({
        agent: 'claude',
        session: 'claude-session',
        out: 50,
        ms: 2000,
        ttft_ms: 700
      }),
      usageLine({
        session: codexId,
        status: 429,
        out: 0,
        err_type: 'server_error',
        err: 'The inference service is overloaded.'
      })
    ].join('\n') + '\n'
  )
  fs.writeFileSync(
    path.join(routing, '2026-12-08.jsonl'),
    `${JSON.stringify({
      time: new Date(Date.now() - 50_000).toISOString(),
      session: codexId,
      folder: 'repo/alpha',
      tries: [{ status: 429 }, { status: 200 }]
    })}\n`
  )

  process.env.ORCA_API_USAGE_MAGPIE_DIR = magpie
  process.env.ORCA_API_USAGE_FILE = usageFile
  process.env.ORCA_API_USAGE_ROUTING_DIR = routing
  process.env.ORCA_API_USAGE_CODEX_DIR = codex
  process.env.ORCA_API_USAGE_OPENCODE_DB = opencodeDb
  process.env.ORCA_API_USAGE_CLAUDE_DIR = claude
  process.env.ORCA_API_USAGE_WORKTREE_HISTORY = historyFile

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'alpha',
            kind: 'worktree',
            name: 'alpha',
            project: 'repo',
            path: '/repo/alpha',
            branch: 'feat/alpha',
            hostId: 'local'
          },
          {
            id: 'beta',
            kind: 'folder',
            name: 'beta',
            project: 'repo',
            path: '/repo/beta',
            branch: null,
            hostId: null
          }
        ],
        truncated: false
      }
    }
  })

  try {
    let worker = await mountWorker(main, { host })
    const first = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    const fallback = (await worker.request('stats.get', {
      window: 'bogus' as StatsSnapshot['window']
    })) as StatsSnapshot
    assert.equal(fallback.window, '30m')
    const day = (await worker.request('stats.get', { window: '24h' })) as StatsSnapshot
    assert.equal(day.window, '24h')
    assert.equal(first.totals.calls, 4)
    assert.equal(first.workspacesTruncated, false)
    assert.equal(first.totals.quota, 1)
    assert.equal(first.totals.overload, 1)
    assert.equal(first.totals.absorbed, 1)
    assert.equal(first.coverage, 1)
    assert.equal(first.sources.routing, 2)
    assert.equal(first.workspaces.length, 2)
    assert.deepEqual(
      first.workspaces.map((workspace) => workspace.name).sort(),
      ['alpha', 'beta']
    )
    // Rotating the live daily jsonl to .jsonl.gz must replay the day, not double absorbed.
    const routingFile = path.join(routing, '2026-12-08.jsonl')
    fs.writeFileSync(
      `${routingFile}.gz`,
      gzipSync(fs.readFileSync(routingFile))
    )
    fs.rmSync(routingFile)
    const rotated = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    assert.equal(rotated.totals.absorbed, 1)
    assert.equal(rotated.totals.calls, 4)
    const stored = host.data().storage['usage.meta.v1'] as {
      cursor: { offset: number }
      recordCount: number
      chunks: number
    }
    assert.ok(stored.cursor.offset > 0)
    assert.equal(stored.recordCount, 4)
    assert.ok(stored.chunks >= 1)
    await worker.deactivate()

    fs.appendFileSync(usageFile, `${usageLine({ session: codexId })}\n`)

    // A restarted worker must resume from the stored offset, not replay the file.
    worker = await mountWorker(main, { host })
    const second = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    assert.equal(second.totals.calls, 5)
    assert.equal(
      (host.data().storage['usage.meta.v1'] as { recordCount: number }).recordCount,
      5
    )

    // A brand-new codex session must be indexed immediately, not after the 5-minute TTL.
    const lateId = '22222222-2222-4222-8222-222222222222'
    fs.writeFileSync(
      path.join(
        codex,
        '2026',
        '12',
        '01',
        `rollout-2026-12-01T00-01-00-${lateId}.jsonl`
      ),
      `${JSON.stringify({
        type: 'session_meta',
        payload: { session_id: lateId, id: lateId, cwd: '/repo/alpha' }
      })}\n`
    )
    fs.appendFileSync(usageFile, `${usageLine({ session: lateId })}\n`)
    const late = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    assert.equal(late.totals.calls, 6)
    assert.equal(late.sources.codex, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    // A manifest without chunked meta must rebuild from the raw logs, not keep dangling
    // record chunks whose session indexes no longer exist.
    const manifest = host.data().storage['usage.meta.v1'] as Record<string, unknown>
    delete manifest.meta
    worker = await mountWorker(main, { host })
    const rebuilt = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    assert.equal(rebuilt.totals.calls, 6)
    assert.equal(rebuilt.coverage, 1)
    assert.equal(rebuilt.sources.codex, 1)
    await worker.deactivate()

    // Truncating usage.jsonl must replay routing too, so absorbed counts survive the reset.
    fs.writeFileSync(usageFile, `${usageLine({ session: codexId, out: 10 })}\n`)
    worker = await mountWorker(main, { host })
    const reset = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    assert.equal(reset.totals.calls, 1)
    assert.equal(reset.totals.absorbed, 1)
    assert.equal(reset.coverage, 1)
    await worker.deactivate()

    // A rewrite that grows past the old offset must still reset: the first line fingerprint
    // changed, so the old bytes cannot be treated as already consumed.
    const rewritten = Array.from({ length: 10 }, (_, index) =>
      usageLine({ session: codexId, out: 10 + index })
    )
    fs.writeFileSync(usageFile, rewritten.join('\n') + '\n')
    worker = await mountWorker(main, { host })
    const grown = (await worker.request('stats.get', { window: '2d' })) as StatsSnapshot
    assert.equal(grown.totals.calls, 10)
    assert.equal(grown.totals.absorbed, 1)
    await worker.deactivate()

    // The same fingerprint guard must cover the live routing jsonl, not just usage.jsonl.
    const routeLine = (ageMs: number, tries: Array<{ status: number }>) =>
      JSON.stringify({
        time: new Date(Date.now() - ageMs).toISOString(),
        session: codexId,
        folder: 'repo/alpha',
        tries
      })
    const dayFile = path.join(routing, '2026-12-07.jsonl')
    fs.writeFileSync(dayFile, `${routeLine(70_000, [{ status: 200 }])}\n`)
    worker = await mountWorker(main, { host })
    const beforeRewrite = (await worker.request('stats.get', {
      window: '2d'
    })) as StatsSnapshot
    assert.equal(beforeRewrite.totals.absorbed, 1)
    fs.writeFileSync(
      dayFile,
      [
        routeLine(60_000, [{ status: 429 }, { status: 200 }]),
        routeLine(59_000, [{ status: 429 }, { status: 200 }]),
        routeLine(58_000, [{ status: 429 }, { status: 200 }])
      ].join('\n') + '\n'
    )
    const afterRewrite = (await worker.request('stats.get', {
      window: '2d'
    })) as StatsSnapshot
    assert.equal(afterRewrite.totals.absorbed, 4)
    await worker.deactivate()
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
})
