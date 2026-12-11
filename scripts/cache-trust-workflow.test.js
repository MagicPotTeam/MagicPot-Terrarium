import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
const root = fileURLToPath(new URL('../', import.meta.url))
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const build = parse(read('.github/workflows/call-build.yml'))
const candidate = parse(read('.github/workflows/call-embedded-candidate.yml'))
const release = parse(read('.github/workflows/call-release.yml'))
const nightly = parse(read('.github/workflows/nightly-bump-version.yml'))
const pullRequest = parse(read('.github/workflows/ci-on-pull-request.yml'))
const master = parse(read('.github/workflows/ci-on-master.yml'))

// Cache-poisoning regression: the reusable build/release workflows must never
// check out a caller-selected ref. Only the immutable event SHA or the
// repository-owned release/nightly branch may be materialized, and an inline
// identity gate must fail closed before any cache restore, install or build.
const HEAD = '1234567890abcdef1234567890abcdef12345678'
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98'

function bashExecutable() {
  if (process.platform !== 'win32') return 'bash'
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
  if (git.status !== 0) throw new Error('Git for Windows is required for shell regressions')
  let directory = git.stdout.trim()
  while (path.dirname(directory) !== directory) {
    const found = ['bin/bash.exe', 'usr/bin/bash.exe']
      .map((relative) => path.join(directory, relative))
      .find((candidatePath) => fs.existsSync(candidatePath))
    if (found) return found
    directory = path.dirname(directory)
  }
  throw new Error('Git for Windows Bash was not found')
}

// Runs the real inline guard script from a workflow step with a stubbed git,
// exactly like the runner would: env-passed variables, no shell interpolation
// of caller input.
function runGuard(step, overrides) {
  const source = step.run
  if (typeof source !== 'string') throw new Error('Guard step has no run script')
  const result = spawnSync(
    bashExecutable(),
    ['-c', 'git() { printf "%s\\n" "$TEST_CHECKOUT_SHA"; }\n' + source],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        TEST_CHECKOUT_SHA: HEAD,
        GITHUB_REF: 'refs/heads/master',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_SHA: HEAD,
        REQUESTED_REF: 'refs/heads/master',
        RELEASE_CANDIDATE: 'false',
        ...overrides
      }
    }
  )
  if (result.error) throw result.error
  return result
}

function stepsOfWorkflow(workflow, jobName) {
  const job = workflow.jobs[jobName]
  if (!job) throw new Error(`Missing job ${jobName}`)
  const steps = job.steps
  if (!Array.isArray(steps)) throw new Error(`Job ${jobName} has no steps`)
  return steps
}

const guardName = 'Verify trusted checkout identity before executing repository code'

// Gate ordering: a rejected ref must abort before these steps could ever run.
function expectGuardPrecedesUntrustedWork(steps) {
  const guard = steps.find((step) => step.name === guardName)
  expect(guard).toBeDefined()
  for (const name of ['Setup Node.js', 'Cache Electron', 'Cache embedded Python downloads']) {
    const step = steps.find((entry) => entry.name === name)
    if (!step) continue
    expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(step))
  }
  const install = steps.find((step) => (step.run ?? '').includes('npm ci'))
  expect(install).toBeDefined()
  expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(install))
}

