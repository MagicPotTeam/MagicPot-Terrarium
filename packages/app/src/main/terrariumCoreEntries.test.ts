import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import * as appRegistry from './subprocess/subprocess'
import * as coreRegistry from '../../../terrarium-core/src/subprocess'

// The suite reads the application's own sources from disk.
vi.unmock('node:fs')

const mainDir = path.dirname(fileURLToPath(import.meta.url))

/** The imports and re-exports of a file: what loading it loads as well, unless it is type only. */
function staticReferences(file: string): { specifier: string; typeOnly: boolean }[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  return source.statements.flatMap((statement) => {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause
      const named = clause?.namedBindings
      const typeOnly =
        clause?.isTypeOnly === true ||
        (clause !== undefined &&
          clause.name === undefined &&
          named !== undefined &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((element) => element.isTypeOnly))
      return [{ specifier: statement.moduleSpecifier.text, typeOnly }]
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      return [{ specifier: statement.moduleSpecifier.text, typeOnly: statement.isTypeOnly }]
    }
    return []
  })
}

const sourceFile = (from: string, specifier: string): string | undefined => {
  const base = specifier.startsWith('.')
    ? path.resolve(path.dirname(from), specifier)
    : specifier.startsWith('@shared/')
      ? path.join(mainDir, '..', specifier.slice(1))
      : undefined
  if (base === undefined) return undefined
  return [`${base}.ts`, path.join(base, 'index.ts')].find((file) => existsSync(file))
}

/** What of the package is loaded at once with a file of the application, however far down. */
function entriesLoadedWith(file: string): { entries: string[]; files: number } {
  const files = new Set([path.join(mainDir, file)])
  const entries = new Set<string>()
  // A file that is added while the set is walked is visited as well.
  for (const current of files) {
    for (const { specifier, typeOnly } of staticReferences(current)) {
      if (typeOnly) continue
      if (specifier.includes('terrarium-core')) entries.add(specifier)
      const next = sourceFile(current, specifier)
      if (next !== undefined) files.add(next)
    }
  }
  return { entries: [...entries], files: files.size }
}

describe('how the application takes the core package', () => {
  // The main entry of the package loads ws and the MCP SDK; neither belongs to application start.
  it('starts with the child process registry only', () => {
    expect(entriesLoadedWith('index.ts').files).toBeGreaterThan(100)
    // lifeCycle.ts loads runtimeServices with import() while the application starts.
    for (const file of ['index.ts', 'runtimeServices.ts'])
      expect(entriesLoadedWith(file).entries, file).toEqual(['@magicpot/terrarium-core/subprocess'])
  })

  // ktService is loaded on every quit, also when KohakuTerrarium was never used.
  it('loads nothing of the package with ktService itself', () => {
    const file = path.join(mainDir, 'kt', 'ktService.ts')

    expect(readFileSync(file, 'utf8')).toContain("import('@magicpot/terrarium-core')")
    expect(entriesLoadedWith('kt/ktService.ts').entries).toEqual([])
  })

  // The processes KT starts have to be in the registry that is emptied when the application quits.
  it('has one registry, the one the package itself uses', () => {
    expect(appRegistry.cleanupSubProcesses).toBe(coreRegistry.cleanupSubProcesses)
    expect(appRegistry.spawnSubProcess).toBe(coreRegistry.spawnSubProcess)
    expect(appRegistry.getActiveSubProcesses).toBe(coreRegistry.getActiveSubProcesses)
  })
})
