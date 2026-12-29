import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renderKtLlmProfilesYaml } from './ktEnvironment'

const CREATURE_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const RESERVED_CREATURE_IDS = new Set(['agent'])
const YAML_RESERVED = /^(?:true|false|null|yes|no|on|off|y|n)$/i
const YAML_NUMBER = /^[+-]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const MAX_RENAME_ATTEMPTS = 5
const RENAME_RETRY_DELAY_MS = 25

function errorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function yamlScalar(value: string): string {
  if (/^[0-9]/.test(value) || YAML_RESERVED.test(value) || YAML_NUMBER.test(value)) {
    return `'${value.replace(/'/g, "''")}'`
  }
  return value
}

function renderProfiles(entries: ReadonlyMap<string, number>): string {
  const base = renderKtLlmProfilesYaml()
  let output = base.endsWith('\n') ? base : `${base}\n`
  for (const [creatureId, contextTokens] of entries) {
    const scalar = yamlScalar(creatureId)
    output += `    ${scalar}:\n`
    output += `      model: ${scalar}\n`
    output += `      max_context: ${contextTokens}\n`
  }
  return output
}

/** Puts a new file in the place of the old one in one step: no start finds half of it. */
export async function replaceFile(
  filePath: string,
  content: string,
  what = 'model profiles'
): Promise<void> {
  const directory = path.dirname(filePath)
  try {
    await mkdir(directory, { recursive: true })
  } catch (error) {
    throw new Error(`Unable to create ${what} directory ${directory}: ${errorMessage(error)}`)
  }

  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let renamed = false
  try {
    try {
      await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      throw new Error(`Unable to write temporary ${what} file ${tempPath}: ${errorMessage(error)}`)
    }

    let lastError: unknown = null
    for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt += 1) {
      try {
        await rename(tempPath, filePath)
        renamed = true
        return
      } catch (error) {
        lastError = error
        const code = errorCode(error)
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
          break
        }
        if (attempt === MAX_RENAME_ATTEMPTS) {
          break
        }
        await delay(RENAME_RETRY_DELAY_MS * attempt)
      }
    }
    throw new Error(`Unable to replace ${what} file ${filePath}: ${errorMessage(lastError)}`)
  } finally {
    if (!renamed) {
      try {
        await unlink(tempPath)
      } catch {
        // The temporary file may not exist if writing it failed.
      }
    }
  }
}

export class KtModelProfiles {
  private readonly filePath: string
  private entries = new Map<string, number>()
  private queue: Promise<void> = Promise.resolve()

  constructor(userDataDir: string) {
    this.filePath = path.join(userDataDir, 'kt', 'config', 'llm_profiles.yaml')
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  set(creatureId: string, contextTokens: number): Promise<void> {
    if (!CREATURE_ID_PATTERN.test(creatureId)) {
      return Promise.reject(new Error(`Invalid creatureId: ${creatureId}`))
    }
    if (RESERVED_CREATURE_IDS.has(creatureId)) {
      return Promise.reject(new Error(`Reserved creatureId: ${creatureId}`))
    }
    if (!Number.isInteger(contextTokens) || contextTokens <= 0) {
      return Promise.reject(new Error(`contextTokens must be a positive integer: ${contextTokens}`))
    }
    return this.enqueue(async () => {
      const next = new Map(this.entries)
      next.set(creatureId, contextTokens)
      const content = renderProfiles(next)
      await replaceFile(this.filePath, content)
      this.entries = next
    })
  }
}
