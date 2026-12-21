import { test } from 'node:test'
import assert from 'node:assert/strict'
import { downloadCli } from '../lib/cli-download.js'
import { sha256 } from '../lib/github.js'

const data = Buffer.alloc(1024 * 1024 + 98, 42)
const hash = sha256(data)
const signal = new AbortController().signal
const run = (fetch, abort = signal) =>
  downloadCli('https://example.org/fixture', data.length, hash, abort, () => {}, fetch)

test('a broken official CLI download resumes in the same operation and validates the whole release', async () => {
  const ranges = []
  const bytes = await run(async (_, opt) => {
    assert.equal(opt.headers['Accept-Encoding'], 'identity')
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(opt.headers.Range).map(Number)
    ranges.push([a, b])
    return new Response(data.subarray(a, ranges.length === 1 ? 10 : b + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${a}-${b}/${data.length}` },
    })
  })
  assert.deepEqual(bytes, data)
  assert.deepEqual(ranges, [
    [0, 1048575],
    [10, 1048585],
    [1048586, data.length - 1],
  ])
})

test('the login component rejects broken ranges, bad content and cancellation', async () => {
  await assert.rejects(
    run(async () => new Response(data, { status: 206 })),
    /范围/,
  )
  await assert.rejects(
    run(async () => new Response(Buffer.alloc(data.length))),
    /校验/,
  )
  await assert.rejects(
    run(async () => new Response(Buffer.alloc(data.length + 1))),
    /大小/,
  )
  const abort = new AbortController()
  await assert.rejects(
    run(async () => {
      abort.abort()
      return new Response(data)
    }, abort.signal),
    { name: 'AbortError' },
  )
  assert.deepEqual(await run(async () => new Response(data)), data)
})
