; ---------------------------------------------------------------------------
; Nuwax 商业版 NSIS 定制：安装向导按语言显示产品名
;
; 背景：productName 一个值同时决定「显示名」与「产物文件名」，而商业身份要求
; 文件名/包名一律 ASCII（Nuwax-Setup-*.exe / Nuwax.app / deb 包名 nuwax），
; 故 productName 必须保持 ASCII "Nuwax"，中文名在向导 UI 层单独覆盖。
;
; 机制：electron-builder 的 common.nsh 先执行
;     BrandingText "${PRODUCT_NAME} ${VERSION}"   ← 底部版本行
;     Name "${PRODUCT_NAME}"                      ← 向导标题与正文
; 而本文件的 customHeader 宏由 installer.nsi 在其**之后**插入；NSIS 中后写的
; 同名指令覆盖先写的，统一标题、正文和底部版本行的用户可见名称。
;
; 卸载程序文件名走 PRODUCT_FILENAME（同为 ASCII），与 autoUpdater 的
; app.getName() → "Nuwax" 对齐，改动不影响自动更新查找卸载程序。
; NSIS Unicode 默认开启（nsis.unicode !== false），中文字面量安全。
; ---------------------------------------------------------------------------

!include "${BUILD_RESOURCES_DIR}\uninstall-options.nsh"
!include "${BUILD_RESOURCES_DIR}\windows-install-path.nsh"
!include "${BUILD_RESOURCES_DIR}\windows-install-space.nsh"
!include "${BUILD_RESOURCES_DIR}\windows-installer-runtime.nsh"

!define NUWAX_NAME_EN "Nuwax"
!define NUWAX_NAME_HANS "女娲伙伴"
!define NUWAX_NAME_HANT "女媧夥伴"

!macro nuwaxWindowsNameForLanguage LANGUAGE OUTPUT
  StrCpy ${OUTPUT} "${NUWAX_NAME_EN}"
  ${if} ${LANGUAGE} = 0x0404 ; zh-TW
  ${orif} ${LANGUAGE} = 0x0C04 ; zh-HK
  ${orif} ${LANGUAGE} = 0x1404 ; zh-MO
  ${orif} ${LANGUAGE} = 0x7C04 ; zh-Hant
    StrCpy ${OUTPUT} "${NUWAX_NAME_HANT}"
  ${else}
    IntOp ${LANGUAGE} ${LANGUAGE} & 0x03ff
    ${if} ${LANGUAGE} = 4
      StrCpy ${OUTPUT} "${NUWAX_NAME_HANS}"
    ${endif}
  ${endif}
!macroend

!ifndef BUILD_UNINSTALLER
Var nuwaxOriginalUserSid
!endif

!macro nuwaxSelectChineseVariant
  !ifndef DISPLAY_LANG_SELECTOR
    ; NSIS only bundles zh-CN and zh-TW and otherwise matches the primary
    ; language. Map Chinese variants before it selects the final UI strings.
    Push $R0
    System::Call "kernel32::GetUserDefaultUILanguage() i .R0"
    IntOp $R0 $R0 & 0xffff
    ${if} $R0 = 0x0C04 ; zh-HK
    ${orif} $R0 = 0x1404 ; zh-MO
      StrCpy $LANGUAGE 1028
    ${elseif} $R0 = 0x1004 ; zh-SG
      StrCpy $LANGUAGE 2052
    ${endif}
    Pop $R0
  !endif
!macroend

