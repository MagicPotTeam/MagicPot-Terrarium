import fs from 'node:fs'
import path from 'node:path'
import { vi } from 'vitest'

export const SHARE = '\\\\nas\\Desktop'

/**
 * Until vi.restoreAllMocks, both native real-path calls name everything on the drive of `folder`
 * by a share, as Windows does for a mapped network drive. The share does not exist, so code that
 * goes on to use such a name to reach a file fails.
 */
export function mapDriveOf(folder: string): void {
  const drive = path.parse(folder).root
  const realpath = fs.promises.realpath
  const native = fs.realpathSync.native
  const asked = (file: unknown): string =>
    String(file).replace(/^\\\\nas\\Desktop(\\|$)/i, () => drive)
  const answer = (real: string): string =>
    real.toLowerCase().startsWith(drive.toLowerCase())
      ? `${SHARE}\\${real.slice(drive.length)}`.replace(/\\$/, '')
      : real
  vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file) =>
    answer(await realpath(asked(file)))
  )
  vi.spyOn(fs.realpathSync, 'native').mockImplementation((file) => answer(native(asked(file))))
}
