import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emitChatPageRunLifecycleEvent, startScopedChatPageRun } from '@shared/chatPageRunLifecycle'

import {
  AUTO_SAVED_CHAT_IMAGE_TRACKER_LIMIT,
  CHAT_PAGE_RUN_LIFECYCLE_EVENT,
  clearScopedChatPageRunLifecycles,
  autoSavedChatImageTracker,
  buildAutoSavedChatImageKey,
  buildHy3dProfileId,
  clearScopedActiveLoadingSessionIds,
  clearScopedExternalLoadingSessionIds,
  getBaseProfileId,
  getDownloadFileNameFromUrl,
  hasAutoSavedChatImageKey,
  isModel3DUrl,
  migrateLegacyChatMediaMessages,
  migrateLegacyChatMediaUrl,
  normalizeChatProfileIdForStorage,
  normalizeLocalMediaUrl,
  readScopedActiveLoadingSessionIds,
  readScopedExternalLoadingSessionIds,
  resolveLocalMediaPathFromUrl,
  readScopedLoadingSessionIds,
  recordAutoSavedChatImageKey,
  scopedStorageKey,
  STORAGE_KEY_EXTERNAL_LOADING_IDS,
  STORAGE_KEY_LOADING_IDS,
  updateScopedActiveLoadingSessionId,
  updateScopedExternalLoadingSessionId
} from './chatPageShared'
import { DEFAULT_PARAMS } from './hy3d/types'

beforeEach(() => {
  localStorage.clear()
  clearScopedActiveLoadingSessionIds()
  clearScopedExternalLoadingSessionIds()
  autoSavedChatImageTracker.clear()
})

describe('buildHy3dProfileId', () => {
  it('encodes the selected Hunyuan3D params into a composite profile id', () => {
    expect(
      buildHy3dProfileId({
        ...DEFAULT_PARAMS,
        apiAction: 'SubmitHunyuanTo3DRapidJob',
        modelVersion: '3.0',
        generateType: 'Geometry',
        faceCount: 3000,
        targetFormat: 'GLB',
        polygonType: 'quadrilateral',
        enablePBR: true
      })
    ).toBe(
      'hunyuan3d-pro::SubmitHunyuanTo3DRapidJob::3.0::Geometry::3000::GLB::quadrilateral::quadrilateral::1::DEFAULT'
    )
  })

  it('uses the texture PBR toggle and convert target format for special actions', () => {
    expect(
      buildHy3dProfileId({
        ...DEFAULT_PARAMS,
        apiAction: 'Convert3DFormat',
        convertTargetFormat: 'MP4',
        enablePBR: false,
        textureEnablePBR: true
      })
    ).toBe(
      'hunyuan3d-pro::Convert3DFormat::3.1::Normal::500000::MP4::triangle::triangle::0::DEFAULT'
    )
  })

  it('appends an encoded source file name hint when a post-process model came from an extensionless link', () => {
    expect(
      buildHy3dProfileId({
        ...DEFAULT_PARAMS,
        apiAction: 'SubmitTextureTo3DJob',
        modelSourceFileName: 'Generated OBJ Package.zip'
      })
    ).toBe(
      'hunyuan3d-pro::SubmitTextureTo3DJob::3.1::Normal::500000::DEFAULT::triangle::triangle::0::DEFAULT::source=Generated%20OBJ%20Package.zip'
    )
  })

  it('can still recover the base profile id from a composite Hunyuan id', () => {
    expect(getBaseProfileId(buildHy3dProfileId(DEFAULT_PARAMS))).toBe('hunyuan3d-pro')
  })

  it('normalizes stored composite profile ids to their base profile', () => {
    expect(normalizeChatProfileIdForStorage(buildHy3dProfileId(DEFAULT_PARAMS))).toBe(
      'hunyuan3d-pro'
    )
  })
})

