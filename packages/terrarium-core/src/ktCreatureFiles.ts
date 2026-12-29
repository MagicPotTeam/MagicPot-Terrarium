import fs from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'

type SourceFileNode = Readonly<{
  kind: 'file'
  data: Buffer
}>

type SourceDirNode = Readonly<{
  kind: 'directory'
  children: Map<string, SourceNode>
}>

type SourceNode = SourceFileNode | SourceDirNode

type TreeEntry = Readonly<{ kind: 'directory' }> | Readonly<{ kind: 'file'; data: Buffer }>

const REQUIRED_SOURCE_FILES = ['config.yaml', 'magicpot_gate.py']

/** Another program may hold a file for a moment, as a scanner of viruses does. */
const READ_AGAIN_MS = [50, 200, 800]
const HELD_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE'])

function errorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The file operation, tried again while the file is held. Only the operation: what it found, such
 * as other content, a file too many or a link, is told at once.
 */
async function patiently<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const wait = READ_AGAIN_MS[attempt]
      if (wait === undefined || !HELD_CODES.has(errorCode(error) ?? '')) throw error
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

function pathError(action: string, targetPath: string, error?: unknown): Error {
  const detail = error === undefined ? '' : `: ${errorMessage(error)}`
  return new Error(`${action} failed for ${targetPath}${detail}`)
}

function requireText(value: string, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required.`)
  }
  return value
}

async function lstatPath(targetPath: string): Promise<Stats | null> {
  try {
    return await patiently(() => fs.lstat(targetPath))
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw pathError('Inspect path', targetPath, error)
  }
}

async function readdirPath(dirPath: string): Promise<string[]> {
  try {
    return await patiently(() => fs.readdir(dirPath))
  } catch (error) {
    throw pathError('Read directory', dirPath, error)
  }
}

async function readFileAt(filePath: string): Promise<Buffer> {
  try {
    return await patiently(() => fs.readFile(filePath))
  } catch (error) {
    throw pathError('Read file', filePath, error)
  }
}

async function writeFileAt(filePath: string, data: Buffer): Promise<void> {
  try {
    await patiently(() => fs.writeFile(filePath, data))
  } catch (error) {
    throw pathError('Write file', filePath, error)
  }
}

async function mkdirAt(dirPath: string, recursive: boolean): Promise<void> {
  try {
    await patiently(() => fs.mkdir(dirPath, { recursive }))
  } catch (error) {
    throw pathError('Create directory', dirPath, error)
  }
}

async function unlinkAt(filePath: string): Promise<void> {
  try {
    await patiently(() => fs.unlink(filePath))
  } catch (error) {
    throw pathError('Remove file', filePath, error)
  }
}

async function rmdirAt(dirPath: string): Promise<void> {
  try {
    await patiently(() => fs.rmdir(dirPath))
  } catch (error) {
    throw pathError('Remove directory', dirPath, error)
  }
}

/** A link to a folder is removed as a folder where unlink says no. */
async function unlinkOrRmdir(linkPath: string): Promise<void> {
  try {
    await fs.unlink(linkPath)
  } catch (error) {
    const code = errorCode(error)
    if (code !== 'EPERM' && code !== 'EISDIR' && code !== 'ENOTEMPTY') throw error
    await fs.rmdir(linkPath)
  }
}

async function removeLinkAt(linkPath: string): Promise<void> {
  try {
    await patiently(() => unlinkOrRmdir(linkPath))
  } catch (error) {
    throw pathError('Remove link', linkPath, error)
  }
}

function nextKey(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}/${name}`
}

