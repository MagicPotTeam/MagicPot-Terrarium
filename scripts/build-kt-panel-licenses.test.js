import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import {
  KT_LICENSE_FILE,
  NOTICES_FILE,
  collectNotices,
  compareBuild,
  copyrightLines,
  fontNames,
  renderNotices
} from './build-kt-panel-licenses.mjs'

vi.unmock('node:fs')

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const mit = (holder) =>
  `MIT License\n\nCopyright (c) ${holder}\n\nPermission is hereby granted, free of charge, to any person.\nTHE SOFTWARE IS PROVIDED "AS IS".\n`
const APACHE =
  'Apache License\nVersion 2.0\n\nTERMS AND CONDITIONS FOR USE\nAPACHE-BODY\nCopyright [yyyy] [name of owner]\n'

/** A font that only has a name table. */
function font(copyright, license = '') {
  const names = [
    [0, copyright],
    [13, license]
  ].filter(([, text]) => text)
  const strings = names.map(([, text]) => Buffer.from(text, 'utf16le').swap16())
  const table = Buffer.alloc(6 + names.length * 12)
  table.writeUInt16BE(names.length, 2)
  table.writeUInt16BE(table.length, 4)
  let offset = 0
  names.forEach(([id], index) => {
    const at = 6 + index * 12
    table.writeUInt16BE(3, at)
    table.writeUInt16BE(id, at + 6)
    table.writeUInt16BE(strings[index].length, at + 8)
    table.writeUInt16BE(offset, at + 10)
    offset += strings[index].length
  })
  const name = Buffer.concat([table, ...strings])
  const head = Buffer.alloc(28)
  head.writeUInt32BE(0x00010000, 0)
  head.writeUInt16BE(1, 4)
  head.write('name', 12, 'latin1')
  head.writeUInt32BE(28, 20)
  head.writeUInt32BE(name.length, 24)
  return Buffer.concat([head, name])
}

let root
let ktDir
let pluginDir

const write = (file, content) => {
  const full = path.join(root, ...file.split('/'))
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
}
const FE = 'kt/src/kohakuterrarium-frontend/node_modules'
const pkg = (name, manifest, files = {}, at = FE) => {
  write(`${at}/${name}/package.json`, JSON.stringify({ name, ...manifest }))
  for (const [file, content] of Object.entries(files)) write(`${at}/${name}/${file}`, content)
}
const sourceMap = (sources) =>
  JSON.stringify({
    sources: sources.map(([name]) => name),
    sourcesContent: sources.map(([, content]) => content)
  })
const store = (name, version, file) =>
  `../../node_modules/.pnpm/${name}@${version}/node_modules/${name}/${file}`

const KATEX_LICENSE =
  'Copyright (c) 2014 Khan Academy, with Reserved Font Name KaTeX_Main. This Font Software is licensed under the SIL Open Font License, Version 1.1.'
