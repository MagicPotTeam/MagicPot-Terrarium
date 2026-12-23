!include "LogicLib.nsh"
!include "${BUILD_RESOURCES_DIR}\keep-install-directory.nsh"

!macro customUnInstall
  !insertmacro keepInstallDirectoryLeaveWhenUpdating
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO "Delete MagicPot user configuration and cache?$\n$\nThis removes local settings, chat records, login state, runtime cache, and other user data.$\n$\nDirectory:$\n  $APPDATA\MagicPot\aiengineelectron$\n$\nChoose No if you plan to reinstall or update and want to keep API settings and Agent skills." IDYES deleteConfig IDNO skipDelete

    deleteConfig:
      RMDir /r "$APPDATA\MagicPot\aiengineelectron"
      RMDir "$APPDATA\MagicPot"
      ; Main-process V8 compile cache (see packages/app/src/main/v8CompileCache.ts).
      RMDir /r "$LOCALAPPDATA\MagicPot\v8-compile-cache"
      RMDir "$LOCALAPPDATA\MagicPot"
      goto done

    skipDelete:
      goto done

    done:
  ${endif}
!macroend
