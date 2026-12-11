import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { serveStatic } from '@hono/node-server/serve-static'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const roots = []
const projectRoot = fileURLToPath(new URL('../', import.meta.url))
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const trash = path.join(projectRoot, '.magicpot-trash')
  fs.mkdirSync(trash, { recursive: true })
  const root = fs.mkdtempSync(path.join(trash, 'hono-static-security-'))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'static', 'admin'), { recursive: true })
  fs.writeFileSync(path.join(root, 'static', 'admin', 'secret.txt'), 'private fixture bytes')
  fs.writeFileSync(path.join(root, 'static', 'hello world.txt'), 'public fixture bytes')
  fs.writeFileSync(path.join(root, 'static', '炎.txt'), 'unicode fixture bytes')
  const rewriteRequestPath = vi.fn((requestPath) => requestPath)
  const app = new Hono()
  app.use('/static/admin/*', (c) => c.text('Unauthorized', 401))
  app.use('/static/*', serveStatic({ root, rewriteRequestPath }))
  return { app, rewriteRequestPath }
}

describe('Hono Node adapter production security', () => {
  it('keeps production audit as one mandatory CI step outside the test matrix', () => {
    const workflow = fs
      .readFileSync(path.join(projectRoot, '.github/workflows/call-ci.yml'), 'utf8')
      .replace(/\r\n/g, '\n')
    const audit = workflow.indexOf(
      '      - name: Audit production dependencies\n        run: npm audit --omit=dev'
    )
    expect(audit).toBeGreaterThan(
      workflow.indexOf('        run: npm ci --prefer-offline --no-audit')
    )
    const qualitySteps = parse(workflow).jobs.quality.steps
    const installIndex = qualitySteps.findIndex(
      (step) => step.run === 'npm ci --prefer-offline --no-audit'
    )
    expect(installIndex).toBeGreaterThanOrEqual(0)
    expect(qualitySteps.findIndex((step) => step.run === 'npm audit --omit=dev')).toBeGreaterThan(
      installIndex
    )
    // One advisory must fail one job, not every shard of the test matrix, so the audit lives in
    // the quality job and the matrix jobs run no audit at all.
    expect(
      parse(workflow).jobs.tests.steps.filter((step) => (step.run ?? '').includes('npm audit'))
    ).toHaveLength(0)
    expect(
      parse(workflow).jobs.quality.steps.filter((step) => step.run === 'npm audit --omit=dev')
    ).toHaveLength(1)
    expect(workflow).not.toContain('continue-on-error: true')
    expect(workflow).not.toContain('audit --omit=dev ||')
  })

  it.each(['tests', 'quality'])(
    'separates PR refs from event and fixed release checkouts in %s without skipping validation',
    (job) => {
      const definition = parse(
        fs.readFileSync(path.join(projectRoot, '.github/workflows/call-ci.yml'), 'utf8')
      )
      const steps = definition.jobs[job].steps
      const step = (name) => steps.find((entry) => entry.name === name)
      expect(steps.some((entry) => entry.name === 'Resolve checkout ref')).toBe(false)
      expect(step('Checkout event commit').with.ref).toBe('${{ github.sha }}')
      expect(step('Checkout owned release candidate').with.ref).toBe('refs/heads/release/nightly')
      expect(step('Setup Node.js').with).not.toHaveProperty('cache')
      for (const checkout of steps.filter((entry) => entry.uses?.startsWith('actions/checkout@'))) {
        expect(checkout.with['persist-credentials']).toBe(false)
      }
      const guard = step('Verify trusted checkout identity before executing repository code')
      expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(step('Install dependencies')))
      const head = '1234567890abcdef1234567890abcdef12345678'
      let shell = 'bash'
      if (process.platform === 'win32') {
        const installedGit = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
        expect(installedGit.status, installedGit.stderr).toBe(0)
        let directory = installedGit.stdout.trim()
        let found
        while (path.dirname(directory) !== directory) {
          found = [
            path.join(directory, 'bin', 'bash.exe'),
            path.join(directory, 'usr', 'bin', 'bash.exe')
          ].find((candidate) => fs.existsSync(candidate))
          if (found) break
          directory = path.dirname(directory)
        }
        if (!found)
          throw new Error('Installed Git for Windows must provide Bash for CI guard regression')
        shell = found
      }
      const check = (overrides) => {
        const result = spawnSync(
          shell,
          ['-c', 'git() { printf "%s\\n" "$TEST_CHECKOUT_SHA"; }\n' + guard.run],
          {
            cwd: projectRoot,
            encoding: 'utf8',
            env: {
              ...process.env,
              TEST_CHECKOUT_SHA: head,
              GITHUB_REF: 'refs/heads/master',
              GITHUB_EVENT_NAME: 'push',
              GITHUB_SHA: head,
              REQUESTED_REF: 'refs/heads/master',
              RELEASE_CANDIDATE: 'false',
              ...overrides
            }
          }
        )
        if (result.error) throw result.error
        return result
      }
      expect(check({}).status).toBe(0)
      expect(
        check({
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_REF: 'refs/pull/126/merge',
          REQUESTED_REF: 'refs/pull/126/merge'
        }).status
      ).toBe(0)
      expect(check({ REQUESTED_REF: 'refs/heads/unreviewed' }).status).not.toBe(0)
      expect(
        check({ RELEASE_CANDIDATE: 'true', GITHUB_EVENT_NAME: 'schedule', REQUESTED_REF: head })
          .status
      ).toBe(0)
      expect(
        check({
          RELEASE_CANDIDATE: 'true',
          GITHUB_EVENT_NAME: 'schedule',
          REQUESTED_REF: '0'.repeat(40)
        }).status
      ).not.toBe(0)
      expect(
        check({
          RELEASE_CANDIDATE: 'true',
          GITHUB_EVENT_NAME: 'schedule',
          REQUESTED_REF: head,
          GITHUB_REF: 'refs/heads/unreviewed'
        }).status
      ).not.toBe(0)
      const nightly = parse(
        fs.readFileSync(
          path.join(projectRoot, '.github/workflows/nightly-bump-version.yml'),
          'utf8'
        )
      )
      expect(nightly.jobs['candidate-ci'].with.release_candidate).toBe(true)
      expect(nightly.jobs['candidate-ci'].with.ref).toBe('${{ needs.bump-version.outputs.ref }}')
    }
  )

  it('keeps npm as the only package-manager lock', () => {
    // A second, stale lock (pnpm-lock.yaml) once pinned a vulnerable adapter and i18next while CI
    // and packaging only ever use package-lock.json. It must not come back.
    expect(fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))).toBe(false)
    expect(fs.existsSync(path.join(projectRoot, 'package-lock.json'))).toBe(true)
  })

  it('pins the patched adapter in the manifest, lock and actual MCP resolution', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
    const lock = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package-lock.json'), 'utf8'))
    expect(manifest.dependencies['@hono/node-server']).toBe('2.1.8')
    expect(lock.packages[''].dependencies['@hono/node-server']).toBe('2.1.8')
    expect(lock.packages['node_modules/@hono/node-server'].version).toBe('2.1.8')
    const require = createRequire(import.meta.url)
    const sdkRequire = createRequire(
      require.resolve('@modelcontextprotocol/sdk/server/streamableHttp.js')
    )
    const adapterRoot = path.dirname(path.dirname(sdkRequire.resolve('@hono/node-server')))
    expect(
      JSON.parse(fs.readFileSync(path.join(adapterRoot, 'package.json'), 'utf8')).version
    ).toBe('2.1.8')
  })

  it.each(['/static/admin/secret.txt', '/static/%61dmin/secret.txt'])(
    'preserves protected-prefix authentication for %s',
    async (url) => {
      const { app, rewriteRequestPath } = fixture()
      const response = await app.request(url)
      expect(response.status).toBe(401)
      expect(await response.text()).toBe('Unauthorized')
      expect(rewriteRequestPath).not.toHaveBeenCalled()
    }
  )

  it('rejects the GHSA-rmxm-3fg6-px4f second-decode bypass before filesystem rewriting', async () => {
    const { app, rewriteRequestPath } = fixture()
    const response = await app.request('/static/%%36%31dmin/secret.txt')
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('private fixture bytes')
    expect(rewriteRequestPath).not.toHaveBeenCalled()
  })

  it.each([
    ['/static/hello%20world.txt', 'public fixture bytes'],
    ['/static/%E7%82%8E.txt', 'unicode fixture bytes']
  ])('still serves normally encoded public files: %s', async (url, expected) => {
    const { app } = fixture()
    const response = await app.request(url)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(expected)
  })
})
