import { Worker } from 'node:worker_threads'

export interface WatchdogOptions {
  /** How long the worker waits without a heartbeat before killing the process.
   *  Default: 30_000 */
  timeoutMs?: number
  /** How often the main thread posts a heartbeat. Default: 5_000 */
  intervalMs?: number
}

export interface Watchdog {
  stop(): Promise<void>
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')

const { timeoutMs, intervalMs } = workerData
const checkEveryMs = Math.max(10, Math.min(intervalMs, Math.floor(timeoutMs / 4)))

let lastHeartbeat = Date.now()
parentPort.on('message', () => {
  lastHeartbeat = Date.now()
})

setInterval(() => {
  if (Date.now() - lastHeartbeat <= timeoutMs) return

  const seconds = Math.round(timeoutMs / 1000)
  fs.writeSync(
    2,
    'aideck: event loop blocked for ' + seconds +
      's, exiting so the supervisor restarts the server\\n'
  )

  // process.exit() inside a worker only stops that worker thread. SIGKILL is
  // the only way to take the whole process down while the main loop is wedged.
  process.kill(process.pid, 'SIGKILL')
  process.exit(1)
}, checkEveryMs)
`

/**
 * Starts a watchdog thread that kills the process when the main event loop
 * stops responding. The supervisor (launchd, systemd, etc.) then restarts it.
 */
export function startWatchdog(opts: WatchdogOptions = {}): Watchdog {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const intervalMs = opts.intervalMs ?? 5_000

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { timeoutMs, intervalMs }
  })

  // Without a listener, a worker error would crash the process with an
  // unhandled 'error' event. The watchdog is best-effort; log and carry on.
  worker.on('error', (cause) => {
    const message = cause instanceof Error ? cause.message : String(cause)
    process.stderr.write(`aideck: watchdog failed: ${message}\n`)
  })

  const heartbeat = setInterval(() => {
    worker.postMessage('heartbeat')
  }, intervalMs)
  heartbeat.unref()

  return {
    async stop() {
      clearInterval(heartbeat)
      await worker.terminate()
    }
  }
}
