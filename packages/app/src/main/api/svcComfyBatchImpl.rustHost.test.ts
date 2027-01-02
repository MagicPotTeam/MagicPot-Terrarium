// ComfyBatch with the quick apps on disk, read by the program. The old suite
// (`svcComfyBatchImpl.test.ts`) gives the service a stand-in class that answers from memory;
// under `rust` the service asks the program instead, and finds nothing, so 21 of its tests
// fail there for that reason alone. The only step the engine changes is that read: validation,
// the queue, the yields and the leave about model keys are the service's own. So each outcome
// the old suite asserts around the read is produced here under `ts` and under `rust`, with
// the quick apps on disk, and the two are compared; under `rust` the program must have
// answered `qapp.get`. A last case: the program dies while reading, and `start()` ends as
// under `ts`.
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BUILD_ENV, type BuildEnv } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { ComfyBatchStatus, StartComfyBatchReq } from '@shared/api/svcComfyBatch'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import type { Workflow } from '@shared/comfy/types'
import { grantKeySendOnce } from '../comfy/llmKeyConsent'
import { ComfyBatchRunner, type ComfyBatchRunnerOptions } from '../comfy/batchRunner'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { RUST_HOST_ENGINE_ENV } from '../rustHost/engine'
import { rustHostProgramCandidates } from '../rustHost/hostProcess'
import type { RustHostClient } from '../rustHost/types'

const state = vi.hoisted(() => ({
  /** The requests the program answered, by method. */
  asked: [] as string[],
  /** Set by a test: called in place of the program for the first `qapp.get`. */
  onGet: undefined as ((real: () => Promise<unknown>) => Promise<unknown>) | undefined
}))
vi.mock('../rustHost/rustHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rustHost/rustHost')>()
  return {
    ...actual,
    getRustHostClient: (): RustHostClient => {
      const client = actual.getRustHostClient()
      return {
        call: async (method, params, onPart) => {
          try {
            const real = (): Promise<unknown> => client.call(method, params, onPart)
            return method === 'qapp.get' && state.onGet ? await state.onGet(real) : await real()
          } finally {
            // An error frame is an answer too: the program said so.
            state.asked.push(method)
          }
        }
      } as RustHostClient
    }
  }
})
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn() }, net: {} }))
vi.mock(import('../config/config'), () => ({ getConfig: vi.fn(), saveConfig: vi.fn() }))
vi.mock(import('../config/buildEnv'), () => ({ getBuildEnv: vi.fn() }))
vi.mock(import('../comfy/batchRunner'), async (importOriginal) => ({
  ...(await importOriginal()),
  ComfyBatchRunner: vi.fn()
}))
const { keyCheck } = vi.hoisted(() => ({ keyCheck: vi.fn() }))
vi.mock('./svcModelKeyConsentImpl', () => ({
  ModelKeyConsentSvcImpl: vi.fn(function MockConsents() {
    return { check: keyCheck }
  })
}))
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.setConfig({ testTimeout: 120_000 })

import * as buildEnvModule from '../config/buildEnv'
import * as configModule from '../config/config'
import {
  closeRustHost,
  resetRustHostForTest,
  setRustHostOptionsForTest
} from '../rustHost/rustHost'
import { resolveWindowsCommandJobHelper } from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import { QAppSvcImpl } from './svcQAppImpl'
import { ComfyBatchSvcImpl } from './svcComfyBatchImpl'

const candidates = [
  process.env.MAGICPOT_RUST_HOST_PROGRAM,
  ...rustHostProgramCandidates(false)
].filter((candidate): candidate is string => Boolean(candidate))
const program = resolveWindowsCommandJobHelper(candidates)
const required = process.env.MAGICPOT_REQUIRE_RUST_HOST === '1'
if (required && !program) {
  describe('the real host program', () => {
    it('is built, as MAGICPOT_REQUIRE_RUST_HOST=1 demands', () => {
      expect(program, candidates.join(', ')).toBe(true)
    })
  })
}
if (!program) console.warn('[comfy batch rustHost] skipped the real program: none found')

