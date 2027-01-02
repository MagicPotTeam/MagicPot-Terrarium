/**
 * Small helpers the stores share. The old file system classes keep theirs private; these are the
 * same expressions, written once for the three stores that talk to the Rust host.
 */
import path from 'path'

/** Strip UTF-8 BOM and other invisible leading characters that cloud-sync tools may inject. */
export function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/^\0+/, '')
}

/** The key two paths are compared by when deciding whether they name the same directory. */
export function normalizePathKey(targetPath: string): string {
  const normalized = path.normalize(targetPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}
