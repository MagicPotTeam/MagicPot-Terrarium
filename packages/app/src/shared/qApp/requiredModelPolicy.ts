/**
 * Path policy for the requiredModels entries of a quick app.
 *
 * Quick apps are shared as .mpqapp packages, so these entries are untrusted input: the
 * missing-models callout creates `<root>/<dir>` and downloads `url` to `<root>/<dir>/<name>`,
 * where root is the ComfyUI folder or the embedded Python home. These checks keep that write
 * inside the root, limit it to model and data file types, and keep it out of the folders whose
 * files Python or ComfyUI-Manager run at the next start. They close the arbitrary-location file
 * write; they do not make an imported quick app safe to run.
 *
 * Pure string checks with no Node `path` import, because this module also runs in the renderer.
 */

export type RequiredModelPolicyResult =
  | { ok: true }
  | {
      ok: false
      /** Developer-facing explanation that names the offending value. */
      reason: string
      /**
       * True when the entry could place a file outside the model folders or drop a file that
       * something would run: a traversal, absolute, drive or UNC dir, a Windows short-name
       * (8.3) folder, a Python packages folder, a ComfyUI user or ComfyUI-Manager folder, a .pth
       * file outside the model folders, or a file type outside the allowlist. Packages with such an entry are refused at import.
       * False for a malformed but harmless entry, which is only skipped when missing models are
       * listed.
       */
      unsafe: boolean
    }

/** Model and data file types a quick app may download, compared case-insensitively. */
export const REQUIRED_MODEL_FILE_EXTENSIONS: readonly string[] = Object.freeze([
  '.safetensors',
  '.sft',
  '.ckpt',
  '.pt',
  '.pth',
  '.bin',
  '.gguf',
  '.onnx',
  '.pkl',
  '.npy',
  '.npz',
  '.model',
  '.tflite',
  '.engine',
  '.yaml',
  '.yml',
  '.json',
  '.txt'
])

const allowedExtensions = new Set(REQUIRED_MODEL_FILE_EXTENSIONS)

/** Python runs the .pth files it finds in these folders at startup. */
const pythonPackageDirs = new Set(['site-packages', 'dist-packages'])

/**
 * ComfyUI-Manager folders, at any depth. At each ComfyUI start the Manager runs the commands
 * listed in startup-scripts/install-scripts.txt and restores startup-scripts/
 * restore-snapshot.json; its own folder holds the settings for what it installs.
 */
const comfyManagerDirs = new Set(['startup-scripts', 'comfyui-manager', 'comfyui_manager'])

/**
 * ComfyUI's user folder, as the first segment. It holds settings and ComfyUI-Manager state
 * (user/__manager, user/default/ComfyUI-Manager), never a model.
 */
const comfyUserDir = 'user'

/**
 * First segments below the ComfyUI folder where a .pth file can only be model weights. On
 * Windows, Python also runs the .pth files in its prefix folder (a venv root such as '.venv'),
 * so a .pth anywhere else under the ComfyUI folder is refused. The portable home is not a
 * Python environment, so a .pth may go anywhere below it.
 */
const pthModelRoots = new Set(['models', 'custom_nodes'])

/**
 * A Windows 8.3 short name such as 'COMFYU~1' or 'LORAS~1': '~' then a digit. It can stand for
 * any long folder name (custom_nodes/COMFYU~1/STARTU~1 opens custom_nodes/ComfyUI-Manager/
 * startup-scripts), so the folder rules above cannot see through it. Git refuses 'GIT~1' for the
 * same reason.
 */
const windowsShortNameAlias = /~\d/

const windowsDeviceName =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i

