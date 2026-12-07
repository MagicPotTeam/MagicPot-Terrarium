import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TargetScheme } from '@shared/targetScheme'
import type { CanvasImageItem } from './types'

const f = vi.hoisted(() => ({
  schemes: [] as TargetScheme[],
  plan: vi.fn(),
  summary: vi.fn(),
  warnings: vi.fn(),
  errors: vi.fn()
}))
vi.mock('react-redux', () => ({ useDispatch: () => vi.fn() }))
vi.mock('react-i18next', async () => {
  const { localeTranslator } = await import('@renderer/testUtils/localeTranslator')
  const t = localeTranslator('en-US')
  return { useTranslation: () => ({ t, i18n: { language: 'en-US' } }) }
})
vi.mock('../../hooks/useConfig', () => ({
  useConfig: () => ({
    config: { llm_config: { api_profiles: [] }, plugin_config: {}, download_dir: '' },
    buildEnv: { pathMap: { data: '' } }
  })
}))
vi.mock('../../utils/windowUtils', () => ({
  api: () => ({
    svcTargetScheme: {
      listTargetSchemes: async () => ({ schemes: f.schemes }),
      listTargetHistoryTargets: async () => ({ targets: [] }),
      saveTargetHistoryTarget: async () => ({})
    },
    svcLLMProxy: {
      listProfiles: async () => ({
        profiles: [{ id: 'vision', model_name: 'Vision', is_vision_model: true }]
      })
    },
    svcQApp: {}
  })
}))
vi.mock('@renderer/features/projectTrace/projectTraceRuntime', () => ({
  emitProjectTraceRuntimeEvent: vi.fn(),
  writeProjectTraceTargetReferenceState: vi.fn()
}))
vi.mock('@renderer/features/projectTrace/projectTraceProjectRef', () => ({
  resolveCanvasProjectTraceProjectRef: async () => null
}))
vi.mock('./canvasTargetCapabilityQApps', () => ({
  loadCanvasTargetCapabilityCatalog: async () => ({ quickApps: [], canvasActions: [] })
}))
vi.mock('./canvasTargetExternalAgentBridge', () => ({
  waitForCanvasTargetProgressPaint: async () => {},
  appendMessageToExternalChat: vi.fn(),
  openExternalAgentPane: async () => ({}),
  openExternalChatSession: async () => 'fixture-session',
  requestExternalChatConfirmation: async () => true,
  setExternalChatSessionLoading: vi.fn(),
  terminateExternalChatSession: vi.fn()
}))
vi.mock('./canvasTargetWorkflow', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requestCanvasTargetControlPlan: f.plan,
  requestCanvasTargetSummaryExecution: f.summary
}))
import { useCanvasTargetWorkflow } from './useCanvasTargetWorkflow'

const NO_SCHEME_TEXT = 'No target scheme is available, so the target cannot be started.'
const image: CanvasImageItem = {
  id: 'source',
  type: 'image',
  src: 'data:image/png;base64,SYNTHETIC_SOURCE',
  sourceWidth: 100,
  sourceHeight: 100,
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  zIndex: 1,
  locked: false
}
const scheme = (overrides: Partial<TargetScheme>): TargetScheme => ({
  id: 'scheme',
  name: 'Scheme',
  description: 'fixture',
  files: [],
  enabled: true,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  ...overrides
})
const noop = vi.fn()
const options: Parameters<typeof useCanvasTargetWorkflow>[0] = {
  canvasId: 'canvas',
  projectName: 'Fixture',
  isChineseUi: false,
  items: [image],
  selectedIds: new Set(['source']),
  groups: [],
  buildCanvasAssetMetadata: () => [],
  resolveCanvasTargetItemBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
  renderCanvasItemsImageDataUrl: async () => 'data:image/png;base64,SNAPSHOT',
  setSelectionRect: noop,
  setItemsWithHistory: noop,
  setSelectedIds: noop,
  setGroups: noop,
  setTool: noop,
  handleBgColorChange: noop,
  setShowGrid: noop,
  setAnnoTool: noop,
  setAnnotationColor: noop,
  setAnnotationStrokeWidth: noop,
  setAnnotationFillOpacity: noop,
  nextZIndexRef: { current: 2 },
  notifySuccess: noop,
  notifyError: f.errors,
  notifyWarning: f.warnings,
  notifyInfo: noop,
  resolveActiveAgentScope: () => 'fixture'
}

