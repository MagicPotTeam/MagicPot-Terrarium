// The error the old implementation would have thrown, built from the detail the Rust host answers
// with, and the one request every service sends through the client.
import { getSystemErrorMap } from 'node:util'
import {
  RustHostMethodError,
  type RustHostClient,
  type RustHostErrorDetail,
  type RustHostIoErrorDetail,
  type RustHostThrownErrorDetail
} from './types'

export type NodeIoError = Error & {
  errno?: number
  code: string
  syscall: string
  path?: string
  dest?: string
}

/** What a `thrown` answer carries beyond its message; only the fields the host sent are set. */
export type NodeThrownError = Error & { code?: string; errno?: number }

function ioError(detail: RustHostIoErrorDetail): NodeIoError {
  // The description is Node's own for this platform: the same table Node formats its file system
  // errors with, keyed by the error number and looked up by the code name.
  const entry = [...getSystemErrorMap()].find(([, [code]]) => code === detail.code)
  // A failed read or write after the open reports no path in Node; the host sends an empty one.
  const hasPath = typeof detail.path === 'string' && detail.path !== ''
  let message = `${detail.code}: ${entry?.[1][1] ?? 'unknown error'}, ${detail.syscall}`
  if (hasPath) message += ` '${detail.path}'`
  if (detail.dest !== undefined) message += ` -> '${detail.dest}'`
  const error = new Error(message) as NodeIoError
  if (entry) error.errno = entry[0]
  error.code = detail.code
  error.syscall = detail.syscall
  if (hasPath) error.path = detail.path
  if (detail.dest !== undefined) error.dest = detail.dest
  return error
}

/** A thrown error of the old implementation that is told by more than its text (a class name,
 * a code, an errno). The service that needs the real class builds it from RustHostMethodError
 * itself; this is the plain shape every other caller sees. */
function thrownError(detail: RustHostThrownErrorDetail): NodeThrownError {
  const error = new Error(detail.message) as NodeThrownError
  if (detail.name !== undefined) error.name = detail.name
  if (detail.code !== undefined) error.code = detail.code
  if (detail.errno !== undefined) error.errno = detail.errno
  return error
}

/**
 * The error to throw for an `io`, `message` or `thrown` detail; undefined for every other kind,
 * which the caller handles by falling back to the TypeScript implementation.
 */
export function nodeErrorFromDetail(
  detail: RustHostErrorDetail
): NodeIoError | NodeThrownError | Error | undefined {
  switch (detail.kind) {
    case 'io':
      return ioError(detail)
    case 'message':
      return new Error(detail.message)
    case 'thrown':
      return thrownError(detail)
    default:
      return undefined
  }
}

/**
 * One request to the host. An `io`, `message` or `thrown` answer is thrown as the error the old
 * implementation throws; the three host errors (unavailable, lost, other kinds of detail) are
 * left for runRustHostService to handle.
 */
export async function callRustHost(
  client: RustHostClient,
  method: string,
  params: Readonly<Record<string, unknown>>,
  onPart?: (value: unknown) => void
): Promise<unknown> {
  try {
    return await client.call(method, params, onPart)
  } catch (error) {
    if (error instanceof RustHostMethodError) {
      const nodeError = nodeErrorFromDetail(error.detail)
      if (nodeError) throw nodeError
    }
    throw error
  }
}