const reservedChars = /[<>:"|?*]/

const ok = (): RequiredModelPolicyResult => ({ ok: true })

const fail = (reason: string, unsafe: boolean): RequiredModelPolicyResult => ({
  ok: false,
  reason,
  unsafe
})

const hasControlChar = (value: string): boolean =>
  Array.from(value).some((char) => {
    const code = char.charCodeAt(0)
    return code < 32 || code === 127
  })

/** Windows drops trailing dots and spaces from a path segment. */
const stripTrailingDotsAndSpaces = (value: string): string => value.replace(/[. ]+$/, '')

/** CON, NUL, COM1 and the rest name devices on Windows, with or without an extension. */
const isWindowsDeviceName = (segment: string): boolean =>
  windowsDeviceName.test(stripTrailingDotsAndSpaces(segment.split('.')[0]))

/**
 * Checks a requiredModels `dir`: a relative folder below the root. Backslashes count as
 * separators. Dot-prefixed folders such as '.transparent-background' are fine; a trailing
 * separator ('models/unet/') is ignored. ComfyUI's user folder and ComfyUI-Manager folders are
 * refused, because files there are run or acted on at the next ComfyUI start, and so is any
 * folder name that looks like a Windows short name ('COMFYU~1'), which could stand for one.
 */
export function checkRequiredModelDir(dir: unknown): RequiredModelPolicyResult {
  if (typeof dir !== 'string') {
    return fail('dir must be a string.', false)
  }

  const normalized = dir.replace(/\\/g, '/')
  if (normalized.startsWith('//')) {
    return fail(`dir "${dir}" is a network (UNC) path.`, true)
  }
  if (normalized.startsWith('/')) {
    return fail(`dir "${dir}" is an absolute path.`, true)
  }
  if (/^[a-z]:/i.test(normalized)) {
    return fail(`dir "${dir}" starts with a drive letter.`, true)
  }
  if (normalized.includes(':')) {
    return fail(`dir "${dir}" contains ":".`, true)
  }

  const relativeDir = normalized.replace(/\/+$/, '')
  if (!relativeDir.trim()) {
    return fail('dir is empty; a model cannot go at the top of the folder.', false)
  }

  const segments = relativeDir.split('/')
  for (const segment of segments) {
    // '.' and '..' leave the folder, and Windows may reduce '...' or '.. ' to one of them.
    if (segment.includes('.') && /^[. ]+$/.test(segment)) {
      return fail(`dir "${dir}" contains the folder "${segment}".`, true)
    }
    if (windowsShortNameAlias.test(segment)) {
      return fail(
        `dir "${dir}" contains "${segment}", which looks like a Windows short (8.3) name.`,
        true
      )
    }
    const folderName = stripTrailingDotsAndSpaces(segment).toLowerCase()
    if (pythonPackageDirs.has(folderName)) {
      return fail(`dir "${dir}" points into a Python packages folder.`, true)
    }
    if (comfyManagerDirs.has(folderName)) {
      return fail(`dir "${dir}" points into a ComfyUI-Manager folder.`, true)
    }
  }
  if (stripTrailingDotsAndSpaces(segments[0]).toLowerCase() === comfyUserDir) {
    return fail(`dir "${dir}" points into the ComfyUI user folder.`, true)
  }
  for (const segment of segments) {
    if (!segment.trim()) {
      return fail(`dir "${dir}" contains an empty folder name.`, false)
    }
    if (reservedChars.test(segment) || hasControlChar(segment)) {
      return fail(`dir "${dir}" contains a character that is not allowed in a folder name.`, false)
    }
    if (/[. ]$/.test(segment)) {
      return fail(`dir "${dir}" has a folder name that ends with a dot or a space.`, false)
    }
    if (isWindowsDeviceName(segment)) {
      return fail(`dir "${dir}" uses the reserved Windows name "${segment}".`, false)
    }
  }

  return ok()
}

/** The normalisation main applies to a download filename: trim, drop trailing dots and spaces. */
export function normalizeRequiredModelFileName(name: string): string {
  return stripTrailingDotsAndSpaces(name.trim())
}

/** Lower-case extension of the normalised name, '' when there is none. */
export function getRequiredModelFileExtension(name: string): string {
  const baseName = normalizeRequiredModelFileName(name).split(/[\\/]/).pop() ?? ''
  const dotIndex = baseName.lastIndexOf('.')
  return dotIndex > 0 ? baseName.slice(dotIndex).toLowerCase() : ''
}

/** True when the normalised name ends in an allowlisted model or data file type. */
export function isAllowedRequiredModelFileName(name: string): boolean {
  return allowedExtensions.has(getRequiredModelFileExtension(name))
}

/** Checks a requiredModels `name`: one plain file name with an allowlisted extension. */
export function checkRequiredModelName(name: unknown): RequiredModelPolicyResult {
  if (typeof name !== 'string') {
    return fail('name must be a string.', false)
  }

  const normalized = normalizeRequiredModelFileName(name)
  if (!normalized) {
    return fail('name is empty.', false)
  }
  if (!isAllowedRequiredModelFileName(normalized)) {
    const extension = getRequiredModelFileExtension(normalized) || 'none'
    return fail(`name "${name}" has a file type (${extension}) that is not a model file.`, true)
  }
  if (/[\\/]/.test(normalized)) {
    return fail(`name "${name}" must be a file name, not a path.`, false)
  }
  if (reservedChars.test(normalized) || hasControlChar(normalized)) {
    return fail(`name "${name}" contains a character that is not allowed in a file name.`, false)
  }
  if (isWindowsDeviceName(normalized)) {
    return fail(`name "${name}" uses a reserved Windows name.`, false)
  }

  return ok()
}

type RequiredModelEntryFields = { baseDir?: unknown; dir?: unknown; name?: unknown }

/**
 * A .pth file is model weights in the model folders, but Python runs the .pth files of its
 * environment folders at startup. Below the ComfyUI folder one may only go under models/ or
 * custom_nodes/; any baseDir other than 'portableHome' means the ComfyUI folder.
 */
function checkPthLocation(entry: RequiredModelEntryFields): RequiredModelPolicyResult {
  if (
    entry.baseDir === 'portableHome' ||
    typeof entry.dir !== 'string' ||
    typeof entry.name !== 'string' ||
    getRequiredModelFileExtension(entry.name) !== '.pth'
  ) {
    return ok()
  }

  const firstSegment = entry.dir.replace(/\\/g, '/').split('/')[0]
  if (pthModelRoots.has(stripTrailingDotsAndSpaces(firstSegment).toLowerCase())) {
    return ok()
  }
  return fail(
    `name "${entry.name}" is a .pth file in dir "${entry.dir}"; Python can run a .pth file at ` +
      'startup, so one may only go under models/ or custom_nodes/.',
    true
  )
}

/**
 * Checks one requiredModels entry (dir, name and where a .pth file goes). An unsafe problem is
 * reported ahead of a merely malformed one, so an import is refused whenever any part is unsafe.
 */
export function checkRequiredModelEntry(model: unknown): RequiredModelPolicyResult {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    return fail('A required model entry must be an object.', false)
  }

  const entry = model as RequiredModelEntryFields
  const results = [
    checkRequiredModelDir(entry.dir),
    checkRequiredModelName(entry.name),
    checkPthLocation(entry)
  ]
  return (
    results.find((result) => !result.ok && result.unsafe) ??
    results.find((result) => !result.ok) ??
    ok()
  )
}