!macro preInit
  !ifndef BUILD_UNINSTALLER
    !insertmacro nuwaxSelectChineseVariant
    ; Correlation only; no write target or recovery authority comes from this ID.
    ${GetParameters} $R0
    ${GetOptions} $R0 "/NUWAX-UPDATE-ID=" $nuwaxUpdateAttempt
    ClearErrors
    !insertmacro nuwaxInstallerPhase Initialize

    ; A per-user installation may need elevation for a protected directory.
    ; Never let a different administrator account take over its HKCU data.
    ${if} ${UAC_IsInnerInstance}
      ClearErrors
      !insertmacro UAC_AsUser_GetGlobalVar $nuwaxElevatedPerUser
      ${if} ${Errors}
        Call nuwaxStopOnElevationIdentityError
      ${endif}
      ${if} $nuwaxElevatedPerUser == "1"
        !insertmacro UAC_AsUser_GetGlobalVar $nuwaxElevatedInstallPath
        ${if} ${Errors}
          Call nuwaxStopOnElevationIdentityError
        ${endif}
        !insertmacro UAC_AsUser_GetGlobalVar $nuwaxOriginalUserSid
        ${if} ${Errors}
          Call nuwaxStopOnElevationIdentityError
        ${endif}
        Call nuwaxReadProcessUserSid
        Pop $R8
        ${if} $nuwaxOriginalUserSid == ""
        ${orif} $R8 == ""
        ${orif} $nuwaxElevatedInstallPath == ""
          Call nuwaxStopOnElevationIdentityError
        ${endif}
        ${if} $R8 != $nuwaxOriginalUserSid
          SetErrorLevel 2
          !insertmacro nuwaxTraceInstaller ElevationAccountMismatch
          ${ifNot} ${Silent}
            MessageBox MB_OK|MB_ICONSTOP "请使用当前登录账户的管理员权限重试。不能使用其他管理员账户安装或升级当前用户版本。"
          ${endif}
          Quit
        ${endif}
        !insertmacro nuwaxTraceInstaller ElevationAccountVerified
      ${endif}
    ${endif}
    !insertmacro nuwaxRequireInstallerRuntime
    !insertmacro nuwaxInstallerPhase ResolvePath
    ; NSIS removes its /D tail from $CMDLINE before initMultiUser runs.
    ; Capture it from Windows before any scope callback resets INSTDIR.
    System::Call 'kernel32::GetCommandLineW() w .R0'
    ${GetOptions} $R0 "/D=" $R1
    ${ifNot} ${Errors}
      ; GetOptions treats '/' as a delimiter; use it only to detect /D.
      ; NSIS has already parsed its full tail into INSTDIR, including spaces
      ; and forward slashes. Canonicalize that value before scope callbacks.
      GetFullPathName $windowsCommandLineInstallPath "$INSTDIR"
    ${else}
      StrCpy $windowsCommandLineInstallPath ""
    ${endif}
    ; A fresh install's chosen directory is not present in the original command
    ; line. Carry the normalized choice from the UAC parent into every callback.
    ${if} $nuwaxElevatedPerUser == "1"
      StrCpy $windowsCommandLineInstallPath "$nuwaxElevatedInstallPath"
      StrCpy $INSTDIR "$nuwaxElevatedInstallPath"
    ${endif}
    ClearErrors
    !insertmacro check64BitAndSetRegView
    !insertmacro windowsRepairRegisteredPaths
  !endif
!macroend

; This hook runs before assistedInstaller emits the install-mode page functions.
!macro customWelcomePage
  !include "${BUILD_RESOURCES_DIR}\windows-maintenance.nsh"
  !include "${BUILD_RESOURCES_DIR}\windows-per-user-install.nsh"
!macroend

