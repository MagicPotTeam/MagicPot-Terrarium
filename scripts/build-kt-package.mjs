// Packs the KohakuTerrarium runtime into its own release asset. Extracted into the MagicPot folder,
// the one that holds magicpot.exe, it gives the paths the application looks for, so the archive has
// kohakuterrarium/, kt_python/ and packages/ at its top and no folder around them.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepareEmbeddedKt } from './prepare-embedded-kt.mjs'
import { MAX_ASSET_BYTES, ktAssetName } from './release/release-contract.mjs'

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const KT_LICENSE_PATH = 'packages/runtime-assets/resources/licenses/THIRD_PARTY_KT'
export const KT_REQUIRED_FILES = [
  'kohakuterrarium/LICENSE',
  'kohakuterrarium/src/kohakuterrarium/serving/desktop/server.py',
  'kt_python/python.exe',
  KT_LICENSE_PATH
]
const KT_DIRECTORIES = ['kohakuterrarium', 'kt_python']
// What electron-builder kept out of the application folder when KT was part of the embedded build:
// its filter dropped Python caches, and its copy always skips .DS_Store and .gitkeep.
const EXCLUDED_NAMES = ['__pycache__', '*.pyc', '.DS_Store', '.gitkeep']
const EXCLUDED_PATH = /(^|\/)(__pycache__|\.DS_Store|\.gitkeep)(\/|$)|\.pyc$/i

/** Reads the entries from the output of `7za l -slt -ba`. */
export function parseArchiveListing(listing) {
  return listing
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const field = (name) => new RegExp(`^${name} = (.*)$`, 'm').exec(block)?.[1]?.trim()
      const entry = field('Path')
      if (!entry) return null
      return {
        path: entry.replaceAll('\\', '/'),
        directory: field('Folder') === '+' || (field('Attributes') ?? '').startsWith('D')
      }
    })
    .filter(Boolean)
}

/** Throws unless the archive holds exactly what the KT package is meant to hold. */
export function assertKtArchive(entries, bytes, maxBytes = MAX_ASSET_BYTES) {
  const files = new Set(entries.filter((entry) => !entry.directory).map((entry) => entry.path))
  const missing = KT_REQUIRED_FILES.filter((file) => !files.has(file))
  if (missing.length > 0) throw new Error(`KT package is missing: ${missing.join(', ')}`)

  const unexpected = entries.filter(({ path: name, directory }) => {
    if (EXCLUDED_PATH.test(name)) return true
    const top = name.split('/')[0]
    if (KT_DIRECTORIES.includes(top)) return !directory && name === top
    // Only the license inventory lives under packages/.
    return directory ? !`${KT_LICENSE_PATH}/`.startsWith(`${name}/`) : name !== KT_LICENSE_PATH
  })
  if (unexpected.length > 0) {
    const shown = unexpected.slice(0, 5).map((entry) => entry.path)
    throw new Error(`KT package has unexpected entries: ${shown.join(', ')}`)
  }

  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes >= maxBytes) {
    throw new Error(`KT package size ${bytes} is not below the ${maxBytes} byte asset limit`)
  }
}

function runSevenZip(executable, args, cwd) {
  return execFileSync(executable, args, {
    cwd,
    encoding: 'utf8',
    // The listing of the Python runtime has tens of thousands of lines.
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit']
  })
}

/**
 * Prepares KT and writes `<outDir>/<asset name>`. The file only appears under that name after its
 * contents were checked. 7-Zip and its arguments are the ones electron-builder uses for win.7z.
 */
export async function buildKtPackage({
  stagingDir,
  outDir,
  version,
  timestamp,
  maxBytes = MAX_ASSET_BYTES,
  prepare = (outRoot) => prepareEmbeddedKt({ outRoot }),
  getSevenZip = () => require('app-builder-lib/out/toolsets/7zip.js').getPath7za(),
  run = runSevenZip
}) {
  const startedAt = Date.now()
  const staging = path.resolve(stagingDir)
  const outFile = path.join(path.resolve(outDir), ktAssetName(version, timestamp))
  const partial = `${outFile}.partial`
  // A package left by an earlier run must not pass for the result of this one.
  fs.rmSync(outFile, { force: true })
  fs.rmSync(partial, { force: true })
  await prepare(staging)

  // The license inventory is staged beside the two directories; give it its packaged path. Nothing
  // else under packages/ is removed here (the folder can be chosen with KT_OUT); a stray file left
  // there fails the check of the archive instead.
  fs.mkdirSync(path.dirname(path.join(staging, KT_LICENSE_PATH)), { recursive: true })
  fs.copyFileSync(path.join(staging, 'THIRD_PARTY_KT'), path.join(staging, KT_LICENSE_PATH))

  const sevenZip = await getSevenZip()
  const { compute7zCompressArgs } = require('app-builder-lib/out/targets/archive.js')
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  try {
    run(
      sevenZip,
      [
        ...compute7zCompressArgs('7z'),
        '-t7z',
        partial,
        ...KT_DIRECTORIES,
        'packages',
        ...EXCLUDED_NAMES.map((name) => `-xr!${name}`)
      ],
      staging
    )
    const bytes = fs.statSync(partial).size
    const entries = parseArchiveListing(run(sevenZip, ['l', '-slt', '-ba', partial], staging))
    assertKtArchive(entries, bytes, maxBytes)
    fs.renameSync(partial, outFile)
    const fileCount = entries.filter((entry) => !entry.directory).length
    return { outFile, bytes, fileCount, milliseconds: Date.now() - startedAt }
  } finally {
    fs.rmSync(partial, { force: true })
  }
}

// Not a comparison of paths: started through a linked folder they differ, and nothing would run.
if (import.meta.main) {
  const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  buildKtPackage({
    stagingDir: process.env.KT_OUT || path.join(repoRoot, '.staging', 'kt'),
    outDir: path.join(repoRoot, 'dist', 'kt'),
    version,
    // The same rule as the electron-builder file names: no timestamp, no suffix.
    timestamp: process.env.MAGICPOT_RELEASE_TIMESTAMP
  })
    .then(({ outFile, bytes, fileCount, milliseconds }) => {
      console.log(
        `[build-kt-package] ${outFile}: ${bytes} bytes, ${fileCount} files, ` +
          `${Math.round(milliseconds / 1000)} s`
      )
    })
    .catch((error) => {
      console.error(error)
      process.exit(1)
    })
}