describe('local media file path helpers', () => {
  it('normalizes bare filesystem paths for renderer previews', () => {
    expect(normalizeLocalMediaUrl('C:\\Users\\tester\\render 1.png')).toBe(
      'local-media:///C:/Users/tester/render 1.png'
    )
    expect(normalizeLocalMediaUrl('/Users/tester/render 1.png')).toBe(
      'local-media:///Users/tester/render 1.png'
    )
    expect(normalizeLocalMediaUrl('\\\\server\\share\\render 1.png')).toBe(
      'local-media://server/share/render 1.png'
    )
  })

  it('preserves renderer-safe and non-file resource URLs', () => {
    expect(normalizeLocalMediaUrl('blob:preview')).toBe('blob:preview')
    expect(normalizeLocalMediaUrl('data:image/png;base64,AA==')).toBe('data:image/png;base64,AA==')
    expect(normalizeLocalMediaUrl('https://example.com/render.png')).toBe(
      'https://example.com/render.png'
    )
    expect(normalizeLocalMediaUrl('magicpot://resource/image')).toBe('magicpot://resource/image')
  })

  it('preserves file URL hosts as UNC-style local-media URLs', () => {
    expect(normalizeLocalMediaUrl('file://server/share/folder/render%201.png')).toBe(
      'local-media://server/share/folder/render%201.png'
    )
    expect(resolveLocalMediaPathFromUrl('file://server/share/folder/render%201.png')).toBe(
      '//server/share/folder/render 1.png'
    )
    expect(resolveLocalMediaPathFromUrl('local-media://server/share/folder/render%201.png')).toBe(
      '//server/share/folder/render 1.png'
    )
  })

  it('resolves canonical local-media and file URLs without dropping absolute path roots', () => {
    expect(resolveLocalMediaPathFromUrl('local-media:///C:/MagicPot/render%201.png')).toBe(
      'C:/MagicPot/render 1.png'
    )
    expect(resolveLocalMediaPathFromUrl('local-media://c/Users/me/render%201.png')).toBe(
      'c:/Users/me/render 1.png'
    )
    expect(resolveLocalMediaPathFromUrl('file:///tmp/magicpot/render%201.png')).toBe(
      '/tmp/magicpot/render 1.png'
    )
  })
})

