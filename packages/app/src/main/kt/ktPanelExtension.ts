import { stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * The folder of the new Agent panel (the extension KohakuTerrarium ships with it: its page and
 * host), or null without it. Only files are looked up: where KohakuTerrarium is installed is
 * asked from its service, which is loaded here and only when this runs; nothing is started.
 * Whatever goes wrong counts as not installed.
 */
export async function findKtPanelExtension(): Promise<string | null> {
  try {
    const { findKtInstallation } = await import('./ktService')
    const { ktSourceRoot } = await findKtInstallation()
    const extensionDir = path.join(ktSourceRoot, 'extensions', 'vscode')
    for (const file of ['extension.cjs', 'bridge.js', path.join('page', 'index.html')])
      if (!(await stat(path.join(extensionDir, 'dist', file))).isFile()) return null
    return extensionDir
  } catch {
    return null
  }
}
