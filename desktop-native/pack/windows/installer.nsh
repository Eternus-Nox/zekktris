; What the installer for Windows does besides the packer's own work. Everything here is called by its scripts.

; The part of Windows that shows our pages, WebView2. Windows 11 has it. A few computers with Windows 10 don't. Microsoft
; says where its version stands: https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution
!define WEB_VIEW "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define LINKS "Software\Classes\zekktris"
; Who hears a click on a notification (src/system/windows/notes.rs).
!define CLICKS "Software\Classes\CLSID\{3369E107-DF65-5012-8B34-87CBA3254D9A}"
!define AT_LOGIN "Software\Microsoft\Windows\CurrentVersion\Run"
!define NOT_AT_LOGIN "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
; The new program until it takes its place. It has this name from pack.sh.
!define BESIDE "Zekktris.new.exe"

; Nothing stays in IT when there is none.
!macro readWebView IT
  ReadRegStr ${IT} HKLM "SOFTWARE\WOW6432Node\${WEB_VIEW}" "pv"
  ${if} ${IT} == ""
  ${orIf} ${IT} == "0.0.0.0"
    ReadRegStr ${IT} HKCU "Software\${WEB_VIEW}" "pv"
  ${endIf}
  ${if} ${IT} == "0.0.0.0"
    StrCpy ${IT} ""
  ${endIf}
!macroend

; Somebody was using the app that is here. It goes on as it was before the update, and not as an administrator.
!macro goOn
  ${if} ${isForceRun}
    ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "--updated"
  ${endIf}
!macroend

!macro giveUp
  !insertmacro goOn
  SetErrorLevel 2
  Quit
!macroend

; Before anything is asked or changed. Microsoft's own installer fetches what is missing. It needs no administrator.
!macro customInit
  !insertmacro readWebView $0
  ${if} $0 == ""
    InitPluginsDir
    File "/oname=$PLUGINSDIR\web-view.exe" "${BUILD_RESOURCES_DIR}\web-view.exe"
    ${if} ${Silent}
      ExecWait '"$PLUGINSDIR\web-view.exe" /silent /install'
    ${else}
      ExecWait '"$PLUGINSDIR\web-view.exe" /install'
    ${endIf}
    !insertmacro readWebView $0
    ${if} $0 == ""
      ${if} ${isForceRun}
        !insertmacro goOn
      ${else}
        MessageBox MB_OK|MB_ICONEXCLAMATION "Zekktris needs a part of Windows that is missing here, Microsoft Edge WebView2, and it could not be installed. Nothing was changed.$\r$\n$\r$\nPlease look at the internet connection and start this again." /SD IDOK
      ${endIf}
      SetErrorLevel 3
      Quit
    ${endIf}
  ${endIf}
!macroend

; 1 in IT: the program is there and runs. Windows lets nobody write into one that does.
!macro appRuns IT
  System::Call 'kernel32::CreateFile(t "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .r1 ?e'
  Pop ${IT}
  ${if} $1 != -1
    System::Call 'kernel32::CloseHandle(p r1)'
    StrCpy ${IT} 0
  ${elseIf} ${IT} == 32
    StrCpy ${IT} 1
  ${else}
    StrCpy ${IT} 0
  ${endIf}
!macroend

; Until it has ended, but for no longer than this many fifths of a second.
!macro waitForApp IT LONGEST
  ${for} $2 1 ${LONGEST}
    !insertmacro appRuns ${IT}
    ${if} ${IT} == 0
      ${exitFor}
    ${endIf}
    Sleep 200
  ${next}
!macroend