describe('legacy chat media URL migration', () => {
  const windowsDataDir = 'D:\\Magic Pot\\Data 用户'
  const expectedWindowsUrl =
    'local-media:///D:/Magic%20Pot/Data%20%E7%94%A8%E6%88%B7/.chat_media/folder%20one/%E5%9B%BE%E5%83%8F.png'

  it('re-roots Windows and POSIX URLs with spaces and Unicode as canonical local-media URLs', () => {
    expect(
      migrateLegacyChatMediaUrl(
        'file:///C:/old/Data/.chat_media/folder%20one/%E5%9B%BE%E5%83%8F.png',
        windowsDataDir
      )
    ).toBe(expectedWindowsUrl)
    expect(
      migrateLegacyChatMediaUrl(
        'local-media:///Users/old/Data/.chat_media/%E4%B8%AD%E6%96%87/image%201.png',
        '/Users/new/Data Root'
      )
    ).toBe('local-media:///Users/new/Data%20Root/.chat_media/%E4%B8%AD%E6%96%87/image%201.png')
  })

  it('requires a complete .chat_media segment and leaves unrelated URLs unchanged', () => {
    const values = [
      'https://example.com/.chat_media/image.png',
      'file:///C:/old/.chat_media_backup/image.png',
      'file:///C:/old/chat_media/image.png',
      'file:///C:/old/.chat_media'
    ]

    for (const value of values) {
      expect(migrateLegacyChatMediaUrl(value, windowsDataDir)).toBe(value)
    }
  })

  it.each([
    'file:///C:/old/.chat_media/../secret.png',
    'file:///C:/old/.chat_media/%2e%2e/secret.png',
    'file:///C:/old/.chat_media/%252e%252e/secret.png',
    'file:///C:/old/.chat_media/%25252e%25252e/secret.png',
    'file:///C:/old/.chat_media/%2Fetc/passwd',
    'file:///C:/old/.chat_media/%255c%255cserver%255cshare.png',
    'file:///C:/old/.chat_media/C%3A/secret.png',
    'file:///C:/old/.chat_media/image%00.png',
    'file:///C:/old/.chat_media/folder//image.png'
  ])('rejects unsafe or encoded relative paths: %s', (value) => {
    expect(migrateLegacyChatMediaUrl(value, windowsDataDir)).toBe(value)
  })

  it('is idempotent after migration', () => {
    const migrated = migrateLegacyChatMediaUrl(
      'file:///C:/old/Data/.chat_media/folder%20one/%E5%9B%BE%E5%83%8F.png',
      windowsDataDir
    )
    expect(migrateLegacyChatMediaUrl(migrated, windowsDataDir)).toBe(migrated)
  })

  it('migrates attachment and OCR URL fields without replacing markdown content', () => {
    const markdownUrl = 'file:///C:/old/Data/.chat_media/markdown.png'
    const result = migrateLegacyChatMediaMessages(
      [
        {
          role: 'user',
          content: `![kept](${markdownUrl})`,
          attachments: [
            {
              type: 'image',
              url: 'file:///C:/old/Data/.chat_media/attachments/image.png',
              ocrResult: {
                kind: 'text',
                sourceImageUrl: 'file:///C:/old/Data/.chat_media/ocr/attachment.png'
              }
            }
          ],
          ocrResult: {
            kind: 'text',
            sourceImageUrl: 'local-media:///C:/old/Data/.chat_media/ocr/message.png'
          }
        }
      ],
      'D:/current/Data'
    )

    expect(result.changed).toBe(true)
    expect(result.value[0].content).toBe(`![kept](${markdownUrl})`)
    expect(result.value[0].attachments?.[0].url).toBe(
      'local-media:///D:/current/Data/.chat_media/attachments/image.png'
    )
    expect(result.value[0].attachments?.[0].ocrResult?.sourceImageUrl).toBe(
      'local-media:///D:/current/Data/.chat_media/ocr/attachment.png'
    )
    expect(result.value[0].ocrResult?.sourceImageUrl).toBe(
      'local-media:///D:/current/Data/.chat_media/ocr/message.png'
    )
  })
})

describe('download file name hints', () => {
  it('reads a useful file name from extensionless signed urls when the query carries one', () => {
    expect(
      getDownloadFileNameFromUrl(
        'https://example.com/download?id=model-1&filename=chair.glb',
        'fallback.glb'
      )
    ).toBe('chair.glb')
  })

  it('treats extensionless signed urls with a filename query hint as model links', () => {
    expect(
      isModel3DUrl('https://example.com/download?id=model-2&filename=generated-mesh.fbx')
    ).toBe(true)
  })
})

describe('auto-saved chat image tracker', () => {
  it('builds and stores compact keys without retaining data urls', () => {
    const dataUrl = `data:image/png;base64,${'a'.repeat(4096)}`
    const key = buildAutoSavedChatImageKey({
      sessionId: 'session-1',
      messageIndex: 2,
      attachmentIndex: 3,
      url: dataUrl
    })

    recordAutoSavedChatImageKey(key)

    expect(hasAutoSavedChatImageKey(key)).toBe(true)
    expect(key).toContain('session-1:m2:a3:')
    expect(key).not.toContain(dataUrl)
    expect([...autoSavedChatImageTracker]).toEqual([key])
    expect([...autoSavedChatImageTracker].some((storedKey) => storedKey.includes(dataUrl))).toBe(
      false
    )
  })

  it('compacts legacy raw url inputs and enforces the cache bound', () => {
    const firstUrl = 'data:image/png;base64,first-image'
    autoSavedChatImageTracker.add(firstUrl)

    expect(autoSavedChatImageTracker.has(firstUrl)).toBe(true)
    expect([...autoSavedChatImageTracker].some((storedKey) => storedKey.includes(firstUrl))).toBe(
      false
    )

    for (let index = 0; index < AUTO_SAVED_CHAT_IMAGE_TRACKER_LIMIT + 1; index += 1) {
      autoSavedChatImageTracker.add(`data:image/png;base64,image-${index}`)
    }

    expect(autoSavedChatImageTracker.size).toBe(AUTO_SAVED_CHAT_IMAGE_TRACKER_LIMIT)
    expect(autoSavedChatImageTracker.has(firstUrl)).toBe(false)
    expect(
      [...autoSavedChatImageTracker].every((storedKey) => !storedKey.startsWith('data:'))
    ).toBe(true)
  })
})

