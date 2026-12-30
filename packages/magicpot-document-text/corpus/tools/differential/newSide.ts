// The program under test: one subprocess per input, speaking the package's line protocol
// (request line on stdin, answer line on stdout, ACK on stdin, exit 0). A broken request ends the
// program with exit code 2 and nothing on stdout. One input gets at most `timeoutMs` in total.
import { spawn, type ChildProcess } from 'node:child_process'
import type { NewResult } from './types'

export const INPUT_TIMEOUT_MS = 8000

const active = new Set<ChildProcess>()

/** The only environment a tested program gets: LANG=C, plus the Windows system roots node needs. */
export function programEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: 'C' }
  if (process.platform === 'win32') {
    for (const name of ['SystemRoot', 'WINDIR'])
      if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

export function killActiveChildren(): void {
  for (const child of active) {
    try {
      child.kill()
    } catch {
      // already gone
    }
  }
  active.clear()
}

export function runProgram(
  program: string,
  args: string[],
  frame: Buffer,
  timeoutMs = INPUT_TIMEOUT_MS,
  stderrFd: number | 'ignore' = 'ignore'
): Promise<NewResult> {
  return new Promise((resolve) => {
    const started = Date.now()
    const finish = (result: NewResult): void => {
      clearTimeout(timer)
      active.delete(child)
      resolve(result)
    }
    let child: ChildProcess
    try {
      child = spawn(program, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', stderrFd],
        env: programEnv()
      })
    } catch (error) {
      resolve({
        kind: 'spawn-error',
        message: (error as Error).message,
        durationMs: Date.now() - started
      })
      return
    }
    active.add(child)
    let stdout = Buffer.alloc(0)
    let line: Buffer | null = null
    let afterLine = Buffer.alloc(0)
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // already gone
      }
      finish({ kind: 'timeout', durationMs: Date.now() - started })
    }, timeoutMs)
    child.stdout!.on('data', (chunk: Buffer) => {
      if (line !== null) {
        afterLine = Buffer.concat([afterLine, chunk])
        return
      }
      stdout = Buffer.concat([stdout, chunk])
      const newline = stdout.indexOf(0x0a)
      if (newline < 0) return
      line = Buffer.from(stdout.subarray(0, newline))
      afterLine = Buffer.from(stdout.subarray(newline + 1))
      // Receipt: the program must still be reading and must end with 0 afterwards; after the ACK
      // nothing more comes, so stdin is closed.
      child.stdin!.write('ACK\n', () => child.stdin!.end())
    })
    // A program that is gone ignores the write; that alone is not a defect, the exit code is.
    child.stdin!.on('error', () => {})
    // 'close' comes after the stdio streams ended, so every byte of stdout has been seen; stdin is
    // ended as soon as the process is gone so that 'close' is not held back by it.
    child.on('exit', () => {
      child.stdin!.end()
    })
    child.on('close', (code, signal) => {
      const durationMs = Date.now() - started
      const exit = code ?? (signal ? 128 : -1)
      if (line === null) {
        finish({ kind: 'exit', code: exit, durationMs, stdoutBytes: stdout.length })
        return
      }
      const problems: string[] = []
      if (exit !== 0) problems.push(`exit code ${exit}`)
      if (afterLine.length > 0) problems.push(`${afterLine.length} extra stdout bytes`)
      finish({
        kind: 'response',
        bytes: line,
        tailBroken: problems.length > 0,
        tailDetail: problems.join(', '),
        durationMs
      })
    })
    child.on('error', (error) => {
      finish({ kind: 'spawn-error', message: error.message, durationMs: Date.now() - started })
    })
    child.stdin!.write(frame)
    child.stdin!.write('\n')
  })
}
