import { describe, expect, it } from 'vitest'
import {
  checkRequiredModelDir,
  checkRequiredModelEntry,
  checkRequiredModelName,
  getRequiredModelFileExtension,
  isAllowedRequiredModelFileName,
  normalizeRequiredModelFileName
} from './requiredModelPolicy'

describe('requiredModelPolicy', () => {
  describe('checkRequiredModelDir', () => {
    it.each([
      'models/unet',
      'models\\unet',
      'models/unet/',
      '.transparent-background',
      'custom_nodes/comfyui_controlnet_aux/ckpts/TheMistoAI/MistoLine/Anyline',
      'custom_nodes/comfyui_controlnet_aux/ckpts/depth-anything/Depth-Anything-V2-Large',
      'models/SEEDVR2',
      'models/..hidden',
      'models/console',
      'models/user',
      'users/models',
      'models/loras',
      'models/loras~',
      'models/~loras',
      'models/v~a/1'
    ])('accepts %j', (dir) => {
      expect(checkRequiredModelDir(dir)).toEqual({ ok: true })
    })

    it.each([
      ['traversal', '../../x'],
      ['nested traversal', 'models/../../x'],
      ['backslash traversal', '..\\..\\x'],
      ['mixed traversal', 'models\\..\\../x'],
      ['current folder', 'models/./unet'],
      ['lone dot', '.'],
      ['dots Windows reduces to a parent', 'models/...'],
      ['dots with a trailing space', 'models/.. /x'],
      ['absolute', '/etc/x'],
      ['backslash absolute', '\\Windows\\x'],
      ['UNC', '\\\\host\\share'],
      ['forward-slash UNC', '//host/share'],
      ['device namespace', '\\\\?\\C:\\x'],
      ['drive', 'C:/x'],
      ['drive-relative', 'c:x'],
      ['backslash drive', 'D:\\Microsoft\\Windows\\Start Menu\\Programs\\Startup'],
      ['alternate data stream', 'models/unet:evil'],
      ['site-packages', 'venv/Lib/site-packages'],
      ['dist-packages', 'python/lib/python3.11/dist-packages'],
      ['site-packages in another case', 'venv/Lib/Site-Packages'],
      ['site-packages with a trailing dot', 'venv/Lib/site-packages.'],
      ['ComfyUI-Manager startup-scripts', 'user/__manager/startup-scripts'],
      ['older ComfyUI-Manager startup-scripts', 'user/default/ComfyUI-Manager/startup-scripts'],
      ['ComfyUI-Manager startup-scripts below custom_nodes', 'custom_nodes/x/startup-scripts'],
      ['startup-scripts in another case', 'custom_nodes/x/Startup-Scripts. '],
      ['ComfyUI-Manager folder', 'custom_nodes/ComfyUI-Manager'],
      ['ComfyUI-Manager package folder', 'custom_nodes/comfyui_manager/snapshots'],
      ['ComfyUI user folder', 'user'],
      ['ComfyUI user settings folder', 'user/default'],
      ['ComfyUI user folder in another case', 'User\\default'],
      ['ComfyUI user folder with a trailing dot', 'user./default'],
      ['short-name ComfyUI-Manager startup-scripts', 'custom_nodes/COMFYU~1/STARTU~1'],
      ['short-name startup-scripts', 'custom_nodes/ComfyUI-Manager/STARTU~1'],
      ['short-name model folder', 'models/LORAS~1'],
      ['short-name first folder', 'MODELS~2/loras'],
      ['lower-case short name', 'custom_nodes/comfyu~1'],
      ['short name with an extension', 'venv/Lib/SITE-P~1.PKG'],
      ['short name with a trailing dot', 'models/LORAS~1.']
    ])('rejects a %s dir as unsafe', (_label, dir) => {
      expect(checkRequiredModelDir(dir)).toMatchObject({ ok: false, unsafe: true })
    })

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['empty segment', 'models//unet'],
      ['reserved character', 'models/un<et'],
      ['wildcard', 'models/*'],
      ['control character', 'models/un\u0001et'],
      ['trailing dot', 'models/unet.'],
      ['trailing space', 'models/unet /x'],
      ['device CON', 'models/CON'],
      ['device NUL', 'NUL'],
      ['device COM1', 'models/com1'],
      ['device LPT9 with an extension', 'LPT9.txt/x'],
      ['non-string', 42]
    ])('rejects a malformed %s dir without marking it unsafe', (_label, dir) => {
      expect(checkRequiredModelDir(dir)).toMatchObject({ ok: false, unsafe: false })
    })

    it('reports traversal even when an earlier folder name is malformed', () => {
      expect(checkRequiredModelDir('a</../../x')).toMatchObject({ ok: false, unsafe: true })
    })
  })

  describe('checkRequiredModelName', () => {
    it.each([
      'flux.safetensors',
      'ckpt_base.pth',
      'MTEED.pth',
      'Model.SafeTensors',
      'model.sft',
      'model.ckpt',
      'model.pt',
      'model.bin',
      'model.gguf',
      'model.onnx',
      'model.pkl',
      'model.npy',
      'model.npz',
      'tokenizer.model',
      'model.tflite',
      'model.engine',
      'config.yaml',
      'config.yml',
      'config.json',
      'vocab.txt'
    ])('accepts %j', (name) => {
      expect(checkRequiredModelName(name)).toEqual({ ok: true })
    })

    it.each([
      'evil.py',
      'evil.pyc',
      'evil.pyd',
      'run.exe',
      'a.bat',
      'a.cmd',
      'a.com',
      'a.ps1',
      'a.vbs',
      'a.js',
      'a.hta',
      'a.msi',
      'a.dll',
      'a.reg',
      'a.jar',
      'shortcut.lnk',
      'shortcut.url',
      'model.safetensors.exe',
      'model',
      '.safetensors',
      'a.bat.',
      'a.bat ',
      'a.bat. . ',
      'model.safetensors:evil.bat',
      'model.safetensors::$DATA'
    ])('rejects %j as unsafe', (name) => {
      expect(checkRequiredModelName(name)).toMatchObject({ ok: false, unsafe: true })
    })

    it.each([
      ['a path', 'sub/model.safetensors'],
      ['a backslash path', 'sub\\model.safetensors'],
      ['a colon', 'evil:model.safetensors'],
      ['a reserved character', 'mo<del.safetensors'],
      ['a device name', 'NUL.safetensors'],
      ['an empty name', ''],
      ['only dots', '...'],
      ['a non-string', null]
    ])('rejects a name with %s without marking it unsafe', (_label, name) => {
      expect(checkRequiredModelName(name)).toMatchObject({ ok: false, unsafe: false })
    })
  })

  it('normalises names the way the main-process download does', () => {
    expect(normalizeRequiredModelFileName('  a.bat. . ')).toBe('a.bat')
    expect(getRequiredModelFileExtension('a.bat ')).toBe('.bat')
    expect(getRequiredModelFileExtension('Model.SafeTensors')).toBe('.safetensors')
    expect(isAllowedRequiredModelFileName('model.bin')).toBe(true)
    expect(isAllowedRequiredModelFileName('a.bat.')).toBe(false)
  })

  describe('checkRequiredModelEntry', () => {
    it('accepts the bundled entries', () => {
      expect(
        checkRequiredModelEntry({
          name: 'ckpt_base.pth',
          size: '368 MB',
          baseDir: 'portableHome',
          dir: '.transparent-background',
          url: 'https://example.test/ckpt_base.pth'
        })
      ).toEqual({ ok: true })
      expect(
        checkRequiredModelEntry({
          name: 'depth_anything_v2_vitl.pth',
          size: '1.3 GB',
          dir: 'custom_nodes/comfyui_controlnet_aux/ckpts/depth-anything/Depth-Anything-V2-Large',
          url: 'https://example.test/depth_anything_v2_vitl.pth'
        })
      ).toEqual({ ok: true })
      expect(
        checkRequiredModelEntry({
          name: 'flux.safetensors',
          size: '1 GB',
          dir: 'models/unet',
          url: 'https://example.test/flux.safetensors'
        })
      ).toEqual({ ok: true })
    })

    it('rejects the startup-folder example from the report', () => {
      const result = checkRequiredModelEntry({
        name: 'update.bat',
        size: '1 KB',
        dir: '../../../Microsoft/Windows/Start Menu/Programs/Startup',
        url: 'https://example.test/update.bat'
      })
      expect(result).toMatchObject({ ok: false, unsafe: true })
    })

    it.each([
      ['user/__manager/startup-scripts', 'install-scripts.txt'],
      ['user/default/ComfyUI-Manager/startup-scripts', 'install-scripts.txt'],
      ['user/__manager/startup-scripts', 'restore-snapshot.json'],
      ['custom_nodes/ComfyUI-Manager/startup-scripts', 'install-scripts.txt'],
      // The Windows short (8.3) names of custom_nodes/ComfyUI-Manager/startup-scripts.
      ['custom_nodes/COMFYU~1/STARTU~1', 'install-scripts.txt']
    ])('rejects a ComfyUI-Manager startup file in %j (%s) as unsafe', (dir, name) => {
      expect(
        checkRequiredModelEntry({ name, size: '1 KB', dir, url: 'https://example.test/x' })
      ).toMatchObject({ ok: false, unsafe: true })
    })

    it.each([
      ['.venv', 'zzz.pth', undefined],
      ['venv', 'a.pth', undefined],
      ['env', 'a.PTH', undefined],
      ['python_embeded', 'a.pth', undefined],
      ['my-env', 'a.pth. ', undefined],
      ['Scripts', 'a.pth', 'comfyui'],
      ['.transparent-background', 'ckpt_base.pth', 'comfyui'],
      ['.venv', 'zzz.pth', 'PortableHome']
    ])('rejects a .pth file in the ComfyUI folder %j as unsafe', (dir, name, baseDir) => {
      expect(
        checkRequiredModelEntry({ name, size: '1 KB', dir, baseDir, url: 'https://example.test/x' })
      ).toMatchObject({ ok: false, unsafe: true, reason: expect.stringContaining('.pth') })
    })

    it.each([
      ['models/upscale_models', 'RealESRGAN_x4plus.pth', undefined],
      ['Models\\ESRGAN', 'a.PTH', 'comfyui'],
      ['custom_nodes/comfyui_controlnet_aux/ckpts/x', 'a.pth', undefined],
      ['.transparent-background', 'ckpt_base.pth', 'portableHome'],
      ['.venv', 'config.json', undefined]
    ])('accepts a %j entry named %j (baseDir %j)', (dir, name, baseDir) => {
      expect(
        checkRequiredModelEntry({ name, size: '1 KB', dir, baseDir, url: 'https://example.test/x' })
      ).toEqual({ ok: true })
    })

    it('rejects a model in a short-name folder as unsafe and keeps the long name', () => {
      const entry = (dir: string) =>
        checkRequiredModelEntry({
          name: 'x.safetensors',
          size: '1 KB',
          dir,
          url: 'https://example.test/x'
        })
      expect(entry('models/LORAS~1')).toMatchObject({
        ok: false,
        unsafe: true,
        reason: expect.stringContaining('LORAS~1')
      })
      expect(entry('models/loras')).toEqual({ ok: true })
    })

    it('reports an unsafe name ahead of a malformed dir', () => {
      expect(
        checkRequiredModelEntry({ name: '__init__.py', dir: 'custom_nodes//evil', url: '' })
      ).toMatchObject({ ok: false, unsafe: true, reason: expect.stringContaining('__init__.py') })
    })

    it('rejects an entry that is not an object without marking it unsafe', () => {
      expect(checkRequiredModelEntry(null)).toMatchObject({ ok: false, unsafe: false })
      expect(checkRequiredModelEntry('models/unet')).toMatchObject({ ok: false, unsafe: false })
    })
  })
})