const ELEMENT_PLUS = 'export const full = 1\n//# sourceMappingURL=index.full.min.mjs.map\n'

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-licenses-test-'))
  ktDir = path.join(root, 'kt')
  pluginDir = path.join(root, 'plugin')

  pkg(
    'alpha',
    { version: '1.0.0', license: 'MIT', repository: 'github:owner/alpha' },
    { LICENSE: mit('2020 Alpha Author'), 'index.js': '' }
  )
  pkg(
    'beta',
    {
      version: '2.0.0',
      license: 'MIT',
      repository: { url: 'git+https://github.com/owner/beta.git' }
    },
    {
      LICENSE: mit('2021 Beta Author'),
      'index.js':
        '/*! Curves, copyright Vendor Person. MIT too.\n * Licensed under the Apache License, Version 2.0 */\n'
    }
  )
  pkg(
    'gamma',
    { version: '3.0.0', license: 'Apache-2.0' },
    { LICENSE: APACHE, NOTICE: 'Gamma\nCopyright 2018 Gamma Foundation\n', 'index.js': '' }
  )
  // A NOTICE that differs from gamma's only in who it names.
  pkg(
    'delta',
    { version: '4.0.0', license: 'Apache-2.0' },
    { LICENSE: APACHE, NOTICE: 'Gamma\nCopyright 2019 Delta Foundation\n', 'index.js': '' }
  )
  pkg(
    'dompurify',
    { version: '3.5.1', license: '(MPL-2.0 OR Apache-2.0)' },
    {
      LICENSE: APACHE,
      'LICENSE-MPL': 'Mozilla Public License Version 2.0\nMPL-ONLY-BODY\n',
      'index.js': '/*! @license DOMPurify 3.5.1 | (c) Cure53 */\n'
    }
  )
  pkg(
    'elkjs',
    { version: '0.9.3', license: 'EPL-2.0', repository: { url: 'git+https://x.test/elkjs.git' } },
    {
      'LICENSE.md': 'Eclipse Public License - v 2.0\nEPL-BODY\n',
      'elk.js': '/* Copyright (c) 2017 Kiel University.\n * SPDX-License-Identifier: EPL-2.0 */\n'
    }
  )
  pkg(
    'element-plus',
    { version: '2.13.7', license: 'MIT' },
    {
      LICENSE: mit('2020 Element'),
      'dist/index.full.min.mjs': ELEMENT_PLUS,
      'dist/index.full.min.mjs.map': sourceMap([[store('inner', '1.2.3', 'index.js'), '']])
    }
  )
  pkg('inner', { version: '1.2.4', license: 'MIT' }, { LICENSE: mit('2015 Inner') })
  pkg(
    'parser',
    { version: '1.0.0', license: 'MIT' },
    {
      LICENSE: mit('2022 Parser'),
      'p.mjs': '\n//# sourceMappingURL=p.mjs.map\n',
      'p.mjs.map': sourceMap([
        [
          store('ghost', '4.4.0', 'x.js'),
          '"use strict";\n/* Copyright (c) Ghost Corp.\n * Licensed under the MIT License. */\ncode()\n'
        ],
        [store('plain', '1.0.0', 'y.js'), "'use strict'\ncode()\n"]
      ])
    }
  )
  pkg('katex', { version: '0.19.1', license: 'MIT' }, { LICENSE: mit('2013 Khan') })
  pkg('monaco-editor', { version: '0.53.0', license: 'MIT' }, { LICENSE: mit('2016 Microsoft') })
  pkg(
    '@fontsource-variable/inter',
    { version: '5.3.2', license: 'OFL-1.1' },
    {
      LICENSE:
        'Copyright 2016 The Inter Project Authors\n\nThis Font Software is licensed under the SIL Open Font License, Version 1.1.\nOFL-BODY\n'
    }
  )
  pkg('vite', { version: '8.0.0', license: 'MIT' }, { LICENSE: mit('2019 Vite') })
  pkg('@iconify-json/carbon', { version: '1.2.20', license: 'Apache-2.0' })
  pkg(
    'ws',
    { version: '8.23.1', license: 'MIT' },
    { LICENSE: mit('2011 WS Author') },
    'kt/extensions/vscode/node_modules'
  )

  write('plugin/package.json', JSON.stringify({ version: '3.0.0' }))
  write('plugin/media/icon.png', 'icon')
  write('plugin/dist/page/index.html', '<html></html>')
  write('plugin/dist/page/assets/app.js', 'app')
  write('plugin/dist/page/assets/elk.js', 'minified elk')
  write('plugin/dist/page/assets/style.css', '.i-carbon-add{mask:url()}')
  write('plugin/dist/page/assets/KaTeX_Main-abcdefghij.ttf', font('(c) 2014 Khan', KATEX_LICENSE))
  write('plugin/dist/page/assets/inter-latin-abcdefghij.ttf', font('Copyright 2016 Inter'))
  write('plugin/dist/page/assets/codicon-abcdefghij.ttf', font(''))
  write('plugin/dist/page/assets/girl-abcdefghij.webp', 'picture')
  write('plugin/dist/page/ext-shared/vendor/element-plus.mjs', ELEMENT_PLUS)
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const MODULES = [
  ['assets/app.js', 'node_modules/alpha/index.js'],
  ['assets/app.js', 'node_modules/beta/index.js'],
  ['assets/app.js', 'node_modules/gamma/index.js'],
  ['assets/app.js', 'node_modules/delta/index.js'],
  ['assets/app.js', 'node_modules/dompurify/index.js'],
  ['assets/app.js', 'node_modules/parser/p.mjs'],
  ['assets/app.js', 'src/main.js'],
  ['assets/elk.js', 'node_modules/elkjs/elk.js'],
  ['assets/KaTeX_Main-abcdefghij.ttf', 'node_modules/katex/fonts/KaTeX_Main.ttf'],
  ['assets/inter-latin-abcdefghij.ttf', 'node_modules/@fontsource-variable/inter/files/a.ttf'],
  ['assets/codicon-abcdefghij.ttf', 'node_modules/monaco-editor/esm/codicon.ttf'],
  ['assets/girl-abcdefghij.webp', 'src/looks/girl.webp']
]
const collect = (modules = MODULES) =>
  collectNotices({
    ktDir,
    pluginDir,
    modules,
    codeInputs: ['src/extension.cjs', 'node_modules/ws/lib/websocket.js'],
    keptDir: path.join(root, 'kept')
  })
