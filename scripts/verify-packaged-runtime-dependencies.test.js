import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { makePdfFixture } from '../packages/app/src/main/agentLocalFiles/documents/__fixtures__/pdfFixtures'
import { afterEach, describe, expect, it } from 'vitest'
import { createPackage } from '@electron/asar'
import {
  requiredRuntimeFiles,
  maxPackagedProductionDependencies,
  verifyPackagedDependencyBudget,
  documentWorkerRuntimeAssets,
  bridgeChildRuntimeAssets,
  verifyPackagedBridgeChild,
  verifyPackagedDocumentWorker,
  verifyPackagedDocumentTextHelper,
  verifyPackagedRustHostHelper,
  verifyPackagedRuntimeDependencies
} from './verify-packaged-runtime-dependencies.mjs'

const tempRoots = []
const require = createRequire(import.meta.url)
const { createTransformer } = require('app-builder-lib/out/fileTransformer.js')
const afterPack = require('../packages/runtime-assets/build/afterPack.js').default

function removeFixtureDirectory(target, fixtureRoot) {
  const trashRoot = fs.realpathSync(path.join(process.cwd(), '.magicpot-trash'))
  const root = fs.realpathSync(fixtureRoot)
  const resolved = fs.realpathSync(target)
  const relative = path.relative(root, resolved)
  if (
    path.dirname(root) !== trashRoot ||
    !path.basename(root).startsWith('packaged-runtime-dependencies-test-') ||
    path.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`)
  )
    throw new Error('Refusing recursive cleanup outside the owned packaged fixture')
  fs.rmSync(resolved, { recursive: true, force: true })
}

async function createTempApp(
  includedFiles,
  packageJsonByRoot = {},
  corruptDocument = false,
  transformPdfMetadata = false,
  bridgeChange = {}
) {
  const trashRoot = path.join(process.cwd(), '.magicpot-trash')
  fs.mkdirSync(trashRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(trashRoot, 'packaged-runtime-dependencies-test-'))
  tempRoots.push(root)

  const sourceDir = path.join(root, 'source')
  const appOutDir = path.join(root, 'win-unpacked')
  fs.mkdirSync(path.join(appOutDir, 'resources'), { recursive: true })
  for (const relativePath of includedFiles) {
    const filePath = path.join(sourceDir, ...relativePath.split('/'))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const packageRoot = path.posix.dirname(relativePath)
    const packageJson = packageJsonByRoot[packageRoot]
    fs.writeFileSync(
      filePath,
      relativePath.endsWith('/package.json') && packageJson
        ? `${JSON.stringify(packageJson)}\n`
        : '{}\n'
    )
  }

  // Synthetic packaged closure: real hashes of owned fixture bytes, not production assets.
  const manifestPath = path.join(sourceDir, 'out/document-worker/manifest.json')
  if (fs.existsSync(manifestPath)) {
    const pdfPackagePath = path.join(sourceDir, 'node_modules/pdfjs-dist/package.json')
    if (fs.existsSync(pdfPackagePath))
      fs.writeFileSync(
        pdfPackagePath,
        JSON.stringify({
          name: 'pdfjs-dist',
          version: '6.3.289',
          main: 'build/pdf.mjs',
          keywords: ['fixture'],
          bugs: 'https://fixture.invalid/',
          scripts: {},
          ...packageJsonByRoot['node_modules/pdfjs-dist']
        })
      )
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        protocol: 'magicpot-document-worker-assets/v2',
        pdfjsVersion: '6.3.289',
        saxesVersion: '6.0.0',
        files: documentWorkerRuntimeAssets.map((relative) => ({
          path: relative,
          sha256: fs.existsSync(path.join(sourceDir, relative))
            ? createHash('sha256')
                .update(fs.readFileSync(path.join(sourceDir, relative)))
                .digest('hex')
            : '0'.repeat(64)
        }))
      })
    )
  }

  if (transformPdfMetadata) {
    const metadata = path.join(sourceDir, 'node_modules/pdfjs-dist/package.json')
    const transformer = createTransformer(sourceDir, {}, {})
    const changed = await transformer(metadata)
    expect(changed).not.toBeNull()
    expect(JSON.parse(changed)).not.toHaveProperty('scripts')
    expect(JSON.parse(changed)).not.toHaveProperty('keywords')
    fs.writeFileSync(metadata, changed)
  }

  if (corruptDocument)
    fs.writeFileSync(path.join(sourceDir, 'out/document-worker/index.cjs'), 'corrupt owned bytes')

  const bridgeManifestPath = path.join(sourceDir, 'out/bridge-child/manifest.json')
  if (fs.existsSync(bridgeManifestPath)) {
    const manifest = {
      protocol: 'magicpot-figplugin-bridge-child-assets/v1',
      files: bridgeChildRuntimeAssets.map((relative) => ({
        path: relative,
        sha256: fs.existsSync(path.join(sourceDir, relative))
          ? createHash('sha256')
              .update(fs.readFileSync(path.join(sourceDir, relative)))
              .digest('hex')
          : '0'.repeat(64)
      }))
    }
    bridgeChange.mutateManifest?.(manifest)
    fs.writeFileSync(bridgeManifestPath, JSON.stringify(manifest))
  }
  if (bridgeChange.corruptEntry)
    fs.writeFileSync(
      path.join(sourceDir, bridgeChildRuntimeAssets[0]),
      'corrupt Bridge child bytes'
    )

  const helper = path.join(appOutDir, 'bin', 'magicpot-command-job', 'magicpot-command-job.exe')
  fs.mkdirSync(path.dirname(helper), { recursive: true })
  fs.writeFileSync(helper, 'trusted-helper')
  fs.writeFileSync(
    `${helper}.sha256`,
    `${createHash('sha256').update(fs.readFileSync(helper)).digest('hex')}\n`
  )
  const documentTextHelper = path.join(
    appOutDir,
    'bin',
    'magicpot-document-text',
    'magicpot-document-text.exe'
  )
  fs.mkdirSync(path.dirname(documentTextHelper), { recursive: true })
  fs.writeFileSync(documentTextHelper, 'trusted-document-text-helper')
  fs.writeFileSync(
    `${documentTextHelper}.sha256`,
    `${createHash('sha256').update(fs.readFileSync(documentTextHelper)).digest('hex')}\n`
  )
  const rustHost = path.join(appOutDir, 'bin', 'magicpot-host', 'magicpot-host.exe')
  fs.mkdirSync(path.dirname(rustHost), { recursive: true })
  fs.writeFileSync(rustHost, 'trusted-rust-host')
  fs.writeFileSync(
    `${rustHost}.sha256`,
    `${createHash('sha256').update(fs.readFileSync(rustHost)).digest('hex')}\n`
  )
  return createPackage(sourceDir, path.join(appOutDir, 'resources', 'app.asar')).then(
    () => appOutDir
  )
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    removeFixtureDirectory(root, root)
  }
})

describe('verify-packaged-runtime-dependencies', () => {
  it('extracts PDF text with the optional native canvas unavailable', () => {
    const bytes = makePdfFixture([
      { content: 'BT /F1 12 Tf 72 720 Td (Text without rasterisation) Tj ET', compressed: true }
    ])
    const pdfUrl = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import Module from 'node:module'
      const load = Module._load
      Module._load = function (id, ...args) {
        if (id === '@napi-rs/canvas') throw new Error('optional canvas excluded from package')
        return load.call(this, id, ...args)
      }
      const pdf = await import(${JSON.stringify(pdfUrl)})
      class DeniedFactory {
        create() { throw new Error('must not rasterise') }
        fetch() { throw new Error('must not fetch resources') }
        destroy() {}
      }
      const task = pdf.getDocument({
        data: new Uint8Array(Buffer.from('${Buffer.from(bytes).toString('base64')}', 'base64')),
        enableXfa: false, useWorkerFetch: false, useWasm: false, useSystemFonts: false,
        disableFontFace: true, stopAtErrors: true, verbosity: 0,
        isOffscreenCanvasSupported: false, isImageDecoderSupported: false, maxImageSize: 0,
        CanvasFactory: DeniedFactory, FilterFactory: DeniedFactory, BinaryDataFactory: DeniedFactory
      })
      try {
        const document = await task.promise
        const page = await document.getPage(1)
        const reader = page.streamTextContent().getReader()
        let text = ''
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          text += chunk.value.items.map(item => item.str || '').join('')
        }
        if (text !== 'Text without rasterisation') throw new Error('unexpected PDF text: ' + text)
      } finally { await task.destroy() }
    `
      ],
      { encoding: 'utf8', timeout: 15000 }
    )
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr + result.stdout).toBe(0)
  })

  it.each(['pure', 'embedded'])('prunes Electron locales for %s packages', async (mode) => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
    })
    const locales = path.join(appOutDir, 'locales')
    fs.mkdirSync(locales)
    for (const name of ['en-US.pak', 'zh-CN.pak', 'zh-TW.pak', 'fr.pak']) {
      fs.writeFileSync(path.join(locales, name), 'locale')
    }
    const previousMode = process.env.PACKAGE_MODE
    process.env.PACKAGE_MODE = mode
    try {
      await afterPack({ appOutDir, electronPlatformName: 'win32' })
      expect(fs.readdirSync(locales).sort()).toEqual(['en-US.pak', 'zh-CN.pak', 'zh-TW.pak'])
      expect(fs.existsSync(path.join(appOutDir, 'ComfyUI_windows_portable'))).toBe(
        mode === 'embedded'
      )
    } finally {
      if (previousMode === undefined) delete process.env.PACKAGE_MODE
      else process.env.PACKAGE_MODE = previousMode
    }
  })

  it('bounds all production packages, including nested/scoped dependencies', async () => {
    const files = Array.from(
      { length: maxPackagedProductionDependencies - 1 },
      (_, index) => `node_modules/fixture-${index}/package.json`
    )
    files.push('node_modules/fixture-0/node_modules/@fixture/nested/package.json')
    const atLimit = await createTempApp(files)
    expect(verifyPackagedDependencyBudget(path.join(atLimit, 'resources/app.asar'))).toBe(
      maxPackagedProductionDependencies
    )
    const overLimit = await createTempApp([
      ...requiredRuntimeFiles,
      ...files,
      'node_modules/@fixture/extra/package.json'
    ])
    expect(() =>
      verifyPackagedDependencyBudget(path.join(overLimit, 'resources/app.asar'))
    ).toThrow('production dependency budget exceeded')
    expect(() => verifyPackagedRuntimeDependencies(overLimit, undefined, 'win32')).toThrow(
      'production dependency budget exceeded'
    )
  })

  it.each(['win32', 'darwin', 'linux'])(
    'verifies the Bridge child in the complete %s packaged gate',
    async (platform) => {
      const appOutDir = await createTempApp(
        requiredRuntimeFiles,
        {
          'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
        },
        false,
        false,
        { corruptEntry: true }
      )
      expect(() => verifyPackagedRuntimeDependencies(appOutDir, undefined, platform)).toThrow(
        'Bridge child asset SHA-256 mismatch'
      )
    }
  )

  it.each(['out/bridge-child/manifest.json', ...bridgeChildRuntimeAssets])(
    'rejects missing Bridge child closure file %s',
    async (missing) => {
      const appOutDir = await createTempApp(requiredRuntimeFiles.filter((file) => file !== missing))
      expect(() => verifyPackagedBridgeChild(path.join(appOutDir, 'resources/app.asar'))).toThrow(
        missing.endsWith('manifest.json') ? 'manifest unavailable' : 'asset missing'
      )
      expect(() => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')).toThrow(
        missing
      )
    }
  )

  it.each([
    (manifest) => {
      manifest.protocol = 'wrong'
    },
    (manifest) => {
      manifest.files = []
    },
    (manifest) => {
      manifest.files.push(manifest.files[0])
    },
    (manifest) => {
      manifest.files[0].path = '../../outside.cjs'
    },
    (manifest) => {
      manifest.files[0].sha256 = 'not-a-hash'
    },
    (manifest) => {
      manifest.files[0].sha256 = 'A'.repeat(64)
    },
    (manifest) => {
      manifest.files[0].sha256 = [manifest.files[0].sha256]
    }
  ])('rejects malformed or redirected Bridge child manifest %#', async (mutateManifest) => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {}, false, false, {
      mutateManifest
    })
    expect(() => verifyPackagedBridgeChild(path.join(appOutDir, 'resources/app.asar'))).toThrow(
      'manifest invalid'
    )
  })

  it('rejects a missing PDF module in the packaged document closure', async () => {
    const appOutDir = await createTempApp(
      requiredRuntimeFiles.filter(
        (file) => file !== 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs'
      )
    )
    expect(() => verifyPackagedDocumentWorker(path.join(appOutDir, 'resources/app.asar'))).toThrow(
      'asset missing'
    )
  })

  it('rejects an altered document asset rather than trusting a stale manifest', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {}, true)
    expect(() => verifyPackagedDocumentWorker(path.join(appOutDir, 'resources/app.asar'))).toThrow(
      'SHA-256 mismatch'
    )
  })

  it('accepts real electron-builder metadata rewriting without weakening code asset hashes', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {}, false, true)
    expect(() =>
      verifyPackagedDocumentWorker(path.join(appOutDir, 'resources/app.asar'))
    ).not.toThrow()
  })

  it('rejects missing PDF metadata even though it is not a code byte-hash entry', async () => {
    const appOutDir = await createTempApp(
      requiredRuntimeFiles.filter((file) => file !== 'node_modules/pdfjs-dist/package.json')
    )
    expect(() => verifyPackagedDocumentWorker(path.join(appOutDir, 'resources/app.asar'))).toThrow(
      'PDF metadata unavailable'
    )
  })

  it.each([
    { name: 'wrong-owned-name' },
    { version: '0.0.0' },
    { main: '../../wrong-owned-entry.mjs' },
    { exports: null }
  ])('rejects module resolution metadata mismatch %j', async (metadata) => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/pdfjs-dist': metadata
    })
    expect(() => verifyPackagedDocumentWorker(path.join(appOutDir, 'resources/app.asar'))).toThrow(
      'PDF resolution mismatch'
    )
  })

  it('accepts an app.asar containing the required MCP runtime closure', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/@modelcontextprotocol/sdk': {
        name: '@modelcontextprotocol/sdk',
        dependencies: {
          '@hono/node-server': '2.1.8',
          hono: '4.12.26',
          'zod-to-json-schema': '3.25.2'
        }
      },
      'node_modules/@hono/node-server': {
        name: '@hono/node-server',
        version: '2.1.8',
        main: 'dist/index.mjs'
      },
      'node_modules/hono': { name: 'hono' },
      'node_modules/zod-to-json-schema': { name: 'zod-to-json-schema' }
    })
    expect(() => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')).not.toThrow()
  })

  it('rejects a missing or tampered Windows Job Object helper for a Windows target', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
    })
    const helper = path.join(appOutDir, 'bin', 'magicpot-command-job', 'magicpot-command-job.exe')
    fs.writeFileSync(helper, 'tampered-helper')
    expect(() => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')).toThrow(
      'SHA-256 mismatch'
    )
    fs.rmSync(helper)
    expect(() => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')).toThrow(
      'helper was not found'
    )
  })

  it.each(['darwin', 'linux'])(
    'does not require the Windows Job Object helper for a %s target',
    async (electronPlatformName) => {
      const appOutDir = await createTempApp(requiredRuntimeFiles, {
        'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
      })
      removeFixtureDirectory(path.join(appOutDir, 'bin'), path.dirname(appOutDir))

      expect(() =>
        verifyPackagedRuntimeDependencies(appOutDir, undefined, electronPlatformName)
      ).not.toThrow()
    }
  )

  it('rejects a missing or tampered document text helper for a Windows target', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
    })
    const helper = path.join(
      appOutDir,
      'bin',
      'magicpot-document-text',
      'magicpot-document-text.exe'
    )
    const verify = () => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')
    expect(verify).not.toThrow()
    fs.writeFileSync(helper, 'tampered-helper')
    expect(verify).toThrow('document text helper SHA-256 mismatch')
    fs.writeFileSync(`${helper}.sha256`, 'not-a-digest\n')
    expect(verify).toThrow('document text helper manifest is invalid')
    fs.rmSync(`${helper}.sha256`)
    expect(verify).toThrow('document text helper manifest was not found')
    fs.rmSync(helper)
    expect(verify).toThrow('document text helper was not found')
    expect(() => verifyPackagedDocumentTextHelper(path.dirname(appOutDir))).toThrow(
      'document text helper was not found'
    )
  })

  it('rejects a missing or tampered Rust host for a Windows target', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
    })
    const host = path.join(appOutDir, 'bin', 'magicpot-host', 'magicpot-host.exe')
    const verify = () => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')
    expect(verify).not.toThrow()
    fs.writeFileSync(host, 'tampered-host')
    expect(verify).toThrow('Rust host SHA-256 mismatch')
    fs.writeFileSync(`${host}.sha256`, 'not-a-digest\n')
    expect(verify).toThrow('Rust host manifest is invalid')
    fs.rmSync(`${host}.sha256`)
    expect(verify).toThrow('Rust host manifest was not found')
    fs.rmSync(host)
    expect(verify).toThrow('Rust host was not found')
    expect(() => verifyPackagedRustHostHelper(path.dirname(appOutDir))).toThrow(
      'Rust host was not found'
    )
  })

  it('rejects a missing or unknown electron platform name', () => {
    expect(() => verifyPackagedRuntimeDependencies('/unused', undefined)).toThrow(
      'electronPlatformName is required'
    )
    expect(() => verifyPackagedRuntimeDependencies('/unused', undefined, 'freebsd')).toThrow(
      'Unsupported electronPlatformName "freebsd"'
    )
  })

  it('reports missing transitive MCP runtime dependencies', async () => {
    const appOutDir = await createTempApp(
      requiredRuntimeFiles.filter(
        (relativePath) => relativePath !== 'node_modules/zod-to-json-schema/package.json'
      ),
      {
        'node_modules/@modelcontextprotocol/sdk': {
          name: '@modelcontextprotocol/sdk',
          dependencies: { 'zod-to-json-schema': '3.25.2' }
        }
      }
    )
    expect(() => verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')).toThrow(
      '@modelcontextprotocol/sdk -> zod-to-json-schema'
    )
  })

  it('uses the packager resources path for platform-specific layouts', async () => {
    const appOutDir = await createTempApp(requiredRuntimeFiles, {
      'node_modules/@modelcontextprotocol/sdk': { name: '@modelcontextprotocol/sdk' }
    })
    const resourcesDir = path.join(appOutDir, 'resources')
    const platformAppOutDir = path.join(path.dirname(appOutDir), 'MagicPot.app')
    const packager = { getResourcesDir: () => resourcesDir }

    expect(() =>
      verifyPackagedRuntimeDependencies(platformAppOutDir, packager, 'win32')
    ).not.toThrow()
  })
})
