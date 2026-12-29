// For tests only: the preload script as the application's build makes it, from the `preload` part
// of config/electron/electron.vite.config.ts, written into `folder`.
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))

export type BuiltPreload = {
  folder: string
  /** For each file the build wrote, the source files in it. */
  files: Record<string, string[]>
}

export async function buildPreload(folder: string): Promise<BuiltPreload> {
  // A path, not a file: address, so that the config is bundled with what it imports.
  const source = path.join(repository, 'config/electron/electron.vite.config.ts')
  const out = path.join(folder, 'preload')
  const list = path.join(folder, 'files.json')
  // The config stands below node_modules: from there it finds what the real one imports.
  const cache = path.join(repository, 'node_modules', '.cache')
  await mkdir(cache, { recursive: true })
  const settings = await mkdtemp(path.join(cache, 'kt-preload-build-'))
  const config = path.join(settings, 'preload.config.mjs')
  await writeFile(
    config,
    `import source from ${JSON.stringify(source.replaceAll('\\', '/'))}
import { writeFileSync } from 'node:fs'
const whole = await (typeof source === 'function' ? source({ command: 'build', mode: 'pure' }) : source)
const note = {
  name: 'note-the-files',
  generateBundle(_options, bundle) {
    const chunks = Object.values(bundle).filter((item) => item.type === 'chunk')
    const files = Object.fromEntries(chunks.map((item) => [item.fileName, item.moduleIds]))
    writeFileSync(${JSON.stringify(list)}, JSON.stringify(files))
  }
}
export default {
  preload: {
    ...whole.preload,
    plugins: [...whole.preload.plugins, note],
    build: { ...whole.preload.build, watch: null, outDir: ${JSON.stringify(out)}, emptyOutDir: true }
  }
}
`
  )
  const build = `import('electron-vite').then(({ build }) => build({
    root: ${JSON.stringify(settings)}, configFile: ${JSON.stringify(config)}, mode: 'pure',
    envFile: false, logLevel: 'error'
  }))`
  // In a process of its own: the build changes settings that the test runner shares.
  try {
    await promisify(execFile)(process.execPath, ['-e', build], {
      cwd: repository,
      env: { ...process.env, NODE_ENV: 'production', VITE_BUILD_MODE: 'pure' },
      maxBuffer: 16 * 1024 * 1024
    })
  } finally {
    await rm(settings, { recursive: true, force: true })
  }
  return { folder: out, files: JSON.parse(await readFile(list, 'utf8')) }
}
