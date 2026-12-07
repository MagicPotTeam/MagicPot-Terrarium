import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Box, CircularProgress } from '@mui/material'
import { InputProps } from './InputProps'
import { api } from '@renderer/utils/windowUtils'
import { lazyWithRetry } from '@renderer/utils/lazyWithRetry'
import { FileItem } from '@shared/comfy/types'
import ModalLayout from '../ModalLayout'
import { fileItemToValue, valueToFileItem } from '@shared/comfy/funcs'
import BaseInputComfyImage from './BaseInputComfyImage'
import { useMessage } from '@renderer/hooks/useMessage'
import { useTranslation } from 'react-i18next'

// konva and react-konva (about 0.9 MB) load only when the mask editor is first opened.
const MaskEditor = lazyWithRetry(() => import('../ImageCanvas/MaskEditor'))

const drawMaskBlob = async (maskCanvas: HTMLCanvasElement) => {
  const tmpCanvas = document.createElement('canvas')
  tmpCanvas.width = maskCanvas.width
  tmpCanvas.height = maskCanvas.height
  const ctx = tmpCanvas.getContext('2d')
  if (!ctx) throw new Error('Failed to get context')
  ctx.drawImage(maskCanvas, 0, 0, maskCanvas.width, maskCanvas.height)
  const imageData = ctx.getImageData(0, 0, maskCanvas.width, maskCanvas.height)
  const data = imageData.data

  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 5 || data[i + 1] > 5 || data[i + 2] > 5) {
      // 有东西，应该作为蒙版外（被蒙住）
      data[i] = 0
      data[i + 1] = 0
      data[i + 2] = 0
      data[i + 3] = 0
    } else {
      data[i + 3] = 255 // 完全不透明
    }
  }
  ctx.globalCompositeOperation = 'source-over'
  ctx.putImageData(imageData, 0, 0)

  const dataUrl = tmpCanvas.toDataURL()
  const blob = await fetch(dataUrl).then((res) => res.blob())
  return blob
}

type InputComfyImageMaskProps = InputProps<string> & {
  placeholder: string
}

const InputComfyImageMask: React.FC<InputComfyImageMaskProps> = ({
  value,
  label,
  onChange,
  placeholder,
  Icon
}) => {
  const [internalValue, setInternalValue] = useState(value)
  const [isLoading, setIsLoading] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const previewUrlRef = useRef<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)

  const replacePreviewUrl = useCallback((nextUrl: string | null) => {
    const previousUrl = previewUrlRef.current
    previewUrlRef.current = nextUrl
    setPreviewUrl(nextUrl)
    if (previousUrl && previousUrl !== nextUrl) {
      URL.revokeObjectURL(previousUrl)
    }
  }, [])

  // 同步外部 value 变化到 internalValue
  useEffect(() => {
    setInternalValue((prev) => (prev === value ? prev : value))
  }, [value])

  const { notifyError } = useMessage()
  const { t } = useTranslation()

  const doUpload = async (file: File) => {
    setIsLoading(true)
    try {
      const arrayBuffer = await file.arrayBuffer()
      const uint8 = new Uint8Array(arrayBuffer)
      const res: FileItem = await api().svcComfy.uploadImage({
        fileItem: { filename: file.name, type: 'input' },
        image: uint8
      })
      const uploadedName = fileItemToValue(res)
      setInternalValue(uploadedName)
      onChange(uploadedName)
    } catch (error) {
      console.error('[InputComfyImageMask] Upload failed:', error)
      notifyError(
        t('input.image.load_failed', {
          error: error instanceof Error ? error.message : t('input.image.check_comfy_connection')
        })
      )
    } finally {
      setIsLoading(false)
    }
  }

  const handleClear = useCallback(() => {
    setModalOpen(false)
    setInternalValue('')
    onChange('')
    replacePreviewUrl(null)
  }, [onChange, replacePreviewUrl])

  useEffect(() => {
    let active = true
    ;(async () => {
      if (!internalValue) {
        replacePreviewUrl(null)
        return
      }
      try {
        const res = await api().svcComfy.getView(valueToFileItem(internalValue))
        if (!active) return
        const image: Uint8Array = res.result
        const blob = new Blob([image as BlobPart], { type: 'image/*' })
        const url = URL.createObjectURL(blob)
        if (!active) {
          URL.revokeObjectURL(url)
          return
        }
        replacePreviewUrl(url)
      } catch (error) {
        console.warn('[InputComfyImageMask] Failed to load image preview:', internalValue, error)
        if (active) {
          replacePreviewUrl(null)
        }
      }
    })()
    return () => {
      active = false
    }
  }, [internalValue, replacePreviewUrl])

  useEffect(
    () => () => {
      const url = previewUrlRef.current
      previewUrlRef.current = null
      if (url) URL.revokeObjectURL(url)
    },
    []
  )

  const doUploadMask = async (maskCanvas: HTMLCanvasElement) => {
    setIsLoading(true)
    try {
      const blob = await drawMaskBlob(maskCanvas)
      const res: FileItem = await api().svcComfy.uploadMask({
        fileItem: {
          filename: 'clipspace-mask-' + Date.now() + '.png',
          type: 'input',
          subfolder: 'clipspace'
        },
        mask: new Uint8Array(await blob.arrayBuffer()),
        original_ref: valueToFileItem(internalValue)
      })
      const uploadedName = fileItemToValue(res)
      setInternalValue(uploadedName)
      onChange(uploadedName)
    } finally {
      setIsLoading(false)
      setModalOpen(false)
    }
  }

  return (
    <BaseInputComfyImage
      label={label}
      Icon={Icon}
      placeholder={placeholder}
      internalValue={internalValue}
      isLoading={isLoading}
      previewUrl={previewUrl}
      doUpload={doUpload}
      onClear={handleClear}
      buttonSlot={
        previewUrl && (
          <ModalLayout buttonText="Open Mask Editor" open={modalOpen} setOpen={setModalOpen}>
            {/* Inside the modal, so loading the editor never suspends the surrounding panel. */}
            <Suspense
              fallback={
                <Box
                  sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                >
                  <CircularProgress size={24} />
                </Box>
              }
            >
              <MaskEditor
                imageUrl={previewUrl ?? ''}
                doSave={doUploadMask}
                doCancel={() => setModalOpen(false)}
              />
            </Suspense>
          </ModalLayout>
        )
      }
    />
  )
}

export default InputComfyImageMask
