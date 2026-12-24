import path from 'node:path'

const isInside = (folder: string, file: string): boolean => {
  const relative = path.relative(path.resolve(folder), file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Whether a path is, by its text, in the data or project folders the user chose. */
export async function isInChosenFolder(absolute: string): Promise<boolean> {
  const [{ getCurrentUserDataDirectoryState }, { getConfig }] = await Promise.all([
    import('../config/userDataDirectory'),
    import('../config/config')
  ])
  const { currentPath, projectRoot, autoSaveRoot } = getCurrentUserDataDirectoryState()
  return [currentPath, projectRoot, autoSaveRoot, getConfig().download_dir?.trim()].some(
    (folder) => !!folder && path.isAbsolute(folder) && isInside(folder, path.resolve(absolute))
  )
}
