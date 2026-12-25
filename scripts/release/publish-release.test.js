import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { vol } from 'memfs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bodyFor, main } from './publish-release.mjs'
import { inspectAssetContract, parseReleaseMarker } from './release-contract.mjs'

vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(() => {
    throw new Error('Unexpected real process dispatch in release tests')
  })
}))

// node:fs is memfs in the node suite; package.json and the release assets are synthetic.
const repoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))
const assetDir = path.join(repoRoot, 'dist', 'release-assets')
const outputPath = path.join(repoRoot, 'dist', 'github-output')
const REPO = 'synthetic-owner/synthetic-repo'
const VERSION = '9.8.7'
const TAG = `release/nightly-20261214-${VERSION}`
const TIMESTAMP = '20261214T090730Z'
const HEAD = '1234567890abcdef1234567890abcdef12345678'
const TREE = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd'
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98'

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const assetNames = (timestamp = TIMESTAMP) => [
  `magicpot-${VERSION}-${timestamp}-setup.exe`,
  `magicpot-${VERSION}-${timestamp}-win.7z`,
  `magicpot-${VERSION}-${timestamp}-kohakuterrarium.7z`
]
const markerOf = (overrides = {}) => ({
  schema: 1,
  runId: 4242,
  runAttempt: 1,
  sourceCommit: HEAD,
  sourceTree: TREE,
  version: VERSION,
  timestamp: TIMESTAMP,
  ...overrides
})

function seedAssets(timestamp = TIMESTAMP) {
  fs.rmSync(assetDir, { recursive: true, force: true })
  fs.mkdirSync(assetDir, { recursive: true })
  for (const name of assetNames(timestamp)) {
    fs.writeFileSync(path.join(assetDir, name), `synthetic ${name}`)
  }
}

