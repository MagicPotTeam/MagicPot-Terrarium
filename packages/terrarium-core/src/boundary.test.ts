import { readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'

// The suite reads the package's own sources from disk.
vi.unmock('node:fs')

const sourceDir = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.dirname(sourceDir)

const sourceFiles = readdirSync(sourceDir, { recursive: true, encoding: 'utf8' }).filter(
  (name) => name.endsWith('.ts') && !name.endsWith('.test.ts')
)

/** Every module a source file names: imports, re-exports, import() and require(), types included. */
const namedModules = (source: string): string[] => {
  const found: string[] = []
  const add = (node: ts.Node | undefined): void => {
    // A name that is put together at run time cannot be checked, so it is refused as it is written.
    if (node) found.push(ts.isStringLiteralLike(node) ? node.text : node.getText())
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier)
    else if (ts.isExternalModuleReference(node)) add(node.expression)
    else if (ts.isImportTypeNode(node))
      add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument)
    else if (ts.isCallExpression(node)) {
      const called = node.expression
      if (
        called.kind === ts.SyntaxKind.ImportKeyword ||
        /(?:^|\.)require(?:\.resolve)?$|createRequire\(/.test(called.getText())
      )
        add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true))
  return found
}

const isAllowed = (specifier: string, from: string): boolean => {
  if (specifier.startsWith('node:') || builtinModules.includes(specifier)) return true
  // Libraries the package declares: none of them reaches the application.
  if (specifier === 'ws' || specifier === 'yaml') return true
  if (specifier.startsWith('@modelcontextprotocol/sdk/')) return true
  if (!specifier.startsWith('.')) return false
  return !path.relative(packageDir, path.resolve(path.dirname(from), specifier)).startsWith('..')
}

const refused = (source: string, from: string): string[] =>
  namedModules(source).filter((specifier) => !isAllowed(specifier, from))

describe('terrarium-core boundary', () => {
  it('names nothing but node, ws, yaml, the MCP SDK and its own files', () => {
    expect(sourceFiles).toContain('index.ts')
    const outside = sourceFiles.flatMap((name) => {
      const file = path.join(sourceDir, name)
      return refused(readFileSync(file, 'utf8'), file).map((specifier) => `${name}: ${specifier}`)
    })
    expect(outside).toEqual([])
  })

  it('would see every way of reaching the application', () => {
    const sample = [
      "import { app } from 'electron'",
      "import type { Config } from '@shared/config/config'",
      "export { getConfig } from '../../app/src/main/config/config'",
      "const electron = await import('electron/main')",
      "type Types = typeof import('@shared/llm/types')",
      "const required = require('original-fs')",
      "export * as shell from 'electron/common'",
      "import old = require('electron/renderer')",
      "const text = `${require('@shared/i18n')}`",
      "const made = createRequire(import.meta.url)('electron/utility')",
      "const built = await import('../../app/' + name)",
      "import { KtClient } from './ktClient'"
    ].join('\n')

    expect(refused(sample, path.join(sourceDir, 'sample.ts')).sort()).toEqual(
      [
        "'../../app/' + name",
        '../../app/src/main/config/config',
        '@shared/config/config',
        '@shared/i18n',
        '@shared/llm/types',
        'electron',
        'electron/common',
        'electron/main',
        'electron/renderer',
        'electron/utility',
        'original-fs'
      ].sort()
    )
  })
})
