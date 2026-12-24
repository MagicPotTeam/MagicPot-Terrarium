import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FIGPLUGIN_PACKAGE_FORMAT,
  FigPluginPackageSchema,
  canonicalFigPluginPackageIndex,
  getFigPluginPackageSigningPayload
} from '@shared/figplugin/package'
import { FigPluginCenterStore } from '../figplugin/centerStore'
import * as nativeManifest from '../figplugin/nativeManifest'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { mapDriveOf, SHARE } from '../tests/mappedDriveFake'
import { FigPluginCenterSvcImpl } from './svcFigPluginCenterImpl'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const { showOpenDialog } = vi.hoisted(() => ({ showOpenDialog: vi.fn() }))
vi.mock('electron', () => ({ app: { getPath: vi.fn() }, dialog: { showOpenDialog } }))

const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')

/** A correctly signed one-file package and the publisher's public key. */
function signedPackage(): { text: string; publicKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const content = Buffer.from('{}')
  const file = {
    path: 'plugin/manifest.json',
    bytes: content.length,
    sha256: sha256(content),
    contentBase64: content.toString('base64')
  }
  const pkg = FigPluginPackageSchema.parse({
    format: FIGPLUGIN_PACKAGE_FORMAT,
    manifest: {
      schemaVersion: 1,
      id: 'synthetic.figplugin',
      name: 'Synthetic FIGPLUGIN',
      version: '1.0.0',
      host: 'figma',
      entryPath: file.path,
      capabilities: ['dialogue'],
      permissions: { dialogue: 'prompt' },
      limits: {},
      provenance: {
        publisherId: 'synthetic-publisher',
        publisherName: 'Synthetic Publisher',
        source: 'user-provided',
        artifactSha256: '0'.repeat(64),
        sourceUrl: 'https://figplugin.invalid/never-fetch',
        issuedAt: '2026-01-01T00:00:00.000Z'
      },
      signature: {
        algorithm: 'ed25519',
        keyId: 'synthetic-key',
        value: '0'.repeat(128),
        signedAt: '2026-01-01T00:00:00.000Z'
      },
      assets: [{ id: 'asset-0', path: file.path, sizeBytes: file.bytes, sha256: file.sha256 }]
    },
    files: [file]
  })
  pkg.manifest.provenance.artifactSha256 = sha256(canonicalFigPluginPackageIndex(pkg))
  pkg.manifest.signature.value = sign(
    null,
    Buffer.from(getFigPluginPackageSigningPayload(pkg)),
    privateKey
  ).toString('base64url')
  return {
    text: JSON.stringify(pkg),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString()
  }
}

const PAGE = 'file:///app/index.html#/workshop/plugins'

describe.runIf(process.platform === 'win32')('choosing a plugin package on a mapped drive', () => {
  let root: string
  let packageFile: string
  let keyFile: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-plugin-mapped-')))
    const { text, publicKeyPem } = signedPackage()
    packageFile = path.join(root, 'picked', 'demo.figplugin')
    keyFile = path.join(root, 'picked', 'publisher.pem')
    await fs.mkdir(path.dirname(packageFile))
    await fs.writeFile(packageFile, text)
    await fs.writeFile(keyFile, publicKeyPem)
    // What the desktop build requires of the package's own contents is not this test's subject.
    vi.spyOn(nativeManifest, 'verifyNativePluginManifest').mockReturnValue({} as never)
    clearMagicAgentTrustedRouteBindingsForTest()
    registerMagicAgentTrustedRouteBinding(42, undefined, {
      trustedUrl: 'file:///app/index.html',
      trustedWebContents: { id: 42, isDestroyed: () => false }
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    showOpenDialog.mockReset()
    clearMagicAgentTrustedRouteBindingsForTest()
    await fs.rm(root, { recursive: true, force: true })
  })

  /** The two native choosers return the package first, then the publisher's key. */
  const choose = (packagePath: string, keyPath: string) => {
    showOpenDialog
      .mockReset()
      .mockResolvedValueOnce({ canceled: false, filePaths: [packagePath] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [keyPath] })
    const window = {
      isDestroyed: () => false,
      webContents: {
        id: 42,
        isDestroyed: () => false,
        getURL: () => PAGE,
        on: vi.fn(),
        once: vi.fn()
      }
    }
    return new FigPluginCenterSvcImpl(
      new FigPluginCenterStore(path.join(root, 'store')),
      () => window as never
    ).choosePackage(
      {},
      {
        methodName: 'svcFigPluginCenter.choosePackage',
        senderId: 42,
        senderUrl: PAGE,
        frameUrl: PAGE,
        isMainFrame: true
      }
    )
  }

  it('previews a signed package and key picked from a mapped drive', async () => {
    mapDriveOf(root)
    await expect(choose(packageFile, keyFile)).resolves.toMatchObject({
      pluginId: 'synthetic.figplugin',
      signatureVerified: true
    })
  })

  it('still refuses a key or a package reached through a link, or named by the share', async () => {
    const linked = path.join(root, 'linked')
    await fs.symlink(path.dirname(packageFile), linked, 'junction')
    mapDriveOf(root)
    const throughLink = (file: string): string => path.join(linked, path.basename(file))
    const byShare = (file: string): string =>
      `${SHARE}\\${file.slice(path.parse(file).root.length)}`
    for (const named of [throughLink, byShare]) {
      await expect(choose(packageFile, named(keyFile))).rejects.toMatchObject({
        code: 'INVALID_SIGNER'
      })
      await expect(choose(named(packageFile), keyFile)).rejects.toMatchObject({
        code: 'INVALID_PACKAGE'
      })
    }
  })

  it('still refuses a key or a package that only its real path shows to be another file', async () => {
    const other = path.join(root, 'picked', 'other')
    await fs.writeFile(other, 'x')
    mapDriveOf(root)
    const mapped = vi.mocked(nodeFs.promises.realpath).getMockImplementation()!
    // Stands for a link that lstat does not report, such as one a file server follows itself.
    const leadElsewhere = (from: string): void => {
      vi.mocked(nodeFs.promises.realpath).mockImplementation(((file: string) =>
        mapped(file === from ? other : file)) as never)
    }
    leadElsewhere(keyFile)
    await expect(choose(packageFile, keyFile)).rejects.toMatchObject({ code: 'INVALID_SIGNER' })
    leadElsewhere(packageFile)
    await expect(choose(packageFile, keyFile)).rejects.toMatchObject({ code: 'INVALID_PACKAGE' })
  })
})