/** A leave for whatever address the workflow names: these tests are about something else. */
const ANYWHERE = Object.assign([] as string[], { includes: () => true })

const request: StartComfyBatchReq = {
  sourceDir: '/tmp/source',
  qAppKey: 'qapp',
  workflow: {
    '1': { class_type: 'LoadImage', inputs: { image: '' } },
    '2': { class_type: 'SaveImage', inputs: {} }
  },
  imageInputSlot: '$.1.inputs.image',
  outputNodeIds: ['2']
}
const legacyWorkflow = {
  '1': { class_type: 'LoadImage', inputs: { image: 'template' } },
  '2': { class_type: 'SaveImage', inputs: {} }
}
/** The quick apps of the old suite, as the files of a real one. */
const QUICK_APPS: Record<string, { cfg: QAppCfg; workflow: Workflow }> = {
  qapp: {
    cfg: {
      icon: '',
      inputs: [{ label: '图片', component: 'InputComfyImage', slot: '$.1.inputs.image' }],
      outputNodeIds: ['2'],
      autoInputs: []
    } as unknown as QAppCfg,
    workflow: request.workflow as Workflow
  },
  legacy: {
    cfg: {
      icon: '',
      inputs: [{ label: '图片', component: 'InputComfyImage', slot: '$.1.inputs.image' }],
      outputNodeIds: ['2'],
      autoInputs: []
    } as unknown as QAppCfg,
    workflow: legacyWorkflow as Workflow
  },
  disabled: {
    cfg: {
      icon: '',
      inputs: [{ label: '图片', component: 'InputComfyImage', slot: '$.1.inputs.image' }],
      outputNodeIds: ['2'],
      batchProcess: { enabled: false, imageInputSlot: '$.1.inputs.image' },
      autoInputs: []
    } as unknown as QAppCfg,
    workflow: request.workflow as Workflow
  }
}

function status(jobId: string, state: ComfyBatchStatus['state']): ComfyBatchStatus {
  return {
    jobId,
    state,
    total: 1,
    success: 0,
    failed: 0,
    skipped: 0,
    running: state === 'running' ? 1 : 0,
    pending: 0,
    failedFiles: []
  }
}

/** What the service handed the runner, with what differs from run to run taken out. */
type Handed = {
  request: unknown
  profiles: unknown
  options: Record<string, unknown>
}
const plain = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_key, inner) => (typeof inner === 'function' ? '[fn]' : inner)))
const normalize = (handed: Handed[], dataDir: string): unknown =>
  (plain(handed) as Array<{ options: Record<string, unknown> }>).map((one) => {
    // The job id and the run key differ from run to run by design; the status callback is a
    // function.
    const { jobId: _jobId, onStatus: _onStatus, runKey: _runKey, ...options } = one.options
    return JSON.parse(
      JSON.stringify({ ...one, options })
        .split(dataDir)
        .join('<data>')
    )
  })

let tempRoot = ''
let handed: Handed[]
/** The programs the host started, so a test can kill the one at work. */
let children: ChildProcess[]

