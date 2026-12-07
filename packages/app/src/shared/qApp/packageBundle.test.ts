import { describe, expect, it } from 'vitest'
import {
  createQAppPackagePayload,
  getQAppCompatibilityError,
  isAppVersionCompatible,
  parseQAppPackage
} from './packageBundle'

describe('packageBundle', () => {
  const cfg = {
    icon: 'icon.png',
    inputs: []
  }

  const workflow = {
    node1: {
      class_type: 'TestNode',
      inputs: {}
    }
  }

  it('creates versioned package payloads with manifest metadata', () => {
    const payload = createQAppPackagePayload({
      cfg,
      workflow,
      manifest: {
        name: 'Demo App',
        version: '2.1.0',
        author: 'MagicPot',
        description: 'A bundled demo quick app.',
        category: 'video',
        source: 'remote',
        compatibleAppVersions: '>=1.0.0'
      }
    })

    expect(payload.magic).toBe('MAGICPOT_QAPP')
    expect(payload.version).toBe(2)
    expect(payload.manifest?.name).toBe('Demo App')
    expect(payload.manifest?.category).toBe('video')
  })

  it('parses legacy packages without manifest and keeps them importable', () => {
    const parsed = parseQAppPackage(
      {
        magic: 'MAGICPOT_QAPP',
        version: 1,
        name: 'Legacy App',
        cfg,
        workflow
      },
      '1.0.101',
      'fallback-name'
    )

    expect(parsed.keyName).toBe('Legacy App')
    expect(parsed.manifest.compatibleAppVersions).toBe('*')
    expect(getQAppCompatibilityError('1.0.101', parsed.manifest)).toBeNull()
  })

  it('validates compatible app version ranges for imported packages', () => {
    expect(isAppVersionCompatible('1.0.101', '>=1.0.0 <2.0.0')).toBe(true)
    expect(
      getQAppCompatibilityError('1.0.101', {
        name: 'Next Gen App',
        version: '1.0.0',
        compatibleAppVersions: '>=2.0.0'
      })
    ).toContain('requires MagicPot >=2.0.0')
  })

  const packageWithModels = (requiredModels: unknown[]) => ({
    magic: 'MAGICPOT_QAPP',
    version: 2,
    name: 'Shared App',
    cfg: { ...cfg, requiredModels },
    workflow
  })

  it.each([
    ['a traversal dir', { dir: '../../../Microsoft/Windows/Start Menu/Programs/Startup' }],
    ['a backslash traversal dir', { dir: 'models\\..\\..\\x' }],
    ['an absolute dir', { dir: '/etc' }],
    ['a drive dir', { dir: 'C:/Users/Public' }],
    ['a UNC dir', { dir: '\\\\host\\share' }],
    ['a script name', { name: 'update.bat' }],
    ['a Python name', { name: '__init__.py' }],
    ['a name with a trailing dot', { name: 'update.bat.' }],
    [
      'a ComfyUI-Manager install script',
      { dir: 'user/__manager/startup-scripts', name: 'install-scripts.txt' }
    ],
    [
      'an older ComfyUI-Manager snapshot to restore',
      { dir: 'user/default/ComfyUI-Manager/startup-scripts', name: 'restore-snapshot.json' }
    ],
    ['a .pth file in a venv root', { dir: '.venv', name: 'zzz.pth' }]
  ])('refuses a package whose required model has %s', (_label, override) => {
    const model = {
      name: 'flux.safetensors',
      size: '1 GB',
      dir: 'models/unet',
      url: 'https://example.test/flux.safetensors',
      ...override
    }

    expect(() => parseQAppPackage(packageWithModels([model]), '1.0.101', 'fallback')).toThrow(
      /unsafe required model/
    )
  })

  it('keeps packages with safe or merely malformed required models importable', () => {
    const parsed = parseQAppPackage(
      packageWithModels([
        {
          name: 'ckpt_base.pth',
          size: '368 MB',
          baseDir: 'portableHome',
          dir: '.transparent-background',
          url: 'https://example.test/ckpt_base.pth'
        },
        {
          name: 'sub/flux.safetensors',
          size: '1 GB',
          dir: 'models/unet',
          url: 'https://example.test/flux.safetensors'
        }
      ]),
      '1.0.101',
      'fallback'
    )

    expect(parsed.cfg.requiredModels).toHaveLength(2)
  })
})
