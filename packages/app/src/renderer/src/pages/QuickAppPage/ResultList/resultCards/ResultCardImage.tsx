import { ConfigUtils } from '@shared/config/configUtils'
import { ResultCardComponent, ResultCardProps } from './types'
import ResultCardLayout from './components/ResultCardLayout'
import ResultIconButtonBase from './components/ResultIconButtonBase'
import ArrowOutward from '@mui/icons-material/ArrowOutward'
import DownloadOutlined from '@mui/icons-material/DownloadOutlined'
import SendOutlined from '@mui/icons-material/SendOutlined'
import { downloadFile, extractWorkflowFromImage } from '@renderer/utils/fileUtils'
import { api } from '@renderer/utils/windowUtils'
import ZoomInOutlined from '@mui/icons-material/ZoomInOutlined'
import { useState, useEffect } from 'react'
import ModalLayout from '@renderer/components/ModalLayout'
import ImageViewer from '@renderer/components/ImageCanvas/ImageViewer'
import { useTranslation } from 'react-i18next'
import { useMessage } from '@renderer/hooks/useMessage'
import { Menu, MenuItem } from '@mui/material'

import { useQAppContext } from '../../components/QAppContext'
import { compareWorkflows } from '@renderer/utils/qappUtils'
import { resolveImportedWorkflow } from '@renderer/utils/resolveImportedWorkflow'
import { INTERNAL_IMAGE_DRAG_PREFIX, QAPP_IMAGE_DRAG_MIME } from '@renderer/utils/droppedImageUtils'
import { resolveProjectResourceDir } from '@renderer/utils/projectResourcePaths'
import { createAutoSaveFileName } from './autoSaveTracker'
import { comfyResultAutoSaveClaims } from '@renderer/store/comfyResultResources'

const getPositiveImageDimension = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

const isLocalMediaUrl = (value: string) => value.trim().startsWith('local-media://')

const loadResultBlob = async (result: ResultCardProps<'image'>['result']): Promise<Blob> => {
  if (result.sourceBlob) return result.sourceBlob
  const response = await fetch(result.objectUrl)
  if (response.ok === false) throw new Error(`Failed to load image (${response.status})`)
  return response.blob()
}

