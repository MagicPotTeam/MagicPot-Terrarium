import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'

// \\server\... or \\?\UNC\..., but not the \\?\C:\ and \\.\ namespaces.
const SHARE = /^\\\\(?:\?\\UNC\\|[^\\?.])/i

/**
 * Whether the file, or the folder it is going to be created in, lies on a network share. A mapped
 * drive letter counts: Windows reports the real path of its files by the share's name.
 */
export function isOnNetworkDrive(file: string): boolean {
  if (process.platform !== 'win32' || file === ':memory:') return false
  try {
    let current = path.resolve(file)
    while (!existsSync(current)) {
      const parent = path.dirname(current)
      if (parent === current) return false
      current = parent
    }
    return SHARE.test(realpathSync.native(current))
  } catch {
    // Unknown is treated as local, which is how every drive was treated before.
    return false
  }
}
