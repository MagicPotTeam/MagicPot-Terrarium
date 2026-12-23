import path from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const { readFileSync, readdirSync } = await vi.importActual<typeof import('node:fs')>('node:fs')
const root = process.cwd()
const buildResourcesDir = path.join(root, 'packages/runtime-assets/build')
const builderDir = path.dirname(
  createRequire(import.meta.url).resolve('app-builder-lib/package.json')
)
const templatesDir = path.join(builderDir, 'templates/nsis')

// An update has to keep everything that is in the installation directory: the ComfyUI runtime and
// the models of the full package, and whatever the user keeps there.
// keep-install-directory.nsh gets that from two things the stock electron-builder installer does:
// it starts the uninstaller of the installed version only when the registry holds an
// UninstallString, and that uninstaller expands customUnInstall before it removes the directory.
// After an install into another directory it also deletes the uninstaller left in the previous one,
// which would otherwise remove the new directory.
// The first group pins our scripts, the second pins the stock code they rely on. Whether an update
// really keeps the directory is only shown by running installers built from these scripts against
// test installations; a failure in the second group means that an earlier run no longer covers the
// electron-builder version in use.
const templateChanged =
  'The electron-builder installer templates changed (安装模板变了): run an update with a real installer again and check that the installation directory is kept'
const quits = /^(Quit|Abort|!insertmacro\s+quitSuccess)\b/i

function read(...segments: string[]): string {
  return readFileSync(path.join(...segments), 'utf8').replace(/\r\n/g, '\n')
}

function template(...segments: string[]): string {
  return read(templatesDir, ...segments)
}

/** The text between the line that matches `start` and the next `end` line. */
function block(text: string, start: RegExp, end: string, message?: string): string {
  const match = start.exec(text)
  expect(match, message ?? `${start} not found`).not.toBeNull()
  if (!match) return ''
  const from = text.indexOf('\n', match.index) + 1
  const to = text.indexOf(`\n${end}`, from)
  expect(to, message ?? `${end} after ${start} not found`).toBeGreaterThanOrEqual(0)
  return text.slice(from, to)
}

function statements(body: string): string[] {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(';') && !line.startsWith('#'))
}

function templateFiles(directory = ''): string[] {
  return readdirSync(path.join(templatesDir, directory), { withFileTypes: true })
    .flatMap((entry) => {
      const name = path.posix.join(directory, entry.name)
      if (entry.isDirectory()) return templateFiles(name)
      return /\.(nsh|nsi)$/i.test(entry.name) ? [name] : []
    })
    .sort()
}

/** The templates an installer runs code from: not the uninstaller and not the portable target. */
function installerTemplates(): string[] {
  return templateFiles().filter((name) => name !== 'uninstaller.nsh' && name !== 'portable.nsi')
}

/** `file: statement` for every statement of `files` that matches. */
function matching(pattern: RegExp, files = templateFiles()): string[] {
  return files.flatMap((name) =>
    statements(template(name))
      .filter((line) => pattern.test(line))
      .map((line) => `${name}: ${line}`)
  )
}