describe('build workflow checkout identity', () => {
  const steps = stepsOfWorkflow(build, 'build')

  it('never checks out a caller-selected ref', () => {
    expect(steps.some((step) => step.name === 'Resolve checkout ref')).toBe(false)
    const checkouts = steps.filter((step) => (step.uses ?? '').startsWith('actions/checkout@'))
    expect(checkouts).toHaveLength(2)
    expect(checkouts.every((step) => step.with['persist-credentials'] === false)).toBe(true)
    expect(checkouts.map((step) => step.with.ref).sort()).toEqual(
      ['${{ github.sha }}', 'refs/heads/release/nightly'].sort()
    )
    // No step reads a ref from inputs into any checkout argument.
    expect(JSON.stringify(steps)).not.toContain('steps.resolve-ref')
    for (const checkout of checkouts) {
      expect(checkout.with.ref).not.toContain('inputs.ref')
    }
  })

  it('keeps exactly one mutually exclusive checkout per context', () => {
    const event = steps.find((step) => step.name === 'Checkout event commit')
    const owned = steps.find((step) => step.name === 'Checkout owned release candidate')
    expect(event.if).toBe('${{ !inputs.release_candidate }}')
    expect(owned.if).toBe("${{ github.event_name != 'pull_request' && inputs.release_candidate }}")
  })

  it('removes the fallback ref plumbing while callers stay valid', () => {
    expect(build.on.workflow_call.inputs).not.toHaveProperty('fallback_ref')
    expect(build.on.workflow_call.inputs.release_candidate).toMatchObject({
      type: 'boolean',
      default: false
    })
    const buildCall = pullRequest.jobs.build
    expect(buildCall.uses).toBe('./.github/workflows/call-build.yml')
    expect(buildCall.with).not.toHaveProperty('fallback_ref')
    expect(buildCall.with).toEqual({ ref: '${{ github.ref }}' })
    // The ci caller keeps its own fallback contract untouched.
    expect(pullRequest.jobs.ci.with).toEqual({
      ref: '${{ github.ref }}',
      fallback_ref: '${{ github.event.pull_request.head.sha || github.sha }}'
    })
    expect(master.jobs.build.with).toEqual({ ref: '${{ github.ref }}' })
  })

  it('marks the nightly candidate build as a repository-owned release candidate', () => {
    expect(nightly.jobs['candidate-build'].with).toEqual({
      ref: '${{ needs.bump-version.outputs.ref }}',
      release_candidate: true
    })
    // Retry and new-candidate callers stay exact-SHA driven.
    expect(nightly.jobs['candidate-embedded'].with).toEqual({
      ref: '${{ needs.bump-version.outputs.ref }}'
    })
    expect(nightly.jobs['retry-candidate-embedded'].with).toEqual({
      ref: '${{ needs.check-commits.outputs.ref }}'
    })
    expect(nightly.jobs.release.with).toMatchObject({
      ref: '${{ needs.bump-version.outputs.ref }}'
    })
    expect(nightly.jobs['release-existing'].with).toMatchObject({
      ref: '${{ needs.check-commits.outputs.ref }}'
    })
  })

  it('keeps every reusable-workflow caller within the callee input contract', () => {
    const contracts = new Map([
      [build, ['ref', 'release_candidate']],
      [candidate, ['ref']],
      [release, ['tag_name', 'release_name', 'update_release_metadata', 'ref']]
    ])
    for (const workflow of [pullRequest, master, nightly]) {
      for (const job of Object.values(workflow.jobs)) {
        if (!job.uses?.startsWith('./.github/workflows/')) continue
        const callee = {
          './.github/workflows/call-build.yml': build,
          './.github/workflows/call-embedded-candidate.yml': candidate,
          './.github/workflows/call-release.yml': release
        }[job.uses]
        if (!callee) continue
        const declared = contracts.get(callee)
        for (const key of Object.keys(job.with ?? {})) {
          expect(declared, `${workflow.name ?? ''} ${job.uses} passes undeclared ${key}`).toContain(
            key
          )
        }
      }
    }
  })

  it('fails closed for PR, manual and nightly contexts before any install or cache use', () => {
    expectGuardPrecedesUntrustedWork(steps)
    const guard = steps.find((step) => step.name === guardName)
    expect(guard.env).toEqual({
      REQUESTED_REF: '${{ inputs.ref }}',
      RELEASE_CANDIDATE: '${{ inputs.release_candidate }}'
    })

    // Master push: requested ref is the event ref, HEAD is the event SHA.
    expect(runGuard(guard, {}).status).toBe(0)
    // Pull request: the merge ref is the event ref of the run.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/126/merge',
        REQUESTED_REF: 'refs/pull/126/merge'
      }).status
    ).toBe(0)
    // Manual master dispatch: same immutable event commit.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'workflow_dispatch'
      }).status
    ).toBe(0)
    // Nightly new candidate: the event commit is master's HEAD, the owned
    // branch is checked out at its own generated tip (a different SHA).
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'schedule',
        REQUESTED_REF: OTHER,
        TEST_CHECKOUT_SHA: OTHER,
        RELEASE_CANDIDATE: 'true'
      }).status
    ).toBe(0)
    // A release candidate requested on a push event has no nightly context.
    expect(
      runGuard(guard, {
        REQUESTED_REF: OTHER,
        TEST_CHECKOUT_SHA: OTHER,
        RELEASE_CANDIDATE: 'true'
      }).status
    ).not.toBe(0)
    // Untrusted checkout: the code on disk is not the event commit.
    expect(runGuard(guard, { TEST_CHECKOUT_SHA: OTHER }).status).not.toBe(0)
    // A release candidate requested outside the trusted nightly context.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/126/merge',
        REQUESTED_REF: OTHER,
        RELEASE_CANDIDATE: 'true'
      }).status
    ).not.toBe(0)
    // Caller-selected ref that exists in the repository but is not the event.
    expect(runGuard(guard, { REQUESTED_REF: 'refs/heads/unreviewed' }).status).not.toBe(0)
    expect(runGuard(guard, { REQUESTED_REF: OTHER }).status).not.toBe(0)
    // Hostile input never reaches a shell command: it is data, not script.
    expect(
      runGuard(guard, {
        REQUESTED_REF: '$(touch pwned)\nrefs/heads/master'
      }).status
    ).not.toBe(0)
    expect(fs.existsSync(path.join(root, 'pwned'))).toBe(false)
  })
})