; Nobody can replace or remove a program that runs, so it has to end first. The packer looks for it, too, but counts what
; PowerShell finds, and that has no number for a single one. The app before this one runs as five programs, this one as
; one: it would stay open, and nobody would hear of it. An uninstaller is used by all later versions. So this has to be
; right from the first one on.
!macro customCheckAppRunning
  !insertmacro appRuns $0
  ${if} $0 == 1
    ${if} ${isUpdated}
      ; It has started this, and is about to end by itself.
      !insertmacro waitForApp $0 10
    ${elseIf} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDCANCEL`
      Quit
    ${endIf}
  ${endIf}

  ${doWhile} $0 == 1
    DetailPrint "$(appClosing)"
    ; Ours listens. It leaves a call, and takes its icon away.
    FindWindow $3 "ZekktrisTray"
    ${if} $3 != 0
      SendMessage $3 ${WM_CLOSE} 0 0 /TIMEOUT=2000
      !insertmacro waitForApp $0 25
    ${endIf}
    ${if} $0 == 1
      ; The app before this one doesn't. The name of a folder can have a ' in it, so it isn't written into the command.
      System::Call 'kernel32::SetEnvironmentVariable(t "ZEKKTRIS", t "$INSTDIR\${APP_EXECUTABLE_FILENAME}")'
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -eq $$env:ZEKKTRIS } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"`
      Pop $3
      !insertmacro waitForApp $0 25
    ${endIf}
    ${if} $0 == 1
    ${andIf} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDCANCEL`
      !insertmacro giveUp
    ${endIf}
  ${loop}
!macroend

; ── The new one takes the place of the one that is there ──
;
; The packer first takes the older version away, and then unpacks the new one. An end at that moment would leave people with
; nothing. Here the new one comes first. It is unpacked beside the older one and takes its place in a single step: whatever
; happens, a whole program is there.

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    ; The app was taken off.
    Function un.onUninstSuccess
      ${ifNot} ${isUpdated}
        !insertmacro deleteLink "$oldDesktopLink"
        !insertmacro deleteLink "$oldStartMenuLink"
      ${endIf}
    FunctionEnd
  !else
    Var olderUninstaller

    ; This comes before the packer's own section.
    Section "-prepare"
      ; It is there for everybody. The packer would ask for an administrator in its section, and that is too late for what
      ; comes now. Everything else is then done by a second one, which Windows starts as an administrator.
      ${if} ${Silent}
      ${andIf} $hasPerMachineInstallation == "1"
        ${ifNot} ${UAC_IsAdmin}
          !insertmacro UAC_RunElevated
          ${if} $0 != 0
          ${orIf} $1 != 1
            !insertmacro giveUp
          ${endIf}
          Quit
        ${endIf}
        !insertmacro setInstallModePerAllUsers
      ${endIf}

      !insertmacro customCheckAppRunning

      ; The packer finds the older version by this value. In another folder it may take that one away.
      ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${if} $0 == $INSTDIR
        ReadRegStr $olderUninstaller SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
        DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${endIf}
    SectionEnd

    ; The disk is full, for example.
    Function .onInstFailed
      !insertmacro goOn
    FunctionEnd
  !endif
!macroend

; The packer has looked for an older version, and asks how it went.
!macro customUnInstallCheck
  ${if} $olderUninstaller != ""
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString "$olderUninstaller"
  ${elseIf} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    !insertmacro giveUp
  ${endIf}
!macroend

; The packer has unpacked the new one.
!macro customFiles_x64
  ; Windows writes a file to the disk when it finds the time. Here it has to be there before its name counts.
  System::Call 'kernel32::CreateFile(t "$INSTDIR\${BESIDE}", i 0x40000000, i 3, p 0, i 3, i 0, p 0) p .r1'
  System::Call 'kernel32::FlushFileBuffers(p r1)'
  System::Call 'kernel32::CloseHandle(p r1)'

  ; Can it run here? Only half of it may have fitted onto the disk, or a virus scanner has taken it away.
  StrCpy $0 0
  ClearErrors
  ExecWait '"$INSTDIR\${BESIDE}" --works' $1
  ${ifNot} ${Errors}
  ${andIf} $1 == 0
    ${for} $4 1 10
      ; 1: in place of the older one. 8: this, too, has to be on the disk before it goes on.
      System::Call 'kernel32::MoveFileEx(t "$INSTDIR\${BESIDE}", t "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 9) i .r0'
      ${if} $0 != 0
        ${exitFor}
      ${endIf}
      ; Somebody has opened the older one again.
      Sleep 500
      !insertmacro customCheckAppRunning
    ${next}
  ${endIf}
  ${if} $0 == 0
    Delete "$INSTDIR\${BESIDE}"
    MessageBox MB_OK|MB_ICONEXCLAMATION "Zekktris ${VERSION} could not be installed here. Nothing was changed." /SD IDOK
    !insertmacro giveUp
  ${endIf}

  ; What only the app before this one needs. The last folder says that there is something to do.
  ${if} ${FileExists} "$INSTDIR\resources\*.*"
    RMDir /r "$INSTDIR\locales"
    Delete "$INSTDIR\*.dll"
    Delete "$INSTDIR\*.pak"
    Delete "$INSTDIR\*.bin"
    Delete "$INSTDIR\icudtl.dat"
    Delete "$INSTDIR\vk_swiftshader_icd.json"
    Delete "$INSTDIR\LICENSE*"
    RMDir /r "$INSTDIR\resources"
  ${endIf}
!macroend

; zekktris:// links, as the app before this one has them.
!macro customInstall
  WriteRegStr SHELL_CONTEXT "${LINKS}" "" "URL:zekktris"
  WriteRegStr SHELL_CONTEXT "${LINKS}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "${LINKS}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

; The packer has deleted it, but Explorer may have looked at it in that moment. Then it is still there, and leads nowhere.
!macro deleteLink IT
  ${for} $2 1 20
    ${ifNot} ${FileExists} "${IT}"
      ${exitFor}
    ${endIf}
    Delete "${IT}"
    Sleep 100
  ${next}
!macroend

; What the app itself has written goes with it. Links and its start at login stay when another version takes its place in the
; same moment. What it has told Windows about its notifications doesn't: every start writes that anew, and the app before
; this one doesn't know of it.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\${APP_ID}"
  DeleteRegKey HKCU "${CLICKS}"
  ${ifNot} ${isUpdated}
    DeleteRegKey SHELL_CONTEXT "${LINKS}"
    ; The app before this one always wrote them for one person, also where it was there for everybody.
    DeleteRegKey HKCU "${LINKS}"
    DeleteRegValue HKCU "${AT_LOGIN}" "${APP_ID}"
    DeleteRegValue HKCU "${NOT_AT_LOGIN}" "${APP_ID}"
  ${endIf}
!macroend