async function readSourceDirectory(
  dirPath: string,
  entries: Map<string, TreeEntry>,
  prefix: string
): Promise<SourceDirNode> {
  const names = await readdirPath(dirPath)
  names.sort()
  const children = new Map<string, SourceNode>()
  for (const name of names) {
    const entryPath = path.join(dirPath, name)
    const stats = await lstatPath(entryPath)
    if (stats === null) {
      throw new Error(`Source entry disappeared: ${entryPath}`)
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Source entry is a symbolic link: ${entryPath}`)
    }
    const isDirectory = stats.isDirectory()
    const isFile = stats.isFile()
    if (!isDirectory && !isFile) {
      throw new Error(`Source entry is not a regular file or directory: ${entryPath}`)
    }
    if (name === '__pycache__' || name.endsWith('.pyc')) {
      continue
    }
    if (isDirectory) {
      const key = nextKey(prefix, name)
      entries.set(key, { kind: 'directory' })
      const child = await readSourceDirectory(entryPath, entries, key)
      children.set(name, child)
    } else {
      const data = await readFileAt(entryPath)
      const key = nextKey(prefix, name)
      entries.set(key, { kind: 'file', data })
      children.set(name, { kind: 'file', data })
    }
  }
  return { kind: 'directory', children }
}

async function readSourceTree(sourceDir: string): Promise<{
  root: SourceDirNode
  entries: Map<string, TreeEntry>
}> {
  const rootStats = await lstatPath(sourceDir)
  if (rootStats === null) {
    throw new Error(`Source directory does not exist: ${sourceDir}`)
  }
  if (rootStats.isSymbolicLink()) {
    throw new Error(`Source directory is a symbolic link: ${sourceDir}`)
  }
  if (!rootStats.isDirectory()) {
    throw new Error(`Source path is not a directory: ${sourceDir}`)
  }
  const entries = new Map<string, TreeEntry>()
  const root = await readSourceDirectory(sourceDir, entries, '')
  for (const requiredName of REQUIRED_SOURCE_FILES) {
    const requiredNode = root.children.get(requiredName)
    const requiredPath = path.join(sourceDir, requiredName)
    if (requiredNode === undefined || requiredNode.kind !== 'file') {
      throw new Error(`Required KT creature file is missing: ${requiredPath}`)
    }
  }
  return { root, entries }
}

async function readTargetTree(targetRoot: string): Promise<Map<string, TreeEntry>> {
  const entries = new Map<string, TreeEntry>()

  const walk = async (dirPath: string, prefix: string): Promise<void> => {
    const names = await readdirPath(dirPath)
    names.sort()
    for (const name of names) {
      const entryPath = path.join(dirPath, name)
      const stats = await lstatPath(entryPath)
      if (stats === null) {
        throw new Error(`Target entry disappeared during verification: ${entryPath}`)
      }
      if (stats.isSymbolicLink()) {
        throw new Error(`Unexpected link in target during verification: ${entryPath}`)
      }
      const key = nextKey(prefix, name)
      if (stats.isDirectory()) {
        entries.set(key, { kind: 'directory' })
        await walk(entryPath, key)
      } else if (stats.isFile()) {
        entries.set(key, { kind: 'file', data: await readFileAt(entryPath) })
      } else {
        throw new Error(`Unexpected special file in target during verification: ${entryPath}`)
      }
    }
  }

  const rootStats = await lstatPath(targetRoot)
  if (rootStats === null) {
    throw new Error(`Target directory disappeared during verification: ${targetRoot}`)
  }
  if (rootStats.isSymbolicLink()) {
    throw new Error(`Target directory became a link during verification: ${targetRoot}`)
  }
  if (!rootStats.isDirectory()) {
    throw new Error(`Target path is not a directory during verification: ${targetRoot}`)
  }
  await walk(targetRoot, '')
  return entries
}

function assertDeletionInside(targetRoot: string, candidatePath: string): void {
  const root = path.resolve(targetRoot)
  const candidate = path.resolve(candidatePath)
  const relative = path.relative(root, candidate)
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Refusing to delete outside the KT creature directory: ${candidatePath}`)
  }
}

async function removeTargetEntry(targetRoot: string, entryPath: string): Promise<void> {
  assertDeletionInside(targetRoot, entryPath)
  const stats = await lstatPath(entryPath)
  if (stats === null) return
  if (stats.isSymbolicLink()) {
    await removeLinkAt(entryPath)
    return
  }
  if (stats.isDirectory()) {
    const names = await readdirPath(entryPath)
    for (const name of names) {
      await removeTargetEntry(targetRoot, path.join(entryPath, name))
    }
    await rmdirAt(entryPath)
    return
  }
  await unlinkAt(entryPath)
}

async function createSourceNode(
  targetRoot: string,
  node: SourceNode,
  targetPath: string,
  relativePath: string
): Promise<void> {
  assertDeletionInside(targetRoot, targetPath)
  if (node.kind === 'file') {
    await writeFileAt(targetPath, node.data)
    return
  }
  await mkdirAt(targetPath, false)
  for (const [name, child] of node.children) {
    await createSourceNode(
      targetRoot,
      child,
      path.join(targetPath, name),
      nextKey(relativePath, name)
    )
  }
}

