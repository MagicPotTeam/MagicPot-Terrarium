/* eslint-disable no-control-regex -- Windows illegal name check intentionally matches control characters. */
/**
 * MagicPot addition: deterministic cross-platform Windows-safe download candidate names, applied
 * by an injected hook on every candidate (base, numbered, random) before open('wx'). Default
 * `Downloads` behaviour stays KT-exact when the hook is absent.
 */
import * as path from 'node:path'
import { pyRepr } from './agentThreadBrowserSecrets'

export const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'CONIN$',
  'CONOUT$',
  'CLOCK$',
  ...Array.from({ length: 10 }, (_, i) => `COM${i}`),
  ...Array.from({ length: 10 }, (_, i) => `LPT${i}`),
  'COM¹',
  'COM²',
  'COM³',
  'LPT¹',
  'LPT²',
  'LPT³'
])
const WINDOWS_ILLEGAL = /[<>:"/\\|?*\x00-\x1f]/
export const RESERVED_PREFIX = 'download_'
export const MAX_NAME_UTF16_UNITS = 255
export const MAX_PATH_UTF16_UNITS = 259

export class DownloadNameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DownloadNameError'
  }
}

/** Strip trailing `.` and spaces repeatedly (step 1). */
export function stripTrailingDotsAndSpaces(name: string): string {
  return name.replace(/[. ]+$/u, '')
}

/** Step 2: reserved device name check on the part before the first dot, trailing trim. */
export function protectedReservedName(name: string): string {
  const firstDot = name.indexOf('.')
  const beforeDot = (firstDot < 0 ? name : name.slice(0, firstDot)).replace(/[. ]+$/u, '')
  return WINDOWS_RESERVED_NAMES.has(beforeDot.toUpperCase()) ? `${RESERVED_PREFIX}${name}` : name
}

/** Steps 1+2: deterministic safe candidate name (empty after step 1 falls back to `download`). */
export function safeCandidateName(name: string): string {
  let current = stripTrailingDotsAndSpaces(name)
  if (current === '') current = 'download'
  return protectedReservedName(current)
}

/** Step 3: validate the final name and full path; fixed errors, no truncation/renaming. */
export function validateCandidatePath(directory: string, name: string): void {
  if (WINDOWS_ILLEGAL.test(name))
    throw new DownloadNameError(
      `download file name ${pyRepr(name)} contains characters Windows does not allow`
    )
  if (name.length > MAX_NAME_UTF16_UNITS)
    throw new DownloadNameError(
      `download file name is longer than ${MAX_NAME_UTF16_UNITS} UTF-16 units`
    )
  if (path.join(directory, name).length > MAX_PATH_UTF16_UNITS)
    throw new DownloadNameError(`download path is longer than ${MAX_PATH_UTF16_UNITS} UTF-16 units`)
}

/** Injected candidate hook: steps 1+2 then step 3, returning the validated candidate name. */
export function windowsSafeCandidateHook(directory: string, candidate: string): string {
  const name = safeCandidateName(candidate)
  validateCandidatePath(directory, name)
  return name
}
