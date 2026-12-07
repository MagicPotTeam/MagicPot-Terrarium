import { PROJECT_NAME_MAX_LENGTH } from '../pages/MainPage/projectStore'

export function isCanvasSceneFile(file: File): boolean {
  return /\.mpcanvas$/i.test(file.name)
}

/**
 * Whole code points of name while its UTF-16 length (what createProjectRecord checks) stays
 * within PROJECT_NAME_MAX_LENGTH, so a surrogate pair is never cut in half.
 */
function truncateProjectName(name: string): string {
  if (name.length <= PROJECT_NAME_MAX_LENGTH) return name
  let truncated = ''
  for (const codePoint of name) {
    if (truncated.length + codePoint.length > PROJECT_NAME_MAX_LENGTH) break
    truncated += codePoint
  }
  return truncated.trimEnd()
}

/** The project name for a dropped .mpcanvas file: its name without the extension, or fallback. */
export function getCanvasProjectName(fileName: string, fallback: string): string {
  const name = truncateProjectName(fileName.replace(/\.mpcanvas$/i, '').trim())
  return name || truncateProjectName(fallback.trim())
}