describe('embedded candidate workflow checkout identity', () => {
  const steps = stepsOfWorkflow(candidate, 'validate-windows-embedded')

  it('checks out only the event commit or the owned release branch', () => {
    const checkouts = steps.filter((step) => (step.uses ?? '').startsWith('actions/checkout@'))
    expect(checkouts).toHaveLength(2)
    const event = checkouts.find((step) => step.name === 'Checkout event commit')
    const owned = checkouts.find((step) => step.name === 'Checkout owned release candidate')
    expect(event.if).toBe('${{ inputs.ref == github.sha }}')
    expect(event.with.ref).toBe('${{ github.sha }}')
    expect(owned.if).toBe('${{ inputs.ref != github.sha }}')
    expect(owned.with.ref).toBe('refs/heads/release/nightly')
    expect(checkouts.every((step) => step.with['persist-credentials'] === false)).toBe(true)
  })

  it('fails closed before cache restore, install or build for every context', () => {
    expectGuardPrecedesUntrustedWork(steps)
    const guard = steps.find((step) => step.name === guardName)
    expect(guard.env).toEqual({ REQUESTED_REF: '${{ inputs.ref }}' })

    // Nightly new candidate: the event commit is master's HEAD, the owned
    // branch is checked out at its own generated tip (a different SHA).
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'schedule',
        REQUESTED_REF: OTHER,
        TEST_CHECKOUT_SHA: OTHER
      }).status
    ).toBe(0)
    // Nightly retry: the historical squash commit equals the event SHA of the
    // run, even though it is not the current release/nightly branch tip.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        REQUESTED_REF: HEAD,
        TEST_CHECKOUT_SHA: HEAD
      }).status
    ).toBe(0)
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'schedule',
        REQUESTED_REF: HEAD,
        TEST_CHECKOUT_SHA: OTHER
      }).status
    ).not.toBe(0)
    // A pull request with a matching SHA still has no nightly context.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/126/merge',
        REQUESTED_REF: HEAD,
        TEST_CHECKOUT_SHA: HEAD
      }).status
    ).not.toBe(0)
    // Any context that is not the trusted nightly master schedule/dispatch.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/topic-branch',
        REQUESTED_REF: HEAD
      }).status
    ).not.toBe(0)
    expect(runGuard(guard, { REQUESTED_REF: 'refs/heads/master' }).status).not.toBe(0)
    // Caller-selected arbitrary SHA (even if present in the repository graph).
    expect(runGuard(guard, { REQUESTED_REF: OTHER }).status).not.toBe(0)
    expect(runGuard(guard, { REQUESTED_REF: '$(rm -rf x)\n' + HEAD }).status).not.toBe(0)
  })

  it('keeps the packaging, cache and diagnostics contract unchanged', () => {
    const cacheSteps = steps.filter((step) => (step.uses ?? '').startsWith('actions/cache@'))
    expect(cacheSteps).toHaveLength(2)
    const embedded = cacheSteps.find((step) => step.name === 'Cache embedded Python downloads')
    expect(embedded.with).toEqual({
      path: '.cache/embedded-python',
      key: "${{ runner.os }}-embedded-python-${{ hashFiles('scripts/prepare-embedded-python.mjs') }}",
      'restore-keys': '${{ runner.os }}-embedded-python-\n'
    })
    expect(steps.find((step) => step.name === 'Build embedded candidate')).toBeDefined()
    expect(
      steps.find((step) => step.name === 'Upload embedded candidate diagnostics')
    ).toBeDefined()
  })
})