!macro customHeader
  ; WinVer's Windows 10 floor depends on an accurate supported-OS manifest.
  ManifestSupportedOS all
  !ifndef BUILD_UNINSTALLER
    !insertmacro nuwaxInstallerRuntimeFunctions
    !insertmacro nuwaxInstallSpaceFunctions
    ; Return the current process token's user SID, or an empty string on error.
    Function nuwaxReadProcessUserSid
      Push $0
      Push $1
      Push $2
      Push $3
      Push $4
      StrCpy $0 ""
      System::Call 'kernel32::GetCurrentProcess() p.s'
      ; TOKEN_QUERY = 8, TokenUser = 1. TOKEN_USER starts with the SID pointer.
      System::Call 'advapi32::OpenProcessToken(p s, i 8, *p .r1) i.r4'
      ${if} $4 != 0
        System::Call 'advapi32::GetTokenInformation(p r1, i 1, p 0, i 0, *i .r2) i'
        ${if} $2 > 0
          System::Alloc $2
          Pop $3
          ${if} $3 != 0
            System::Call 'advapi32::GetTokenInformation(p r1, i 1, p r3, i r2, *i .r2) i.r4'
            ${if} $4 != 0
              System::Call '*$3(p .r2)'
              System::Call 'advapi32::ConvertSidToStringSidW(p r2, *p .r4) i.r2'
              ${if} $2 != 0
                System::Call 'kernel32::lstrcpynW(w .r0, p r4, i ${NSIS_MAX_STRLEN}) p'
                System::Call 'kernel32::LocalFree(p r4) p'
              ${endif}
            ${endif}
            System::Free $3
          ${endif}
        ${endif}
        System::Call 'kernel32::CloseHandle(p r1) i'
      ${endif}
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    Function nuwaxStopOnElevationIdentityError
      SetErrorLevel 2
      !insertmacro nuwaxTraceInstaller ElevationIdentityUnavailable
      ${ifNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "无法核验授权前后的账户身份，安装已停止。请重新运行安装包并重试授权。"
      ${endif}
      Quit
    FunctionEnd

    Function nuwaxMaybeElevateInstall
      !ifndef INSTALL_MODE_PER_ALL_USERS
        ${if} $installMode == "CurrentUser"
        ${andif} $nuwaxSpaceCode == 5
        ${andifNot} ${UAC_IsAdmin}
          Call nuwaxReadProcessUserSid
          Pop $nuwaxOriginalUserSid
          ${if} $nuwaxOriginalUserSid == ""
            Call nuwaxStopOnElevationIdentityError
          ${endif}
          StrCpy $nuwaxElevatedInstallPath "$INSTDIR"
          StrCpy $nuwaxElevatedPerUser "1"
          !insertmacro nuwaxTraceInstaller ElevationRequested
          ${ifNot} ${Silent}
            ShowWindow $HWNDPARENT ${SW_HIDE}
          ${endif}
          !insertmacro UAC_RunElevated
          ${if} $0 == 0
          ${andif} $1 == 1
            Quit ; UAC forwards the elevated child's exit code to this wrapper.
          ${endif}
          StrCpy $nuwaxElevatedPerUser ""
          ${ifNot} ${Silent}
            ShowWindow $HWNDPARENT ${SW_SHOW}
            BringToFront
            MessageBox MB_OK|MB_ICONSTOP "未获得当前账户的管理员授权，安装已停止。原有安装和数据已保留。"
          ${endif}
          SetErrorLevel 2
          Quit
        ${endif}
      !endif
    FunctionEnd
  !endif
  !include "${BUILD_RESOURCES_DIR}\windows-maintenance.nsh"
  !include "${BUILD_RESOURCES_DIR}\windows-per-user-install.nsh"
  LangString nuwaxProductLabel 1033 "Nuwax"
  LangString nuwaxProductLabel 1031 "Nuwax"
  LangString nuwaxProductLabel 1036 "Nuwax"
  LangString nuwaxProductLabel 3082 "Nuwax"
  LangString nuwaxProductLabel 2052 "${NUWAX_NAME_HANS}"
  LangString nuwaxProductLabel 1028 "${NUWAX_NAME_HANT}"
  LangString nuwaxProductLabel 1041 "Nuwax"
  LangString nuwaxProductLabel 1042 "Nuwax"
  LangString nuwaxProductLabel 1040 "Nuwax"
  LangString nuwaxProductLabel 1043 "Nuwax"
  LangString nuwaxProductLabel 1030 "Nuwax"
  LangString nuwaxProductLabel 1053 "Nuwax"
  LangString nuwaxProductLabel 1044 "Nuwax"
  LangString nuwaxProductLabel 1035 "Nuwax"
  LangString nuwaxProductLabel 1049 "Nuwax"
  LangString nuwaxProductLabel 2070 "Nuwax"
  LangString nuwaxProductLabel 1046 "Nuwax"
  LangString nuwaxProductLabel 1045 "Nuwax"
  LangString nuwaxProductLabel 1058 "Nuwax"
  LangString nuwaxProductLabel 1029 "Nuwax"
  LangString nuwaxProductLabel 1051 "Nuwax"
  LangString nuwaxProductLabel 1038 "Nuwax"
  LangString nuwaxProductLabel 1025 "Nuwax"
  LangString nuwaxProductLabel 1055 "Nuwax"
  LangString nuwaxProductLabel 1054 "Nuwax"
  LangString nuwaxProductLabel 1066 "Nuwax"
  Name "$(nuwaxProductLabel)"
  BrandingText "$(nuwaxProductLabel) ${VERSION}"
  !insertmacro nuwaxUninstallStrings
  !insertmacro windowsInstallPathStrings
  !ifdef BUILD_UNINSTALLER
    ; The stock tail deletes default links by name and revokes the shared
    ; AppUserModelId. Exact target/identity cleanup below owns this instead.
    !ifdef isKeepShortcuts
      !undef isKeepShortcuts
    !endif
    !define isKeepShortcuts '1 == 1'
  !endif
  ; Cleanup is an explicit, default-off choice; never inherit builder's
  ; unconditional data deletion, including while an old version is updated.
  !ifdef DELETE_APP_DATA_ON_UNINSTALL
    !undef DELETE_APP_DATA_ON_UNINSTALL
  !endif
!macroend

!macro nuwaxStopStandaloneUninstall MESSAGE
  DetailPrint "${MESSAGE}"
  ${ifNot} ${Silent}
    MessageBox MB_OK|MB_ICONSTOP "${MESSAGE}"
  ${endif}
  SetErrorLevel 2
  Quit
!macroend

; nsExec captures the useful PowerShell error in R1. Keep it after the wizard
; exits, including failures before a recovery directory has been created.
!macro nuwaxLogRecoveryFailure ACTION
  DetailPrint "${ACTION} failed: exit=$R0"
  DetailPrint "$R1"
  ClearErrors
  FileOpen $R2 "$TEMP\Nuwax-installer-recovery.log" a
  ${ifNot} ${Errors}
    FileSeek $R2 0 END
    FileWrite $R2 "$\r$\n${VERSION} ${ACTION} exit=$R0$\r$\n$R1$\r$\n"
    FileClose $R2
  ${endif}
!macroend

!macro nuwaxRequireSafeInstallTarget
  !insertmacro windowsNormalizeInstallDirectory $INSTDIR $R1
  ${if} $R1 == ""
    StrCpy $R0 2
    StrCpy $R1 'Installation target is not a safe local application directory: "$INSTDIR" (scope=$installMode).'
    !insertmacro nuwaxLogRecoveryFailure InstallTarget
    ${ifNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "无法确认安全的安装目录，请重新选择本地应用目录。详情：$TEMP\Nuwax-installer-recovery.log"
    ${endif}
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!include "${BUILD_RESOURCES_DIR}\shortcut-repair.nsh"

; Standalone failures stop before registration cleanup and keep the uninstaller
; for retry. Updates retain the atomic rename/restore path of the parent installer.
!macro nuwaxRecoveryScripts
  InitPluginsDir
  File /oname=$PLUGINSDIR\normalize-old-install.ps1 "${BUILD_RESOURCES_DIR}\normalize-old-install.ps1"
  File /oname=$PLUGINSDIR\installer-backup-retention.ps1 "${BUILD_RESOURCES_DIR}\installer-backup-retention.ps1"
!macroend

!ifndef BUILD_UNINSTALLER
Var nuwaxPendingInstallPath
Var nuwaxRequireRecoverySnapshot
Var nuwaxShortcutStatePath
Var nuwaxKeepShortcutsBeforePrepare

!macro nuwaxInspectRecovery TARGET
  StrCpy $nuwaxPendingInstallPath "${TARGET}"
  !insertmacro nuwaxRecoveryScripts
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action Inspect -InstallDir "$nuwaxPendingInstallPath" -StatePath "$PLUGINSDIR\nuwax-inspect-state.txt" -InstallRegistryKey "${INSTALL_REGISTRY_KEY}" -UninstallRegistryKey "${UNINSTALL_REGISTRY_KEY}"`
  Pop $R0
  Pop $R1
!macroend

; Registration can disappear after the old uninstaller succeeds but before
; extraction/restore. Resolve only the selected directory's verified
; snapshot before the updater creates fallback metadata in a guessed scope.
!macro nuwaxResolvePendingInstall
  StrCpy $nuwaxRequireRecoverySnapshot ""
  ${if} $INSTDIR != $windowsRegisteredCurrentPath
  ${andif} $INSTDIR != $windowsRegisteredMachinePath
    !insertmacro nuwaxInspectRecovery $INSTDIR
    ${if} $R0 == 0
      StrCpy $R2 $R1 15
      ${if} $R2 == "RECOVERY_SCOPE "
        StrCpy $R2 $R1 26
        StrCpy $R3 $R1 27
        ${if} $R2 == "RECOVERY_SCOPE CurrentUser"
          ${if} ${isForAllUsers}
            StrCpy $R0 2
          ${else}
            !ifndef INSTALL_MODE_PER_ALL_USERS
              StrCpy $installMode "CurrentUser"
              SetShellVarContext current
              StrCpy $windowsRegisteredCurrentPath "$nuwaxPendingInstallPath"
              StrCpy $windowsCurrentPathStatus "resolved"
              StrCpy $perUserInstallationFolder "$nuwaxPendingInstallPath"
              StrCpy $hasPerUserInstallation "1"
            !else
              StrCpy $R0 2
            !endif
          ${endif}
        ${elseif} $R3 == "RECOVERY_SCOPE LocalMachine"
          ${if} ${isForCurrentUser}
            StrCpy $R0 2
          ${else}
            !ifdef INSTALL_MODE_PER_ALL_USERS_REQUIRED
              StrCpy $installMode "all"
              SetShellVarContext all
              StrCpy $windowsRegisteredMachinePath "$nuwaxPendingInstallPath"
              StrCpy $windowsMachinePathStatus "resolved"
              StrCpy $perMachineInstallationFolder "$nuwaxPendingInstallPath"
              !ifndef INSTALL_MODE_PER_ALL_USERS
                StrCpy $hasPerMachineInstallation "1"
              !endif
            !else
              StrCpy $R0 2
            !endif
          ${endif}
        ${else}
          StrCpy $R0 2
        ${endif}
        StrCpy $INSTDIR "$nuwaxPendingInstallPath"
        StrCpy $nuwaxRequireRecoverySnapshot "-RequireRegistrationSnapshot"
      ${else}
        StrCpy $R2 $R1 19
        ${if} $R2 != "NO_PENDING_RECOVERY"
          StrCpy $R0 2
        ${endif}
      ${endif}
    ${endif}
    ${if} $R0 != 0
      StrCpy $R1 "Cannot verify pending recovery identity, path or selected scope. $R1"
      !insertmacro nuwaxLogRecoveryFailure Inspect
      ${ifNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "无法核验待恢复记录的产品、路径或安装范围。请使用原账户和原安装范围重试。现存文件、登记与备份已保留。详情：$TEMP\Nuwax-installer-recovery.log"
      ${endif}
      SetErrorLevel 2
      Quit
    ${endif}
  ${endif}
!macroend
!endif


!macro customRemoveFiles
  !insertmacro windowsRequireRegisteredPath
  ${if} ${isUpdated}
    ; Record this uninstaller's own inventory for the parent's preserved backup.
    ; Unknown files must survive even a direct --updated invocation.
    !insertmacro nuwaxRecoveryScripts
    !insertmacro nuwaxExtractUninstallInventory
    StrCpy $R6 "CurrentUser"
    ${if} $installMode == "all"
      StrCpy $R6 "LocalMachine"
    ${endif}
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action RecordPayload -RegistryScope "$R6" -InstallDir "$INSTDIR" -StatePath "$PLUGINSDIR\nuwax-payload-state.txt" -PayloadInventoryPath "$PLUGINSDIR\uninstall-payload.json"`
    Pop $R0
    Pop $R1
    ${if} $R0 != 0
      !insertmacro nuwaxLogRecoveryFailure RecordPayload
      !insertmacro nuwaxStopStandaloneUninstall "无法核验升级恢复记录，卸载入口和现存文件已保留，请使用完整安装包修复。"
    ${endif}
  ${endif}
  !insertmacro nuwaxRemoveOwnedFiles
!macroend

; electron-builder 25's default CHECK_APP_RUNNING only stops matching Nuwax.exe
; processes. The Electron main process owns several helper trees, so a surviving
; child can keep the install directory locked and make the stock retry loop fail.
; First request a graceful shutdown of the app tree, then force-stop that tree if
; it does not exit within the app's 10-second shutdown-cleanup window.
!macro nuwaxFindAppProcess RESULT
  ${if} $installMode == "all"
    ; The assisted installer chooses the install mode at runtime. In this mode,
    ; another Windows user's Nuwax process can hold the shared directory open.
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" ${RESULT}
  ${else}
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" ${RESULT}
  ${endif}
!macroend

; Match the same registry lookup and install directory used by installUtil.nsh's
; uninstallOldVersion. The old uninstaller deletes its entire install directory,
; including user workspaces when they were placed there. Preserve every entry
; outside that directory before invoking it.
!macro nuwaxCaptureShortcutState ROOT_KEY INSTALL_PATH
  ; Prepare moves the old executable away before builder checks FileExists.
  ; Keep the first observation across retries, bound to this exact directory.
  ${if} $nuwaxShortcutStatePath != "${INSTALL_PATH}"
    StrCpy $nuwaxShortcutStatePath "${INSTALL_PATH}"
    StrCpy $nuwaxKeepShortcutsBeforePrepare "false"
    Push $R8
    ReadRegStr $R8 ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}" KeepShortcuts
    ClearErrors
    ${if} $R8 == "true"
    ${andif} ${FileExists} "${INSTALL_PATH}\${APP_EXECUTABLE_FILENAME}"
      StrCpy $nuwaxKeepShortcutsBeforePrepare "true"
    ${endif}
    Pop $R8
  ${endif}
!macroend

!macro nuwaxApplyPreparedShortcutState
  ; Both updater and manual overwrites preserve the registered installation's
  ; shortcut choices. Fresh installs have no captured executable/registration.
  ${if} $nuwaxKeepShortcutsBeforePrepare == "true"
  ${andif} $nuwaxShortcutStatePath == $INSTDIR
    StrCpy $keepShortcuts "true"
  ${endif}
!macroend

!macro nuwaxReadPreparedShortcutState STATE_FILE
  Push $R8
  Push $R9
  StrCpy $R9 ""
  ClearErrors
  FileOpen $R8 "$PLUGINSDIR\${STATE_FILE}.keep-shortcuts" r
  ${ifNot} ${Errors}
    FileRead $R8 $R9
    FileClose $R8
  ${endif}
  ${if} $R9 == "true"
    StrCpy $nuwaxKeepShortcutsBeforePrepare "true"
  ${elseif} $R9 != "false"
    SetErrors
  ${endif}
  Pop $R9
  Pop $R8
!macroend

!macro nuwaxPrepareOldInstall ROOT_KEY STATE_FILE
  !insertmacro nuwaxInstallerPhase Preserve
  StrCpy $R5 "$windowsRegisteredCurrentPath"
  StrCpy $R6 "CurrentUser"
  ${if} $installMode == "all"
    !if "${ROOT_KEY}" != "HKEY_CURRENT_USER"
      StrCpy $R5 "$windowsRegisteredMachinePath"
      StrCpy $R6 "LocalMachine"
    !endif
  ${endif}
  ${if} $R5 != ""
    !insertmacro nuwaxCaptureShortcutState ${ROOT_KEY} $R5
    DetailPrint "正在保全原安装并检查恢复状态，请稍候；所有个人文件将保留..."
    !insertmacro nuwaxRecoveryScripts
    SectionGetSize 0 $R7
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action Prepare -AllowMissingUninstaller $nuwaxRepairConfirmed $nuwaxRequireRecoverySnapshot -RequiredSpaceKB "$R7" -InstallDir "$R5" -StatePath "$PLUGINSDIR\${STATE_FILE}" -RegistryScope "$R6" -InstallRegistryKey "${INSTALL_REGISTRY_KEY}" -UninstallRegistryKey "${UNINSTALL_REGISTRY_KEY}"`
    Pop $R0
    Pop $R1
    DetailPrint "$R1"
    StrCpy $R3 $R1 16
    ${if} $R3 == "RECOVERY_WARNING"
      StrCpy $nuwaxRecoveryWarning "1"
    ${endif}
    ${if} $R0 == 0
      !insertmacro nuwaxReadPreparedShortcutState ${STATE_FILE}
      ${if} ${Errors}
        StrCpy $R0 2
        StrCpy $R1 "Cannot verify the preserved shortcut policy; recovery state was retained."
      ${endif}
    ${endif}
    ${if} $R0 != 0
      !insertmacro nuwaxLogRecoveryFailure Prepare
      ${ifNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "旧版文件保全未完成。请解除占用或使用完整安装包的维护选项重试。现存文件与备份已保留。详情：$TEMP\Nuwax-installer-recovery.log"
      ${endif}
      SetErrorLevel 2
      Quit
    ${endif}
  ${endif}
!macroend

!macro nuwaxRestoreOldInstall STATE_FILE
  !insertmacro nuwaxInstallerPhase Restore
  ${if} ${FileExists} "$PLUGINSDIR\${STATE_FILE}"
    !insertmacro nuwaxRecoveryScripts
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action Restore -StatePath "$PLUGINSDIR\${STATE_FILE}"`
    Pop $R0
    Pop $R1
    ${if} $R0 != 0
      !insertmacro nuwaxLogRecoveryFailure Restore
      MessageBox MB_OK|MB_ICONSTOP "新版已安装，但旧版工作区自动恢复失败。旧文件保留在旧安装目录旁的 Nuwax-installer-recovery 目录，请联系支持。错误码：$R0" /SD IDOK
      SetErrorLevel 2
      Quit
    ${endif}
    ${if} $R1 != ""
      DetailPrint "$R1"
    ${endif}
  ${endif}
!macroend

; installUtil's built-in retry message treats every nonzero old uninstaller
; result as an app lock. If it still fails after preservation, put the old
; program and user files back before aborting the new installation.
!macro nuwaxCheckOldUninstallResult STATE_FILE
  StrCpy $R8 0
  ${if} ${Errors}
    StrCpy $R8 1
  ${endif}
  ${if} $R0 != 0
    StrCpy $R8 1
  ${endif}
  ${if} $R8 == 1
    StrCpy $R8 "missing"
    StrCpy $R6 "CurrentUser"
    ${if} $installMode == "all"
      !if "${STATE_FILE}" == "nuwax-old-shell.txt"
        StrCpy $R6 "LocalMachine"
      !endif
    ${endif}
    ${if} ${FileExists} "$PLUGINSDIR\${STATE_FILE}"
      !insertmacro nuwaxRecoveryScripts
      nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action Rollback -StatePath "$PLUGINSDIR\${STATE_FILE}" -RegistryScope "$R6" -InstallRegistryKey "${INSTALL_REGISTRY_KEY}" -UninstallRegistryKey "${UNINSTALL_REGISTRY_KEY}"`
      Pop $R8
      Pop $R9
      DetailPrint "$R9"
    ${endif}
    ${if} $R8 == 0
      MessageBox MB_OK|MB_ICONSTOP "旧版卸载失败，已恢复原有安装文件。新版安装已停止，请联系支持。" /SD IDOK
    ${elseif} $R8 == "missing"
      MessageBox MB_OK|MB_ICONSTOP "旧版卸载失败，未找到自动恢复记录。新版安装已停止，请联系支持。" /SD IDOK
    ${else}
      MessageBox MB_OK|MB_ICONSTOP "旧版卸载失败，自动恢复未完成。旧文件保留在旧安装目录旁的 Nuwax-installer-recovery 目录，请联系支持。恢复码：$R8" /SD IDOK
    ${endif}
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!macro customUnInstallCheck
  !insertmacro nuwaxCheckOldUninstallResult nuwax-old-shell.txt
  !insertmacro nuwaxInstallerPhase Extract
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro nuwaxCheckOldUninstallResult nuwax-old-current.txt
  !insertmacro nuwaxInstallerPhase Extract
!macroend

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !ifmacrodef uninstallOldVersion
      !include "${BUILD_RESOURCES_DIR}\windows-old-uninstaller.nsh"
    !endif
  !endif
  !ifndef BUILD_UNINSTALLER
    ; Scope callbacks can reparse /D; restore its full (possibly spaced) value.
    !insertmacro nuwaxInstallerPhase Preflight
    !insertmacro windowsInitRegisteredPaths
    !insertmacro nuwaxRequireSafeInstallTarget
    !insertmacro nuwaxConfirmMaintenanceTarget
    !insertmacro windowsRequireRegisteredPath
    !insertmacro nuwaxRequireInstallSpace
  !endif
  ${if} $EXEFILE != "${APP_EXECUTABLE_FILENAME}"
    !ifndef BUILD_UNINSTALLER
      !insertmacro nuwaxInstallerPhase CloseApp
    !endif
    !insertmacro nuwaxFindAppProcess $R0
    ${if} $R0 == 0
      ${ifNot} ${isUpdated}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK customDoStopApp
        Quit
        customDoStopApp:
      ${endIf}

      DetailPrint `Closing running "${PRODUCT_NAME}" and its child processes...`
      System::Call 'kernel32::GetCurrentProcessId() i.R2'

      ; Give app-side cleanup (which can take up to 10 seconds) time to finish.
      ${if} $installMode == "all"
        nsExec::Exec `taskkill /t /im "${APP_EXECUTABLE_FILENAME}" /fi "PID ne $R2"`
      ${else}
        nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /t /im "${APP_EXECUTABLE_FILENAME}" /fi "PID ne $R2" /fi "USERNAME eq %USERNAME%"`
      ${endif}
      Pop $R0

      StrCpy $R1 0
      customWaitForAppExit:
        !insertmacro nuwaxFindAppProcess $R0
        ${if} $R0 != 0
          Goto customAppClosed
        ${endIf}
        ${if} $R1 >= 10
          Goto customForceAppTree
        ${endIf}
        Sleep 1000
        IntOp $R1 $R1 + 1
        Goto customWaitForAppExit

      ; The app did not exit cleanly. Force-stop the process tree so helper
      ; processes do not keep files in the installation directory open.
      customForceAppTree:
      StrCpy $R1 0
      customForceAppTreeLoop:
        ${if} $installMode == "all"
          nsExec::Exec `taskkill /f /t /im "${APP_EXECUTABLE_FILENAME}" /fi "PID ne $R2"`
        ${else}
          nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /f /t /im "${APP_EXECUTABLE_FILENAME}" /fi "PID ne $R2" /fi "USERNAME eq %USERNAME%"`
        ${endif}
        Pop $R0
        Sleep 1000
        !insertmacro nuwaxFindAppProcess $R0
        ${if} $R0 != 0
          Goto customAppClosed
        ${endIf}
        IntOp $R1 $R1 + 1
        ${if} $R1 < 3
          Goto customForceAppTreeLoop
        ${endIf}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY customForceAppTreeLoop
        Quit

      customAppClosed:
    ${endIf}

    !ifndef BUILD_UNINSTALLER
      ; An unprivileged all-users outer instance must let the elevated inner
      ; instance perform preservation. Current-user and already-elevated
      ; installs prepare exactly the registrations that installSection removes.
      ${if} $installMode != "all"
      ${orIf} ${UAC_IsAdmin}
        !insertmacro nuwaxUpdateShortcuts Capture
        !insertmacro nuwaxPrepareOldInstall SHELL_CONTEXT nuwax-old-shell.txt
      ${endif}
    !endif
  ${endIf}
!macroend

; The assisted installer skips CHECK_APP_RUNNING in its elevated UAC inner
; instance. That is the process that actually uninstalls an all-users copy, so
; perform the same close and directory preflight before it reaches the section.
!macro customInit
  !insertmacro nuwaxInitMaintenance
  !insertmacro windowsInitRegisteredPaths
  !insertmacro nuwaxRequireSafeInstallTarget
  ${if} ${Silent}
  ${orif} ${isUpdated}
    !insertmacro nuwaxConfirmMaintenanceTarget
    !insertmacro windowsRequireRegisteredPath
  ${endif}
  ${if} $nuwaxMaintenanceAction != ""
  ${andif} $windowsCurrentPathStatus == "none"
  ${andif} $windowsMachinePathStatus == "none"
    SetErrorLevel 2
    Quit
  ${endif}
  ${if} ${isUpdated}
    SetAutoClose true
  ${endif}
  ${if} ${UAC_IsInnerInstance}
    !insertmacro setInstallModePerAllUsers
    !insertmacro windowsInitRegisteredPaths
    InitPluginsDir
    !insertmacro customCheckAppRunning
  ${endif}
!macroend

; 更新沿用正在运行副本的范围，首次安装仍由向导选择。/D 由更新器传入，
; initMultiUser 已将其解析到 INSTDIR；注册表同时存在两种安装时也不能换副本。
!macro customInstallMode
  !insertmacro windowsSelectUpdateInstallMode
!macroend

; builder 的目录规整回调在跳过目录页后仍运行，会给自定义旧路径追加产品名。
; 更新必须保持原目录；首装继续执行原模板的规整逻辑。
!macro customPageAfterChangeDir
  !insertmacro nuwaxMaintenancePage
  !ifdef allowToChangeInstallationDirectory
    !undef MUI_PAGE_CUSTOMFUNCTION_PRE
    !define MUI_PAGE_CUSTOMFUNCTION_PRE nuwaxInstFilesPre
  !endif
  Function nuwaxInstFilesPre
    !ifdef allowToChangeInstallationDirectory
      ${ifNot} ${isUpdated}
      ${andif} $nuwaxMaintenanceAction == ""
        Call instFilesPre
      ${endif}
    !endif
  FunctionEnd
  !insertmacro nuwaxInstallSpacePage
!macroend

; 只有成功安装后才进入完成页。升级直接以原桌面用户打开新版并跳过此页；
; 首装保留默认的运行复选框和完成按钮。静默更新仍由 vendor 的 installSection 启动。
!macro customFinishPage
  Function nuwaxStartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  Function nuwaxFinishPagePre
    ${if} ${isUpdated}
      HideWindow
      Call nuwaxStartApp
      Abort
    ${endif}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE nuwaxFinishPagePre
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION nuwaxStartApp
  !insertmacro MUI_PAGE_FINISH
!macroend

; installSection invokes this after the old uninstaller, new payload extraction,
; and registry update. Restore every non-application entry at its old path;
; known Electron payload files remain in the persistent recovery directory.
!macro customInstall
  !insertmacro nuwaxInstallerPhase Restore
  !insertmacro nuwaxRestoreOldInstall nuwax-old-shell.txt
  ${if} $installMode == "all"
    !insertmacro nuwaxRestoreOldInstall nuwax-old-current.txt
  ${endif}
  !insertmacro nuwaxUpdateShortcuts Repair
  ; A preserved shortcut can intentionally target another installed copy.
  ; Always launch the selected executable after this installation finishes.
  StrCpy $launchLink "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${if} $nuwaxRecoveryWarning == "1"
  ${andifNot} ${Silent}
    MessageBox MB_OK|MB_ICONEXCLAMATION "当前安装已修复，现存文件已保留。上次备份已丢失或无法自动恢复，其中的旧文件无法保证找回，请核对您的文件。诊断记录保留在原安装目录旁。"
  ${endif}
  !insertmacro nuwaxMaintenanceComplete
  !insertmacro nuwaxInstallerPhase Installed
  !insertmacro nuwaxRecordUpdateCompletion
  !insertmacro nuwaxLocalizeWindowsEntries
  ; Only this successful install path authorizes deleting completed backups.
  ; Reconcile during uninstall and Restore during a repair do not schedule it.
  !insertmacro nuwaxRecoveryScripts
  !insertmacro nuwaxExtractUninstallInventory
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\normalize-old-install.ps1" -Action Complete -InstallDir "$INSTDIR" -StatePath "$PLUGINSDIR\nuwax-cleanup-state.txt" -PayloadInventoryPath "$PLUGINSDIR\uninstall-payload.json"`
  Pop $R0
  Pop $R1
  ${if} $R0 != 0
    !insertmacro nuwaxLogRecoveryFailure CleanupSchedule
  ${else}
    DetailPrint "$R1"
  ${endif}
  ClearErrors
  SetErrorLevel 0
!macroend
