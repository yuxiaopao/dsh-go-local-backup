import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { workspacePath, mergeWorkspace } from '../lib/workspaces.js'
import { atomic, locate } from '../lib/storage.js'
import { pack } from '../lib/snapshot.js'
import { preview, restore, undo, discard } from '../lib/restore.js'

function registry(id, dir, ids, extra = {}) {
  const row = {
    path: dir,
    title: 'My workspace',
    sessionIds: ids,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  }
  return Buffer.from(
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        workspaceIds: [id],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        ...extra,
      },
      tables: { workspaces: { [id]: row } },
    }),
  )
}

test('restore only chats: reindex Zstd and plaintext in an initialized registry, preserve edits and undo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chats-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const [src, dst, cache] = ['src', 'dst', 'chunks'].map((x) => {
    const p = path.join(dir, x)
    fs.mkdirSync(p)
    return p
  })
  const old = registry('first', '/work', ['local'], {
    defaultWorkspaceId: 'first',
    pinnedSessionIds: ['local'],
  })
  atomic(dst, workspacePath, old)
  for (const [id, cwd, compressed] of [
    ['another', '/work', true],
    ['plain', '/somewhere-else', false],
  ]) {
    const b = Buffer.from(JSON.stringify({ type: 'session', version: 4, id, cwd }) + '\n{}\n')
    atomic(
      src,
      `sessions/from/${id}/session.v4.jsonl` + (compressed ? '.zstd' : ''),
      compressed ? zstdCompressSync(b) : b,
    )
  }
  const signal = new AbortController().signal,
    api = { signal, blob: (sha) => fs.readFileSync(path.join(cache, sha)) }
  const m = await pack(src, cache, ['sessions'], signal)
  const show = () => preview(dst, api, m, ['sessions'], false, () => {})
  const plan = await show()
  assert.equal(plan.add, 2)
  assert.equal(plan.change, 1)
  const file = locate(dst, workspacePath)
  assert.deepEqual(fs.readFileSync(file), old)
  const point = await restore(dst, plan, plan.ticket)
  discard(plan)
  const doc = JSON.parse(fs.readFileSync(file))
  assert.deepEqual(doc.tables.workspaces.first.sessionIds, ['local', 'another'])
  assert.equal(doc.global.workspaceIds.length, 2)
  assert.deepEqual(doc.global.pinnedSessionIds, ['local'])
  const again = await show()
  assert.equal(again.entries.length, 0)
  discard(again)
  undo(dst, point.id)
  assert.deepEqual(fs.readFileSync(file), old)
})

test('registry merge deduplicates IDs and paths, preserves local pin state, and rejects unsafe registry shapes', () => {
  const a = registry('id', '/original', ['existing'], { pinnedSessionIds: ['existing'] })
  const b = registry('id', '/second', ['existing', 'incoming'], {
    archivedSessionIds: ['existing', 'incoming'],
  })
  const result = mergeWorkspace(a, b, []),
    doc = JSON.parse(result)
  assert.deepEqual(doc.global.archivedSessionIds, ['incoming'])
  assert.deepEqual(doc.global.pinnedSessionIds, ['existing'])
  assert.equal(doc.global.workspaceIds.length, 2)
  assert.deepEqual(doc.tables.workspaces[doc.global.workspaceIds[1]].sessionIds, ['incoming'])
  assert.equal(mergeWorkspace(result, b, []), result)
  for (const invalid of [
    registry('id', '/x', ['x', 'x']),
    registry('id', 'relative', []),
    registry('id', '/x', [], { pendingMutation: { operation: 'delete' } }),
    Buffer.from('{'),
  ]) {
    assert.throws(() => mergeWorkspace(a, invalid, []), /工作区/)
  }
})
