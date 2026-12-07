import i18next from 'i18next'

const QUICK_APP_FILE_EXTENSION = '.mpqapp'

// Still Chinese: QAppMenu passes this constant straight to notifyError. It moves to a getter that
// follows the UI language once QAppMenu can be changed (follow-up of I18N-02).
export const QUICK_APP_IMPORT_PROMPT = '请拖放带工作流的图片、从结果卡拖入的视频或 .mpqapp 文件'
export const QUICK_APP_WORKFLOW_EXTRACT_ERROR = '无法从拖入内容中提取快应用工作流信息'

const getFileLabel = (fileName: string): string => {
  const trimmed = fileName.trim()
  const lastDot = trimmed.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    return trimmed || 'unnamed file'
  }

  return trimmed.slice(lastDot).toLowerCase()
}

export const isQuickAppImportImageFile = (file: Pick<File, 'type'>): boolean =>
  file.type.startsWith('image/') && file.type !== 'image/svg+xml'

export const isQuickAppImportVideoFile = (file: Pick<File, 'type'>): boolean =>
  file.type.startsWith('video/')

export const isQuickAppBundleFile = (file: Pick<File, 'name'>): boolean =>
  file.name.toLowerCase().endsWith(QUICK_APP_FILE_EXTENSION)

export const getUnsupportedQuickAppDropMessage = (
  files: Array<Pick<File, 'name' | 'type'>>
): string | null => {
  if (files.length === 0) return null

  const unsupportedFiles = files.filter(
    (file) =>
      !isQuickAppBundleFile(file) &&
      !isQuickAppImportImageFile(file) &&
      !isQuickAppImportVideoFile(file)
  )

  if (unsupportedFiles.length === 0) {
    const droppedVideos = files.filter((file) => isQuickAppImportVideoFile(file))
    if (droppedVideos.length === 0) return null

    return i18next.t('qapp.execute.drop_root_external_video')
  }

  const labels = Array.from(new Set(unsupportedFiles.map((file) => getFileLabel(file.name))))
  const types = labels.join(', ')

  const droppedVideos = files.filter((file) => isQuickAppImportVideoFile(file))
  if (droppedVideos.length > 0) {
    return i18next.t('qapp.execute.drop_root_unsupported_external_video', { types })
  }

  return i18next.t('qapp.execute.drop_root_unsupported', { types })
}
