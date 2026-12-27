import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import type { ClearQAppKeysReq } from '@shared/api/svcQApp'
import QAppQuickCreateDialog from './QAppQuickCreateDialog'
import { buildQAppQuickCreateDraft } from './qAppQuickCreate'

// What the main process does with `clearQAppKeys`; main code, so it is not part of the web project.
const KEYS = '../../../../../main/qApp/qAppKeys'
type Clear = (
  content: object,
  from: { configured: string[]; keep: string[] }
) => { content: object; removed: number; needsKey: boolean; lacksKey: boolean }

const MINE = 'sk-fake-mine-9876543210'
const THEIRS = 'sk-fake-theirs-0123456789'

const saveQAppCfgMock = vi.hoisted(() => vi.fn())
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfy: { getObjectInfo: () => Promise.reject(new Error('not connected')) },
    svcQApp: {
      saveQAppCfg: saveQAppCfgMock,
      clearQAppKeys: async ({ cfg, workflow, keepConfigured }: ClearQAppKeysReq) => {
        const { clearQAppKeys } = (await import(/* @vite-ignore */ KEYS)) as {
          clearQAppKeys: Clear
        }
        const { content, ...told } = clearQAppKeys(
          { cfg, workflow },
          { configured: [MINE], keep: keepConfigured ? [MINE] : [] }
        )!
        return { ...content, ...told }
      }
    }
  })
}))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() })
}))
vi.mock('./QAppContext', () => ({ clearCachedQAppState: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

beforeEach(() => {
  saveQAppCfgMock.mockReset().mockResolvedValue({})
})

describe('a quick app made from a file, saved', () => {
  it.each([
    ['a stand-in from a record', MASKED_KEY, '', true],
    ['a key of someone else', THEIRS, '', true],
    ['a key of this computer’s model configurations', MINE, MINE, false],
    ['no key', '', '', true]
  ])('with %s', async (_what, inFile, stored, told) => {
    const json = JSON.stringify({
      '1': { class_type: 'LlmNode', inputs: { api_key: inFile, model: 'm' } }
    })
    // jsdom's File has no text().
    const file = Object.assign(new File([json], 'flow.json'), { text: async () => json })
    const draft = await buildQAppQuickCreateDraft(file, {
      labels: {
        image: 'Image',
        mask: 'Mask',
        video: 'Video',
        prompt: 'Prompt',
        negativePrompt: 'Negative prompt',
        seed: 'Seed'
      },
      fallbackCategory: 'image'
    })
    render(
      <QAppQuickCreateDialog
        draft={draft}
        existingKeys={new Set()}
        existingFolderKeys={new Set()}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    )

    expect(screen.queryByText('qapp.create.key_left_out') !== null).toBe(told)
    fireEvent.click(screen.getByRole('button', { name: 'qapp.create.save' }))

    await waitFor(() => expect(saveQAppCfgMock).toHaveBeenCalledTimes(1))
    const saved = saveQAppCfgMock.mock.calls[0]![0]
    expect(saved.workflow['1'].inputs).toEqual({ api_key: stored, model: 'm' })
    expect(JSON.stringify(saved)).not.toContain(THEIRS)
    expect(JSON.stringify(saved)).not.toContain(MASKED_KEY)
  })
})