it('dispatches scoped run detail only when the accepted lifecycle status changes', () => {
  const run = { scope: 'project.lifecycle', sessionId: 'session', runId: 'run' }
  const event = { ...run, status: 'waiting-tool' as const, timestamp: 123 }
  const listener = vi.fn()
  window.addEventListener(CHAT_PAGE_RUN_LIFECYCLE_EVENT, listener)
  try {
    startScopedChatPageRun(run)
    expect(emitChatPageRunLifecycleEvent(event)?.status).toBe(event.status)
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: event }))
    expect(emitChatPageRunLifecycleEvent({ ...event, timestamp: 124 })?.status).toBe(event.status)
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener(CHAT_PAGE_RUN_LIFECYCLE_EVENT, listener)
    clearScopedChatPageRunLifecycles(run.scope)
  }
})

describe('external loading session ids', () => {
  it('merges persisted, active, and external loading session ids for the same scope', () => {
    localStorage.setItem(
      scopedStorageKey(STORAGE_KEY_LOADING_IDS, 'project.agent-1'),
      JSON.stringify(['session-a'])
    )
    updateScopedActiveLoadingSessionId('project.agent-1', 'session-b', true)
    updateScopedExternalLoadingSessionId('project.agent-1', 'session-c', true)
    updateScopedExternalLoadingSessionId('project.agent-1', 'session-a', true)

    expect(readScopedLoadingSessionIds('project.agent-1')).toEqual([
      'session-a',
      'session-b',
      'session-c'
    ])
  })

  it('adds and removes active loading session ids without touching other scopes', () => {
    expect(updateScopedActiveLoadingSessionId('project.agent-1', 'session-a', true)).toEqual([
      'session-a'
    ])
    expect(readScopedActiveLoadingSessionIds('project.agent-1')).toEqual(['session-a'])

    updateScopedActiveLoadingSessionId('project.agent-2', 'session-b', true)
    expect(readScopedActiveLoadingSessionIds('project.agent-2')).toEqual(['session-b'])

    expect(updateScopedActiveLoadingSessionId('project.agent-1', 'session-a', false)).toEqual([])
    expect(readScopedActiveLoadingSessionIds('project.agent-1')).toEqual([])
    expect(readScopedActiveLoadingSessionIds('project.agent-2')).toEqual(['session-b'])
  })

  it('adds and removes external loading session ids without touching other scopes', () => {
    expect(updateScopedExternalLoadingSessionId('project.agent-1', 'session-a', true)).toEqual([
      'session-a'
    ])
    expect(readScopedExternalLoadingSessionIds('project.agent-1')).toEqual(['session-a'])

    updateScopedExternalLoadingSessionId('project.agent-2', 'session-b', true)
    expect(readScopedExternalLoadingSessionIds('project.agent-2')).toEqual(['session-b'])

    expect(updateScopedExternalLoadingSessionId('project.agent-1', 'session-a', false)).toEqual([])
    expect(readScopedExternalLoadingSessionIds('project.agent-1')).toEqual([])
    expect(readScopedExternalLoadingSessionIds('project.agent-2')).toEqual(['session-b'])
  })

  it('drops legacy persisted external loading ids when reading a scope', () => {
    localStorage.setItem(
      scopedStorageKey(STORAGE_KEY_EXTERNAL_LOADING_IDS, 'project.agent-legacy'),
      JSON.stringify(['stale-session'])
    )

    expect(readScopedExternalLoadingSessionIds('project.agent-legacy')).toEqual([])
    expect(
      localStorage.getItem(
        scopedStorageKey(STORAGE_KEY_EXTERNAL_LOADING_IDS, 'project.agent-legacy')
      )
    ).toBeNull()
  })
})
