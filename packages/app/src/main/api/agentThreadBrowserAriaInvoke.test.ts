/**
 * Tests for the vendored Playwright aria script, the CDP isolated-world handle model
 * (install expression + callFunctionOn declarations + ref resolution) and the pure aria-ref
 * frame routing rule. Pure Node tests: no Electron, no browser, no DOM.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
import * as InvokeModule from './agentThreadBrowserAriaInvoke'
import {
  ARIA_REF_RESOLVE_FUNCTION_DECLARATION,
  ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION,
  ARIA_SNAPSHOT_DEFAULT_SELECTOR,
  ARIA_SNAPSHOT_DEFAULT_SDK_LANGUAGE,
  ARIA_SNAPSHOT_DEFAULT_TEST_ID_ATTRIBUTE,
  ARIA_SNAPSHOT_SCRIPT_METADATA,
  buildInjectedScriptInstallExpression,
  buildPlaywrightAriaCallOptions,
  buildPlaywrightInjectedScriptOptions,
  InvalidAriaRefFrameError,
  routeAriaRefFrame
} from './agentThreadBrowserAriaInvoke'
import {
  PLAYWRIGHT_ARIA_SCRIPT,
  PLAYWRIGHT_ARIA_SCRIPT_METADATA
} from './agentThreadBrowserAriaScript.generated'
import { browserFramePrefix } from './agentThreadBrowserRefs'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, '../../../../..')
const PLAYWRIGHT_CORE_PACKAGE = path.join(REPO_ROOT, 'node_modules/playwright-core/package.json')
const LOCAL_PLAYWRIGHT_VERSION = (
  JSON.parse(fs.readFileSync(PLAYWRIGHT_CORE_PACKAGE, 'utf8')) as { version: string }
).version

describe('own: B3c vendored aria script metadata and re-extraction', () => {
  it('own_aria_script_metadata_matches_sha256_and_size', () => {
    expect(PLAYWRIGHT_ARIA_SCRIPT_METADATA).toEqual({
      playwrightCoreVersion: '1.62.1',
      sourceFile: 'node_modules/playwright-core/lib/coreBundle.js',
      sourceOffset: 753171,
      sha256: 'fc43c7ab27d27b4e2241190a6f7a990089328dc95ca29785eb54ed59159f6315',
      bytes: 316714
    })
    expect(ARIA_SNAPSHOT_SCRIPT_METADATA).toBe(PLAYWRIGHT_ARIA_SCRIPT_METADATA)
    const bytes = Buffer.from(PLAYWRIGHT_ARIA_SCRIPT, 'utf8')
    expect(bytes.length).toBe(PLAYWRIGHT_ARIA_SCRIPT_METADATA.bytes)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      PLAYWRIGHT_ARIA_SCRIPT_METADATA.sha256
    )
    expect(PLAYWRIGHT_ARIA_SCRIPT.startsWith('\nvar __commonJS = obj => {')).toBe(true)
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain(
      'module.exports = __toCommonJS(injectedScript_exports);'
    )
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain('ariaSnapshotWithRefs(node, options) {')
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain(
      'refPrefix: this._frameSeq && options.mode === "ai" ? "f" + this._frameSeq : ""'
    )
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain('this._lastAriaSnapshotForQuery = ariaSnapshot;')
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain('_createAriaRefEngine() {')
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain('function generateAriaTree')
    expect(PLAYWRIGHT_ARIA_SCRIPT).toContain('function renderAriaTree')
  })

  it('own_aria_script_reextract_matches_vendored_when_node_modules_version_matches', (ctx) => {
    if (LOCAL_PLAYWRIGHT_VERSION !== PLAYWRIGHT_ARIA_SCRIPT_METADATA.playwrightCoreVersion) {
      ctx.skip(
        `local playwright-core ${LOCAL_PLAYWRIGHT_VERSION} differs from vendored ${PLAYWRIGHT_ARIA_SCRIPT_METADATA.playwrightCoreVersion}; re-extraction comparison skipped`
      )
      return
    }
    const script = path.join(REPO_ROOT, 'scripts/vendor-playwright-aria-script.mjs')
    const result = spawnSync(process.execPath, [script, '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    })
    expect(result.status, result.stderr).toBe(0)
    const output = JSON.parse(result.stdout) as {
      metadata: {
        playwrightCoreVersion: string
        sourceOffset: number
        sha256: string
        bytes: number
      }
      check: { matchesExisting: boolean; tsMatches: boolean; noticeMatches: boolean }
    }
    expect(output.metadata.playwrightCoreVersion).toBe(
      PLAYWRIGHT_ARIA_SCRIPT_METADATA.playwrightCoreVersion
    )
    expect(output.metadata.sourceOffset).toBe(PLAYWRIGHT_ARIA_SCRIPT_METADATA.sourceOffset)
    expect(output.metadata.sha256).toBe(PLAYWRIGHT_ARIA_SCRIPT_METADATA.sha256)
    expect(output.metadata.bytes).toBe(PLAYWRIGHT_ARIA_SCRIPT_METADATA.bytes)
    expect(output.check).toEqual({ matchesExisting: true, tsMatches: true, noticeMatches: true })
  })
})

describe('own: B3c injected-script handle model (install + callFunctionOn + ref resolve)', () => {
  it('own_injected_and_call_options_match_playwright_chromium', () => {
    expect(buildPlaywrightInjectedScriptOptions(0)).toEqual({
      isUnderTest: false,
      sdkLanguage: ARIA_SNAPSHOT_DEFAULT_SDK_LANGUAGE,
      frameSeq: 0,
      testIdAttributeName: ARIA_SNAPSHOT_DEFAULT_TEST_ID_ATTRIBUTE,
      stableRafCount: 1,
      browserName: 'chromium',
      shouldPrependErrorPrefix: false,
      isUtilityWorld: true,
      customEngines: []
    })
    expect(
      buildPlaywrightInjectedScriptOptions(7, {
        sdkLanguage: 'python',
        testIdAttributeName: 'data-qa'
      })
    ).toMatchObject({
      frameSeq: 7,
      sdkLanguage: 'python',
      testIdAttributeName: 'data-qa'
    })
    expect(buildPlaywrightAriaCallOptions()).toEqual({ mode: 'default' })
    expect(buildPlaywrightAriaCallOptions({ mode: 'ai' })).toEqual({ mode: 'ai' })
    expect(
      buildPlaywrightAriaCallOptions({
        mode: 'ai',
        doNotRenderActive: true,
        depth: 4,
        boxes: true
      })
    ).toEqual({ mode: 'ai', doNotRenderActive: true, depth: 4, boxes: true })
    expect(ARIA_SNAPSHOT_DEFAULT_SELECTOR).toBe('body,frameset')
  })

  it('own_install_expression_snapshot_returns_injected_script_instance', () => {
    const expression = buildInjectedScriptInstallExpression(2, {
      mode: 'ai',
      sdkLanguage: 'python',
      testIdAttributeName: 'data-qa'
    })
    expect(expression).toContain(PLAYWRIGHT_ARIA_SCRIPT)
    expect(expression).toContain(
      'return new (module.exports.InjectedScript())(globalThis, injectedOptions);'
    )
    expect(expression).not.toContain('document.querySelector')
    expect(expression).not.toContain('ariaSnapshotWithRefs(root')
    const skeleton = expression.replace(PLAYWRIGHT_ARIA_SCRIPT, '<PLAYWRIGHT_ARIA_SCRIPT>')
    expect(skeleton).toMatchInlineSnapshot(`
      "(() => {
        const module = {};
        <PLAYWRIGHT_ARIA_SCRIPT>
        const injectedOptions = {"isUnderTest":false,"sdkLanguage":"python","frameSeq":2,"testIdAttributeName":"data-qa","stableRafCount":1,"browserName":"chromium","shouldPrependErrorPrefix":false,"isUtilityWorld":true,"customEngines":[]};
        return new (module.exports.InjectedScript())(globalThis, injectedOptions);
      })()"
    `)
  })

  it('own_call_function_declaration_snapshot', () => {
    expect(ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION).toMatchInlineSnapshot(`
      "function(selector, ariaOptions) {
        const root = document.querySelector(selector || 'body,frameset');
        if (!root)
          return null;
        const result = this.ariaSnapshotWithRefs(root, ariaOptions);
        return { text: result.text, iframeRefs: result.iframeRefs, iframeDepths: result.iframeDepths };
      }"
    `)
  })

  it('own_ref_resolve_function_declaration_snapshot', () => {
    expect(ARIA_REF_RESOLVE_FUNCTION_DECLARATION).toMatchInlineSnapshot(`
      "function(ref) {
        const snapshot = this._lastAriaSnapshotForQuery;
        const info = snapshot && snapshot.info;
        const result = info && info.get(ref);
        return result && result.element.isConnected ? result.element : null;
      }"
    `)
  })

  it('own_declarations_and_install_expression_compile_without_running_in_main', () => {
    const install = buildInjectedScriptInstallExpression(0, { mode: 'ai' })
    expect(() => new vm.Script(install)).not.toThrow()
    expect(() => new vm.Script(`(${ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION})`)).not.toThrow()
    expect(() => new vm.Script(`(${ARIA_REF_RESOLVE_FUNCTION_DECLARATION})`)).not.toThrow()
    expect(ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION).toContain(
      "document.querySelector(selector || 'body,frameset')"
    )
    expect(ARIA_SNAPSHOT_CALL_FUNCTION_DECLARATION).toContain(
      'this.ariaSnapshotWithRefs(root, ariaOptions)'
    )
    expect(ARIA_REF_RESOLVE_FUNCTION_DECLARATION).toContain('this._lastAriaSnapshotForQuery')
    expect(ARIA_REF_RESOLVE_FUNCTION_DECLARATION).toContain('info.get(ref)')
    expect(ARIA_REF_RESOLVE_FUNCTION_DECLARATION).toContain('result.element.isConnected')
    const invokeSource = fs.readFileSync(
      path.join(TEST_DIR, 'agentThreadBrowserAriaInvoke.ts'),
      'utf8'
    )
    const codeOnly = invokeSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(/\beval\s*\(/.test(codeOnly)).toBe(false)
    expect(/new Function\b/.test(codeOnly)).toBe(false)
    expect(/node:vm|from 'vm'/.test(codeOnly)).toBe(false)
    expect(
      (InvokeModule as unknown as Record<string, unknown>).buildAriaSnapshotExpression
    ).toBeUndefined()
  })

  it('own_install_rejects_invalid_frame_seq_and_depth', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildPlaywrightInjectedScriptOptions(bad)).toThrow(
        'frameSeq must be a non-negative safe integer'
      )
      expect(() => buildInjectedScriptInstallExpression(bad)).toThrow(
        'frameSeq must be a non-negative safe integer'
      )
    }
    expect(() => buildPlaywrightAriaCallOptions({ mode: 'ai', depth: -1 })).toThrow(
      'depth must be a non-negative safe integer'
    )
  })
})

describe('own: B3c aria-ref frame routing (port of _jumpToAriaRefFrameIfNeeded)', () => {
  it('own_route_aria_ref_frame_matches_server_rules', () => {
    expect(routeAriaRefFrame('e5')).toEqual({ frameSeq: null, ref: 'e5' })
    expect(routeAriaRefFrame('f1e5')).toEqual({ frameSeq: 1, ref: 'f1e5' })
    expect(routeAriaRefFrame('f12e99')).toEqual({ frameSeq: 12, ref: 'f12e99' })
    expect(routeAriaRefFrame('f01e5')).toEqual({ frameSeq: 1, ref: 'f01e5' })
    expect(routeAriaRefFrame('f1e0')).toEqual({ frameSeq: 1, ref: 'f1e0' })
    expect(routeAriaRefFrame('f1e5x')).toEqual({ frameSeq: null, ref: 'f1e5x' })
    expect(routeAriaRefFrame('f1e')).toEqual({ frameSeq: null, ref: 'f1e' })
    expect(routeAriaRefFrame('af1e5')).toEqual({ frameSeq: null, ref: 'af1e5' })
    expect(routeAriaRefFrame('f１e５')).toEqual({ frameSeq: null, ref: 'f１e５' })
    // Server regex is a JS regex: ASCII digits and JS `$` (absolute end only, no trailing \n).
    expect(routeAriaRefFrame('f1e5\n')).toEqual({ frameSeq: null, ref: 'f1e5\n' })
    expect(routeAriaRefFrame('f1e5\n\n')).toEqual({ frameSeq: null, ref: 'f1e5\n\n' })
    expect(routeAriaRefFrame('f1e5', [0, 1, 2])).toEqual({ frameSeq: 1, ref: 'f1e5' })
    expect(routeAriaRefFrame('e5', [])).toEqual({ frameSeq: null, ref: 'e5' })
  })

  it('own_route_aria_ref_frame_throws_playwright_message_for_unknown_seq', () => {
    let error: unknown
    try {
      routeAriaRefFrame('f9e5', [0, 1, 2])
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(InvalidAriaRefFrameError)
    expect((error as Error).message).toBe('Invalid frame in aria-ref selector "aria-ref=f9e5"')
    expect((error as Error).name).toBe('InvalidAriaRefFrameError')
    expect(() => routeAriaRefFrame('f1e5', [0])).toThrow(InvalidAriaRefFrameError)
    // Without a frame list, the pure router returns the parsed seq (caller validates).
    expect(routeAriaRefFrame('f99e5')).toEqual({ frameSeq: 99, ref: 'f99e5' })
  })

  it('own_route_aria_ref_vs_hold_browser_frame_prefix', () => {
    // HOLD browserFramePrefix (KT refs.frame_prefix) extracts the 'fN' prefix string for the
    // document-token book; routing parses the numeric seq and validates it against frame.seq.
    for (const ref of ['f1e5', 'f12e99', 'f01e5', 'e5', 'f1e5x', 'af1e5']) {
      const route = routeAriaRefFrame(ref)
      const prefix = browserFramePrefix(ref)
      if (route.frameSeq === null) expect(prefix).toBe('')
      else expect(prefix).toMatch(/^f[0-9]+$/)
    }
    expect(browserFramePrefix('f1e5')).toBe('f1')
    expect(routeAriaRefFrame('f1e5').frameSeq).toBe(1)
    expect(browserFramePrefix('f01e5')).toBe('f01')
    expect(routeAriaRefFrame('f01e5').frameSeq).toBe(1)
    // KT's Python regex uses Unicode Nd + Python `$`; the Playwright server regex is JS ASCII.
    expect(browserFramePrefix('f１e５')).toBe('f１')
    expect(routeAriaRefFrame('f１e５').frameSeq).toBeNull()
    expect(browserFramePrefix('f1e5\n')).toBe('f1')
    expect(routeAriaRefFrame('f1e5\n').frameSeq).toBeNull()
    expect(browserFramePrefix('f1e5\n\n')).toBe('')
    expect(routeAriaRefFrame('f1e5\n\n').frameSeq).toBeNull()
  })
})
