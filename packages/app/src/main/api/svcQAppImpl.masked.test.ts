import { describe, expect, it, vi } from 'vitest'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import type { Workflow } from '@shared/comfy/types'
import { QAppSvcImpl } from './svcQAppImpl'

const saved = vi.hoisted(() => new Map<string, string>())
vi.mock('../qApp/fs', () => ({
  QAppFSCli: class {
    async saveQApp(key: string, cfg: unknown, workflow: unknown, manifest: unknown) {
      saved.set(key, JSON.stringify([cfg, workflow, manifest]))
    }
  }
}))

const KEY = 'sk-fake-0123456789abcdef'
const workflow = (api_key: string): Workflow =>
  ({ '1': { class_type: 'LlmNode', inputs: { api_key } } }) as unknown as Workflow
const cfg = (defaultValue: string): QAppCfg =>
  ({ icon: '', inputs: [{ slot: '1.inputs.api_key', defaultValue }] }) as unknown as QAppCfg

vi.mock('../config/config', () => ({
  getConfig: () => ({ llm_config: { api_profiles: [{ api_key: 'sk-fake-mine-9876543210' }] } })
}))

describe('a quick app cleared of keys by the service', () => {
  const mine = 'sk-fake-mine-9876543210'
  const request = () => ({
    cfg: cfg(''),
    workflow: {
      '1': { class_type: 'LlmNode', inputs: { api_key: mine } },
      '2': { class_type: 'LlmNode', inputs: { api_key: KEY } }
    } as unknown as Workflow
  })

  it('keeps a configured key only for a quick app made on this computer', async () => {
    const service = new QAppSvcImpl()
    saved.clear()

    const here = await service.clearQAppKeys({ ...request(), keepConfigured: true })
    const away = await service.clearQAppKeys(request())

    expect(here.workflow['1']!.inputs.api_key).toBe(mine)
    expect(here.workflow['2']!.inputs.api_key).toBe('')
    expect(JSON.stringify(away)).not.toContain(mine)
    expect(JSON.stringify(away)).not.toContain(KEY)
    expect(saved.size).toBe(0)
  })

  it('rejects, with the reason, when the keys cannot be taken out', async () => {
    let deep: unknown = KEY
    for (let i = 0; i < 200; i++) deep = [deep]

    await expect(
      new QAppSvcImpl().clearQAppKeys({ ...request(), workflow: { deep } as unknown as Workflow })
    ).rejects.toThrow(/Could not make sure the keys were removed/)
  })
})

describe('saving a quick app that was read from a record', () => {
  it.each([
    ['in the workflow', { key: 'demo', cfg: cfg(''), workflow: workflow(MASKED_KEY) }],
    ['in a default', { key: 'demo', cfg: cfg(MASKED_KEY), workflow: workflow('') }],
    [
      'in the manifest',
      { key: 'demo', cfg: cfg(''), workflow: workflow(''), manifest: { name: MASKED_KEY } }
    ]
  ])('is refused with the reason, and the saved key stays: %s', async (_where, request) => {
    const service = new QAppSvcImpl()
    await service.saveQAppCfg({ key: 'demo', cfg: cfg(KEY), workflow: workflow(KEY) })
    const before = saved.get('demo')

    await expect(service.saveQAppCfg(request)).rejects.toThrow(/Not saved: the key was removed/)

    expect(saved.get('demo')).toBe(before)
    expect(before).toContain(KEY)
  })
})
