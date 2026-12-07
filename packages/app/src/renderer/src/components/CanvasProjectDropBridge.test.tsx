import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createProjectRecord,
  listProjects,
  PROJECT_NAME_MAX_LENGTH,
  saveProjects
} from '../pages/MainPage/projectStore'
import * as canvasStorage from '../pages/ProjectCanvasPage/canvasStorage'
import CanvasProjectDropBridge from './CanvasProjectDropBridge'

const mocks = vi.hoisted(() => ({
  notifyError: vi.fn(),
  navigate: vi.fn(),
  dispatch: vi.fn(),
  saveCanvasItems: vi.fn()
}))
const t = (key: string, values?: { name?: string }) =>
  values?.name === undefined ? key : `${key}:${values.name}`

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: mocks.notifyError })
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('../store', () => ({ useAppDispatch: () => mocks.dispatch }))
vi.mock('../pages/QuickAppPage/components/QAppContext', () => ({
  restoreGlobalQAppCache: vi.fn()
}))
vi.mock('../pages/ProjectCanvasPage/canvasStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pages/ProjectCanvasPage/canvasStorage')>()
  return {
    ...actual,
    importCanvasFile: vi.fn(actual.importCanvasFile),
    purgeCanvasStorage: vi.fn(actual.purgeCanvasStorage),
    saveCanvasItems: mocks.saveCanvasItems
  }
})

type Request = { result?: unknown; onsuccess?: () => void; onerror?: () => void }

/** An in-memory IndexedDB: writes apply at once, callbacks and commits run on later tasks. */
function createMemoryIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>()
  const transaction = (scope: string[]) => {
    let pending = 0
    let finished = false
    const tx = {
      oncomplete: null as null | (() => void),
      onerror: null as null | (() => void),
      onabort: null as null | (() => void),
      error: null,
      abort: () => {
        finished = true
        setTimeout(() => tx.onabort?.(), 0)
      },
      objectStore: (name: string) => {
        const store = stores.get(name)
        if (!store || !scope.includes(name)) throw new Error(`Missing store ${name}`)
        const request = (result: () => unknown): Request => {
          const req: Request = {}
          pending += 1
          setTimeout(() => {
            req.result = result()
            req.onsuccess?.()
            pending -= 1
            settle()
          }, 0)
          return req
        }
        return {
          add: (value: unknown, key: string) => {
            if (store.has(key)) throw new Error('Key already exists')
            store.set(key, value)
            return request(() => key)
          },
          put: (value: unknown, key: string) => {
            store.set(key, value)
            return request(() => key)
          },
          get: (key: string) => request(() => store.get(key)),
          getAllKeys: () => request(() => [...store.keys()]),
          delete: (key: string) => {
            store.delete(key)
            return request(() => undefined)
          }
        }
      }
    }
    const settle = () =>
      setTimeout(() => {
        if (!finished && pending === 0) {
          finished = true
          tx.oncomplete?.()
        }
      }, 0)
    settle()
    return tx
  }
  const database = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
    },
    transaction: (names: string | string[]) =>
      transaction(typeof names === 'string' ? [names] : names),
    close: () => undefined
  }
  return {
    keys: () => [...stores.values()].flatMap((store) => [...store.keys()]),
    put: (storeName: string, key: string, value: unknown) => stores.get(storeName)?.set(key, value),
    open: () => {
      const request: Request & { onupgradeneeded?: () => void; transaction: null } = {
        transaction: null
      }
      setTimeout(() => {
        request.result = database
        if (stores.size === 0) request.onupgradeneeded?.()
        request.onsuccess?.()
      }, 0)
      return request
    }
  }
}