// Models the GitHub behaviour the release script depends on: a draft release has no git tag,
// cannot be read through releases/tags/<tag>, and serves its page and assets under an
// "untagged-..." slug. Publishing creates a missing tag from target_commitish and never moves an
// existing one.
function createGitHub() {
  let nextId = 1000
  const github = {
    releases: [],
    tags: new Map(),
    requests: [],
    createsTagOnPublish: true,
    beforeTagCreation: null,
    refusesReturnToDraft: false
  }

  const present = (release) => {
    const slug = release.draft ? `untagged-${release.id}` : release.tag_name
    return {
      ...release,
      html_url: `https://github.com/${REPO}/releases/tag/${slug}`,
      assets: release.assets.map((asset) => ({
        ...asset,
        browser_download_url: `https://github.com/${REPO}/releases/download/${slug}/${asset.name}`
      }))
    }
  }
  const ok = (value) => ({
    status: 0,
    stdout: value === undefined ? '' : JSON.stringify(value),
    stderr: ''
  })
  const plain = (stdout) => ({ status: 0, stdout: `${stdout}\n`, stderr: '' })
  const notFound = () => ({
    status: 1,
    stdout: '{"message":"Not Found","status":"404"}',
    stderr: 'gh: Not Found (HTTP 404)'
  })
  const byId = (id) => github.releases.find((release) => String(release.id) === String(id))
  // The gh CLI resolves a tag to its published release, or else to a draft with that tag_name.
  const byTagForCli = (tag) =>
    github.releases.find((release) => !release.draft && release.tag_name === tag) ??
    github.releases.find((release) => release.draft && release.tag_name === tag)

  github.addRelease = (fields) => {
    const release = {
      id: (nextId += 1),
      tag_name: TAG,
      target_commitish: HEAD,
      name: 'Synthetic release',
      body: bodyFor(markerOf()),
      draft: true,
      prerelease: false,
      created_at: new Date().toISOString(),
      published_at: null,
      assets: [],
      ...fields
    }
    github.releases.unshift(release)
    return release
  }
  github.addAsset = (release, name, content) => {
    const now = new Date().toISOString()
    release.assets = release.assets.filter((asset) => asset.name !== name)
    release.assets.push({
      id: (nextId += 1),
      name,
      size: Buffer.byteLength(content),
      state: 'uploaded',
      digest: `sha256:${sha256(content)}`,
      created_at: now,
      updated_at: now
    })
  }

  function patchRelease(release, changes) {
    if (changes.draft === true && github.refusesReturnToDraft) {
      return { status: 1, stdout: '', stderr: 'gh: Validation Failed (HTTP 422)' }
    }
    for (const field of ['body', 'name', 'tag_name', 'target_commitish']) {
      if (changes[field] !== undefined) release[field] = changes[field]
    }
    if (changes.draft === false && release.draft) {
      github.beforeTagCreation?.(release)
      if (github.createsTagOnPublish && !github.tags.has(release.tag_name)) {
        github.tags.set(release.tag_name, release.target_commitish)
      }
      release.draft = false
      release.published_at = new Date().toISOString()
    } else if (changes.draft === true) {
      release.draft = true
    }
    return ok(present(release))
  }

  function api(endpoint, method, input) {
    github.requests.push({ method, endpoint, body: input ? JSON.parse(input) : undefined })
    const root = `repos/${REPO}/`
    if (!endpoint.startsWith(root)) throw new Error(`Unexpected repository in ${endpoint}`)
    const route = endpoint.slice(root.length)

    if (route.startsWith('releases/tags/') && method === 'GET') {
      const tag = route.slice('releases/tags/'.length)
      const release = github.releases.find((entry) => !entry.draft && entry.tag_name === tag)
      return release ? ok(present(release)) : notFound()
    }
    if (route.startsWith('git/ref/tags/') && method === 'GET') {
      const tag = route.slice('git/ref/tags/'.length)
      return github.tags.has(tag)
        ? ok({ ref: `refs/tags/${tag}`, object: { type: 'commit', sha: github.tags.get(tag) } })
        : notFound()
    }
    const list = /^releases\?per_page=(\d+)&page=(\d+)$/.exec(route)
    if (list && method === 'GET') {
      const size = Number(list[1])
      const start = (Number(list[2]) - 1) * size
      return ok(github.releases.slice(start, start + size).map(present))
    }
    if (route === 'releases' && method === 'POST') {
      const fields = JSON.parse(input)
      if (fields.draft !== true) throw new Error('The release script must only create drafts')
      return ok(present(github.addRelease(fields)))
    }
    const asset = /^releases\/assets\/(\d+)$/.exec(route)
    if (asset && method === 'DELETE') {
      for (const release of github.releases) {
        release.assets = release.assets.filter((entry) => String(entry.id) !== asset[1])
      }
      return ok()
    }
    const single = /^releases\/(\d+)$/.exec(route)
    if (single) {
      const release = byId(single[1])
      if (!release) return notFound()
      if (method === 'GET') return ok(present(release))
      if (method === 'PATCH') return patchRelease(release, JSON.parse(input))
    }
    throw new Error(`Unexpected GitHub API request: ${method} ${endpoint}`)
  }

  github.spawnSync = (command, args, options = {}) => {
    if (command === 'git' && args.join(' ') === 'rev-parse HEAD') return plain(HEAD)
    if (command === 'git' && args.join(' ') === 'rev-parse HEAD^{tree}') return plain(TREE)
    if (command === 'gh' && args[0] === 'api') {
      const methodIndex = args.indexOf('--method')
      return api(args[1], methodIndex >= 0 ? args[methodIndex + 1] : 'GET', options.input)
    }
    if (command === 'gh' && args[0] === 'release' && args[1] === 'upload') {
      const [, , tag, file] = args
      const release = byTagForCli(tag)
      if (!release) return { status: 1, stdout: '', stderr: 'release not found' }
      github.requests.push({ method: 'UPLOAD', endpoint: path.basename(file) })
      github.addAsset(release, path.basename(file), fs.readFileSync(file))
      return ok()
    }
    throw new Error(`Unexpected process: ${command} ${args.join(' ')}`)
  }
  github.requested = (method, pattern) =>
    github.requests.filter((request) => request.method === method && pattern.test(request.endpoint))
  return github
}

