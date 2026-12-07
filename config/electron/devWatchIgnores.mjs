// Generated runtime folders and files the dev watchers skip, as globs below the project root.
// `*` matches within one path segment.
export const GENERATED_RUNTIME_WATCH_PATHS = [
  '.cache',
  '.codex-tmp',
  '.staging',
  '.eslintcache',
  'aiengineelectron-dev',
  '.aiengineelectron-dev',
  'Codex-Junk',
  '.Codex-Junk',
  'AutoSave',
  '.AutoSave',
  'chat_media',
  '.chat_media',
  'report_bundles',
  '.report_bundles',
  'canvas-target-failures',
  '.canvas-target-failures',
  '*__tab-project-*',
  '.*__tab-project-*',
  '.magicpot-trash',
  'vendor/comfyui',
  'benchmark-results',
  'node-tests',
  'playwright-report',
  'screenshots',
  'out',
  'dist',
  'packages/runtime-assets/build'
]

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const pathGlobSource = (glob) =>
  glob
    .split('/')
    .map((segment) => escapeRegExp(segment).replaceAll('\\*', '[^/]*'))
    .join('/')

/**
 * Watch ignores for Vite's file watcher (chokidar) and Rollup's main/preload watch, as regular
 * expressions over absolute paths. Each one matches only below `projectRoot`. Unanchored globs
 * such as `**\/.magicpot-trash/**` also matched the root's own ancestors, so in the private dev
 * workspace (<repo>/.magicpot-trash/magicpot-private-dev) every source file was ignored: edits
 * neither hot-updated the renderer nor restarted the main process.
 *
 * Both watchers test paths with forward slashes (anymatch and Rollup normalise them), and a
 * regular expression survives that, where an escaped absolute glob would not.
 *
 * @param {string} projectRoot absolute project root
 * @param {NodeJS.Platform} [platform]
 * @returns {RegExp[]}
 */
export function createDevWatchIgnores(projectRoot, platform = process.platform) {
  const root = escapeRegExp(projectRoot.replaceAll('\\', '/').replace(/\/+$/, ''))
  // Windows paths are case-insensitive, and the drive letter's case varies between tools.
  const flags = platform === 'win32' ? 'i' : ''
  return GENERATED_RUNTIME_WATCH_PATHS.map(
    (glob) => new RegExp(`^${root}/(?:.*/)?${pathGlobSource(glob)}(?:/|$)`, flags)
  )
}
