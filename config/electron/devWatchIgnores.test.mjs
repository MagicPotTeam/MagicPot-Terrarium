import assert from 'node:assert/strict'
import test from 'node:test'
import { createDevWatchIgnores } from './devWatchIgnores.mjs'

const ignored = (patterns, file) =>
  patterns.some((pattern) => pattern.test(file.replaceAll('\\', '/')))

test('source files stay watched when the project sits inside .magicpot-trash', () => {
  const root = 'C:\\Users\\me\\repo\\.magicpot-trash\\magicpot-private-dev'
  const patterns = createDevWatchIgnores(root, 'win32')
  assert.equal(ignored(patterns, `${root}\\packages\\app\\src\\renderer\\src\\App.tsx`), false)
  assert.equal(ignored(patterns, `${root}\\packages\\app\\src\\main\\appRuntime.ts`), false)
  assert.equal(ignored(patterns, `${root}\\packages\\app\\src\\preload\\index.ts`), false)
})

test('generated runtime folders below the root stay ignored', () => {
  const root = 'C:/Users/me/repo/.magicpot-trash/magicpot-private-dev'
  const patterns = createDevWatchIgnores(root, 'win32')
  for (const file of [
    `${root}/.aiengineelectron-dev/AutoSave/.1__tab-project-abc/project.mpcanvas`,
    `${root}/.aiengineelectron-dev`,
    `${root}/.magicpot-trash/old.txt`,
    `${root}/out/main/index.js`,
    `${root}/vendor/comfyui/ComfyUI/main.py`,
    `${root}/packages/runtime-assets/build/a.bin`,
    `${root}/packages/app/.eslintcache`,
    `${root}/data/x__tab-project-1/canvas.json`,
    `${root}/data/.x__tab-project-1/canvas.json`
  ]) {
    assert.equal(ignored(patterns, file), true, file)
  }
})

test('names that only contain an ignored folder name are not ignored', () => {
  const root = '/home/me/MagicPot'
  const patterns = createDevWatchIgnores(root, 'linux')
  assert.equal(ignored(patterns, `${root}/packages/app/src/renderer/src/outline.ts`), false)
  assert.equal(
    ignored(patterns, `${root}/packages/app/src/renderer/src/vendor/comfyuiIcon.ts`),
    false
  )
  assert.equal(ignored(patterns, '/home/me/out/elsewhere.ts'), false)
})

test('special characters in the root are matched literally', () => {
  const root = 'C:/Users/me/新建文件夹 (7)/[repo]+copy'
  const patterns = createDevWatchIgnores(root, 'win32')
  assert.equal(ignored(patterns, `${root}/out/main/index.js`), true)
  assert.equal(ignored(patterns, `${root}/packages/app/src/main/index.ts`), false)
  assert.equal(ignored(patterns, 'C:/Users/me/新建文件夹 (7)/[repo]+copyX/out/a.js'), false)
})

test('the Windows drive letter case does not matter', () => {
  const patterns = createDevWatchIgnores('c:\\Repo', 'win32')
  assert.equal(ignored(patterns, 'C:/Repo/out/main/index.js'), true)
})
