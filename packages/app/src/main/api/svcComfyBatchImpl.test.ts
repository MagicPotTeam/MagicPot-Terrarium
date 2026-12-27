import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { grantKeySendOnce } from '../comfy/llmKeyConsent'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { ComfyBatchStatus, StartComfyBatchReq } from '@shared/api/svcComfyBatch'
import fs from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as configModule from '../config/config'
import * as buildEnvModule from '../config/buildEnv'
import type { ComfyBatchRunnerOptions } from '../comfy/batchRunner'
import { ComfyBatchRunner } from '../comfy/batchRunner'
import { QAppFSCli } from '../qApp/fs'
import { ComfyBatchSvcImpl } from './svcComfyBatchImpl'

/** A leave for whatever address the workflow names: these tests are about something else. */
const ANYWHERE = Object.assign([] as string[], { includes: () => true })

vi.mock(import('../config/config'), () => ({
  getConfig: vi.fn(),
  saveConfig: vi.fn()
}))

vi.mock(import('../config/buildEnv'), () => ({
  getBuildEnv: vi.fn()
}))

vi.mock(import('../comfy/batchRunner'), async (importOriginal) => ({
  ...(await importOriginal()),
  ComfyBatchRunner: vi.fn()
}))

vi.mock(import('../qApp/fs'), () => ({
  QAppFSCli: vi.fn()
}))

const { keyCheck } = vi.hoisted(() => ({ keyCheck: vi.fn() }))
vi.mock('./svcModelKeyConsentImpl', () => ({
  ModelKeyConsentSvcImpl: vi.fn(function MockConsents() {
    return { check: keyCheck }
  })
}))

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

async function readPersistedStore(dataDir: string): Promise<{
  jobs: Array<{ status: ComfyBatchStatus }>
  queue?: string[]
}> {
  const bytes = await fs.readFile(path.join(dataDir, 'comfy-batch-jobs.bin'))
  return JSON.parse(gunzipSync(bytes).toString('utf8')) as {
    jobs: Array<{ status: ComfyBatchStatus }>
  }
}

let releaseQAppLookup: (() => void) | undefined
let delayQAppLookup = false