const ResultCardImage: ResultCardComponent<'image'> = ({
  result,
  index,
  config,
  buildEnv,
  autoSave = true,
  resultListMethods
}: ResultCardProps<'image'>) => {
  const { t } = useTranslation()
  const { notifySuccess, notifyError } = useMessage()
  const configUtils = new ConfigUtils(config, buildEnv, window.path)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [contextMenu, setContextMenu] = useState<{
    mouseX: number
    mouseY: number
  } | null>(null)
  const { setWorkflow, setQAppCfg, setFormStateValue, qAppCfg } = useQAppContext()
  const isDraggableResult = Boolean(result.objectUrl && result.objectUrl.trim())
  const resultSourceWidth = getPositiveImageDimension(result.sourceWidth)
  const resultSourceHeight = getPositiveImageDimension(result.sourceHeight)
  const resultAspectRatio =
    resultSourceWidth && resultSourceHeight
      ? `${resultSourceWidth} / ${resultSourceHeight}`
      : undefined

  useEffect(() => {
    // 自动保存逻辑
    if (!autoSave || !result.objectUrl || !comfyResultAutoSaveClaims.claim(result.id)) return

    const autoSaveImage = async () => {
      try {
        const fileName = createAutoSaveFileName('.png')

        const response = await fetch(result.objectUrl)
        const blob = await response.blob()
        const arrayBuffer = await blob.arrayBuffer()
        const data = new Uint8Array(arrayBuffer)

        const targetDir = resolveProjectResourceDir({
          config: { download_dir: config.download_dir },
          segments: ['.AutoSave', 'QuickApp', 'Images']
        })

        const res = await api().svcHyper.saveImageToDir({
          data,
          fileName,
          dir: targetDir
        })
        console.log(`[AutoSave] Quick app image saved to ${res.savedPath}`)
      } catch (error) {
        comfyResultAutoSaveClaims.release(result.id)
        console.error('[AutoSave] Failed to save quick app image:', error)
      }
    }

    autoSaveImage()
  }, [autoSave, result.id, result.objectUrl, result.projectId, config.download_dir])

  const handleCopyImage = async () => {
    try {
      const blob = await loadResultBlob(result)
      const arrayBuffer = await blob.arrayBuffer()
      const res = await api().svcHyper.writeImageToClipboard({ data: new Uint8Array(arrayBuffer) })
      if (res.success) {
        notifySuccess(t('quickapp.results.copy_success'))
      } else {
        throw new Error('Native clipboard write returned false')
      }
    } catch (error) {
      console.error('Failed to copy image:', error)
      notifyError(t('quickapp.results.copy_failed'))
    }
  }

  // 比较两个工作流是否匹配（模糊匹配，跳过动态 LoRA 节点）
  const handleLoadQApp = async () => {
    try {
      setContextMenu(null)
      const workflowData = await extractWorkflowFromImage(result.objectUrl, result.promptId)

      if (!workflowData) {
        notifyError(t('quickapp.results.extract_workflow_failed'))
        return
      }

      const resolved = await resolveImportedWorkflow(workflowData.workflow)
      if (!resolved.workflow) {
        notifyError(t('quickapp.results.invalid_workflow'))
        return
      }

      // Check if workflow contains embedded qAppKey (saved when generating)
      const embeddedQAppKey = (resolved.workflow as Record<string, unknown>).__qAppKey__ as
        string | undefined
      if (embeddedQAppKey) {
        // Use embedded qAppKey directly
        window.dispatchEvent(
          new CustomEvent('qapp:switch', {
            detail: { qAppKey: embeddedQAppKey, workflow: resolved.workflow }
          })
        )
        setWorkflow(resolved.workflow)
        if (resolved.isAppMode) {
          setQAppCfg(resolved.cfg)
        }
        return
      }

      // Fallback: 尝试匹配现有的快应用
      try {
        const qAppList = await api().svcQApp.listQAppCfgs({})

        // 递归查找所有快应用
        const findAllQApps = (items: typeof qAppList.qApps): string[] => {
          const keys: string[] = []
          for (const item of items) {
            if (!item.isDirectory) {
              keys.push(item.key)
            }
            if (item.children) {
              keys.push(...findAllQApps(item.children))
            }
          }
          return keys
        }

        const allQAppKeys = findAllQApps(qAppList.qApps)

        // 尝试匹配工作流
        let matchedKey: string | null = null
        for (const key of allQAppKeys) {
          try {
            const qAppData = await api().svcQApp.getQAppCfg({ key })
            if (compareWorkflows(resolved.workflow, qAppData.workflow)) {
              matchedKey = key
              break
            }
          } catch {
            // 忽略单个快应用加载失败
            continue
          }
        }

        if (matchedKey) {
          // 找到匹配的快应用，触发切换事件
          window.dispatchEvent(
            new CustomEvent('qapp:switch', {
              detail: { qAppKey: matchedKey, workflow: resolved.workflow }
            })
          )
          // 加载工作流到当前上下文（用于设计模式）
          setWorkflow(resolved.workflow)
          if (resolved.isAppMode) {
            setQAppCfg(resolved.cfg)
          }
        } else {
          // 没有找到匹配的快应用，只加载工作流
          setWorkflow(resolved.workflow)
          if (resolved.isAppMode) {
            setQAppCfg(resolved.cfg)
          }
        }
      } catch (error) {
        // 如果匹配过程失败，仍然加载工作流
        console.error('Failed to match a quick app:', error)
        setWorkflow(resolved.workflow)
        if (resolved.isAppMode) {
          setQAppCfg(resolved.cfg)
        }
      }
    } catch (error) {
      console.error('Failed to load quick app:', error)
      notifyError(
        t('quickapp.results.load_qapp_failed', {
          error: error instanceof Error ? error.message : String(error)
        })
      )
    }
  }

  const handleContextMenu = (event: React.MouseEvent) => {
    event.preventDefault()
    setContextMenu(
      contextMenu === null
        ? {
            mouseX: event.clientX + 2,
            mouseY: event.clientY - 6
          }
        : null
    )
  }

  const handleCloseContextMenu = () => {
    setContextMenu(null)
  }

  const handleSendToPhotoshop = async () => {
    try {
      // 将 blob URL 转换为 base64
      const blob = await loadResultBlob(result)
      const reader = new FileReader()
      const dataUrl = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = reject
        reader.readAsDataURL(blob)
      })

      const res = await api().svcPhotoshop.sendImageToPhotoshop({
        imageUrl: dataUrl,
        fileName: `comfyui-image-${index + 1}.png`
      })

      if (res.success) {
        notifySuccess(t('quickapp.results.sent_to_photoshop'))
      } else {
        notifyError(
          t('quickapp.results.send_to_photoshop_failed', {
            error: res.error || t('quickapp.results.unknown_error')
          })
        )
      }
    } catch (error) {
      console.error('Failed to send to the current Photoshop document:', error)
      notifyError(
        t('quickapp.results.send_to_photoshop_failed', {
          error: error instanceof Error ? error.message : String(error)
        })
      )
    }
  }

  return (
    <ResultCardLayout
      result={result}
      resultListMethods={resultListMethods}
      deleteButtonTooltip={t('quickapp.results.delete_image')}
      tr={[
        <ResultIconButtonBase
          key="download"
          tooltip={t('quickapp.results.download_image')}
          onClick={async () => {
            try {
              let downloadDir = config.download_dir

              // 如果没有设置过下载目录，弹出文件夹选择器
              if (!downloadDir) {
                const result2 = await api().svcDialog.showOpenDialog({
                  title: t('image.select_save_directory'),
                  properties: ['openDirectory']
                })
                if (result2.canceled || !result2.filePaths?.length) return
                downloadDir = result2.filePaths[0]
              }

              const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
              const fileName = `${t('quickapp.results.generated_image')}_${timestamp}.png`
              const blob = await loadResultBlob(result)
              const arrayBuffer = await blob.arrayBuffer()
              const data = new Uint8Array(arrayBuffer)
              const res = await api().svcHyper.saveImageToDir({ data, fileName, dir: downloadDir })
              console.log(`[Download] Saved to ${res.savedPath}`)
            } catch (error) {
              console.error('Failed to save image:', error)
              notifyError(
                t('quickapp.results.save_failed', {
                  error: error instanceof Error ? error.message : String(error)
                })
              )
            }
          }}
          Icon={DownloadOutlined}
        />
      ]}
      br={[
        <ResultIconButtonBase
          key="preview"
          tooltip={t('quickapp.results.preview_image')}
          onClick={() => {
            if (resultListMethods?.openImagePreview) {
              resultListMethods.openImagePreview(result.objectUrl)
            } else {
              setPreviewOpen(true)
            }
          }}
          Icon={ZoomInOutlined}
        />,
        <ResultIconButtonBase
          key="photoshop"
          tooltip={t('quickapp.results.send_to_photoshop')}
          onClick={handleSendToPhotoshop}
          Icon={SendOutlined}
        />,
        configUtils.getOutputDir() && (
          <ResultIconButtonBase
            key="open"
            tooltip={t('quickapp.results.open_location')}
            onClick={() =>
              api().svcShell.showItemInFolder(
                window.path.join(
                  configUtils.getOutputDir(),
                  result.fileItem.subfolder ?? '',
                  result.fileItem.filename ?? ''
                )
              )
            }
            Icon={ArrowOutward}
          />
        )
      ]}
    >
      <img
        src={result.objectUrl}
        alt={`${t('quickapp.results.generated_image')} ${index + 1}`}
        draggable={isDraggableResult}
        onDragStart={(e) => {
          if (!isDraggableResult) {
            e.preventDefault()
            return
          }
          // 携带图片URL和promptId，供拖放目标提取工作流
          const sourceWidth =
            resultSourceWidth ?? getPositiveImageDimension(e.currentTarget.naturalWidth)
          const sourceHeight =
            resultSourceHeight ?? getPositiveImageDimension(e.currentTarget.naturalHeight)
          if (result.sourceBlob && typeof File !== 'undefined') {
            const dragFileName = result.fileItem.filename || 'quickapp-image.png'
            const dragSourceFile =
              result.sourceBlob instanceof File && result.sourceBlob.name === dragFileName
                ? result.sourceBlob
                : new File([result.sourceBlob], dragFileName, {
                    type: result.sourceBlob.type || 'image/png'
                  })
            e.dataTransfer.items?.add?.(dragSourceFile)
          }
          const payload = JSON.stringify({
            objectUrl: result.objectUrl,
            promptId: result.promptId,
            fileItem: result.fileItem,
            ...(sourceWidth ? { sourceWidth } : {}),
            ...(sourceHeight ? { sourceHeight } : {})
          })
          e.dataTransfer.setData(QAPP_IMAGE_DRAG_MIME, payload)
          e.dataTransfer.setData('text/plain', `${INTERNAL_IMAGE_DRAG_PREFIX}${payload}`)
          e.dataTransfer.setData('text/uri-list', result.objectUrl)
          e.dataTransfer.effectAllowed = 'copy'
        }}
        width={resultSourceWidth}
        height={resultSourceHeight}
        style={{
          width: '100%',
          height: 'auto',
          minHeight: '100px',
          display: 'block',
          cursor: 'default',
          ...(resultAspectRatio ? { aspectRatio: resultAspectRatio } : {})
        }}
        onContextMenu={handleContextMenu}
      />
      <Menu
        open={contextMenu !== null}
        onClose={handleCloseContextMenu}
        anchorReference="anchorPosition"
        anchorPosition={
          contextMenu !== null ? { top: contextMenu.mouseY, left: contextMenu.mouseX } : undefined
        }
      >
        <MenuItem onClick={handleCopyImage}>{t('quickapp.results.copy_image')}</MenuItem>
        <MenuItem onClick={handleSendToPhotoshop}>
          {t('quickapp.results.send_to_photoshop')}
        </MenuItem>
        <MenuItem onClick={handleLoadQApp}>{t('quickapp.results.load_qapp')}</MenuItem>
      </Menu>
      {previewOpen && (
        <ModalLayout
          open={!!previewOpen}
          setOpen={(open) => setPreviewOpen(open ? previewOpen : false)}
          buttonText=""
          noButton
        >
          <ImageViewer imageUrl={result.objectUrl} />
        </ModalLayout>
      )}
    </ResultCardLayout>
  )
}

export default ResultCardImage
