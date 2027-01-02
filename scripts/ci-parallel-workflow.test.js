import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { HEAVY_WEB_TESTS } from '../config/vitest/vitest.web.light.config.mjs'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
const root = fileURLToPath(new URL('../', import.meta.url))
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const workflow = parse(read('.github/workflows/call-ci.yml'))
const pullRequest = parse(read('.github/workflows/ci-on-pull-request.yml'))
const scripts = JSON.parse(read('package.json')).scripts

// Compare the real command leaves, not a hand-maintained list of test counts.
// New scripts added to `npm run test` must also be assigned to the matrix.
function expand(command, ancestors = []) {
  return command.split(' && ').flatMap((part) => {
    const match = /^npm run ([\w:-]+)$/.exec(part.trim())
    if (!match) return [part.trim()]
    const name = match[1]
    if (!scripts[name] || ancestors.includes(name)) throw new Error(`Invalid test script: ${name}`)
    return expand(scripts[name], [...ancestors, name])
  })
}

function bashExecutable() {
  if (process.platform !== 'win32') return 'bash'
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
  if (git.status !== 0) throw new Error('Git for Windows is required for shell regressions')
  let directory = git.stdout.trim()
  while (path.dirname(directory) !== directory) {
    const found = ['bin/bash.exe', 'usr/bin/bash.exe']
      .map((relative) => path.join(directory, relative))
      .find((candidate) => fs.existsSync(candidate))
    if (found) return found
    directory = path.dirname(directory)
  }
  throw new Error('Git for Windows Bash was not found')
}

const outcomes = ['success', 'failure', 'skipped', 'cancelled']