describe('release workflow checkout identity', () => {
  const steps = stepsOfWorkflow(release, 'release-windows')

  it('checks out only the event commit or the owned release branch', () => {
    const checkouts = steps.filter((step) => (step.uses ?? '').startsWith('actions/checkout@'))
    expect(checkouts).toHaveLength(2)
    const event = checkouts.find((step) => step.name === 'Checkout event commit')
    const owned = checkouts.find((step) => step.name === 'Checkout owned release candidate')
    expect(event.if).toBe('${{ inputs.ref == github.sha }}')
    expect(event.with.ref).toBe('${{ github.sha }}')
    expect(owned.if).toBe('${{ inputs.ref != github.sha }}')
    expect(owned.with.ref).toBe('refs/heads/release/nightly')
    expect(checkouts.every((step) => step.with['persist-credentials'] === false)).toBe(true)
  })

  it('fails closed before cache restore, install or build for every context', () => {
    expectGuardPrecedesUntrustedWork(steps)
    const guard = steps.find((step) => step.name === guardName)
    expect(guard.env).toEqual({ REQUESTED_REF: '${{ inputs.ref }}' })

    // Nightly new candidate: the event commit is master's HEAD, the owned
    // branch is checked out at its own generated tip (a different SHA).
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'schedule',
        REQUESTED_REF: OTHER,
        TEST_CHECKOUT_SHA: OTHER
      }).status
    ).toBe(0)
    expect(
      runGuard(guard, { GITHUB_EVENT_NAME: 'workflow_dispatch', REQUESTED_REF: HEAD }).status
    ).toBe(0)
    // Retry: historical event SHA, not the current branch tip.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'schedule',
        REQUESTED_REF: HEAD,
        TEST_CHECKOUT_SHA: HEAD
      }).status
    ).toBe(0)
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        REQUESTED_REF: HEAD,
        TEST_CHECKOUT_SHA: OTHER
      }).status
    ).not.toBe(0)
    // A pull request with a matching SHA still has no nightly context.
    expect(
      runGuard(guard, {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/pull/126/merge',
        REQUESTED_REF: HEAD,
        TEST_CHECKOUT_SHA: HEAD
      }).status
    ).not.toBe(0)
    expect(runGuard(guard, { GITHUB_REF: 'refs/heads/release/nightly' }).status).not.toBe(0)
    expect(runGuard(guard, { REQUESTED_REF: 'nightly-20260913-1.0.117' }).status).not.toBe(0)
    expect(runGuard(guard, { REQUESTED_REF: OTHER }).status).not.toBe(0)
  })

  it('keeps release publication behaviour intact', () => {
    expect(steps.find((step) => step.name === 'Stage and verify Windows release')?.if).toContain(
      'inputs.update_release_metadata'
    )
    expect(steps.find((step) => step.name === 'Upload assets to existing release')?.if).toContain(
      '!inputs.update_release_metadata'
    )
    const guardIndex = steps.findIndex((step) => step.name === guardName)
    for (const name of [
      'Build embedded package',
      'Build pure package',
      'Prepare release assets',
      'Stage and verify Windows release',
      'Publish verified Windows release'
    ]) {
      const step = steps.find((entry) => entry.name === name)
      expect(step, name).toBeDefined()
      expect(steps.indexOf(step)).toBeGreaterThan(guardIndex)
    }
  })
})