let github

function onlyRelease() {
  expect(github.releases).toHaveLength(1)
  return github.releases[0]
}

function expectStagedAssets(release, timestamp = TIMESTAMP) {
  expect(release.assets.map((asset) => asset.name).sort()).toEqual(assetNames(timestamp).sort())
  for (const asset of release.assets) {
    expect(asset.digest).toBe(`sha256:${sha256(`synthetic ${asset.name}`)}`)
  }
}

beforeEach(() => {
  vol.reset()
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ version: VERSION }))
  fs.writeFileSync(outputPath, '')
  seedAssets()

  github = createGitHub()
  vi.mocked(spawnSync).mockImplementation(github.spawnSync)
  // The script sleeps between retries with Atomics.wait; tests must not wait for real.
  vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')

  vi.stubEnv('GH_TOKEN', 'synthetic-token')
  vi.stubEnv('GITHUB_REPOSITORY', REPO)
  vi.stubEnv('GITHUB_RUN_ID', '4242')
  vi.stubEnv('GITHUB_RUN_ATTEMPT', '1')
  vi.stubEnv('GITHUB_OUTPUT', outputPath)
  vi.stubEnv('RELEASE_TAG', TAG)
  vi.stubEnv('RELEASE_NAME', 'Synthetic release')
  vi.stubEnv('RELEASE_ASSET_DIR', 'dist/release-assets')
  vi.stubEnv('RELEASE_TIMESTAMP', TIMESTAMP)
  vi.stubEnv('MAGICPOT_RELEASE_JOB_STARTED_AT', new Date(Date.now() - 60_000).toISOString())
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.mocked(spawnSync).mockReset()
})