beforeEach(() => {
  vi.clearAllMocks()
  f.schemes = []
  f.plan.mockResolvedValue({
    id: 'plan',
    generatedAt: '2026-01-01T00:00:00Z',
    summary: 'fixture',
    rawResponse: 'fixture',
    stageInstructions: [],
    capabilityActions: []
  })
  f.summary.mockResolvedValue({ content: 'fixture', attachments: [] })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unexpected network')))
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0))
})
afterEach(() => vi.unstubAllGlobals())

// The target-scheme workshop is gone, so nothing in the app can change a
// scheme's saved `enabled` flag any more.
describe('Canvas Target scheme availability', () => {
  it('offers a scheme saved as disabled and runs the target with it', async () => {
    f.schemes = [scheme({ id: 'scheme-off', name: 'Old scheme', enabled: false })]
    const { result } = renderHook(() => useCanvasTargetWorkflow(options))

    await act(async () => {
      await result.current.handleOpenCanvasTargetDialog([image], null)
    })
    expect(result.current.canvasTargetDialogOpen).toBe(true)
    expect(result.current.targetSchemes.map((entry) => entry.id)).toEqual(['scheme-off'])
    expect(result.current.canvasTargetSelectedSchemeId).toBe('scheme-off')

    act(() => {
      result.current.setCanvasTargetEvidenceMode('structured_only')
      result.current.setCanvasTargetUserIntent('fixture')
    })
    await act(async () => {
      await result.current.handleRunCanvasTarget()
    })

    expect(f.plan).toHaveBeenCalledOnce()
    const request = f.plan.mock.calls[0][0] as { scheme?: { id: string } }
    expect(request.scheme?.id).toBe('scheme-off')
    expect(result.current.canvasTargetError).not.toBe('Please choose a target scheme.')
  })

  it('lists schemes that were on first, so one of them is picked by default', async () => {
    f.schemes = [
      scheme({ id: 'off-a', name: 'Off A', enabled: false }),
      scheme({ id: 'on-a', name: 'On A' }),
      scheme({ id: 'off-b', name: 'Off B', enabled: false }),
      scheme({ id: 'on-b', name: 'On B' })
    ]
    const { result } = renderHook(() => useCanvasTargetWorkflow(options))

    await act(async () => {
      await result.current.handleOpenCanvasTargetDialog([image], null)
    })
    expect(result.current.targetSchemes.map((entry) => entry.id)).toEqual([
      'on-a',
      'on-b',
      'off-a',
      'off-b'
    ])
    expect(result.current.canvasTargetSelectedSchemeId).toBe('on-a')
  })

  it('opens the dialog with no scheme and refuses the run with the same message', async () => {
    f.schemes = []
    const { result } = renderHook(() => useCanvasTargetWorkflow(options))

    await act(async () => {
      await result.current.handleOpenCanvasTargetDialog([image], null)
    })
    expect(result.current.canvasTargetDialogOpen).toBe(true)
    expect(result.current.targetSchemes).toEqual([])
    expect(result.current.canvasTargetSelectedSchemeId).toBeNull()
    expect(f.warnings).not.toHaveBeenCalled()

    act(() => {
      result.current.setCanvasTargetEvidenceMode('structured_only')
      result.current.setCanvasTargetUserIntent('fixture')
    })
    await act(async () => {
      await result.current.handleRunCanvasTarget()
    })

    expect(f.plan).not.toHaveBeenCalled()
    expect(result.current.canvasTargetError).toBe(NO_SCHEME_TEXT)
  })
})
