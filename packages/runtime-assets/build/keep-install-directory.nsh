; Updates never clear the installation directory.
;
; The stock electron-builder installer starts the uninstaller of the installed version before it
; extracts the new files (app-builder-lib templates/nsis/include/installUtil.nsh,
; uninstallOldVersion), and that uninstaller removes the whole installation directory
; (templates/nsis/uninstaller.nsh). The directory also holds what this installer never shipped:
; the ComfyUI runtime and the models of the full package, and anything the user
; keeps there.
;
; Either side of an update can be a version from before this file, so there are two guards:
;   1. Installer. The installed version's UninstallString is taken out of the registry just
;      before the stock code looks for it. The stock code then finds no uninstaller to start and
;      extracts over the existing files. The value is put back as soon as the stock code has
;      looked, and a finished install writes a new one.
;   2. Uninstaller. Started by an installer for an update (--updated), it leaves at once and
;      removes nothing. An installer run with --delete-app-data passes that flag instead and is
;      not covered.
;
; Windows cannot uninstall the app while the UninstallString is missing, so it is out of the
; registry only for the lookup. A silent install that quits runs no callback, and the stock code
; quits when its "the app is running" check is cancelled or cannot close the app. The value is
; therefore taken out after that check has passed (customCheckAppRunning) and put back by the
; hooks the stock code runs right after each lookup (customUnInstallCheck,
; customUnInstallCheckCurrentUser); the stock code between the two does not quit. The elevated
; inner process of an all-users install skips the running check, so it takes the value out in a
; section of its own. The install callbacks put it back once more.
;
; If the value cannot be taken out, the install stops before anything is changed: the stock code
; would otherwise start the uninstaller.
;
; An update into another directory leaves the previous directory as it is, with the previous
; uninstaller in it. That uninstaller removes the directory the registry names, which is now the
; new one, so the installer deletes it once the install has succeeded. Nothing else there is
; touched, and an uninstaller that cannot be deleted does not fail the install. A silent install
; can change to all users only inside the stock install section, so the previous UninstallString
; of each hive is remembered and the one to use is chosen after the install.
;
; Files of the previous version that the new version no longer ships stay in place.

!include "LogicLib.nsh"

!ifndef BUILD_UNINSTALLER

!define KEEP_INSTALL_DIRECTORY_SAVED_VALUE "UninstallStringBeforeUpdate"

; The stock running check needs these two. The stock code provides them only while
; customCheckAppRunning is not defined (templates/nsis/include/allowOnlyOneInstallerInstance.nsh).
!include "getProcessInfo.nsh"
Var pid

; The UninstallString each hive held before the update.
Var keepInstallDirectoryPreviousUser
Var keepInstallDirectoryPreviousMachine

; The saved copy is written and read back before the value is deleted, so a registry that
; refuses the write leaves the value where it is.
!macro keepInstallDirectoryTakeOut ROOT KEY
  ClearErrors
  ReadRegStr $R8 ${ROOT} "${KEY}" UninstallString
  ${If} $R8 != ""
    WriteRegStr ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}" "$R8"
    ReadRegStr $R9 ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"
    ${If} $R9 == $R8
      DeleteRegValue ${ROOT} "${KEY}" UninstallString
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

; A new UninstallString is never overwritten, and the saved copy goes only once the record has
; an UninstallString again.
!macro keepInstallDirectoryPutBack ROOT KEY
  ClearErrors
  ReadRegStr $R8 ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"
  ${If} $R8 != ""
    ReadRegStr $R9 ${ROOT} "${KEY}" UninstallString
    ${If} $R9 == ""
      WriteRegStr ${ROOT} "${KEY}" UninstallString "$R8"
      ReadRegStr $R9 ${ROOT} "${KEY}" UninstallString
    ${EndIf}
    ${If} $R9 != ""
      DeleteRegValue ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