describe('publish-release stage', () => {
  // Regression: the nightlies that got this far (2026-11-22, 11-30 and 12-14) failed here with
  // "Tag ... does not exist; refusing to publish without tag verification", because GitHub creates
  // no tag for a draft release.
  it.each(assetNames())('asks GitHub for nothing when %s was not built', (name) => {
    fs.rmSync(path.join(assetDir, name))

    expect(() => main(['stage'])).toThrow('Release assets must be exactly')
    expect(github.requests).toEqual([])
  })

  it('says in the release notes what the KohakuTerrarium package is for', () => {
    main(['stage'])

    const line = onlyRelease()
      .body.split('\n')
      .find((text) => text.includes('kohakuterrarium.7z'))
    expect(line).toContain('only needed for KohakuTerrarium')
    expect(line).toContain('magicpot.exe')
  })

  it('stages a new draft although GitHub has not created its tag yet', () => {
    main(['stage'])

    const release = onlyRelease()
    expect(release.draft).toBe(true)
    expect(release.tag_name).toBe(TAG)
    expect(release.target_commitish).toBe(HEAD)
    expect(parseReleaseMarker(release.body)).toEqual(markerOf())
    expectStagedAssets(release)
    expect(github.tags.size).toBe(0)
    expect(fs.readFileSync(outputPath, 'utf8')).toBe(
      `url=https://github.com/${REPO}/releases/tag/untagged-${release.id}\n`
    )
  })

  it('reuses the empty draft a failed attempt left behind instead of creating another', () => {
    const leftover = github.addRelease({})
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2')

    main(['stage'])

    const release = onlyRelease()
    expect(release.id).toBe(leftover.id)
    expect(github.requested('POST', /releases$/)).toHaveLength(0)
    expect(parseReleaseMarker(release.body)).toEqual(markerOf({ runAttempt: 2 }))
    expectStagedAssets(release)
    expect(github.tags.size).toBe(0)
  })

  it('keeps a staged draft untouched when the same attempt stages it again', () => {
    main(['stage'])
    const staged = onlyRelease()
    const assetIds = staged.assets.map((asset) => asset.id)

    main(['stage'])

    const release = onlyRelease()
    expect(release.id).toBe(staged.id)
    expect(release.assets.map((asset) => asset.id)).toEqual(assetIds)
    expect(github.requested('UPLOAD', /./)).toHaveLength(3)
  })

  it('replaces the assets of a reused draft when the retry rebuilt them', () => {
    main(['stage'])
    const rebuilt = '20261214T101500Z'
    seedAssets(rebuilt)
    vi.stubEnv('RELEASE_TIMESTAMP', rebuilt)
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2')

    main(['stage'])

    const release = onlyRelease()
    expectStagedAssets(release, rebuilt)
    expect(parseReleaseMarker(release.body)).toEqual(
      markerOf({ runAttempt: 2, timestamp: rebuilt })
    )
  })

  it('finds a draft that is not on the first page of releases', () => {
    const leftover = github.addRelease({})
    for (let index = 0; index < 100; index += 1) {
      github.addRelease({ tag_name: `release/filler-${index}`, draft: false })
    }

    main(['stage'])

    expect(github.releases).toHaveLength(101)
    expect(github.requested('POST', /releases$/)).toHaveLength(0)
    expectStagedAssets(leftover)
  })

  it('accepts a tag that already points to the built commit', () => {
    github.tags.set(TAG, HEAD)

    main(['stage'])

    expectStagedAssets(onlyRelease())
    expect(github.tags.get(TAG)).toBe(HEAD)
  })

  it('refuses to create a draft when the tag already points to another commit', () => {
    github.tags.set(TAG, OTHER)

    expect(() => main(['stage'])).toThrow(`Existing tag ${TAG} does not point to checked out HEAD`)

    expect(github.releases).toHaveLength(0)
  })

  it('refuses to reuse a draft when the tag already points to another commit', () => {
    github.addRelease({})
    github.tags.set(TAG, OTHER)

    expect(() => main(['stage'])).toThrow(`Existing tag ${TAG} does not point to checked out HEAD`)

    expect(onlyRelease().assets).toHaveLength(0)
    expect(github.tags.get(TAG)).toBe(OTHER)
  })

  it('refuses a managed draft whose tag would be created on another commit', () => {
    github.addRelease({ target_commitish: OTHER })

    expect(() => main(['stage'])).toThrow(
      `Draft release ${TAG} targets ${OTHER}, expected checked out HEAD ${HEAD}`
    )

    expect(onlyRelease().assets).toHaveLength(0)
  })

  it('refuses a managed draft whose target is a branch that can still move', () => {
    github.addRelease({ target_commitish: 'master' })

    expect(() => main(['stage'])).toThrow(
      `Draft release ${TAG} targets master, expected checked out HEAD ${HEAD}`
    )
  })

  it('refuses a managed draft that was built from another commit', () => {
    github.addRelease({ body: bodyFor(markerOf({ sourceCommit: OTHER })) })

    expect(() => main(['stage'])).toThrow(
      'Managed draft source does not match the checked out source commit/tree'
    )

    expect(onlyRelease().assets).toHaveLength(0)
  })

  it('refuses to choose between two drafts that use the same tag', () => {
    const first = github.addRelease({})
    const second = github.addRelease({})

    expect(() => main(['stage'])).toThrow(
      `Draft releases ${second.id}, ${first.id} all use tag ${TAG}; refusing to choose one`
    )

    expect(github.requested('UPLOAD', /./)).toHaveLength(0)
  })

  it('refuses to create a draft when it cannot search every release for an existing one', () => {
    for (let index = 0; index < 1000; index += 1) {
      github.addRelease({ tag_name: `release/filler-${index}`, draft: false })
    }

    expect(() => main(['stage'])).toThrow(`Too many releases to search for a draft of ${TAG}`)

    expect(github.requested('POST', /releases$/)).toHaveLength(0)
  })
})