/** A data directory with the three quick apps on disk, written through the program. */
async function world(engine: 'ts' | 'rust'): Promise<string> {
  const dataDir = await fs.mkdtemp(path.join(tempRoot, `${engine}-`))
  vi.mocked(configModule.getConfig).mockReturnValue({
    ...structuredClone(DEFAULT_CONFIG),
    comfy_batch_profiles: [
      { id: 'one', baseUrl: 'http://127.0.0.1:8188', enabled: true, maxConcurrency: 1 }
    ]
  } as Config)
  vi.mocked(configModule.saveConfig).mockResolvedValue(undefined)
  // Every directory absolute, as the program requires of the storage it is given.
  const env: BuildEnv = {
    ...DEFAULT_BUILD_ENV,
    pathMap: {
      ...DEFAULT_BUILD_ENV.pathMap,
      resources: tempRoot,
      file: path.join(tempRoot, 'file'),
      data: dataDir
    }
  }
  vi.mocked(buildEnvModule.getBuildEnv).mockReturnValue(env)
  expect(
    (await fs.readdir(dataDir)).filter((name) => name.startsWith('comfy-batch-jobs')),
    `the new data directory already has a batch store`
  ).toEqual([])
  // The files come from the program, so both engines read what it writes.
  vi.stubEnv(RUST_HOST_ENGINE_ENV, 'rust')
  state.asked = []
  for (const [key, app] of Object.entries(QUICK_APPS))
    await new QAppSvcImpl().saveQAppCfg({ key, cfg: app.cfg, workflow: app.workflow })
  expect(state.asked).toContain('qapp.write')
  vi.stubEnv(RUST_HOST_ENGINE_ENV, engine)
  state.asked = []
  // What this world's service hands its runners; a service of an earlier world keeps its own.
  const mine: Handed[] = []
  handed = mine
  // Each batch ends at once, with one picture that failed and can be retried.
  vi.mocked(ComfyBatchRunner).mockImplementation(function MockRunner(req, profiles, options) {
    mine.push({ request: req, profiles, options: options! })
    const jobId = options?.jobId || `batch-${handed.length}`
    const done = {
      ...status(jobId, 'completed'),
      failed: 1,
      failedFiles: ['one.jpg'],
      finishedAt: Date.now()
    }
    return {
      jobId,
      status: done,
      startingStatus: vi.fn(() => status(jobId, 'running')),
      run: vi.fn(async () => done),
      cancel: vi.fn()
    } as never
  })
  return dataDir
}

const finished = async (svc: ComfyBatchSvcImpl, jobId: string) =>
  vi.waitFor(async () => expect((await svc.status({ jobId })).status.state).toBe('error'))

async function readPersistedStore(dataDir: string): Promise<string> {
  const bytes = await fs.readFile(path.join(dataDir, 'comfy-batch-jobs.bin'))
  return (await import('node:zlib')).gunzipSync(bytes).toString('utf8')
}

/**
 * Stops the services and waits until none of them writes any more: a status that arrives after
 * `stop()` is still persisted, into whatever data directory is current by then.
 */
async function quiet(services: ComfyBatchSvcImpl[]): Promise<void> {
  for (const svc of services.splice(0)) svc.stop()
  await new Promise((resolve) => setTimeout(resolve, 400))
}

/** Every outcome, as a value two engines can be compared by. */
async function outcomes(engine: 'ts' | 'rust'): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  let dataDir = ''
  // Each outcome in its own data directory: a new service resumes the stored batches, and
  // those of another outcome are not this one's.
  const services: ComfyBatchSvcImpl[] = []
  const make = (): ComfyBatchSvcImpl => {
    const svc = new ComfyBatchSvcImpl()
    services.push(svc)
    return svc
  }
  const settle = async (name: string, run: (make: () => ComfyBatchSvcImpl) => Promise<unknown>) => {
    dataDir = await world(engine)
    const readsBefore = state.asked.length
    try {
      out[name] = { value: await run(make) }
    } catch (error) {
      out[name] = { threw: String((error as Error).message ?? error) }
    }
    await quiet(services)
    out[`${name}:handed`] = normalize(handed, dataDir)
    out[`${name}:reads`] = state.asked.slice(readsBefore).filter((m) => m === 'qapp.get').length
  }

  await settle('legacy', async (make) => {
    const result = await make().start({
      ...request,
      qAppKey: 'legacy',
      workflow: legacyWorkflow as Workflow
    })
    return { state: result.status.state, jobId: typeof result.status.jobId }
  })
  await settle('disabled', (make) => make().start({ ...request, qAppKey: 'disabled' }))
  await settle('no-image-input', async (make) =>
    make().start({ ...request, workflow: { '2': request.workflow['2'] } })
  )
  await settle('lora', async (make) => {
    const result = await make().start({
      ...request,
      workflow: {
        ...request.workflow,
        '3': {
          class_type: 'LoraLoader',
          inputs: {
            lora_name: 'mmsh_building_krea2_lora_qinglong.safetensors',
            strength_model: 1,
            strength_clip: 1,
            model: ['1', 0],
            clip: ['1', 1]
          }
        }
      }
    })
    return { state: result.status.state }
  })
  return out
}

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'comfy-batch-rusthost-'))
  vi.clearAllMocks()
  children = []
  setRustHostOptionsForTest({
    candidates: () => candidates,
    waitForStart: true,
    spawn: (file: string, args: readonly string[], options: object) => {
      const child = spawn(file, args, options)
      children.push(child)
      return child
    }
  } as never)
  state.onGet = undefined
})
afterEach(async () => {
  clearMagicAgentTrustedRouteBindingsForTest()
  vi.unstubAllEnvs()
  state.onGet = undefined
  await resetRustHostForTest()
  await fs.rm(tempRoot, { recursive: true, force: true })
})
afterAll(closeRustHost)