; A run that was interrupted earlier may have left the value in its saved copy.
!macro keepInstallDirectoryRemember VARIABLE ROOT KEY
  ${If} ${VARIABLE} == ""
    ReadRegStr ${VARIABLE} ${ROOT} "${KEY}" UninstallString
  ${EndIf}
  ${If} ${VARIABLE} == ""
    ReadRegStr ${VARIABLE} ${ROOT} "${KEY}" "${KEEP_INSTALL_DIRECTORY_SAVED_VALUE}"
  ${EndIf}
!macroend

; Both hives: the stock code reads the record of the current install mode and, when installing
; for all users, the per-user record as well.
!macro keepInstallDirectoryTakeOutAll
  Push $R8
  Push $R9
  ClearErrors
  !insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousUser HKCU "${UNINSTALL_REGISTRY_KEY}"
  !insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousMachine HKLM "${UNINSTALL_REGISTRY_KEY}"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    !insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousUser HKCU "${UNINSTALL_REGISTRY_KEY_2}"
    !insertmacro keepInstallDirectoryRemember $keepInstallDirectoryPreviousMachine HKLM "${UNINSTALL_REGISTRY_KEY_2}"
  !endif
  !insertmacro keepInstallDirectoryTakeOut HKCU "${UNINSTALL_REGISTRY_KEY}"
  !insertmacro keepInstallDirectoryTakeOut HKLM "${UNINSTALL_REGISTRY_KEY}"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    !insertmacro keepInstallDirectoryTakeOut HKCU "${UNINSTALL_REGISTRY_KEY_2}"
    !insertmacro keepInstallDirectoryTakeOut HKLM "${UNINSTALL_REGISTRY_KEY_2}"
  !endif
  ClearErrors
  Pop $R9
  Pop $R8
!macroend

; The install stops here, before anything is changed, if the stock code could still find the value.
!macro keepInstallDirectoryStopIfStillThere ROOT
  Push $R8
  ClearErrors
  ReadRegStr $R8 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $R8 == ""
      ReadRegStr $R8 ${ROOT} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${EndIf}
  !endif
  ${If} $R8 != ""
    Call KeepInstallDirectoryPutBack
    MessageBox MB_OK|MB_ICONSTOP "${PRODUCT_NAME} cannot be updated safely: the installation record in the registry could not be changed. Nothing was installed or removed." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ClearErrors
  Pop $R8
!macroend

; The stock running check, unchanged, and then the take-out: a check that quits does so before
; it. The install mode is final here, so the per-machine record matters only for all users.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !insertmacro keepInstallDirectoryTakeOutAll
  !insertmacro keepInstallDirectoryStopIfStillThere HKCU
  ${If} $installMode == "all"
    !insertmacro keepInstallDirectoryStopIfStillThere HKLM
  ${EndIf}
!macroend

; Run by the stock code after it has looked at the record of the current install mode. When
; installing for all users it looks at the per-user record next, so that one stays out until
; customUnInstallCheckCurrentUser.
!macro customUnInstallCheck
  ${If} $installMode == "all"
    Call KeepInstallDirectoryPutBackMachine
  ${Else}
    Call KeepInstallDirectoryPutBack
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  Call KeepInstallDirectoryPutBack
!macroend