describe('publish-release publish', () => {
  const publishRequests = () =>
    github.requested('PATCH', /releases\/\d+$/).filter((request) => request.body.draft === false)

  it('publishes the staged draft and verifies the tag GitHub creates for it', () => {
    main(['stage'])
    fs.writeFileSync(outputPath, '')

    main(['publish'])

    const release = onlyRelease()
    expect(release.draft).toBe(false)
    expect(github.tags.get(TAG)).toBe(HEAD)
    expect(publishRequests().map((request) => request.body)).toEqual([
      { draft: false, tag_name: TAG, target_commitish: HEAD }
    ])
    expect(fs.readFileSync(outputPath, 'utf8')).toBe(
      `url=https://github.com/${REPO}/releases/tag/${TAG}\n`
    )
  })

  it('publishes when the tag already exists on the built commit', () => {
    main(['stage'])
    github.tags.set(TAG, HEAD)

    main(['publish'])

    expect(onlyRelease().draft).toBe(false)
    expect(github.tags.get(TAG)).toBe(HEAD)
  })

  it('refuses to publish when the tag already points to another commit', () => {
    main(['stage'])
    github.tags.set(TAG, OTHER)

    expect(() => main(['publish'])).toThrow(
      `Existing tag ${TAG} does not point to checked out HEAD`
    )

    expect(onlyRelease().draft).toBe(true)
    expect(publishRequests()).toHaveLength(0)
  })

  it('refuses to publish a draft whose tag would be created on another commit', () => {
    main(['stage'])
    onlyRelease().target_commitish = OTHER

    expect(() => main(['publish'])).toThrow(
      `Draft release ${TAG} targets ${OTHER}, expected checked out HEAD ${HEAD}`
    )

    expect(onlyRelease().draft).toBe(true)
    expect(publishRequests()).toHaveLength(0)
    expect(github.tags.size).toBe(0)
  })

  it('returns the release to draft when its tag turns out to point to another commit', () => {
    main(['stage'])
    // Someone creates the tag elsewhere after the pre-publication check has passed.
    github.beforeTagCreation = () => github.tags.set(TAG, OTHER)

    expect(() => main(['publish'])).toThrow(
      `Tag ${TAG} peels to ${OTHER}, expected checked out HEAD ${HEAD}; release ${TAG} was returned to draft`
    )

    expect(onlyRelease().draft).toBe(true)
  })

  it('returns the release to draft when the tag never appears after publication', () => {
    main(['stage'])
    github.createsTagOnPublish = false

    expect(() => main(['publish'])).toThrow(
      `Tag ${TAG} does not exist; refusing to publish without tag verification; release ${TAG} was returned to draft`
    )

    expect(onlyRelease().draft).toBe(true)
    expect(github.requested('GET', /git\/ref\/tags\//).length).toBeGreaterThan(2)
  })

  it('says so when an unverified release could not be returned to draft', () => {
    main(['stage'])
    github.createsTagOnPublish = false
    github.refusesReturnToDraft = true

    expect(() => main(['publish'])).toThrow(
      /does not exist; refusing to publish without tag verification; release .* could NOT be returned to draft and is still published/
    )
  })

  it('refuses to publish a draft that was built from another commit', () => {
    main(['stage'])
    onlyRelease().body = bodyFor(markerOf({ sourceCommit: OTHER }))

    expect(() => main(['publish'])).toThrow(
      'Managed draft source does not match the checked out source commit/tree'
    )

    expect(onlyRelease().draft).toBe(true)
  })

  it('fails when there is no draft to publish', () => {
    expect(() => main(['publish'])).toThrow(`Draft release ${TAG} does not exist`)
  })

  it('leaves an already published release alone', () => {
    main(['stage'])
    main(['publish'])
    const requestsBefore = github.requests.length

    main(['stage'])
    main(['publish'])

    const later = github.requests.slice(requestsBefore)
    expect(later.every((request) => request.method === 'GET')).toBe(true)
    expect(onlyRelease().draft).toBe(false)
  })

  it.each(['stage', 'publish'])(
    'refuses to %s over a release published before the KohakuTerrarium package, writing nothing',
    (command) => {
      main(['stage'])
      main(['publish'])
      const release = onlyRelease()
      release.assets = release.assets.filter((asset) => !asset.name.endsWith('-kohakuterrarium.7z'))
      const requestsBefore = github.requests.length

      expect(() => main([command])).toThrow(
        `Refusing to modify published release ${TAG}: published-legacy`
      )

      const later = github.requests.slice(requestsBefore)
      expect(later.length).toBeGreaterThan(0)
      expect(later.every((request) => request.method === 'GET')).toBe(true)
      expect(onlyRelease().draft).toBe(false)
      expect(onlyRelease().assets).toHaveLength(2)
    }
  )
})

describe('release asset contract', () => {
  const assets = (slug, timestamp) =>
    assetNames(timestamp).map((name) => ({
      name,
      size: 10,
      state: 'uploaded',
      digest: `sha256:${sha256(name)}`,
      browser_download_url: `https://github.com/${REPO}/releases/download/${slug}/${name}`
    }))

  it('requires the tag in download URLs unless a draft is being inspected', () => {
    const draftAssets = assets('untagged-0123456789abcdef0123')

    expect(inspectAssetContract(draftAssets, VERSION, TAG).ok).toBe(false)
    expect(inspectAssetContract(draftAssets, VERSION, TAG, { requireDownloadUrl: false }).ok).toBe(
      true
    )
    expect(inspectAssetContract(assets(TAG), VERSION, TAG).ok).toBe(true)
  })

  it('still checks state and digest of draft assets', () => {
    const draftAssets = assets('untagged-0123456789abcdef0123')
    const options = { requireDownloadUrl: false }
    const withOne = (index, change) =>
      draftAssets.map((asset, at) => (at === index ? { ...asset, ...change } : asset))

    expect(inspectAssetContract(draftAssets, VERSION, TAG, options).ok).toBe(true)
    for (const index of [0, 1, 2]) {
      for (const change of [{ state: 'starter' }, { digest: null }, { size: 0 }]) {
        expect(inspectAssetContract(withOne(index, change), VERSION, TAG, options).ok).toBe(false)
      }
    }
  })

  it.each(assetNames())('refuses a release without %s', (name) => {
    const rest = assets(TAG).filter((asset) => asset.name !== name)

    expect(inspectAssetContract(rest, VERSION, TAG)).toEqual({
      ok: false,
      reason: 'expected exactly three assets'
    })
  })

  it('refuses a fourth asset, and three that are not one of each kind', () => {
    const [setup, archive, kt] = assets(TAG)
    const other = { ...kt, name: `magicpot-${VERSION}-${TIMESTAMP}-extra.7z` }

    expect(inspectAssetContract([setup, archive, kt, other], VERSION, TAG).ok).toBe(false)
    expect(inspectAssetContract([setup, archive, kt, kt], VERSION, TAG).ok).toBe(false)
    expect(inspectAssetContract([setup, archive, other], VERSION, TAG).ok).toBe(false)
    expect(inspectAssetContract([setup, archive, archive], VERSION, TAG).ok).toBe(false)
    expect(inspectAssetContract([setup, kt, kt], VERSION, TAG).ok).toBe(false)
  })

  it.each([0, 1, 2])('refuses a release whose asset %i has another timestamp', (index) => {
    const later = assets(TAG, '20261214T090731Z')
    const mixed = assets(TAG).map((asset, at) => (at === index ? later[index] : asset))

    expect(inspectAssetContract(mixed, VERSION, TAG).ok).toBe(false)
  })

  it('refuses a KohakuTerrarium package at the size limit of a release asset', () => {
    const [setup, archive, kt] = assets(TAG)
    const limit = 2 * 1024 * 1024 * 1024
    const sized = (size) => inspectAssetContract([setup, archive, { ...kt, size }], VERSION, TAG)

    expect(sized(limit).ok).toBe(false)
    expect(sized(limit - 1).ok).toBe(true)
  })
})