const written = (modules) => renderNotices(collect(modules))

/** The lines about one component. */
const about = (notices, component) =>
  notices.split(/\n\n|={78}\n/).find((block) => block.startsWith(`${component}\n`)) ?? ''
const textNumber = (notices, component) => /原文: \[(\d+)\]/.exec(about(notices, component))?.[1]
const times = (notices, text) => notices.split(text).length - 1

describe('the license texts of the KohakuTerrarium panel', () => {
  it('name each package with version, license, address and its own copyright line', () => {
    const notices = written()
    expect(about(notices, 'alpha 1.0.0')).toContain(
      '许可: MIT\n  地址: https://github.com/owner/alpha\n  版权: Copyright (c) 2020 Alpha Author'
    )
    expect(about(notices, 'beta 2.0.0')).toContain('地址: https://github.com/owner/beta\n')
    expect(about(notices, 'beta 2.0.0')).toContain('版权: Copyright (c) 2021 Beta Author')
    expect(about(notices, 'ws 8.23.1')).toContain('版权: Copyright (c) 2011 WS Author')
    expect(about(notices, 'vite 8.0.0')).toContain('构建工具')
  })

  it('print a text that several packages share only once', () => {
    const notices = written()
    expect(textNumber(notices, 'alpha 1.0.0')).toBe(textNumber(notices, 'beta 2.0.0'))
    expect(times(notices, 'Permission is hereby granted, free of charge')).toBe(1)
  })

  it('keep every NOTICE file with the names in it', () => {
    const notices = written()
    expect(about(notices, 'gamma 3.0.0')).toMatch(/随附声明: NOTICE \[\d+\]/)
    expect(notices).toContain('Gamma\nCopyright 2018 Gamma Foundation')
    expect(notices).toContain('Gamma\nCopyright 2019 Delta Foundation')
  })

  it('take Apache-2.0 for DOMPurify and name its holder from the code', () => {
    const notices = written()
    const purify = about(notices, 'dompurify 3.5.1')
    expect(purify).toContain('本项目选用 Apache-2.0')
    expect(purify).toContain('版权: @license DOMPurify 3.5.1 | (c) Cure53')
    expect(notices).not.toContain('MPL-ONLY-BODY')
  })

  it('say where the EPL source is, and blame missing notices on the packing only then', () => {
    const notices = written()
    expect(notices).toContain('https://x.test/elkjs（版本 0.9.3）')
    expect(notices).toContain('这是 KohakuTerrarium 打包造成的')
    expect(notices).toContain('EPL-BODY')
    expect(about(notices, 'elkjs 0.9.3')).toContain('版权: Copyright (c) 2017 Kiel University.')

    write('plugin/dist/page/assets/elk.js', '/* Copyright (c) Kiel */')
    expect(written()).not.toContain('打包造成')
    expect(written()).toContain('MagicPot 没有修改这些文件')
  })

  it('add the Apache text for code of that license inside another package', () => {
    const notices = written()
    const beta = about(notices, 'beta 2.0.0')
    expect(beta).toContain('文件内声明: Curves, copyright Vendor Person. MIT too.')
    const number = /另含 Apache-2\.0 授权的代码，条文: \[(\d+)\]/.exec(beta)?.[1]
    expect(number).toBe(textNumber(notices, 'gamma 3.0.0'))
    // A package without a license file gets the same text.
    expect(textNumber(notices, '@iconify-json/carbon 1.2.20')).toBe(number)
  })

  it('name what prebuilt files carry, and say when no text of it is here', () => {
    const notices = written()
    expect(about(notices, 'inner 1.2.3')).toContain('取自本机的 1.2.4 版')
    expect(about(notices, 'ghost 4.4.0')).toContain('许可: MIT（文件头声明）')
    expect(about(notices, 'ghost 4.4.0')).toContain('Licensed under the MIT License.')
    expect(about(notices, 'ghost 4.4.0')).toContain('原文: 本机没找到许可原文')
    expect(about(notices, 'plain 1.0.0')).toContain('许可: 没查到')
    expect(notices).toContain('  - ghost 4.4.0：MIT（文件头声明）')
    expect(notices).toContain('  - plain 1.0.0：许可也没查到')
  })

  const keep = (folder, manifest, files) => {
    write(`kept/${folder}/package.json`, JSON.stringify(manifest))
    for (const [file, content] of Object.entries(files)) write(`kept/${folder}/${file}`, content)
  }

  it('use the license files kept in the repository for that very version', () => {
    keep(
      'ghost@4.4.0',
      { name: 'ghost', version: '4.4.0', license: 'MIT', repository: 'github:owner/ghost' },
      { 'License.txt': mit('2019 Ghost Corp.'), 'thirdpartynotices.txt': 'GHOST-THIRD-PARTY\n' }
    )
    const notices = written()
    const ghost = about(notices, 'ghost 4.4.0')
    expect(ghost).toContain('许可: MIT\n  地址: https://github.com/owner/ghost\n')
    expect(ghost).toContain('版权: Copyright (c) 2019 Ghost Corp.')
    expect(ghost).toContain('scripts/licenses/kt-panel')
    expect(textNumber(notices, 'ghost 4.4.0')).toBe(textNumber(notices, 'alpha 1.0.0'))
    expect(ghost).toMatch(/随附声明: thirdpartynotices\.txt \[\d+\]/)
    expect(notices).toContain('GHOST-THIRD-PARTY')
    expect(notices).not.toContain('- ghost 4.4.0')
  })

  it('do not take kept files of another version, or of another package', () => {
    keep(
      'ghost@4.4.1',
      { name: 'ghost', version: '4.4.1', license: 'MIT' },
      { LICENSE: mit('2019 Ghost Corp.') }
    )
    expect(about(written(), 'ghost 4.4.0')).toContain('原文: 本机没找到许可原文')

    keep(
      'ghost@4.4.0',
      { name: 'ghost', version: '4.4.1', license: 'MIT' },
      { LICENSE: mit('2019 Ghost Corp.') }
    )
    expect(() => collect()).toThrow('ghost@4.4.0 holds ghost@4.4.1')
  })

  it('take font licenses from the fonts and say what has none', () => {
    const notices = written()
    const katex = about(notices, 'KaTeX 字体（1 个文件）')
    expect(katex).toContain('版权: (c) 2014 Khan')
    expect(katex).toContain('保留字体名: KaTeX_Main')
    expect(textNumber(notices, 'KaTeX 字体（1 个文件）')).toBe(
      textNumber(notices, '@fontsource-variable/inter 5.3.2')
    )
    expect(notices).toContain('  - codicon.ttf（图标或字体文件，来自 monaco-editor@0.53.0）')
    expect(notices).toContain('仓库自带的图片（2 个文件）')
  })

  it('are the same whatever the order of the modules, and name no folder of this machine', () => {
    const notices = written()
    expect(written([...MODULES].reverse())).toBe(notices)
    expect(notices).not.toContain(path.basename(root))
  })

  it('refuse an Element Plus build that is not the installed one', () => {
    write('plugin/dist/page/ext-shared/vendor/element-plus.mjs', 'changed')
    expect(() => collect()).toThrow('element-plus.mjs')
  })
})