describe('ComfyBatchSvcImpl live status', () => {
  let dataDir: string

  beforeEach(async () => {
    const testRoot = path.join(process.cwd(), '.tmp-comfy-batch-tests')
    await fs.mkdir(testRoot, { recursive: true })
    dataDir = await fs.mkdtemp(path.join(testRoot, 'job-'))
    vi.clearAllMocks()
    vi.mocked(configModule.getConfig).mockReturnValue({
      ...DEFAULT_CONFIG,
      comfy_batch_profiles: [
        {
          id: 'one',
          baseUrl: 'http://127.0.0.1:8188',
          enabled: true,
          maxConcurrency: 1
        }
      ]
    } as Config)
    vi.mocked(configModule.saveConfig).mockResolvedValue(undefined)
    vi.mocked(buildEnvModule.getBuildEnv).mockReturnValue({
      ...DEFAULT_BUILD_ENV,
      pathMap: { ...DEFAULT_BUILD_ENV.pathMap, data: dataDir }
    })
    delayQAppLookup = false
    releaseQAppLookup = undefined
    vi.mocked(QAppFSCli).mockImplementation(function MockQAppFs() {
      return {
        getQApp: async () => {
          if (delayQAppLookup) {
            await new Promise<void>((resolve) => {
              releaseQAppLookup = resolve
            })
          }
          return {
            cfg: {
              icon: '',
              inputs: [
                { label: '图片', component: 'InputComfyImage', slot: request.imageInputSlot }
              ],
              outputNodeIds: request.outputNodeIds,
              batchProcess: { enabled: true, imageInputSlot: request.imageInputSlot }
            },
            workflow: {
              ...request.workflow,
              '1': { ...request.workflow['1'], inputs: { image: 'template' } }
            },
            manifest: { name: 'qapp', version: '1.0.0' }
          }
        }
      } as never
    })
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
    let handed: ComfyBatchRunnerOptions[]

    beforeEach(() => {
      registerMagicAgentTrustedRouteBinding(7, undefined, {
        trustedUrl: url,
        trustedWebContents: { id: 7, isDestroyed: () => false } as never
      })
      handed = []
      // Each batch ends at once, with one picture that failed and can be retried.
      vi.mocked(ComfyBatchRunner).mockImplementation(
        function MockRunner(_request, _profiles, options) {
          handed.push(options!)
          const jobId = options?.jobId || `leave-${handed.length}`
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
        }
      )
    })

    afterEach(() => clearMagicAgentTrustedRouteBindingsForTest())

    const finished = async (svc: ComfyBatchSvcImpl, jobId: string) =>
      vi.waitFor(async () => expect((await svc.status({ jobId })).status.state).toBe('error'))

    it('hands the runner what the user just allowed, again on a retry, and no other batch', async () => {
      const svc = new ComfyBatchSvcImpl()
      const keyConsentId = grantKeySendOnce('qapp', once)
      const first = await svc.start({ ...request, keyConsentId }, WINDOW)
      await finished(svc, first.status.jobId!)
      expect(handed[0]!.keySend).toEqual({ qAppKey: 'qapp', standing: true, once })

      // Until the run has wound up, a retry goes to the runner itself.
      await vi.waitFor(() => svc.retryFailed({ jobId: first.status.jobId! }))
      await vi.waitFor(() => expect(handed).toHaveLength(2))
      expect(handed[1]!.keySend).toEqual({ qAppKey: 'qapp', standing: true, once })

      await vi.waitFor(async () =>
        expect((await svc.listJobs({})).jobs.every((job) => job.state === 'error')).toBe(true)
      )
      await svc.start({ ...request, sourceDir: '/tmp/other', keyConsentId }, WINDOW)
      await vi.waitFor(() => expect(handed).toHaveLength(3))
      expect(handed[2]!.keySend).toEqual({ qAppKey: 'qapp', standing: true })
      // The stored file names no number that a submission could be given.
      const stored = JSON.stringify(await readPersistedStore(dataDir))
      expect(stored).not.toContain(keyConsentId)
      expect(stored).not.toContain('"once"')
      expect(stored).toContain('"standing":true')
      expect(handed.map((one) => one.afterRestart)).toEqual([undefined, undefined, undefined])
    })

    it('takes what the user has just answered before a retry', async () => {
      const svc = new ComfyBatchSvcImpl()
      const started = await svc.start(request, WINDOW)
      await finished(svc, started.status.jobId!)
      // A number counts once: every try brings its own, as every click of the user does.
      await vi.waitFor(() =>
        svc.retryFailed(
          { jobId: started.status.jobId!, keyConsentId: grantKeySendOnce('qapp', once) },
          WINDOW
        )
      )
      await vi.waitFor(() => expect(handed).toHaveLength(2))
      expect(handed[1]!.keySend).toEqual({ qAppKey: 'qapp', standing: true, once })
    })

    it('hands what the user has just answered to a batch that is still running', async () => {
      const retryFailedItems = vi.fn()
      let finish = (): void => undefined
      vi.mocked(ComfyBatchRunner).mockImplementationOnce(
        function MockRunner(_request, _profiles, options) {
          handed.push(options!)
          const jobId = options?.jobId || 'live'
          const now = { ...status(jobId, 'running'), failed: 1, failedFiles: ['one.jpg'] }
          const done = { ...now, state: 'completed' as const, finishedAt: Date.now() }
          retryFailedItems.mockReturnValue(now)
          return {
            jobId,
            status: now,
            startingStatus: vi.fn(() => now),
            run: vi.fn(
              () =>
                new Promise<typeof done>((resolve) => {
                  finish = () => {
                    Object.assign(now, done)
                    resolve(done)
                  }
                })
            ),
            cancel: vi.fn(),
            retryFailedItems
          } as never
        }
      )
      const svc = new ComfyBatchSvcImpl()
      const started = await svc.start(request, WINDOW)
      const jobId = started.status.jobId!
      await vi.waitFor(() => expect(handed).toHaveLength(1))
      const keyConsentId = grantKeySendOnce('qapp', once)
      await svc.retryFailed({ jobId, keyConsentId }, WINDOW)
      expect(retryFailedItems).toHaveBeenCalledExactlyOnceWith({
        qAppKey: 'qapp',
        standing: true,
        once
      })

      // Kept with the job too, for a later retry that brings no answer of its own.
      finish()
      await vi.waitFor(() => svc.retryFailed({ jobId }, WINDOW))
      await vi.waitFor(() => expect(handed).toHaveLength(2))
      expect(handed[1]!.keySend).toEqual({ qAppKey: 'qapp', standing: true, once })
    })

    it('asks before a retry with the workflow that it holds for the job', async () => {
      const svc = new ComfyBatchSvcImpl()
      const started = await svc.start(request, WINDOW)
      await finished(svc, started.status.jobId!)
      keyCheck.mockResolvedValue({ ask: { askId: 'q' } })
      expect(await svc.checkRetryKeys({ jobId: started.status.jobId! }, WINDOW)).toEqual({
        ask: { askId: 'q' }
      })
      expect(keyCheck).toHaveBeenCalledExactlyOnceWith(
        { kind: 'batch', workflow: request.workflow, qAppKey: 'qapp' },
        WINDOW
      )
      expect(await svc.checkRetryKeys({ jobId: 'none' }, WINDOW)).toEqual({})
    })

    it('counts an "always" for a retry by the user of a batch that code of main started', async () => {
      const svc = new ComfyBatchSvcImpl()
      const started = await svc.start(request)
      await finished(svc, started.status.jobId!)
      expect(handed[0]!.keySend).toEqual({ qAppKey: 'qapp', standing: false })
      await vi.waitFor(() => svc.retryFailed({ jobId: started.status.jobId! }, WINDOW))
      await vi.waitFor(() => expect(handed).toHaveLength(2))
      expect(handed[1]!.keySend).toEqual({ qAppKey: 'qapp', standing: true })
    })

    it.each([
      [
        { qAppKey: 'qapp', standing: true },
        { qAppKey: 'qapp', standing: true }
      ],
      [
        {
          qAppKey: 'qapp',
          standing: false,
          once: [
            {
              comfyBaseUrl: 'http://127.0.0.1:8188',
              reasons: ['remote'],
              modelConfigIds: [],
              destinations: ANYWHERE
            }
          ]
        },
        { qAppKey: 'qapp', standing: false }
      ],
      ['yes, all of it', undefined]
    ])('reads back %j with a stored batch', async (stored, expected) => {
      await fs.writeFile(
        path.join(dataDir, 'comfy-batch-jobs.json'),
        JSON.stringify({
          version: 2,
          latestJobId: 'stored',
          nextSequence: 2,
          jobs: [
            {
              request,
              keySend: stored,
              status: status('stored', 'queued'),
              submittedAt: 10,
              sequence: 1
            }
          ]
        }),
        'utf8'
      )
      await new ComfyBatchSvcImpl().resumeRecoveredJobs()
      await vi.waitFor(() => expect(handed).toHaveLength(1))
      expect(handed[0]!.keySend).toEqual(expected)
      expect(handed[0]!.afterRestart).toBe(true)
    })
  })

  it('uses the unified ComfyUI endpoint when no batch profile is configured', async () => {
    vi.mocked(configModule.getConfig).mockReturnValue({
      ...DEFAULT_CONFIG,
      use_remote_comfyui: true,
      remote_comfyui_config: {
        ...DEFAULT_CONFIG.remote_comfyui_config,
        comfyui_origin: 'https://remote.example.com:9443'
      },
      comfy_batch_profiles: []
    } as Config)
    const svc = new ComfyBatchSvcImpl()

    await expect(svc.listProfiles({})).resolves.toEqual({
      profiles: [
        expect.objectContaining({
          id: 'default',
          baseUrl: 'https://remote.example.com:9443/'
        })
      ]
    })
    await expect(svc.replaceProfiles({ profiles: [] })).resolves.toEqual({ profiles: [] })
    expect(configModule.saveConfig).toHaveBeenCalledWith({ comfy_batch_profiles: [] })
  })

  it('passes a local ComfyUI input cleaner to the batch runner', async () => {
    const comfyDir = path.join(dataDir, 'ComfyUI')
    const inputDir = path.join(comfyDir, 'input')
    await fs.mkdir(inputDir, { recursive: true })
    const uploadedPath = path.join(inputDir, 'magicpot-batch-job-uuid.png')
    await fs.writeFile(uploadedPath, 'uploaded')
    vi.mocked(configModule.getConfig).mockReturnValue({
      ...DEFAULT_CONFIG,
      local_comfyui_config: {
        ...DEFAULT_CONFIG.local_comfyui_config,
        comfyui_dir: comfyDir,
        comfyui_port: '8188'
      },
      comfy_batch_profiles: [
        {
          id: 'one',
          baseUrl: 'http://127.0.0.1:8188',
          enabled: true,
          maxConcurrency: 1
        }
      ]
    } as Config)

    let capturedOptions: ComfyBatchRunnerOptions | undefined
    const runnerStatus = status('runner-job', 'running')
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        capturedOptions = options
        return {
          jobId: 'runner-job',
          status: runnerStatus,
          startingStatus: vi.fn(() => runnerStatus),
          run: vi.fn(async () => ({ ...runnerStatus, state: 'completed', finishedAt: Date.now() })),
          cancel: vi.fn()
        } as never
      }
    )

    const svc = new ComfyBatchSvcImpl()
    await svc.start(request)
    await vi.waitFor(() => expect(capturedOptions?.deleteUploadedInput).toBeTypeOf('function'))

    await capturedOptions!.deleteUploadedInput!({
      profile: {
        id: 'one',
        baseUrl: 'http://127.0.0.1:8188/',
        enabled: true,
        maxConcurrency: 1
      },
      file: { filename: 'magicpot-batch-job-uuid.png', subfolder: '', type: 'input' }
    })

    await expect(fs.stat(uploadedPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('accepts a legacy QApp with explicit image input and output bindings', async () => {
    const legacyWorkflow = {
      '1': { class_type: 'LoadImage', inputs: { image: 'template' } },
      '2': { class_type: 'SaveImage', inputs: {} }
    }
    vi.mocked(QAppFSCli).mockImplementation(function MockLegacyQAppFs() {
      return {
        getQApp: async () => ({
          cfg: {
            icon: '',
            inputs: [{ label: '图片', component: 'InputComfyImage', slot: '$.1.inputs.image' }],
            outputNodeIds: ['2'],
            autoInputs: []
          },
          workflow: legacyWorkflow,
          manifest: { name: 'legacy', version: '1.0.0' }
        })
      } as never
    })
    const runner = {
      jobId: 'generated-legacy-job',
      status: status('generated-legacy-job', 'running'),
      startingStatus: vi.fn(() => status('generated-legacy-job', 'running')),
      run: vi.fn(async () => status('generated-legacy-job', 'completed')),
      cancel: vi.fn()
    }
    vi.mocked(ComfyBatchRunner).mockImplementation(function MockRunner() {
      return runner as never
    })

    const result = await new ComfyBatchSvcImpl().start({
      ...request,
      qAppKey: 'legacy',
      workflow: legacyWorkflow
    })
    expect(result.status).toMatchObject({ state: 'queued' })
    expect(result.status.jobId).toEqual(expect.any(String))
    expect(ComfyBatchRunner).toHaveBeenCalled()
  })

  it('accepts a runtime LoRA workflow change while preserving batch bindings', async () => {
    const runtimeWorkflow = {
      ...request.workflow,
      '3': {
        class_type: 'LoraLoader',
        inputs: {
          lora_name: 'mmsh_building_krea2_lora_qinglong.safetensors',
          strength_model: 1,
          strength_clip: 1,
          model: ['1', 0] as ['1', 0],
          clip: ['1', 1] as ['1', 1]
        }
      }
    }

    const result = await new ComfyBatchSvcImpl().start({
      ...request,
      workflow: runtimeWorkflow
    })

    expect(result.status.state).toBe('queued')
  })

  it('rejects a runtime workflow that no longer contains the configured image input', async () => {
    const runtimeWorkflow = {
      '2': request.workflow['2']
    }

    await expect(
      new ComfyBatchSvcImpl().start({
        ...request,
        workflow: runtimeWorkflow
      })
    ).rejects.toThrow(/imageInputSlot node does not exist/i)
  })

  it('queues a second start in FIFO order and exposes live runner progress', async () => {
    const runners: Array<{
      jobId: string
      status: ComfyBatchStatus
      startingStatus: ReturnType<typeof vi.fn>
      run: ReturnType<typeof vi.fn>
      cancel: ReturnType<typeof vi.fn>
    }> = []
    const resolveRuns: Array<(value: ComfyBatchStatus) => void> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || `runner-${runners.length + 1}`
        let current = status(jobId, 'idle')
        let resolveRun!: (value: ComfyBatchStatus) => void
        const runPromise = new Promise<ComfyBatchStatus>((resolve) => {
          resolveRun = resolve
        })
        const runner = {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => {
            current = status(jobId, 'running')
            return current
          }),
          run: vi.fn(() => runPromise),
          cancel: vi.fn()
        }
        runners.push(runner)
        resolveRuns.push((value) => {
          current = value
          resolveRun(value)
        })
        return runner as never
      }
    )

    const svc = new ComfyBatchSvcImpl()
    const first = await svc.start(request)
    const second = await svc.start(request)
    expect(first.status.state).toBe('queued')
    expect(second.status.state).toBe('queued')
    expect(second.status.queuePosition).toBeGreaterThan(first.status.queuePosition || 0)
    expect(first.status.jobId).not.toBe(second.status.jobId)

    await vi.waitFor(() => expect(runners).toHaveLength(1))
    await vi.waitFor(() => expect(runners[0].startingStatus).toHaveBeenCalled())
    expect((await svc.status({ jobId: second.status.jobId })).status.state).toBe('queued')

    resolveRuns[0]({ ...status(first.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners).toHaveLength(2))
    expect(runners[1].startingStatus).toHaveBeenCalled()
    resolveRuns[1]({ ...status(second.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners[1].run).toHaveBeenCalled())
  })

  it('gives repeated starts for one source distinct timestamped artifact paths', async () => {
    const runnerOptions: Array<{ jobId?: string; runKey?: string }> = []
    const resolveRuns: Array<(value: ComfyBatchStatus) => void> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        runnerOptions.push(options || {})
        const jobId = options?.jobId || `runner-${runnerOptions.length}`
        let current = status(jobId, 'idle')
        let resolveRun!: (value: ComfyBatchStatus) => void
        const runPromise = new Promise<ComfyBatchStatus>((resolve) => {
          resolveRun = resolve
        })
        const runner = {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => {
            current = status(jobId, 'running')
            return current
          }),
          run: vi.fn(() => runPromise),
          cancel: vi.fn()
        }
        resolveRuns.push((value) => {
          current = value
          resolveRun(value)
        })
        return runner as never
      }
    )
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1787924205000)

    try {
      const svc = new ComfyBatchSvcImpl()
      const first = await svc.start(request)
      const second = await svc.start(request)

      const expectedDate = new Date(1787924205000)
      const pad = (value: number): string => String(value).padStart(2, '0')
      const expectedRunKey = `${expectedDate.getFullYear()}${pad(
        expectedDate.getMonth() + 1
      )}${pad(expectedDate.getDate())}${pad(expectedDate.getHours())}${pad(
        expectedDate.getMinutes()
      )}${pad(expectedDate.getSeconds())}`
      expect(first.status.outputDir).toBe(
        `${path.resolve(request.sourceDir)}.output.${expectedRunKey}`
      )
      expect(second.status.outputDir).toBe(
        `${path.resolve(request.sourceDir)}.output.${expectedRunKey}-2`
      )

      await vi.waitFor(() => expect(runnerOptions).toHaveLength(1))
      expect(runnerOptions[0].runKey).toBe(expectedRunKey)
      resolveRuns[0]({ ...status(first.status.jobId!, 'completed'), success: 1 })
      await vi.waitFor(() => expect(runnerOptions).toHaveLength(2))
      expect(runnerOptions[1].runKey).toBe(`${expectedRunKey}-2`)
      resolveRuns[1]({ ...status(second.status.jobId!, 'completed'), success: 1 })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('rejects an explicitly disabled legacy-capable QApp', async () => {
    vi.mocked(QAppFSCli).mockImplementation(function MockDisabledQAppFs() {
      return {
        getQApp: async () => ({
          cfg: {
            icon: '',
            inputs: [{ label: '图片', component: 'InputComfyImage', slot: '$.1.inputs.image' }],
            outputNodeIds: ['2'],
            batchProcess: { enabled: false, imageInputSlot: '$.1.inputs.image' },
            autoInputs: []
          },
          workflow: request.workflow,
          manifest: { name: 'disabled', version: '1.0.0' }
        })
      } as never
    })

    await expect(new ComfyBatchSvcImpl().start(request)).rejects.toThrow(/bindings changed/i)
  })

  it('serializes concurrent starts around asynchronous Quick App validation', async () => {
    const runners: Array<{ jobId: string; resolve: (status: ComfyBatchStatus) => void }> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || `runner-${runners.length + 1}`
        let resolve!: (status: ComfyBatchStatus) => void
        const promise = new Promise<ComfyBatchStatus>((nextResolve) => {
          resolve = nextResolve
        })
        let current = status(jobId, 'idle')
        const runner = {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => {
            current = status(jobId, 'running')
            return current
          }),
          run: vi.fn(() => promise),
          cancel: vi.fn()
        }
        runners.push({
          jobId,
          resolve: (next) => {
            current = next
            resolve(next)
          }
        })
        return runner as never
      }
    )
    delayQAppLookup = true
    const svc = new ComfyBatchSvcImpl()
    const first = svc.start(request)
    const second = svc.start(request)
    await vi.waitFor(() => expect(releaseQAppLookup).toBeTypeOf('function'))
    releaseQAppLookup?.()
    delayQAppLookup = false
    const firstResult = await first
    const secondResult = await second
    expect(firstResult.status.state).toBe('queued')
    expect(secondResult.status.state).toBe('queued')
    expect(secondResult.status.queuePosition).toBeGreaterThan(firstResult.status.queuePosition || 0)
    await vi.waitFor(() => expect(runners).toHaveLength(1))
    runners[0].resolve({ ...status(firstResult.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners).toHaveLength(2))
    runners[1].resolve({ ...status(secondResult.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners[1].resolve).toBeDefined())
  })

  it('reorders queued jobs, updates positions, and persists the order', async () => {
    const runners: Array<{ jobId: string; run: ReturnType<typeof vi.fn> }> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || `runner-${runners.length + 1}`
        const runner = {
          jobId,
          status: status(jobId, 'running'),
          startingStatus: vi.fn(() => status(jobId, 'running')),
          run: vi.fn(() => new Promise<ComfyBatchStatus>(() => undefined)),
          requestYield: vi.fn(),
          clearYield: vi.fn(),
          cancel: vi.fn()
        }
        runners.push(runner)
        return runner as never
      }
    )
    const svc = new ComfyBatchSvcImpl()
    const first = await svc.start({ ...request, sourceDir: '/tmp/first' })
    await vi.waitFor(() => expect(runners).toHaveLength(1))
    const second = await svc.start({ ...request, sourceDir: '/tmp/second' })
    const third = await svc.start({ ...request, sourceDir: '/tmp/third' })
    expect((await svc.status({ jobId: second.status.jobId })).status.queuePosition).toBe(2)
    await expect(
      svc.reorder({ jobId: second.status.jobId!, queuePosition: 3 })
    ).resolves.toMatchObject({
      status: { jobId: second.status.jobId, queuePosition: 3 }
    })
    expect((await svc.status({ jobId: third.status.jobId })).status.queuePosition).toBe(2)
    const persisted = await readPersistedStore(dataDir)
    expect(persisted.queue).toEqual([first.status.jobId, third.status.jobId, second.status.jobId])
  })

  it('reorders the active runner without interrupting it and starts the new queue head next', async () => {
    const runners: Array<{
      jobId: string
      startingStatus: ReturnType<typeof vi.fn>
      run: ReturnType<typeof vi.fn>
      resolve: (value: ComfyBatchStatus) => void
    }> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || `runner-${runners.length + 1}`
        let current = status(jobId, 'idle')
        let resolveRun!: (value: ComfyBatchStatus) => void
        const runPromise = new Promise<ComfyBatchStatus>((resolve) => {
          resolveRun = resolve
        })
        const runner = {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => {
            current = status(jobId, 'running')
            return current
          }),
          run: vi.fn(() => runPromise),
          requestYield: vi.fn(),
          clearYield: vi.fn(),
          resolve: (value: ComfyBatchStatus) => {
            current = value
            resolveRun(value)
          }
        }
        runners.push(runner)
        return runner as never
      }
    )

    const svc = new ComfyBatchSvcImpl()
    const first = await svc.start({ ...request, sourceDir: '/tmp/active' })
    const second = await svc.start({ ...request, sourceDir: '/tmp/queued-1' })
    const third = await svc.start({ ...request, sourceDir: '/tmp/queued-2' })
    await vi.waitFor(() => expect(runners).toHaveLength(1))
    expect((await svc.status({ jobId: first.status.jobId })).status).toMatchObject({
      state: 'running',
      queuePosition: 1
    })

    await expect(
      svc.reorder({ jobId: second.status.jobId!, queuePosition: 1 })
    ).resolves.toMatchObject({
      status: { jobId: second.status.jobId, state: 'queued', queuePosition: 1 }
    })
    expect((await svc.status({ jobId: first.status.jobId })).status.queuePosition).toBe(2)
    expect((await svc.status({ jobId: third.status.jobId })).status.queuePosition).toBe(3)
    expect((await readPersistedStore(dataDir)).queue).toEqual([
      second.status.jobId,
      first.status.jobId,
      third.status.jobId
    ])
    expect(runners[0].run).toHaveBeenCalledTimes(1)

    runners[0].resolve({ ...status(first.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners).toHaveLength(2))
    expect(runners[1].jobId).toBe(second.status.jobId)
    expect(runners[1].startingStatus).toHaveBeenCalled()
    expect(runners[0].run).toHaveBeenCalledTimes(1)

    runners[1].resolve({ ...status(second.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners).toHaveLength(3))
    expect(runners[2].jobId).toBe(third.status.jobId)
  })

  it('yields a reordered running job, lets the new head run, then resumes it', async () => {
    const runners: Array<{
      jobId: string
      startingStatus: ReturnType<typeof vi.fn>
      run: ReturnType<typeof vi.fn>
      requestYield: ReturnType<typeof vi.fn>
      clearYield: ReturnType<typeof vi.fn>
      resolve: (value: ComfyBatchStatus) => void
    }> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || `runner-${runners.length + 1}`
        let current = status(jobId, 'idle')
        let resolveRun!: (value: ComfyBatchStatus) => void
        const runPromise = new Promise<ComfyBatchStatus>((resolve) => {
          resolveRun = resolve
        })
        const runner = {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => {
            current = status(jobId, 'running')
            return current
          }),
          run: vi.fn(() => runPromise),
          requestYield: vi.fn(),
          clearYield: vi.fn(),
          resolve: (value: ComfyBatchStatus) => {
            current = value
            resolveRun(value)
          }
        }
        runners.push(runner)
        return runner as never
      }
    )

    const svc = new ComfyBatchSvcImpl()
    const first = await svc.start({ ...request, sourceDir: '/tmp/yield-first' })
    const second = await svc.start({ ...request, sourceDir: '/tmp/yield-second' })
    await vi.waitFor(() => expect(runners).toHaveLength(1))

    await expect(
      svc.reorder({ jobId: second.status.jobId!, queuePosition: 1 })
    ).resolves.toMatchObject({
      status: { jobId: second.status.jobId, queuePosition: 1 }
    })
    expect(runners[0].requestYield).toHaveBeenCalledTimes(1)

    runners[0].resolve({ ...status(first.status.jobId!, 'queued'), pending: 1, yielding: true })
    await vi.waitFor(() => expect(runners).toHaveLength(2))
    expect(runners[1].jobId).toBe(second.status.jobId)
    expect((await svc.status({ jobId: first.status.jobId })).status).toMatchObject({
      state: 'queued',
      queuePosition: 2
    })

    runners[1].resolve({ ...status(second.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(() => expect(runners).toHaveLength(3))
    expect(runners[2].jobId).toBe(first.status.jobId)
    runners[2].resolve({ ...status(first.status.jobId!, 'completed'), success: 1 })
  })

  it('clears a yield request when a running job is reordered back to the head', async () => {
    const runners: Array<{
      jobId: string
      requestYield: ReturnType<typeof vi.fn>
      clearYield: ReturnType<typeof vi.fn>
    }> = []
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || `runner-${runners.length + 1}`
        const runner = {
          jobId,
          status: status(jobId, 'running'),
          startingStatus: vi.fn(() => status(jobId, 'running')),
          run: vi.fn(() => new Promise<ComfyBatchStatus>(() => undefined)),
          requestYield: vi.fn(),
          clearYield: vi.fn()
        }
        runners.push(runner)
        return runner as never
      }
    )

    const svc = new ComfyBatchSvcImpl()
    const first = await svc.start({ ...request, sourceDir: '/tmp/clear-yield-first' })
    const second = await svc.start({ ...request, sourceDir: '/tmp/clear-yield-second' })
    await vi.waitFor(() => expect(runners).toHaveLength(1))

    await svc.reorder({ jobId: first.status.jobId!, queuePosition: 2 })
    expect(runners[0].requestYield).toHaveBeenCalledTimes(1)
    await svc.reorder({ jobId: first.status.jobId!, queuePosition: 1 })
    expect(runners[0].clearYield).toHaveBeenCalled()
  })

  it('persists queued descriptors and restores running jobs as queued', async () => {
    const storePath = path.join(dataDir, 'comfy-batch-jobs.json')
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        latestJobId: 'restored-running',
        nextSequence: 3,
        jobs: [
          {
            request,
            status: { ...status('restored-running', 'running'), submittedAt: 10 },
            submittedAt: 10,
            sequence: 1,
            runKey: '20260828213645'
          },
          {
            request: { ...request, sourceDir: '/tmp/queued' },
            status: { ...status('restored-queued', 'queued'), submittedAt: 11 },
            submittedAt: 11,
            sequence: 2
          }
        ]
      }),
      'utf8'
    )

    const svc = new ComfyBatchSvcImpl()
    const controller = new AbortController()
    const recovering = svc.resumeRecoveredJobs(controller.signal)
    controller.abort()
    await recovering
    expect(ComfyBatchRunner).not.toHaveBeenCalled()
    const jobs = await svc.listJobs({})
    expect(jobs.jobs.map((job) => job.jobId)).toEqual(['restored-queued', 'restored-running'])
    expect(jobs.jobs.find((job) => job.jobId === 'restored-running')).toMatchObject({
      state: 'queued',
      submittedAt: 10,
      outputDir: `${path.resolve(request.sourceDir)}.output.20260828213645`
    })
    const persisted = await readPersistedStore(dataDir)
    expect(persisted.jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: expect.objectContaining({ state: 'queued' }) })
      ])
    )
  })

  it('does not start a second recovered job when shutdown aborts while the first job is running', async () => {
    const storePath = path.join(dataDir, 'comfy-batch-jobs.json')
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        latestJobId: 'restored-second',
        nextSequence: 3,
        jobs: [
          {
            request,
            status: { ...status('restored-first', 'queued'), submittedAt: 10 },
            submittedAt: 10,
            sequence: 1
          },
          {
            request: { ...request, sourceDir: '/tmp/queued-second' },
            status: { ...status('restored-second', 'queued'), submittedAt: 11 },
            submittedAt: 11,
            sequence: 2
          }
        ]
      }),
      'utf8'
    )

    const constructedJobIds: string[] = []
    const runJobIds: string[] = []
    let resolveFirstRun!: (value: ComfyBatchStatus) => void
    vi.mocked(ComfyBatchRunner).mockImplementation(function MockRunner(
      _req,
      _profiles,
      options?: ComfyBatchRunnerOptions
    ) {
      const jobId = options?.jobId || 'unknown'
      constructedJobIds.push(jobId)
      let current = status(jobId, 'queued')
      return {
        jobId,
        get status() {
          return current
        },
        startingStatus: vi.fn(() => {
          current = status(jobId, 'running')
          return current
        }),
        run: vi.fn(() => {
          runJobIds.push(jobId)
          if (jobId === 'restored-first') {
            return new Promise<ComfyBatchStatus>((resolve) => {
              resolveFirstRun = resolve
            })
          }
          return Promise.resolve({
            ...status(jobId, 'completed'),
            success: 1,
            finishedAt: Date.now()
          })
        }),
        cancel: vi.fn()
      } as never
    })

    const svc = new ComfyBatchSvcImpl()
    const controller = new AbortController()
    const recovering = svc.resumeRecoveredJobs(controller.signal)
    await vi.waitFor(() => expect(runJobIds).toEqual(['restored-first']))

    controller.abort()
    resolveFirstRun({
      ...status('restored-first', 'completed'),
      success: 1,
      running: 0,
      finishedAt: Date.now()
    })
    await recovering
    await new Promise((resolve) => setTimeout(resolve, 25))
    await svc.resumeRecoveredJobs()
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(constructedJobIds).toEqual(['restored-first'])
    expect(runJobIds).toEqual(['restored-first'])
    const jobs = await svc.listJobs({})
    expect(jobs.jobs.find((job) => job.jobId === 'restored-second')?.state).toBe('queued')
  })

  it('does not reschedule the queue or drop the head job when shutdown aborts before runner.run()', async () => {
    const storePath = path.join(dataDir, 'comfy-batch-jobs.json')
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        latestJobId: 'restored-second',
        nextSequence: 3,
        jobs: [
          {
            request,
            status: { ...status('restored-first', 'queued'), submittedAt: 10 },
            submittedAt: 10,
            sequence: 1
          },
          {
            request: { ...request, sourceDir: '/tmp/queued-second' },
            status: { ...status('restored-second', 'queued'), submittedAt: 11 },
            submittedAt: 11,
            sequence: 2
          }
        ]
      }),
      'utf8'
    )

    const controller = new AbortController()
    const constructedJobIds: string[] = []
    const runJobIds: string[] = []
    vi.mocked(ComfyBatchRunner).mockImplementation(function MockRunner(
      _req,
      _profiles,
      options?: ComfyBatchRunnerOptions
    ) {
      const jobId = options?.jobId || 'unknown'
      constructedJobIds.push(jobId)
      let current = status(jobId, 'queued')
      return {
        jobId,
        get status() {
          return current
        },
        startingStatus: vi.fn(() => {
          current = status(jobId, 'running')
          if (jobId === 'restored-first') {
            controller.abort()
          }
          return current
        }),
        run: vi.fn(async () => {
          runJobIds.push(jobId)
          return { ...status(jobId, 'completed'), success: 1, finishedAt: Date.now() }
        }),
        cancel: vi.fn()
      } as never
    })

    const svc = new ComfyBatchSvcImpl()
    await svc.resumeRecoveredJobs(controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(constructedJobIds).toEqual(['restored-first'])
    expect(runJobIds).toEqual([])
    const persisted = await readPersistedStore(dataDir)
    expect(persisted.queue).toEqual(['restored-first', 'restored-second'])
  })

  it('blocks scheduling once stop() has been called', async () => {
    const svc = new ComfyBatchSvcImpl()
    svc.stop()
    const started = await svc.start(request)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(ComfyBatchRunner).not.toHaveBeenCalled()
    expect((await svc.status({ jobId: started.status.jobId! })).status.state).toBe('queued')
  })

  it('migrates the legacy JSON store into a compressed binary job index', async () => {
    const legacyPath = path.join(dataDir, 'comfy-batch-jobs.json')
    const binaryPath = path.join(dataDir, 'comfy-batch-jobs.bin')
    await fs.writeFile(
      legacyPath,
      JSON.stringify({
        version: 3,
        latestJobId: 'legacy-job',
        nextSequence: 2,
        jobs: [
          {
            request,
            status: { ...status('legacy-job', 'queued'), submittedAt: 10 },
            submittedAt: 10,
            sequence: 1
          }
        ]
      })
    )

    const svc = new ComfyBatchSvcImpl()
    await expect(svc.listJobs({})).resolves.toEqual({
      jobs: [expect.objectContaining({ jobId: 'legacy-job', state: 'queued' })]
    })

    await expect(fs.stat(binaryPath)).resolves.toBeTruthy()
    await expect(fs.stat(legacyPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.readdir(dataDir)).resolves.toEqual(
      expect.arrayContaining([expect.stringMatching(/^comfy-batch-jobs\.migrated-.*\.bak$/)])
    )
  })

  it('requeues persisted item failures without exposing a failed state', async () => {
    const storePath = path.join(dataDir, 'comfy-batch-jobs.json')
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        latestJobId: 'partial-job',
        nextSequence: 2,
        jobs: [
          {
            request,
            status: {
              ...status('partial-job', 'completed'),
              total: 4,
              success: 1,
              failed: 3,
              pending: 0,
              running: 0,
              finishedAt: Date.now()
            },
            submittedAt: 10,
            sequence: 1
          }
        ]
      }),
      'utf8'
    )

    const jobs = await new ComfyBatchSvcImpl().listJobs({})
    expect(jobs.jobs[0]).toMatchObject({
      state: 'queued',
      success: 1,
      failed: 0,
      failedFiles: []
    })
  })

  it('permanently removes a dismissed terminal job from the persisted store', async () => {
    const storePath = path.join(dataDir, 'comfy-batch-jobs.json')
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        latestJobId: 'dismissed-job',
        nextSequence: 2,
        jobs: [
          {
            request,
            status: {
              ...status('dismissed-job', 'error'),
              sourceDir: request.sourceDir,
              total: 1,
              failed: 0,
              failedFiles: [],
              error: 'fatal batch error',
              finishedAt: Date.now()
            },
            submittedAt: 10,
            sequence: 1
          }
        ]
      }),
      'utf8'
    )

    const svc = new ComfyBatchSvcImpl()
    const dismiss = (
      svc as unknown as {
        dismiss: (req: { jobId: string }) => Promise<{ status: ComfyBatchStatus }>
      }
    ).dismiss

    await expect(dismiss({ jobId: 'dismissed-job' })).resolves.toMatchObject({
      status: { jobId: 'dismissed-job', state: 'error' }
    })
    expect((await svc.listJobs({})).jobs).toEqual([])

    const persisted = await readPersistedStore(dataDir)
    expect(persisted.jobs).toEqual([])

    const restored = await new ComfyBatchSvcImpl().listJobs({})
    expect(restored.jobs).toEqual([])
  })

  it('does not dismiss a queued or running job', async () => {
    const storePath = path.join(dataDir, 'comfy-batch-jobs.json')
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        latestJobId: 'active-job',
        nextSequence: 2,
        jobs: [
          {
            request,
            status: {
              ...status('active-job', 'running'),
              sourceDir: request.sourceDir,
              total: 1,
              running: 1
            },
            submittedAt: 10,
            sequence: 1,
            runActive: true
          }
        ]
      }),
      'utf8'
    )

    const svc = new ComfyBatchSvcImpl()

    await expect(
      (svc as unknown as { dismiss: (req: { jobId: string }) => Promise<unknown> }).dismiss({
        jobId: 'active-job'
      })
    ).rejects.toThrow(/queued or running/i)
    expect((await svc.listJobs({})).jobs).toHaveLength(1)
  })

  it('rejects retry while running and keeps cancellation durable', async () => {
    let resolveRun!: (value: ComfyBatchStatus) => void
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || 'running-job'
        let current = status(jobId, 'idle')
        const runPromise = new Promise<ComfyBatchStatus>((resolve) => {
          resolveRun = resolve
        })
        return {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => {
            current = status(jobId, 'running')
            return current
          }),
          run: vi.fn(() => runPromise),
          cancel: vi.fn(() => {
            current = status(jobId, 'cancelled')
          })
        } as never
      }
    )
    const svc = new ComfyBatchSvcImpl()
    const started = await svc.start(request)
    await vi.waitFor(() => expect(ComfyBatchRunner).toHaveBeenCalled())
    await expect(svc.retryFailed({ jobId: started.status.jobId! })).rejects.toThrow(
      /no failed batch items/i
    )
    const cancelled = await svc.cancel({ jobId: started.status.jobId! })
    expect(cancelled.status.state).toBe('cancelled')
    resolveRun({ ...status(started.status.jobId!, 'completed'), success: 1 })
    await vi.waitFor(async () =>
      expect((await svc.status({ jobId: started.status.jobId! })).status.state).toBe('cancelled')
    )
    const persisted = (await readPersistedStore(dataDir)) as {
      jobs: Array<{ status: ComfyBatchStatus; cancelRequested?: boolean }>
    }
    expect(persisted.jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cancelRequested: true,
          status: expect.objectContaining({ state: 'cancelled' })
        })
      ])
    )
  })

  it('requeues failed items on the active runner instead of creating a second job', async () => {
    let resolveRun!: (value: ComfyBatchStatus) => void
    let current!: ComfyBatchStatus
    let retryFailedItems!: ReturnType<typeof vi.fn>
    vi.mocked(ComfyBatchRunner).mockImplementation(
      function MockRunner(_request, _profiles, options) {
        const jobId = options?.jobId || 'running-job'
        current = {
          ...status(jobId, 'running'),
          total: 3,
          failed: 1,
          pending: 1,
          running: 1,
          failedFiles: ['first.jpg']
        }
        const runPromise = new Promise<ComfyBatchStatus>((resolve) => {
          resolveRun = resolve
        })
        retryFailedItems = vi.fn(() => {
          current = { ...current, failed: 0, pending: 2, failedFiles: [] }
          return current
        })
        return {
          jobId,
          get status() {
            return current
          },
          startingStatus: vi.fn(() => current),
          run: vi.fn(() => runPromise),
          retryFailedItems,
          cancel: vi.fn()
        } as never
      }
    )

    const svc = new ComfyBatchSvcImpl()
    const started = await svc.start(request)
    await vi.waitFor(() => expect(ComfyBatchRunner).toHaveBeenCalled())

    const retry = await svc.retryFailed({ jobId: started.status.jobId! })
    expect(retry.status).toMatchObject({
      jobId: started.status.jobId,
      state: 'running',
      failed: 0,
      pending: 2
    })
    expect(retryFailedItems).toHaveBeenCalledTimes(1)

    resolveRun({ ...current, state: 'completed', running: 0, pending: 0, finishedAt: Date.now() })
    await vi.waitFor(async () => {
      expect((await svc.status({ jobId: started.status.jobId! })).status.state).toBe('completed')
    })
  })
})
