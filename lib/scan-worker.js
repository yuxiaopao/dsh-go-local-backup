// Directory walks can take hundreds of milliseconds on Android's proot.
// Keep the engine event loop available for the user's conversation.
import { parentPort, workerData } from 'node:worker_threads'
import { scanSources } from './automatic.js'
import { Notice } from './github.js'

if (parentPort && workerData?.job === 'local-backup:scan') {
  try {
    const scan = scanSources(workerData.root, new AbortController().signal)
    for (const f of scan.files) delete f.info
    parentPort.postMessage({ scan })
  } catch (e) {
    parentPort.postMessage({
      error: e instanceof Notice ? e.message : '本机文件正在变化，稍后自动重试。',
    })
  }
}