const canvasFile = (name: string, body: unknown) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  // jsdom's File has no text().
  return Object.assign(new File([text], name), { text: async () => text })
}
const boardWithEmbeddedAsset = {
  magic: 'MAGICPOT_CANVAS',
  version: 8,
  createdAt: 'synthetic',
  items: [
    {
      id: 'synthetic-text',
      type: 'text',
      text: 'Synthetic only',
      x: 0,
      y: 0,
      width: 100,
      height: 30,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      zIndex: 0,
      locked: false,
      fontSize: 14,
      fontFamily: 'sans-serif',
      fill: '#111'
    }
  ],
  blobs: { 'synthetic-blob': { base64: 'AQID', mimeType: 'application/octet-stream' } }
}

let indexedDb: ReturnType<typeof createMemoryIndexedDb>
const originalIndexedDb = globalThis.indexedDB
const originalElementsFromPoint = document.elementsFromPoint

function drop(file: File) {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } })
  document.dispatchEvent(event)
  return event
}
const keysOf = (projectId: string) => indexedDb.keys().filter((key) => key.includes(projectId))
const importedProjectId = () =>
  vi.mocked(canvasStorage.importCanvasFile).mock.calls[0]?.[1] as string

beforeEach(() => {
  localStorage.clear()
  indexedDb = createMemoryIndexedDb()
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    writable: true,
    value: indexedDb
  })
  document.elementsFromPoint = () => []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:synthetic-restored')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  mocks.notifyError.mockReset()
  mocks.navigate.mockReset()
  mocks.dispatch.mockReset()
  mocks.saveCanvasItems.mockReset().mockResolvedValue(undefined)
  vi.mocked(canvasStorage.importCanvasFile).mockClear()
  vi.mocked(canvasStorage.purgeCanvasStorage).mockClear()
  render(<CanvasProjectDropBridge />)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    writable: true,
    value: originalIndexedDb
  })
  document.elementsFromPoint = originalElementsFromPoint
  localStorage.clear()
})