describe('compareBuild', () => {
  const rebuild = () => {
    const pageDir = path.join(root, 'rebuilt')
    fs.cpSync(path.join(pluginDir, 'dist', 'page'), pageDir, { recursive: true })
    write('plugin/dist/extension.cjs', 'code')
    return pageDir
  }
  const compare = (pageDir, code = 'code') =>
    compareBuild({ pluginDir, pageDir, code: { 'extension.cjs': code } })

  it('accepts the same files, and a page laid out differently', () => {
    const pageDir = rebuild()
    write('rebuilt/index.html', '<html> </html>')
    expect(compare(pageDir)).toEqual({ same: 8, total: 9, differs: ['index.html'] })
  })

  it('refuses another script, a missing file and other code', () => {
    const pageDir = rebuild()
    write('rebuilt/assets/app.js', 'other')
    expect(() => compare(pageDir)).toThrow('assets/app.js')
    write('rebuilt/assets/app.js', 'app')
    fs.rmSync(path.join(pageDir, 'assets', 'elk.js'))
    expect(() => compare(pageDir)).toThrow('assets/elk.js')
    write('rebuilt/assets/elk.js', 'minified elk')
    expect(() => compare(pageDir, 'other')).toThrow('extension.cjs')
  })
})

describe('what files say about themselves', () => {
  it('takes copyright lines, not the words of a license about copyright', () => {
    expect(
      copyrightLines(
        [
          ' * Copyright (c) 2020 A',
          'Copyright OpenJS Foundation',
          '(c) 2018-present B',
          'Copyright [yyyy] [name of copyright owner]',
          'Copyright notice and this permission notice shall be included',
          'copyright license to reproduce',
          '(c) You must retain',
          'Copyright Holder(s) under this license'
        ].join('\n')
      )
    ).toEqual(['Copyright (c) 2020 A', 'Copyright OpenJS Foundation', '(c) 2018-present B'])
  })

  it('reads the name table of TTF, WOFF and WOFF2 fonts', () => {
    const ttf = font('Copyright 2001 F', 'SIL Open Font License')
    const name = ttf.subarray(28)

    const woff = Buffer.alloc(64)
    woff.write('wOFF', 0, 'latin1')
    woff.writeUInt16BE(1, 12)
    woff.write('name', 44, 'latin1')
    const packed = zlib.deflateSync(name)
    woff.writeUInt32BE(64, 48)
    woff.writeUInt32BE(packed.length, 52)
    woff.writeUInt32BE(name.length, 56)

    const woff2 = Buffer.alloc(48)
    woff2.write('wOF2', 0, 'latin1')
    woff2.writeUInt16BE(1, 12)
    const squeezed = zlib.brotliCompressSync(name)
    woff2.writeUInt32BE(squeezed.length, 20)
    // The name table is number 5 of the known tags; its length in base 128.
    const directory = Buffer.from([5, 0x80 | (name.length >> 7), name.length & 127])

    for (const bytes of [
      ttf,
      Buffer.concat([woff, packed]),
      Buffer.concat([woff2, directory, squeezed])
    ])
      expect(fontNames(bytes)).toEqual({
        copyright: 'Copyright 2001 F',
        license: 'SIL Open Font License'
      })
  })
})

