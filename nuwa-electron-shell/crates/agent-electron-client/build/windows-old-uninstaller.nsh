; Included from CHECK_APP_RUNNING only after installUtil.nsh has defined its
; macros. Keep the pinned vendor template untouched and replace just this call.
!ifndef NUWAX_OLD_UNINSTALLER_OVERRIDE
!define NUWAX_OLD_UNINSTALLER_OVERRIDE
!macro nuwaxDetachPreparedInstall ROOT_KEY ACTION
  StrCpy $R4 "$PLUGINSDIR\nuwax-old-shell.txt"
  !if "${ROOT_KEY}" == "HKEY_CURRENT_USER"
    StrCpy $R4 "$PLUGINSDIR\nuwax-old-current.txt"
  !endif
  StrCpy $R6 "CurrentUser"
  ${if} $installMode == "all"
    !if "${ROOT_KEY}" != "HKEY_CURRENT_USER"
      StrCpy $R6 "LocalMachine"
    !endif
  ${endif}
  !insertmacro nuwaxInstallerPhase Detach
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action ${ACTION} -StatePath "$R4" -RegistryScope "$R6"`
  Pop $R0
  Pop $R1
!macroend
!macroundef uninstallOldVersion
!macro uninstallOldVersion ROOT_KEY
  !insertmacro nuwaxInstallerPhase UninstallOld
  ${if} $nuwaxMaintenanceAction == "uninstall"
    ; Repair-before-uninstall must not create or rename default aliases that
    ; belong to another copy. This runs after the vendor computed this flag.
    StrCpy $keepShortcuts "true"
    StrCpy $oldStartMenuLink $newStartMenuLink
    StrCpy $oldDesktopLink $newDesktopLink
  ${endif}
  !if "${ROOT_KEY}" == "HKEY_CURRENT_USER"
    ${if} $installMode == "all"
      ; The selected machine installation has its own files and registration.
      ; Never migrate/remove another per-user copy as a side effect of repair.
      StrCpy $R0 0
      ClearErrors
    ${else}
  !endif
  StrCpy $R4 "$PLUGINSDIR\nuwax-old-shell.txt"
  !if "${ROOT_KEY}" == "HKEY_CURRENT_USER"
    StrCpy $R4 "$PLUGINSDIR\nuwax-old-current.txt"
  !endif
  ${if} ${FileExists} "$R4"
    !insertmacro nuwaxApplyPreparedShortcutState
    !insertmacro nuwaxRecoveryScripts
    ; Only a verified empty target (apart from the old uninstaller) can go
    ; through legacy removal. When a workspace stays, TryDetach retires the
    ; executable itself and the new installer replaces the registration.
    !insertmacro nuwaxDetachPreparedInstall ${ROOT_KEY} TryDetach
    ${if} $R0 == 10
      !insertmacro nuwaxInstallerPhase UninstallOld
      StrCpy $R6 "$windowsRegisteredCurrentPath"
      StrCpy $R7 "/currentuser"
      ${if} $installMode == "all"
        !if "${ROOT_KEY}" != "HKEY_CURRENT_USER"
          StrCpy $R6 "$windowsRegisteredMachinePath"
          StrCpy $R7 "/allusers"
        !endif
      ${endif}
      StrCpy $R5 "$R6\${UNINSTALL_FILENAME}"
      StrCpy $R0 2
      ${if} ${FileExists} "$R5"
        ClearErrors
        CopyFiles /SILENT "$R5" "$PLUGINSDIR\nuwax-legacy-uninstaller.exe"
        ${ifNot} ${Errors}
          ClearErrors
          ExecWait '"$PLUGINSDIR\nuwax-legacy-uninstaller.exe" /S /KEEP_APP_DATA --keep-shortcuts --updated $R7 _?=$R6' $R0
          ${if} ${Errors}
            StrCpy $R0 2
          ${endif}
        ${endif}
      ${endif}
      DetailPrint "Legacy uninstaller exit=$R0; validating preserved directory before replacement."
      ${if} $R0 != 0
        StrCpy $R1 "Legacy executable could not remove the preserved installation; validating complete-package fallback."
        !insertmacro nuwaxLogRecoveryFailure LegacyUninstaller
      ${endif}
      !insertmacro nuwaxDetachPreparedInstall ${ROOT_KEY} Detach
    ${endif}
    ${if} $R0 != 0
      !insertmacro nuwaxLogRecoveryFailure Detach
      SetErrors
    ${else}
      DetailPrint "$R1"
      ClearErrors
    ${endif}
  ${else}
    StrCpy $R6 "$windowsRegisteredCurrentPath"
    ${if} $installMode == "all"
      StrCpy $R6 "$windowsRegisteredMachinePath"
    ${endif}
    ${if} $R6 != ""
      StrCpy $R0 2
      StrCpy $R1 "Cannot run a registered old uninstaller without prepared recovery state."
      !insertmacro nuwaxLogRecoveryFailure Detach
      SetErrors
    ${else}
      Push "${ROOT_KEY}"
      Call uninstallOldVersion
    ${endif}
  ${endif}
  !if "${ROOT_KEY}" == "HKEY_CURRENT_USER"
    ${endif}
  !endif
!macroend
!endif