async function syncSourceDirectory(
  targetRoot: string,
  sourceDir: SourceDirNode,
  targetDir: string,
  relativePrefix: string
): Promise<void> {
  const names = await readdirPath(targetDir)
  names.sort()
  const present = new Set<string>()

  for (const name of names) {
    const entryPath = path.join(targetDir, name)
    const stats = await lstatPath(entryPath)
    if (stats === null) {
      continue
    }
    present.add(name)
    const sourceChild = sourceDir.children.get(name)
    const relativePath = nextKey(relativePrefix, name)

    if (stats.isSymbolicLink()) {
      await removeLinkAt(entryPath)
      if (sourceChild !== undefined) {
        await createSourceNode(targetRoot, sourceChild, entryPath, relativePath)
      }
      continue
    }

    if (sourceChild === undefined) {
      await removeTargetEntry(targetRoot, entryPath)
      continue
    }

    if (sourceChild.kind === 'directory') {
      if (stats.isDirectory()) {
        await syncSourceDirectory(targetRoot, sourceChild, entryPath, relativePath)
      } else {
        await removeTargetEntry(targetRoot, entryPath)
        await createSourceNode(targetRoot, sourceChild, entryPath, relativePath)
      }
      continue
    }

    if (stats.isDirectory()) {
      await removeTargetEntry(targetRoot, entryPath)
      await writeFileAt(entryPath, sourceChild.data)
      continue
    }

    if (stats.isFile()) {
      const current = await readFileAt(entryPath)
      if (!current.equals(sourceChild.data)) {
        await writeFileAt(entryPath, sourceChild.data)
      }
    } else {
      await removeTargetEntry(targetRoot, entryPath)
      await writeFileAt(entryPath, sourceChild.data)
    }
  }

  for (const [name, sourceChild] of sourceDir.children) {
    if (present.has(name)) continue
    const entryPath = path.join(targetDir, name)
    const relativePath = nextKey(relativePrefix, name)
    await createSourceNode(targetRoot, sourceChild, entryPath, relativePath)
  }
}

function compareTrees(
  sourceEntries: Map<string, TreeEntry>,
  targetEntries: Map<string, TreeEntry>,
  targetRoot: string
): void {
  const keys = [...new Set([...sourceEntries.keys(), ...targetEntries.keys()])]
  keys.sort()
  for (const key of keys) {
    const sourceEntry = sourceEntries.get(key)
    const targetEntry = targetEntries.get(key)
    const targetPath = path.join(targetRoot, ...key.split('/'))
    if (sourceEntry === undefined) {
      throw new Error(`KT creature verification found an extra target entry: ${targetPath}`)
    }
    if (targetEntry === undefined) {
      throw new Error(`KT creature verification found a missing target entry: ${targetPath}`)
    }
    if (sourceEntry.kind !== targetEntry.kind) {
      throw new Error(`KT creature verification found a type mismatch: ${targetPath}`)
    }
    if (sourceEntry.kind === 'file' && targetEntry.kind === 'file') {
      if (!sourceEntry.data.equals(targetEntry.data)) {
        throw new Error(`KT creature verification found different content: ${targetPath}`)
      }
    }
  }
}

/**
 * 返回 <userDataDir>/kt/creature，内容与随包的智能体完全一致，做不到就抛错。
 * 在 KT 启动前、新建对话前、恢复保存的对话前调用。
 */
export async function syncKtCreature(options: {
  sourceDir: string
  userDataDir: string
}): Promise<string> {
  const sourceDir = requireText(options.sourceDir, 'sourceDir')
  const userDataDir = requireText(options.userDataDir, 'userDataDir')

  const sourceTree = await readSourceTree(sourceDir)

  const ktDir = path.join(userDataDir, 'kt')
  const targetDir = path.join(ktDir, 'creature')
  const ktStats = await lstatPath(ktDir)
  if (ktStats !== null) {
    if (ktStats.isSymbolicLink()) {
      throw new Error(`Refusing to sync KT creature files through a link: ${ktDir}`)
    }
    if (!ktStats.isDirectory()) {
      throw new Error(`KT directory is not a directory: ${ktDir}`)
    }
  }
  const targetStats = await lstatPath(targetDir)
  if (targetStats !== null) {
    if (targetStats.isSymbolicLink()) {
      throw new Error(`Refusing to sync KT creature files through a link: ${targetDir}`)
    }
    if (!targetStats.isDirectory()) {
      throw new Error(`KT creature target is not a directory: ${targetDir}`)
    }
  }

  await mkdirAt(ktDir, true)
  if (targetStats === null) {
    await mkdirAt(targetDir, true)
  }

  await syncSourceDirectory(targetDir, sourceTree.root, targetDir, '')

  const verifiedSource = await readSourceTree(sourceDir)
  const verifiedTarget = await readTargetTree(targetDir)
  compareTrees(verifiedSource.entries, verifiedTarget, targetDir)

  return targetDir
}

/**
 * 只读核对 <userDataDir>/kt/creature：仍与随包的智能体完全一致返回 null，否则返回原因
 * （读不了也算）。给开画布轮次用：KT 自己恢复的对话不经过上面的重拷。
 */
export async function findKtCreatureChange(options: {
  sourceDir: string
  userDataDir: string
}): Promise<string | null> {
  try {
    const sourceTree = await readSourceTree(requireText(options.sourceDir, 'sourceDir'))
    const ktDir = path.join(requireText(options.userDataDir, 'userDataDir'), 'kt')
    if ((await lstatPath(ktDir))?.isSymbolicLink()) return `KT directory is a link: ${ktDir}`
    const targetDir = path.join(ktDir, 'creature')
    compareTrees(sourceTree.entries, await readTargetTree(targetDir), targetDir)
    return null
  } catch (error) {
    return errorMessage(error)
  }
}