!macro customHeader
  ; Placed before the stock "install" section. A silent install may still change to all users
  ; in that section, so both hives have to be clear here.
  Section "-KeepInstallDirectory"
    ${If} ${UAC_IsInnerInstance}
      !insertmacro keepInstallDirectoryTakeOutAll
      !insertmacro keepInstallDirectoryStopIfStillThere HKCU
      !insertmacro keepInstallDirectoryStopIfStillThere HKLM
    ${EndIf}
  SectionEnd

  Function KeepInstallDirectoryPutBackMachine
    Push $R8
    Push $R9
    !insertmacro keepInstallDirectoryPutBack HKLM "${UNINSTALL_REGISTRY_KEY}"
    !ifdef UNINSTALL_REGISTRY_KEY_2
      !insertmacro keepInstallDirectoryPutBack HKLM "${UNINSTALL_REGISTRY_KEY_2}"
    !endif
    Pop $R9
    Pop $R8
  FunctionEnd

  Function KeepInstallDirectoryPutBack
    Push $R8
    Push $R9
    !insertmacro keepInstallDirectoryPutBack HKCU "${UNINSTALL_REGISTRY_KEY}"
    !insertmacro keepInstallDirectoryPutBack HKLM "${UNINSTALL_REGISTRY_KEY}"
    !ifdef UNINSTALL_REGISTRY_KEY_2
      !insertmacro keepInstallDirectoryPutBack HKCU "${UNINSTALL_REGISTRY_KEY_2}"
      !insertmacro keepInstallDirectoryPutBack HKLM "${UNINSTALL_REGISTRY_KEY_2}"
    !endif
    Pop $R9
    Pop $R8
  FunctionEnd

  ; Replaces the string on the stack with what is between its first pair of double quotes.
  Function KeepInstallDirectoryQuoted
    Exch $R8
    Push $R7
    Push $R9
    StrCpy $R9 $R8 1
    ${If} $R9 == '"'
      StrCpy $R8 $R8 "" 1
      StrCpy $R7 0
      ${Do}
        StrCpy $R9 $R8 1 $R7
        ${If} $R9 == '"'
        ${OrIf} $R9 == ""
          ${ExitDo}
        ${EndIf}
        IntOp $R7 $R7 + 1
      ${Loop}
      StrCpy $R8 $R8 $R7
    ${EndIf}
    Pop $R9
    Pop $R7
    Exch $R8
  FunctionEnd

  ; Deletes the previous uninstaller of the hive this install wrote to when the record no longer
  ; names it. The short forms are only compared: they tell a long and a short spelling of one
  ; file from two files. A junction or a mapped drive can still give one file two names, so the
  ; previous uninstaller is renamed first: if the new one goes away with it, they are one file
  ; and it gets its name back.
  Function KeepInstallDirectoryDropPreviousUninstaller
    Push $R6
    Push $R7
    Push $R8
    Push $R9
    ${If} $installMode == "all"
      StrCpy $R8 $keepInstallDirectoryPreviousMachine
    ${Else}
      StrCpy $R8 $keepInstallDirectoryPreviousUser
    ${EndIf}
    Push $R8
    Call KeepInstallDirectoryQuoted
    Pop $R8
    ReadRegStr $R9 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    Push $R9
    Call KeepInstallDirectoryQuoted
    Pop $R9
    ClearErrors
    GetFullPathName /SHORT $R6 "$R8"
    GetFullPathName /SHORT $R7 "$R9"
    ${If} $R6 != ""
    ${AndIf} $R7 != ""
    ${AndIf} $R6 != $R7
      Delete "$R8.previous"
      Rename "$R8" "$R8.previous"
      ${If} ${FileExists} "$R9"
        Delete "$R8.previous"
      ${Else}
        Rename "$R8.previous" "$R8"
      ${EndIf}
    ${EndIf}
    ClearErrors
    Pop $R9
    Pop $R8
    Pop $R7
    Pop $R6
  FunctionEnd

  Function .onInstSuccess
    Call KeepInstallDirectoryPutBack
    Call KeepInstallDirectoryDropPreviousUninstaller
  FunctionEnd

  Function .onInstFailed
    Call KeepInstallDirectoryPutBack
  FunctionEnd

  Function .onGUIEnd
    Call KeepInstallDirectoryPutBack
  FunctionEnd
!macroend

!endif

; First statement of customUnInstall: the stock code after that macro removes the directory.
!macro keepInstallDirectoryLeaveWhenUpdating
  ${If} ${isUpdated}
    !insertmacro quitSuccess
  ${EndIf}
!macroend