describe('parallel CI preserves the complete existing validation contract', () => {
  it('assigns every original test command exactly once without changing its options', () => {
    const groups = workflow.jobs.tests.strategy.matrix.include
    expect(groups).toHaveLength(9)
    expect(new Set(groups.map((group) => group.group)).size).toBe(groups.length)
    expect(groups.flatMap((group) => expand(group.command)).sort()).toEqual(
      expand('npm run test').sort()
    )
    expect(workflow.jobs.tests.steps.find((step) => step.name === 'Test').run).toBe(
      '${{ matrix.command }}'
    )
    expect(workflow.jobs.tests.strategy['fail-fast']).toBe(false)
    expect(workflow.jobs.tests.strategy['max-parallel']).toBe(9)
    expect(workflow.jobs.tests).not.toHaveProperty('needs')
    expect(workflow.jobs.quality).not.toHaveProperty('needs')
    expect(workflow.jobs['rust-document-text']).not.toHaveProperty('needs')
  })

  it('runs eleven heavy suites in three serial groups alongside all light shards and both node shards', () => {
    const commands = workflow.jobs.tests.strategy.matrix.include.flatMap((group) =>
      group.command.split(' && ')
    )
    // One advisory used to fail all seven matrix jobs; only the quality job audits now.
    expect(
      workflow.jobs.tests.steps.filter((step) => (step.run ?? '').includes('npm audit'))
    ).toHaveLength(0)
    // The node run is split in two so one runner no longer pays for the whole suite.
    for (const shard of [1, 2]) {
      expect(commands.filter((command) => command === `npm run test:node:${shard}`)).toHaveLength(1)
      expect(scripts[`test:node:${shard}`]).toContain(`--shard=${shard}/2`)
    }
    // The two pre-existing companion suites must stay in exactly one node shard.
    expect(
      workflow.jobs.tests.strategy.matrix.include.find((g) => g.group === 'node-1').command
    ).toBe('npm run test:node:1')
    expect(scripts['test:node:1']).toContain(
      'npm run test:embedded-staging && npm run test:packaged-runtime-dependencies'
    )
    expect(scripts['test:node:2']).not.toContain('test:embedded-staging')
    expect(scripts['test:node:2']).not.toContain('test:packaged-runtime-dependencies')
    expect(scripts['test:node']).toBe('npm run test:node:1 && npm run test:node:2')
    for (let shard = 1; shard <= 4; shard++) {
      expect(
        commands.filter((command) => command === `npm run test:web:light:${shard}`)
      ).toHaveLength(1)
      expect(scripts[`test:web:light:${shard}`]).toContain(`--shard=${shard}/4`)
    }
    const prefix = 'test:web:heavy:'
    const byGroup = [
      ['qapp-design', 'panel-plugin'],
      [
        'panel-llm',
        'chat-agent-skill',
        'image-edit-panel',
        'chat-runtime-flow',
        'chat-conversation-protection'
      ],
      ['image-viewer', 'side-panel', 'qapp-context', 'canvas-webgl-layer']
    ]
    const singles = byGroup.flat().map((id) => prefix + id)
    const groups = byGroup.map((_, i) => `${prefix}group-${i + 1}`)
    expect(
      Object.keys(scripts)
        .filter((k) => k.startsWith(prefix))
        .sort()
    ).toEqual([...singles, ...groups].sort())
    const base =
      'cross-env NODE_OPTIONS=--max-old-space-size=6144 vitest run --config config/vitest/vitest.web.config.mjs'
    const serial = '--pool=forks --fileParallelism=false --maxWorkers=1'
    const paths = []
    byGroup.forEach((ids, i) => {
      const key = groups[i]
      expect(
        workflow.jobs.tests.strategy.matrix.include
          .filter((g) => g.group === `web-heavy-${i + 1}`)
          .map((g) => g.command)
      ).toEqual([`npm run ${key}`])
      const files = ids.map((id) => {
        const cmd = scripts[prefix + id]
        const file = cmd.split(' ').at(-1)
        expect(file).toMatch(/^packages\/app\/src\/renderer\/src\/[\w./-]+\.test\.tsx$/)
        expect(cmd).toBe(`${base} ${file}`)
        expect(fs.statSync(path.join(root, file)).isFile()).toBe(true)
        return file
      })
      expect(scripts[key]).toBe(`${base} ${serial} ${files.join(' ')}`)
      paths.push(...files)
    })
    expect(new Set(paths).size).toBe(11)
    expect([...paths].sort()).toEqual([...HEAVY_WEB_TESTS].sort())
  })

  it('retains audit, host preparation, lint, types, benchmark smoke and security posture', () => {
    const steps = workflow.jobs.quality.steps
    for (const command of [
      'npm audit --omit=dev',
      'node --test scripts/prepare-figplugin-host.test.mjs',
      'npm run lint',
      'npm run typecheck',
      'npm run test:project-canvas:benchmark-smoke',
      'npm run qa:security-posture'
    ]) {
      const matching = steps.filter((step) => step.run === command)
      expect(matching).toHaveLength(1)
      expect(matching[0]).not.toHaveProperty('if')
    }
    for (const job of Object.values(workflow.jobs)) {
      expect(job).not.toHaveProperty('continue-on-error')
      for (const step of job.steps) expect(step).not.toHaveProperty('continue-on-error')
    }
  })

  it('tests the Rust document text helper and the Rust host on Windows, from the checkout the other jobs verify', () => {
    const job = workflow.jobs['rust-document-text']
    expect(job['runs-on']).toBe('windows-latest')
    expect(job).not.toHaveProperty('if')
    const names = [
      'Checkout event commit',
      'Checkout owned release candidate',
      'Verify trusted checkout identity before executing repository code'
    ]
    // The same three steps as in the quality job, before anything of the repository runs.
    expect(job.steps.slice(0, 3)).toEqual(
      names.map((name) => workflow.jobs.quality.steps.find((step) => step.name === name))
    )
    expect(job.steps).toHaveLength(5)
    const run = job.steps[3]
    expect(run).not.toHaveProperty('if')
    expect(run.shell).toBe('bash')
    expect(run['working-directory']).toBe('packages/magicpot-document-text')
    expect(run.run.trim().split('\n')).toEqual([
      'set -euo pipefail',
      'rustc --version',
      'cargo fmt --check',
      'cargo test --locked'
    ])
    const host = job.steps[4]
    expect(host).not.toHaveProperty('if')
    expect(host.shell).toBe('bash')
    expect(host['working-directory']).toBe('packages/magicpot-host')
    expect(host.run.trim().split('\n')).toEqual([
      'set -euo pipefail',
      'cargo fmt --check',
      'cargo test --locked --no-fail-fast'
    ])
  })

  it('keeps the existing required check as an unconditional, fail-closed aggregate', () => {
    const gate = workflow.jobs['test-lint-typecheck']
    expect(gate).not.toHaveProperty('name')
    expect(gate.if).toBe('${{ always() }}')
    expect([...gate.needs].sort()).toEqual(['quality', 'rust-document-text', 'tests'])
    expect(gate.steps).toHaveLength(1)
    expect(gate.steps[0].env).toEqual({
      TESTS_RESULT: '${{ needs.tests.result }}',
      QUALITY_RESULT: '${{ needs.quality.result }}',
      RUST_RESULT: '${{ needs.rust-document-text.result }}'
    })
    expect(gate.steps[0]).not.toHaveProperty('if')
    expect(gate.steps[0].shell).toBe('bash')
  })

  it.each([
    ...outcomes.flatMap((tests) =>
      outcomes.map((quality) => ({ tests, quality, rust: 'success' }))
    ),
    ...outcomes
      .filter((rust) => rust !== 'success')
      .map((rust) => ({ tests: 'success', quality: 'success', rust }))
  ])(
    'executes the real required gate for tests=$tests, quality=$quality and rust=$rust',
    ({ tests, quality, rust }) => {
      const result = spawnSync(
        bashExecutable(),
        ['--noprofile', '--norc', '-c', workflow.jobs['test-lint-typecheck'].steps[0].run],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: {
            ...process.env,
            TESTS_RESULT: tests,
            QUALITY_RESULT: quality,
            RUST_RESULT: rust
          }
        }
      )
      if (result.error) throw result.error
      expect(result.status === 0, result.stderr).toBe(
        tests === 'success' && quality === 'success' && rust === 'success'
      )
    }
  )

  it('only supersedes old runs for the same PR, not manual, master or release runs', () => {
    expect(pullRequest.concurrency).toEqual({
      group: '${{ github.workflow }}-pr-${{ github.event.pull_request.number || github.run_id }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}"
    })
    expect(workflow).not.toHaveProperty('concurrency')
    const master = parse(read('.github/workflows/ci-on-master.yml'))
    expect(master).not.toHaveProperty('concurrency')
    const nightly = parse(read('.github/workflows/nightly-bump-version.yml'))
    expect(nightly.concurrency['cancel-in-progress']).toBe(false)
    expect(pullRequest.on).not.toHaveProperty('pull_request_target')
    expect(pullRequest.permissions).toEqual({})
    expect(workflow.permissions).toEqual({ contents: 'read' })
  })
})