describe('the installer scripts keep the installation directory on an update', () => {
  const guard = read(buildResourcesDir, 'keep-install-directory.nsh')
  const code = statements(guard)
  const macro = (name: string) =>
    statements(block(guard, new RegExp(`^!macro ${name}$`, 'm'), '!macroend'))
  const header = () => block(guard, /^!macro customHeader$/m, '!macroend')
  const func = (name: string) =>
    statements(
      block(
        header(),
        new RegExp(`^ {2}Function ${name.replace('.', '\\.')}$`, 'm'),
        '  FunctionEnd'
      )
    )
  const inserted = (name: string) =>
    code.filter((line) => new RegExp(`^!insertmacro\\s+${name}\\b`, 'i').test(line))
  const everyHiveAndKey = ['HKCU', 'HKLM']
    .flatMap((hive) =>
      ['UNINSTALL_REGISTRY_KEY', 'UNINSTALL_REGISTRY_KEY_2'].map((key) => `${hive} ${key}`)
    )
    .sort()

  it('both build modes include the guard', () => {
    const config = read(root, 'config/electron/electron-builder.config.js')
    const includes = [...config.matchAll(/^\s+include: `\$\{buildResourcesDir\}\/([^`]+)`/gm)].map(
      (match) => match[1]
    )
    expect(includes.sort()).toEqual(['magicpot-uninstall-cleanup.nsh', 'pure-installer.nsh'])
    expect(read(buildResourcesDir, 'pure-installer.nsh')).toMatch(
      /^!include "\$\{BUILD_RESOURCES_DIR\}\\magicpot-uninstall-cleanup\.nsh"$/m
    )
    expect(read(buildResourcesDir, 'magicpot-uninstall-cleanup.nsh')).toMatch(
      /^!include "\$\{BUILD_RESOURCES_DIR\}\\keep-install-directory\.nsh"$/m
    )
  })

  it('the uninstaller leaves before anything else when an installer started it', () => {
    const cleanup = read(buildResourcesDir, 'magicpot-uninstall-cleanup.nsh')
    expect(statements(block(cleanup, /^!macro customUnInstall$/m, '!macroend'))[0]).toBe(
      '!insertmacro keepInstallDirectoryLeaveWhenUpdating'
    )
    expect(macro('keepInstallDirectoryLeaveWhenUpdating')).toEqual([
      '${If} ${isUpdated}',
      '!insertmacro quitSuccess',
      '${EndIf}'
    ])
  })

  it('the uninstaller build gets nothing else from the guard', () => {
    const opened = guard.search(/^!ifndef BUILD_UNINSTALLER$/m)
    const closing = '\n!endif\n'
    const closed = guard.indexOf(closing, opened)
    expect(opened).toBeGreaterThanOrEqual(0)
    expect(closed).toBeGreaterThan(opened)
    expect(guard.slice(opened, closed)).not.toMatch(/^!else\b/m)
    expect(statements(guard.slice(0, opened) + guard.slice(closed + closing.length))).toEqual([
      '!include "LogicLib.nsh"',
      '!macro keepInstallDirectoryLeaveWhenUpdating',
      '${If} ${isUpdated}',
      '!insertmacro quitSuccess',
      '${EndIf}',
      '!macroend'
    ])
  })

  it('takes the value out after the stock running check and checks what the install mode reads', () => {
    // The install mode is final here, so the per-machine record matters only for all users.
    expect(macro('customCheckAppRunning')).toEqual([
      '!insertmacro IS_POWERSHELL_AVAILABLE',
      '!insertmacro _CHECK_APP_RUNNING',
      '!insertmacro keepInstallDirectoryTakeOutAll',
      '!insertmacro keepInstallDirectoryStopIfStillThere HKCU',
      '${If} $installMode == "all"',
      '!insertmacro keepInstallDirectoryStopIfStillThere HKLM',
      '${EndIf}'
    ])
    // Defining customCheckAppRunning drops these two from the stock code.
    expect(code).toEqual(expect.arrayContaining(['!include "getProcessInfo.nsh"', 'Var pid']))
  })

  it('the elevated inner process takes out and checks both hives, whatever the install mode is', () => {
    // A silent install can still change to all users after this section, in the stock one.
    expect(
      statements(block(header(), /^ {2}Section "-KeepInstallDirectory"$/m, '  SectionEnd'))
    ).toEqual([
      '${If} ${UAC_IsInnerInstance}',
      '!insertmacro keepInstallDirectoryTakeOutAll',
      '!insertmacro keepInstallDirectoryStopIfStillThere HKCU',
      '!insertmacro keepInstallDirectoryStopIfStillThere HKLM',
      '${EndIf}'
    ])
    // The two places above are the only ones that take out or check.
    expect(inserted('keepInstallDirectoryTakeOutAll')).toHaveLength(2)
    expect(inserted('keepInstallDirectoryStopIfStillThere')).toHaveLength(4)
  })

  it('takes out the record of both hives', () => {
    expect(macro('keepInstallDirectoryTakeOutAll')).toEqual([
      'Push $R8',
      'Push $R9',
      'ClearErrors',
      '!insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousUser HKCU "${UNINSTALL_REGISTRY_KEY}"',
      '!insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousMachine HKLM "${UNINSTALL_REGISTRY_KEY}"',
      '!ifdef UNINSTALL_REGISTRY_KEY_2',
      '!insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousUser HKCU "${UNINSTALL_REGISTRY_KEY_2}"',
      '!insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousMachine HKLM "${UNINSTALL_REGISTRY_KEY_2}"',
      '!endif',
      '!insertmacro keepInstallDirectoryTakeOut HKCU "${UNINSTALL_REGISTRY_KEY}"',
      '!insertmacro keepInstallDirectoryTakeOut HKLM "${UNINSTALL_REGISTRY_KEY}"',
      '!ifdef UNINSTALL_REGISTRY_KEY_2',
      '!insertmacro keepInstallDirectoryTakeOut HKCU "${UNINSTALL_REGISTRY_KEY_2}"',
      '!insertmacro keepInstallDirectoryTakeOut HKLM "${UNINSTALL_REGISTRY_KEY_2}"',
      '!endif',
      'ClearErrors',
      'Pop $R9',
      'Pop $R8'
    ])
    expect(inserted('keepInstallDirectoryTakeOut')).toHaveLength(everyHiveAndKey.length)
  })

  it('stops the install, with the value put back, if the stock code could still find it', () => {
    // A silent install is not held by the message.
    expect(macro('keepInstallDirectoryStopIfStillThere ROOT')).toEqual([
      'Push $R8',
      'ClearErrors',
      'ReadRegStr $R8 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString',
      '!ifdef UNINSTALL_REGISTRY_KEY_2',
      '${If} $R8 == ""',
      'ReadRegStr $R8 ${ROOT} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString',
      '${EndIf}',
      '!endif',
      '${If} $R8 != ""',
      'Call KeepInstallDirectoryPutBack',
      expect.stringMatching(/^MessageBox MB_OK\|MB_ICONSTOP ".*" \/SD IDOK$/),
      'SetErrorLevel 2',
      'Quit',
      '${EndIf}',
      'ClearErrors',
      'Pop $R8'
    ])
  })

  it('the value is deleted only once its saved copy has been read back', () => {
    expect(macro('keepInstallDirectoryTakeOut ROOT KEY')).toEqual([
      'ClearErrors',
      'ReadRegStr $R8 ${ROOT} "${KEY}" UninstallString',
      '${If} $R8 != ""',
      'WriteRegStr ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}" "$R8"',
      'ReadRegStr $R9 ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"',
      '${If} $R9 == $R8',
      'DeleteRegValue ${ROOT} "${KEY}" UninstallString',
      '${EndIf}',
      '${EndIf}',
      'ClearErrors'
    ])
    expect(code.filter((line) => /^DeleteRegValue\b.* UninstallString$/i.test(line))).toHaveLength(
      1
    )
    // Installers of different versions find each other's saved copy by this name.
    expect(guard).toMatch(
      /^!define KEEP_INSTALL_DIRECTORY_SAVED_VALUE "UninstallStringBeforeUpdate"$/m
    )
  })

  it('puts each hive back as soon as the stock code has looked at it', () => {
    expect(macro('customUnInstallCheck')).toEqual([
      '${If} $installMode == "all"',
      'Call KeepInstallDirectoryPutBackMachine',
      '${Else}',
      'Call KeepInstallDirectoryPutBack',
      '${EndIf}'
    ])
    expect(macro('customUnInstallCheckCurrentUser')).toEqual(['Call KeepInstallDirectoryPutBack'])
    expect(func('KeepInstallDirectoryPutBackMachine')).toEqual([
      'Push $R8',
      'Push $R9',
      '!insertmacro keepInstallDirectoryPutBack HKLM "${UNINSTALL_REGISTRY_KEY}"',
      '!ifdef UNINSTALL_REGISTRY_KEY_2',
      '!insertmacro keepInstallDirectoryPutBack HKLM "${UNINSTALL_REGISTRY_KEY_2}"',
      '!endif',
      'Pop $R9',
      'Pop $R8'
    ])
  })

  it('puts the value back however the install ends', () => {
    const restored = func('KeepInstallDirectoryPutBack').flatMap((line) => {
      const match = /^!insertmacro keepInstallDirectoryPutBack (\w+) "\$\{(\w+)\}"$/.exec(line)
      return match ? [`${match[1]} ${match[2]}`] : []
    })
    expect(restored.sort()).toEqual(everyHiveAndKey)
    expect(func('.onInstSuccess')).toEqual([
      'Call KeepInstallDirectoryPutBack',
      'Call KeepInstallDirectoryDropPreviousUninstaller'
    ])
    for (const callback of ['.onInstFailed', '.onGUIEnd']) {
      expect(func(callback)).toEqual(['Call KeepInstallDirectoryPutBack'])
    }
    // Only a finished install drops the old uninstaller.
    expect(code.filter((line) => /DropPreviousUninstaller$/i.test(line))).toEqual([
      'Function KeepInstallDirectoryDropPreviousUninstaller',
      'Call KeepInstallDirectoryDropPreviousUninstaller'
    ])
  })

  it('restores only a missing command, and keeps the saved copy until the record has one', () => {
    // A finished install has written a new command. A refused write is tried again next time.
    expect(macro('keepInstallDirectoryPutBack ROOT KEY')).toEqual([
      'ClearErrors',
      'ReadRegStr $R8 ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"',
      '${If} $R8 != ""',
      'ReadRegStr $R9 ${ROOT} "${KEY}" UninstallString',
      '${If} $R9 == ""',
      'WriteRegStr ${ROOT} "${KEY}" UninstallString "$R8"',
      'ReadRegStr $R9 ${ROOT} "${KEY}" UninstallString',
      '${EndIf}',
      '${If} $R9 != ""',
      'DeleteRegValue ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"',
      '${EndIf}',
      '${EndIf}',
      'ClearErrors'
    ])
    expect(code.filter((line) => /^WriteRegStr\b.* UninstallString /i.test(line))).toHaveLength(1)
    expect(
      code.filter((line) => /^DeleteRegValue\b.*KEEP_INSTALL_DIRECTORY_SAVED_VALUE/.test(line))
    ).toHaveLength(1)
  })

  it('removes no directory, starts nothing, and renames or deletes only the previous uninstaller', () => {
    const forbidden =
      /^(RMDir|Exec\w*|nsExec\S*|System::\S*|DeleteRegKey|CopyFiles|\$\{StdUtils\.(Exec|SHFile)\w*\}|!insertmacro\s+(moveFile|copyFile))(\s|$)/i
    expect(code.filter((line) => forbidden.test(line))).toEqual([])
    // $R8 is the previous uninstaller; these four lines are all in the drop function.
    const allowed = [
      'Delete "$R8.previous"',
      'Rename "$R8" "$R8.previous"',
      'Delete "$R8.previous"',
      'Rename "$R8.previous" "$R8"'
    ]
    const changes = (lines: string[]) => lines.filter((line) => /^(Rename|Delete)\s/i.test(line))
    expect(changes(code)).toEqual(allowed)
    expect(changes(func('KeepInstallDirectoryDropPreviousUninstaller'))).toEqual(allowed)
  })

  it('remembers the previous uninstall command of each hive', () => {
    expect(macro('keepInstallDirectoryRemember VARIABLE ROOT KEY')).toEqual([
      '${If} ${VARIABLE} == ""',
      'ReadRegStr ${VARIABLE} ${ROOT} "${KEY}" UninstallString',
      '${EndIf}',
      '${If} ${VARIABLE} == ""',
      'ReadRegStr ${VARIABLE} ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"',
      '${EndIf}'
    ])
    // Filled by that macro only (the take-out above pairs each variable with its hive).
    expect(
      code.filter(
        (line) =>
          /keepInstallDirectoryPrevious(User|Machine)\b/.test(line) &&
          !line.startsWith('!insertmacro keepInstallDirectoryRemember ')
      )
    ).toEqual([
      'Var keepInstallDirectoryPreviousUser',
      'Var keepInstallDirectoryPreviousMachine',
      'StrCpy $R8 $keepInstallDirectoryPreviousMachine',
      'StrCpy $R8 $keepInstallDirectoryPreviousUser'
    ])
  })

  it('drops the previous uninstaller of the hive the install ended up writing to', () => {
    // SHELL_CONTEXT has to stay the hive of the install mode until this runs.
    for (const name of [
      'keep-install-directory.nsh',
      'magicpot-uninstall-cleanup.nsh',
      'pure-installer.nsh'
    ]) {
      expect(
        statements(read(buildResourcesDir, name)).filter((line) =>
          /^SetShellVarContext\b/i.test(line)
        )
      ).toEqual([])
    }
    // The short forms ($R6, $R7) are only compared; files are named by the recorded paths. The
    // previous uninstaller is renamed first, over no leftover: if the new one goes with it, both
    // names are one file.
    expect(func('KeepInstallDirectoryDropPreviousUninstaller')).toEqual([
      'Push $R6',
      'Push $R7',
      'Push $R8',
      'Push $R9',
      '${If} $installMode == "all"',
      'StrCpy $R8 $keepInstallDirectoryPreviousMachine',
      '${Else}',
      'StrCpy $R8 $keepInstallDirectoryPreviousUser',
      '${EndIf}',
      'Push $R8',
      'Call KeepInstallDirectoryQuoted',
      'Pop $R8',
      'ReadRegStr $R9 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString',
      'Push $R9',
      'Call KeepInstallDirectoryQuoted',
      'Pop $R9',
      'ClearErrors',
      'GetFullPathName /SHORT $R6 "$R8"',
      'GetFullPathName /SHORT $R7 "$R9"',
      '${If} $R6 != ""',
      '${AndIf} $R7 != ""',
      '${AndIf} $R6 != $R7',
      'Delete "$R8.previous"',
      'Rename "$R8" "$R8.previous"',
      '${If} ${FileExists} "$R9"',
      'Delete "$R8.previous"',
      '${Else}',
      'Rename "$R8.previous" "$R8"',
      '${EndIf}',
      '${EndIf}',
      'ClearErrors',
      'Pop $R9',
      'Pop $R8',
      'Pop $R7',
      'Pop $R6'
    ])
    // Both sides of the comparison are the path between the quotes of a command.
    expect(func('KeepInstallDirectoryQuoted')).toEqual([
      'Exch $R8',
      'Push $R7',
      'Push $R9',
      'StrCpy $R9 $R8 1',
      "${If} $R9 == '\"'",
      'StrCpy $R8 $R8 "" 1',
      'StrCpy $R7 0',
      '${Do}',
      'StrCpy $R9 $R8 1 $R7',
      "${If} $R9 == '\"'",
      '${OrIf} $R9 == ""',
      '${ExitDo}',
      '${EndIf}',
      'IntOp $R7 $R7 + 1',
      '${Loop}',
      'StrCpy $R8 $R8 $R7',
      '${EndIf}',
      'Pop $R9',
      'Pop $R7',
      'Exch $R8'
    ])
  })
})

describe('the electron-builder templates still behave as the guard expects', () => {
  it('the installer starts no uninstaller when the registry holds no uninstall command', () => {
    const lines = statements(
      block(
        template('include/installUtil.nsh'),
        /^Function uninstallOldVersion$/m,
        'FunctionEnd',
        templateChanged
      )
    )
    const first = lines.indexOf(
      '!insertmacro readReg $uninstallString "$rootKey" "${UNINSTALL_REGISTRY_KEY}" UninstallString'
    )
    expect(first, templateChanged).toBeGreaterThanOrEqual(0)
    expect(lines.slice(first, first + 9), templateChanged).toEqual([
      '!insertmacro readReg $uninstallString "$rootKey" "${UNINSTALL_REGISTRY_KEY}" UninstallString',
      '${if} $uninstallString == ""',
      '!ifdef UNINSTALL_REGISTRY_KEY_2',
      '!insertmacro readReg $uninstallString "$rootKey" "${UNINSTALL_REGISTRY_KEY_2}" UninstallString',
      '!endif',
      '${if} $uninstallString == ""',
      'ClearErrors',
      'Return',
      '${endif}'
    ])
    // Nothing is started before that, and the result that handleUninstallResult checks is 0.
    const before = lines.slice(0, first)
    expect(
      before.filter((line) => /^(Exec\w*|nsExec\S*|Call|Quit|Abort|!insertmacro)\b/i.test(line)),
      templateChanged
    ).toEqual([])
    expect(before.slice(-2), templateChanged).toEqual(['Push 0', 'Pop $R0'])
  })

  it('the uninstall command is read in one function and written in one place', () => {
    // QuietUninstallString stays in the registry, so nothing may start reading it.
    expect(matching(/(?<![$\w])(Quiet)?UninstallString\b/i), templateChanged).toEqual([
      'include/installUtil.nsh: Var /GLOBAL uninstallString',
      'include/installUtil.nsh: !insertmacro readReg $uninstallString "$rootKey" "${UNINSTALL_REGISTRY_KEY}" UninstallString',
      'include/installUtil.nsh: !insertmacro readReg $uninstallString "$rootKey" "${UNINSTALL_REGISTRY_KEY_2}" UninstallString',
      'include/installer.nsh: WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString \'"$2" $0\'',
      'include/installer.nsh: WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" QuietUninstallString \'"$2" $0 /S\''
    ])
    // The path is in quotes, which is how the guard takes it out of the command.
    const record = statements(template('include/installer.nsh'))
    const command = record.indexOf('StrCpy $2 "$INSTDIR\\${UNINSTALL_FILENAME}"')
    expect(command, templateChanged).toBeGreaterThanOrEqual(0)
    expect(record[command + 1], templateChanged).toBe(
      'WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString \'"$2" $0\''
    )
  })

  it('nothing else in the installer can start the previous uninstaller', () => {
    expect(
      matching(/^(Exec|ExecWait|ExecShell|ExecShellWait)\s/i, installerTemplates()),
      templateChanged
    ).toEqual([
      'include/UAC.nsh: ExecShell "${verb}" "${command}" \'${params}\' ${show}',
      'include/installUtil.nsh: ExecWait \'"$uninstallerFileNameTemp" /S /KEEP_APP_DATA $0 _?=$installationDir\' $R0',
      'include/installUtil.nsh: ExecWait \'"$uninstallerFileName" /S /KEEP_APP_DATA $0 _?=$installationDir\' $R0'
    ])
    // Both of these write the uninstaller of the new version; neither starts one.
    expect(matching(/\$\{UNINSTALL_FILENAME\}/i, installerTemplates()), templateChanged).toEqual([
      'include/installer.nsh: File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"',
      'include/installer.nsh: StrCpy $2 "$INSTDIR\\${UNINSTALL_FILENAME}"'
    ])
  })

  it('the previous uninstaller is looked up twice, each time followed by the result check', () => {
    expect(
      matching(/^(!insertmacro|Call)\s+(uninstallOldVersion|handleUninstallResult)\b/i),
      templateChanged
    ).toEqual([
      'include/installUtil.nsh: Call handleUninstallResult',
      'include/installUtil.nsh: Call uninstallOldVersion',
      'installSection.nsh: !insertmacro uninstallOldVersion SHELL_CONTEXT',
      'installSection.nsh: !insertmacro handleUninstallResult SHELL_CONTEXT',
      'installSection.nsh: !insertmacro uninstallOldVersion HKEY_CURRENT_USER',
      'installSection.nsh: !insertmacro handleUninstallResult HKEY_CURRENT_USER'
    ])
    const lines = statements(template('installSection.nsh'))
    const first = lines.indexOf('!insertmacro uninstallOldVersion SHELL_CONTEXT')
    expect(lines.slice(first, first + 6), templateChanged).toEqual([
      '!insertmacro uninstallOldVersion SHELL_CONTEXT',
      '!insertmacro handleUninstallResult SHELL_CONTEXT',
      '${if} $installMode == "all"',
      '!insertmacro uninstallOldVersion HKEY_CURRENT_USER',
      '!insertmacro handleUninstallResult HKEY_CURRENT_USER',
      '${endIf}'
    ])
  })

  it('the result check expands the guard hooks and returns', () => {
    const lines = statements(
      block(
        template('include/installUtil.nsh'),
        /^Function handleUninstallResult$/m,
        'FunctionEnd',
        templateChanged
      )
    )
    expect(lines.slice(0, 13), templateChanged).toEqual([
      'Var /GLOBAL rootKey_uninstallResult',
      'Exch $rootKey_uninstallResult',
      '${if} "$rootKey_uninstallResult" == "SHELL_CONTEXT"',
      '!ifmacrodef customUnInstallCheck',
      '!insertmacro customUnInstallCheck',
      'Return',
      '!endif',
      '${elseif} "$rootKey_uninstallResult" == "HKEY_CURRENT_USER"',
      '!ifmacrodef customUnInstallCheckCurrentUser',
      '!insertmacro customUnInstallCheckCurrentUser',
      'Return',
      '!endif',
      '${endif}'
    ])
  })

  it('the running check expands customCheckAppRunning in place of the stock steps', () => {
    const script = template('include/allowOnlyOneInstallerInstance.nsh')
    expect(
      statements(block(script, /^!macro CHECK_APP_RUNNING$/m, '!macroend', templateChanged)),
      templateChanged
    ).toEqual([
      'Var /GLOBAL CmdPath',
      'Var /GLOBAL PowerShellPath',
      'StrCpy $CmdPath "$SYSDIR\\cmd.exe"',
      'StrCpy $PowerShellPath "$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"',
      '!ifmacrodef customCheckAppRunning',
      '!insertmacro customCheckAppRunning',
      '!else',
      '!insertmacro IS_POWERSHELL_AVAILABLE',
      '!insertmacro _CHECK_APP_RUNNING',
      '!endif'
    ])
    expect(script, templateChanged).toMatch(/^!macro IS_POWERSHELL_AVAILABLE$/m)
    expect(script, templateChanged).toMatch(/^!macro _CHECK_APP_RUNNING$/m)
    // Exactly what the guard has to provide itself once it defines customCheckAppRunning.
    expect(
      statements(block(script, /^!ifmacrondef customCheckAppRunning$/m, '!endif', templateChanged)),
      templateChanged
    ).toEqual(['!include "getProcessInfo.nsh"', 'Var pid'])
  })

  it('the running check comes before the lookup, with nothing that quits in between', () => {
    expect(matching(/^!insertmacro\s+CHECK_APP_RUNNING\b/i), templateChanged).toEqual([
      'installSection.nsh: !insertmacro CHECK_APP_RUNNING',
      'installSection.nsh: !insertmacro CHECK_APP_RUNNING',
      'uninstaller.nsh: !insertmacro CHECK_APP_RUNNING'
    ])
    const lines = statements(template('installSection.nsh'))
    const outer = lines.indexOf('${ifNot} ${UAC_IsInnerInstance}')
    expect(lines.slice(outer - 1, outer + 4), templateChanged).toEqual([
      '!else',
      '${ifNot} ${UAC_IsInnerInstance}',
      '!insertmacro CHECK_APP_RUNNING',
      '${endif}',
      '!endif'
    ])
    // Everything from there to the second result check.
    const last = lines.indexOf('!insertmacro handleUninstallResult HKEY_CURRENT_USER')
    expect(lines.slice(outer + 4, last + 1), templateChanged).toEqual([
      'Var /GLOBAL keepShortcuts',
      'StrCpy $keepShortcuts "false"',
      '!insertMacro setIsTryToKeepShortcuts',
      '${if} $isTryToKeepShortcuts == "true"',
      'ReadRegStr $R1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" KeepShortcuts',
      '${if} $R1 == "true"',
      '${andIf} ${FileExists} "$appExe"',
      'StrCpy $keepShortcuts "true"',
      '${endIf}',
      '${endif}',
      '!insertmacro uninstallOldVersion SHELL_CONTEXT',
      '!insertmacro handleUninstallResult SHELL_CONTEXT',
      '${if} $installMode == "all"',
      '!insertmacro uninstallOldVersion HKEY_CURRENT_USER',
      '!insertmacro handleUninstallResult HKEY_CURRENT_USER'
    ])
    expect(
      statements(
        block(
          template('include/installUtil.nsh'),
          /^!macro setIsTryToKeepShortcuts$/m,
          '!macroend',
          templateChanged
        )
      ).filter((line) => quits.test(line)),
      templateChanged
    ).toEqual([])
  })

  it('the elevated inner process gets to the lookup without quitting', () => {
    // .onInit: an inner process that is not an administrator leaves before any section.
    const init = statements(template('assistedInstaller.nsh'))
    const inner = init.indexOf('${If} ${UAC_IsInnerInstance}')
    expect(init.slice(inner, inner + 5), templateChanged).toEqual([
      '${If} ${UAC_IsInnerInstance}',
      '${AndIfNot} ${UAC_IsAdmin}',
      'SetErrorLevel 0x666666',
      'Quit',
      '${endIf}'
    ])
    // The stock section: its only way out belongs to a process that is not an administrator.
    const section = statements(
      block(
        template('installer.nsi'),
        /^Section "install" INSTALL_SECTION_ID$/m,
        'SectionEnd',
        templateChanged
      )
    )
    const asUser = section.indexOf('${ifNot} ${UAC_IsAdmin}')
    const asAdmin = section.indexOf('${else}', asUser)
    const ways = section.flatMap((line, at) => (quits.test(line) ? [at] : []))
    expect(asUser, templateChanged).toBeGreaterThanOrEqual(0)
    expect(ways, templateChanged).toHaveLength(1)
    expect(ways[0], templateChanged).toBeGreaterThan(asUser)
    expect(ways[0], templateChanged).toBeLessThan(asAdmin)
    // installSection.nsh up to the running check, which the inner process skips.
    const lines = statements(template('installSection.nsh'))
    const outer = lines.indexOf('${ifNot} ${UAC_IsInnerInstance}')
    expect(outer, templateChanged).toBeGreaterThanOrEqual(0)
    expect(
      lines.slice(0, outer).filter((line) => quits.test(line)),
      templateChanged
    ).toEqual([])
    expect(
      statements(
        block(template('common.nsh'), /^!macro setLinkVars$/m, '!macroend', templateChanged)
      ).filter((line) => quits.test(line)),
      templateChanged
    ).toEqual([])
  })

  it('the guard section runs before the stock install section', () => {
    const installer = template('installer.nsi')
    const header = installer.search(
      /^!ifmacrodef customHeader\n {2}!insertmacro customHeader\n!endif$/m
    )
    const install = installer.search(/^Section "install" INSTALL_SECTION_ID$/m)
    expect(header, templateChanged).toBeGreaterThanOrEqual(0)
    expect(install, templateChanged).toBeGreaterThan(header)
    expect(
      block(installer, /^Section "install" INSTALL_SECTION_ID$/m, 'SectionEnd', templateChanged),
      templateChanged
    ).toMatch(/^\s+!include "installSection\.nsh"$/m)
    expect(template('multiUser.nsh'), templateChanged).toMatch(
      /^!define \/ifndef UNINSTALL_REGISTRY_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\\$\{UNINSTALL_APP_KEY\}"$/m
    )
  })

  it('the install mode is settled before installSection.nsh, and SHELL_CONTEXT follows it', () => {
    // A silent install changes to all users in the stock section, after the guard section has run
    // and before the running check.
    const section = statements(
      block(
        template('installer.nsi'),
        /^Section "install" INSTALL_SECTION_ID$/m,
        'SectionEnd',
        templateChanged
      )
    )
    const changed = section.indexOf('!insertmacro setInstallModePerAllUsers')
    expect(changed, templateChanged).toBeGreaterThanOrEqual(0)
    expect(section.indexOf('!include "installSection.nsh"'), templateChanged).toBeGreaterThan(
      changed
    )
    expect(
      matching(/setInstallModePer|^StrCpy\s+\$installMode\b|^SetShellVarContext\b/i, [
        'installSection.nsh',
        'include/installUtil.nsh'
      ]),
      templateChanged
    ).toEqual([])
    // While files are written the all-users context is left for a moment and taken up again.
    expect(matching(/^SetShellVarContext\b/i, installerTemplates()), templateChanged).toEqual([
      'include/installer.nsh: SetShellVarContext current',
      'include/installer.nsh: SetShellVarContext all',
      'include/installer.nsh: SetShellVarContext current',
      'include/installer.nsh: SetShellVarContext all',
      'multiUser.nsh: SetShellVarContext current',
      'multiUser.nsh: SetShellVarContext all'
    ])
  })

  it('the installation directory comes from the registry in both install modes', () => {
    const lines = statements(template('multiUser.nsh'))
    for (const expected of [
      [
        'ReadRegStr $perUserInstallationFolder HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation',
        '${if} $perUserInstallationFolder != ""',
        'StrCpy $INSTDIR $perUserInstallationFolder'
      ],
      [
        'ReadRegStr $perMachineInstallationFolder HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation',
        '${if} $perMachineInstallationFolder != ""',
        'StrCpy $INSTDIR $perMachineInstallationFolder'
      ]
    ]) {
      const at = lines.indexOf(expected[0])
      expect(lines.slice(at, at + 3), templateChanged).toEqual(expected)
    }
  })

  it('the uninstaller expands customUnInstall before it removes the directory', () => {
    const lines = statements(
      block(
        template('uninstaller.nsh'),
        /^Section "un\.\$\{UNINSTALL_SECTION_NAME\}"$/m,
        'SectionEnd',
        templateChanged
      )
    )
    const custom = lines.indexOf('!insertmacro customUnInstall')
    expect(custom, templateChanged).toBeGreaterThanOrEqual(0)
    expect(
      lines.slice(0, custom).filter((line) => /^(RMDir|Rename|Delete|Call|Exec\w*)\b/i.test(line)),
      templateChanged
    ).toEqual(['call un.checkAppRunning'])
    expect(lines.indexOf('RMDir /r $INSTDIR'), templateChanged).toBeGreaterThan(custom)
  })

  it('an installer tells the uninstaller that it is an update, and the uninstaller can ask', () => {
    expect(
      statements(
        block(template('common.nsh'), /^!macro quitSuccess$/m, '!macroend', templateChanged)
      ),
      templateChanged
    ).toEqual(['SetErrorLevel 0', 'Quit'])
    expect(read(builderDir, 'out/targets/nsis/NsisTarget.js'), templateChanged).toMatch(
      /scriptGenerator\.flags\(\["updated",/
    )
    const lookup = block(
      template('include/installUtil.nsh'),
      /^Function uninstallOldVersion$/m,
      'FunctionEnd',
      templateChanged
    )
    expect(lookup, templateChanged).toMatch(
      /\$\{if\} \$\{isDeleteAppData\}\n\s+StrCpy \$0 "\$0 --delete-app-data"\n\s+\$\{else\}\n(\s+#.*\n)*\s+StrCpy \$0 "\$0 --updated"\n\s+\$\{endif\}/
    )
    // The two ExecWait lines pinned above pass $0, and nothing replaces it after the flag.
    const lines = statements(lookup)
    const flag = lines.indexOf('StrCpy $0 "$0 --updated"')
    expect(flag, templateChanged).toBeGreaterThanOrEqual(0)
    expect(
      lines.slice(flag + 1).filter((line) => /^(StrCpy|Pop|ReadRegStr|Exch)\s+\$0\b/i.test(line)),
      templateChanged
    ).toEqual([])
  })

  it('no template defines a name the guard defines', () => {
    const files = templateFiles()
    expect(files).toContain('installer.nsi')
    expect(files).toContain('include/installUtil.nsh')
    expect(
      matching(
        /^(Function\s+\.on(InstSuccess|InstFailed|GUIEnd)|!macro\s+custom(Header|CheckAppRunning|UnInstallCheck|UnInstallCheckCurrentUser))\b/i
      ),
      templateChanged
    ).toEqual([])
  })

  it('the installer itself removes and moves only what it owns', () => {
    const removal = /^(RMDir|Delete|Rename|\$\{StdUtils\.SHFileMove\}|!insertmacro\s+moveFile)\s/i
    expect(matching(removal, installerTemplates()), templateChanged).toEqual([
      'include/extractAppPackage.nsh: RMDir /r "$PLUGINSDIR\\7z-out"',
      'include/installUtil.nsh: Rename `${FROM}` `${TO}`',
      'include/installUtil.nsh: Delete `${FROM}`',
      'include/installer.nsh: !insertmacro moveFile "$packageFile" "$LOCALAPPDATA\\${APP_PACKAGE_STORE_FILE}"',
      'include/installer.nsh: RMDir "$SMPROGRAMS\\$oldMenuDirectory"',
      'include/installer.nsh: RMDir "$SMPROGRAMS\\$oldMenuDirectory"',
      'include/installer.nsh: Rename $oldStartMenuLink $newStartMenuLink',
      'include/installer.nsh: Rename $oldDesktopLink $newDesktopLink'
    ])
  })
})