describe.skipIf(!program)('ComfyBatch with the quick apps on disk', () => {
  it('the four outcomes around the read are the same under ts and rust, and the program did the reading', async () => {
    const ts = await outcomes('ts')
    const rust = await outcomes('rust')
    // Under rust every start read the quick app through the program; under ts none did.
    for (const name of ['legacy', 'disabled', 'no-image-input', 'lora'])
      expect(rust[`${name}:reads`], name).toBe(1)
    const withoutReads = (of: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(of).filter(([key]) => !key.endsWith(':reads')))
    for (const name of ['legacy', 'disabled', 'no-image-input', 'lora']) {
      expect(ts[`${name}:reads`], name).toBe(0)
      expect(rust[`${name}:reads`], name).toBe(1)
    }
    expect(withoutReads(rust)).toEqual(withoutReads(ts))
    // And the outcomes are the old suite's, not merely equal to each other.
    expect((ts.legacy as { value: { state: string } }).value.state).toBe('queued')
    expect((ts.disabled as { threw: string }).threw).toMatch(/bindings changed/i)
    expect((ts['no-image-input'] as { threw: string }).threw).toMatch(
      /imageInputSlot node does not exist/i
    )
    expect((ts.lora as { value: { state: string } }).value.state).toBe('queued')
  })

  describe('the leave about model keys', () => {
    const url = 'file:///app/index.html'
    const WINDOW = {
      methodName: 'svcComfyBatch.start',
      senderId: 7,
      senderUrl: url,
      frameUrl: url,
      isMainFrame: true
    }
    const once = [
      {
        comfyBaseUrl: 'http://127.0.0.1:8188',
        reasons: ['remote' as const],
        modelConfigIds: ['small'],
        destinations: ['https://api.example.test:443']
      }
    ]
    beforeEach(() => {
      registerMagicAgentTrustedRouteBinding(7, undefined, {
        trustedUrl: url,
        trustedWebContents: { id: 7, isDestroyed: () => false } as never
      })
    })

    const services: ComfyBatchSvcImpl[] = []
    afterEach(() => quiet(services))

    async function leaveOutcomes(engine: 'ts' | 'rust'): Promise<Record<string, unknown>> {
      const dataDir = await world(engine)
      const out: Record<string, unknown> = {}
      // The runner hands back a failed picture each time, so the retry has something to do.
      const svc = new ComfyBatchSvcImpl()
      services.push(svc)
      const keyConsentId = grantKeySendOnce('qapp', once)
      const first = await svc.start({ ...request, keyConsentId }, WINDOW as never)
      await finished(svc, first.status.jobId!)
      await vi.waitFor(() => svc.retryFailed({ jobId: first.status.jobId! }))
      await vi.waitFor(() => expect(handed).toHaveLength(2))
      await vi.waitFor(async () =>
        expect((await svc.listJobs({})).jobs.every((job) => job.state === 'error')).toBe(true)
      )
      await svc.start({ ...request, sourceDir: '/tmp/other', keyConsentId }, WINDOW as never)
      await vi.waitFor(() => expect(handed).toHaveLength(3))
      out.keySend = handed.map((one) => one.options.keySend)
      out.afterRestart = handed.map((one) => one.options.afterRestart)
      const stored = await readPersistedStore(dataDir)
      out['stored names the consent'] = stored.includes(keyConsentId)
      out['stored names once'] = stored.includes('"once"')
      out['stored names standing'] = stored.includes('"standing":true')
      await quiet(services)
      out['qapp.get answered'] = state.asked.filter((method) => method === 'qapp.get').length
      return out
    }

    it('hands the runner what the user allowed, again on a retry, and standing later: same under ts and rust', async () => {
      const ts = await leaveOutcomes('ts')
      const rust = await leaveOutcomes('rust')
      expect(rust['qapp.get answered']).toBe(3)
      delete ts['qapp.get answered']
      delete rust['qapp.get answered']
      expect(rust).toEqual(ts)
      expect(ts.keySend).toEqual([
        { qAppKey: 'qapp', standing: true, once },
        { qAppKey: 'qapp', standing: true, once },
        { qAppKey: 'qapp', standing: true }
      ])
      expect(ts.afterRestart).toEqual([undefined, undefined, undefined])
      expect(ts['stored names the consent']).toBe(false)
      expect(ts['stored names once']).toBe(false)
      expect(ts['stored names standing']).toBe(true)
    })

    async function restartOutcomes(engine: 'ts' | 'rust'): Promise<Record<string, unknown>> {
      const dataDir = await world(engine)
      await fs.writeFile(
        path.join(dataDir, 'comfy-batch-jobs.json'),
        JSON.stringify({
          version: 2,
          latestJobId: 'stored',
          nextSequence: 2,
          jobs: [
            {
              request,
              keySend: { qAppKey: 'qapp', standing: true },
              status: status('stored', 'queued'),
              submittedAt: 10,
              sequence: 1
            }
          ]
        }),
        'utf8'
      )
      services.push(new ComfyBatchSvcImpl())
      await services[services.length - 1]!.resumeRecoveredJobs()
      await vi.waitFor(() => expect(handed).toHaveLength(1))
      return {
        keySend: handed[0]!.options.keySend,
        afterRestart: handed[0]!.options.afterRestart,
        request: plain(handed[0]!.request)
      }
    }

    it('reads back a stored standing answer with a stored batch: same under ts and rust', async () => {
      const ts = await restartOutcomes('ts')
      const rust = await restartOutcomes('rust')
      expect(rust).toEqual(ts)
      expect(ts.keySend).toEqual({ qAppKey: 'qapp', standing: true })
      expect(ts.afterRestart).toBe(true)
    })
  })

  it('the program dies while reading the quick app: start() ends as under ts', async () => {
    const tsDataDir = await world('ts')
    const svc = new ComfyBatchSvcImpl()
    const tsResult = await svc.start(request)
    await vi.waitFor(() => expect(handed).toHaveLength(1))
    const tsHanded = normalize(handed, tsDataDir)
    expect(tsResult.status.state).toBe('queued')
    await quiet([svc])

    const rustDataDir = await world('rust')
    let killed = false
    state.onGet = async (real) => {
      // The read goes out, and the program dies before it answers: the answer is lost.
      const pending = real()
      children.at(-1)!.kill()
      try {
        return await pending
      } catch (error) {
        // The loss itself goes on to the service, which falls back as it would in the application.
        killed = true
        throw error
      }
    }
    const svcRust = new ComfyBatchSvcImpl()
    const result = await svcRust.start(request)
    await vi.waitFor(() => expect(handed).toHaveLength(1))
    await quiet([svcRust])
    expect(killed).toBe(true)
    expect(state.asked).toContain('qapp.get')
    expect(result.status.state).toBe('queued')
    expect(normalize(handed, rustDataDir)).toEqual(tsHanded)
    await svc.stop()
  })
})
