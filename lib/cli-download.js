import { setTimeout as pause } from 'node:timers/promises'
import { Notice, check, sha256 } from './github.js'

// An official release is 13–15 MiB. Avoid restarting a large transfer on slow links.
// No login data is involved. Only the full, pinned digest authorizes extraction.
export async function downloadCli(url, size, digest, signal, progress, transport = fetch) {
  const data = Buffer.alloc(size)
  let offset = 0,
    failures = 0
  const report = () => progress(1, `下载官方 GitHub CLI · ${Math.floor((offset * 100) / size)}%`)
  report()
  while (offset < size) {
    signal.throwIfAborted()
    const before = offset,
      end = Math.min(size - 1, offset + 1024 ** 2 - 1)
    const scope = new AbortController()
    try {
      const response = await transport(url, {
        signal: AbortSignal.any([signal, scope.signal, AbortSignal.timeout(120000)]),
        headers: { Range: `bytes=${offset}-${end}`, 'Accept-Encoding': 'identity' },
      })
      if (response.status === 206) {
        check(
          response.headers.get('content-range') === `bytes ${offset}-${end}/${size}`,
          '登录组件下载范围有误，请重试。',
        )
      } else if (response.status === 200 && offset === 0) {
        // Some CDNs ignore the first range. Accept the complete asset if it checks out.
      } else if (response.status >= 500) throw new Error('retry')
      else throw new Notice('下载官方 GitHub CLI 失败，请检查网络后重试。')
      const limit = response.status === 206 ? end + 1 : size
      for await (const chunk of response.body) {
        signal.throwIfAborted()
        check(offset + chunk.length <= limit, '登录组件大小异常。')
        data.set(chunk, offset)
        offset += chunk.length
        report()
      }
      if (offset !== limit) throw new Error('partial')
      failures = 0
    } catch (e) {
      signal.throwIfAborted()
      if (e instanceof Notice) throw e
      if (offset > before) failures = 0
      if (++failures >= 3) throw new Notice('下载登录组件超时，请换网络后重新登录。')
      await pause(550 * failures, null, { signal })
    } finally {
      scope.abort()
    }
  }
  check(sha256(data) === digest, '登录组件校验失败。')
  return data
}