describe('the files the app ships', () => {
  const licenses = path.join(repoRoot, 'packages', 'runtime-assets', 'resources', 'licenses')
  const read = (name) => fs.readFileSync(path.join(licenses, name), 'utf8').replace(/\r\n/g, '\n')

  it('include the KohakuTerrarium license as a text file, the same as the one releases check', () => {
    expect(read('LICENSE.KohakuTerrarium.txt')).toBe(read('LICENSE.KohakuTerrarium'))
  })

  it('include the third-party texts of the panel', () => {
    const notices = read(NOTICES_FILE)
    expect(notices).toContain('scripts/build-kt-panel-licenses.mjs')
    expect(notices).toContain('Eclipse Public License')
    expect(notices).not.toMatch(/[a-z]:[\\/]users[\\/]/i)
  })

  it('have a license file in the repository for every package they say is kept there', () => {
    const notices = read(NOTICES_FILE)
    const fromThere = notices
      .split(/\n\n|={78}\n/)
      .filter((block) => block.includes('原样保存在 scripts/licenses/kt-panel'))
      .map((block) => block.split('\n', 1)[0].replace(' ', '@'))
    expect(fromThere.length).toBeGreaterThan(0)
    for (const folder of fromThere) {
      const dir = path.join(repoRoot, 'scripts', 'licenses', 'kt-panel', folder)
      expect(fs.readdirSync(dir).filter((name) => /^licen[sc]e/i.test(name))).not.toEqual([])
    }
  })

  it('are the ones the About page opens', () => {
    const about = fs.readFileSync(
      path.join(repoRoot, 'packages/app/src/renderer/src/pages/SettingsPage/PanelAbout.tsx'),
      'utf8'
    )
    expect(about).toContain(`'${KT_LICENSE_FILE}'`)
    expect(about).toContain(`'${NOTICES_FILE}'`)
  })

  it.each(['pure', 'embedded'])('go into the %s package with the resources folder', (mode) => {
    const config = path.join(repoRoot, 'config', 'electron', 'electron-builder.config.js')
    const load = createRequire(import.meta.url)
    delete load.cache[load.resolve(config)]
    vi.stubEnv('PACKAGE_MODE', mode)
    const { extraFiles } = load(config)
    vi.unstubAllEnvs()
    const resources = 'packages/runtime-assets/resources'
    // No filter: everything in the folder goes along, into the same place beside the app.
    expect(extraFiles).toContainEqual({ from: resources, to: resources })
  })
})