describe('CanvasProjectDropBridge', () => {
  it('opens a dropped board as the first project and opens its tab', async () => {
    const existing = createProjectRecord({ id: 'tab-project-existing', name: 'Old', createdAt: 1 })
    saveProjects([existing])

    const event = drop(canvasFile('Poster.mpcanvas', boardWithEmbeddedAsset))
    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledOnce())

    const projectId = importedProjectId()
    expect(listProjects().map((project) => [project.id, project.name])).toEqual([
      [projectId, 'Poster'],
      ['tab-project-existing', 'Old']
    ])
    expect(mocks.saveCanvasItems).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'synthetic-text' })],
      projectId,
      [],
      [],
      null
    )
    const routePath = `/canvas?id=${encodeURIComponent(projectId)}`
    expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'layout/openTab',
        payload: { id: projectId, label: 'Poster', routePath, closable: true }
      })
    )
    expect(mocks.navigate).toHaveBeenCalledWith(routePath)
    expect(mocks.notifyError).not.toHaveBeenCalled()
    expect(canvasStorage.purgeCanvasStorage).not.toHaveBeenCalled()
  })

  it('opens a board with a very long file name under a shortened project name', async () => {
    drop(canvasFile(`${'n'.repeat(200)}.mpcanvas`, boardWithEmbeddedAsset))
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledOnce())

    expect(listProjects()[0].name).toBe('n'.repeat(PROJECT_NAME_MAX_LENGTH))
    expect(mocks.notifyError).not.toHaveBeenCalled()
  })

  it('removes the project and everything imported for it when saving the board fails', async () => {
    let keysWhileSaving: string[] = []
    mocks.saveCanvasItems.mockImplementation(async (_items: unknown, projectId: string) => {
      // A save that wrote part of the board before it failed.
      indexedDb.put('canvas-items', projectId, { items: [] })
      indexedDb.put('canvas-items', `${projectId}::canvas-save-revision`, 'synthetic')
      keysWhileSaving = keysOf(projectId)
      throw new Error('synthetic save failure')
    })

    drop(canvasFile('Broken save.mpcanvas', boardWithEmbeddedAsset))
    await vi.waitFor(() => expect(mocks.notifyError).toHaveBeenCalledOnce())

    const projectId = importedProjectId()
    expect(keysWhileSaving).toEqual(
      expect.arrayContaining([
        `${projectId}::canvas::synthetic-blob`,
        projectId,
        `${projectId}::canvas-save-revision`
      ])
    )
    expect(mocks.notifyError).toHaveBeenCalledWith(
      'project.canvas_drop_failed:Broken save.mpcanvas'
    )
    expect(canvasStorage.purgeCanvasStorage).toHaveBeenCalledWith(projectId)
    expect(listProjects().some((project) => project.id === projectId)).toBe(false)
    // The purge runs after the notice, without holding it back.
    await vi.waitFor(() => expect(keysOf(projectId)).toEqual([]))
    expect(mocks.dispatch).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('shows the notice and removes the project even when removing its data never settles', async () => {
    mocks.saveCanvasItems.mockRejectedValue(new Error('synthetic save failure'))
    vi.mocked(canvasStorage.purgeCanvasStorage).mockImplementationOnce(
      () => new Promise<void>(() => {})
    )

    drop(canvasFile('Stuck storage.mpcanvas', boardWithEmbeddedAsset))
    await vi.waitFor(() => expect(mocks.notifyError).toHaveBeenCalledOnce())

    const projectId = importedProjectId()
    expect(mocks.notifyError).toHaveBeenCalledWith(
      'project.canvas_drop_failed:Stuck storage.mpcanvas'
    )
    expect(canvasStorage.purgeCanvasStorage).toHaveBeenCalledWith(projectId)
    expect(listProjects().some((project) => project.id === projectId)).toBe(false)
  })

  it('logs a purge that fails and still shows the notice', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mocks.saveCanvasItems.mockRejectedValue(new Error('synthetic save failure'))
    const purgeFailure = new Error('synthetic purge failure')
    vi.mocked(canvasStorage.purgeCanvasStorage).mockRejectedValueOnce(purgeFailure)

    drop(canvasFile('Failing purge.mpcanvas', boardWithEmbeddedAsset))
    await vi.waitFor(() => expect(mocks.notifyError).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), purgeFailure))
  })

  it('removes the imported assets when the project list cannot be saved', async () => {
    const setItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === 'magicpot.projects.v1') throw new Error('synthetic quota exceeded')
      setItem.call(this, key, value)
    })

    drop(canvasFile('Full disk.mpcanvas', boardWithEmbeddedAsset))
    await vi.waitFor(() => expect(mocks.notifyError).toHaveBeenCalledOnce())

    const projectId = importedProjectId()
    expect(mocks.notifyError).toHaveBeenCalledWith('project.canvas_drop_failed:Full disk.mpcanvas')
    expect(mocks.saveCanvasItems).not.toHaveBeenCalled()
    expect(listProjects()).toEqual([])
    await vi.waitFor(() => expect(keysOf(projectId)).toEqual([]))
  })

  it('reports a file that cannot be parsed and creates no project', async () => {
    drop(canvasFile('Corrupt.mpcanvas', '{ not json'))
    await vi.waitFor(() => expect(mocks.notifyError).toHaveBeenCalledOnce())

    expect(mocks.notifyError).toHaveBeenCalledWith('project.canvas_drop_failed:Corrupt.mpcanvas')
    expect(listProjects()).toEqual([])
    expect(keysOf(importedProjectId())).toEqual([])
    expect(mocks.saveCanvasItems).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('leaves drops onto the canvas surface to the canvas', async () => {
    const surface = document.createElement('div')
    surface.setAttribute('data-project-canvas-drop-surface', 'true')
    document.body.appendChild(surface)
    try {
      const event = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', {
        value: { files: [canvasFile('Poster.mpcanvas', boardWithEmbeddedAsset)] }
      })
      surface.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(canvasStorage.importCanvasFile).not.toHaveBeenCalled()
    } finally {
      surface.remove()
    }
  })
})
