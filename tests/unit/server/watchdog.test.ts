// @vitest-environment node
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(process.cwd())
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx')
const WATCHDOG_URL = pathToFileURL(join(REPO_ROOT, 'src', 'server', 'watchdog.ts')).href

let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'aideck-watchdog-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

interface ChildResult {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}

async function runScript(source: string, timeoutMs: number): Promise<ChildResult> {
  const script = join(tmp, `child-${Math.random().toString(36).slice(2)}.ts`)
  await writeFile(script, source)

  return new Promise<ChildResult>((resolvePromise, reject) => {
    const child = spawn(TSX, [script], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'ignore', 'pipe']
    })

    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child did not exit within ${timeoutMs}ms; stderr=${stderr}`))
    }, timeoutMs)

    child.on('error', (cause) => {
      clearTimeout(timer)
      reject(cause)
    })

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, stderr })
    })
  })
}

describe('startWatchdog', () => {
  it('takes the process down when the event loop is blocked', async () => {
    const result = await runScript(
      `import { startWatchdog } from ${JSON.stringify(WATCHDOG_URL)}

startWatchdog({ timeoutMs: 500, intervalMs: 100 })

const end = Date.now() + 10_000
while (Date.now() < end) {
  // Synchronous busy loop: no heartbeat can be posted.
}
`,
      5_000
    )

    expect(result.stderr).toContain('event loop blocked')
    // Node's process.exit() only stops a worker thread. The watchdog must take
    // the whole process down, which on POSIX surfaces as a terminating signal
    // (Node reports it as a signal, or as 128+signal on some platforms).
    const failed = result.signal !== null || (result.code !== null && result.code !== 0)
    expect(failed).toBe(true)
  }, 10_000)

  it('stops cleanly and lets the process exit 0 when the event loop is healthy', async () => {
    const result = await runScript(
      `import { startWatchdog } from ${JSON.stringify(WATCHDOG_URL)}

const watchdog = startWatchdog({ timeoutMs: 500, intervalMs: 100 })
setTimeout(() => {
  void watchdog.stop()
}, 1_500)
`,
      5_000
    )

    expect(result.stderr).not.toContain('event loop blocked')
    expect(result.code).toBe(0)
  }, 10_000)
})
