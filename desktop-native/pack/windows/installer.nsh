; What the installer for Windows does besides the packer's own work. Everything here is called by its scripts.

; The part of Windows that shows our pages, WebView2. Windows 11 has it. A few computers with Windows 10 don't. Microsoft
; says where its version stands: https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution
!define WEB_VIEW "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define LINKS "Software\Classes\zekktris"
!define AT_LOGIN "Software\Microsoft\Windows\CurrentVersion\Run"
!define NOT_AT_LOGIN "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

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
        ; Somebody was using the app that is here. It goes on as it was.
        Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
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
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -eq $$env:ZEKKTRIS } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"`
      Pop $3
      !insertmacro waitForApp $0 25
    ${endIf}
    ${if} $0 == 1
    ${andIf} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDCANCEL`
      Quit
    ${endIf}
  ${loop}
!macroend

; zekktris:// links, as the app before this one has them.
!macro customInstall
  WriteRegStr SHELL_CONTEXT "${LINKS}" "" "URL:zekktris"
  WriteRegStr SHELL_CONTEXT "${LINKS}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "${LINKS}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

; What the app itself has written goes with it. Links and its start at login stay when another version takes its place in the
; same moment. What it has told Windows about its notifications doesn't: every start writes that anew, and the app before
; this one doesn't know of it.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\${APP_ID}"
  ${ifNot} ${isUpdated}
    DeleteRegKey SHELL_CONTEXT "${LINKS}"
    DeleteRegValue HKCU "${AT_LOGIN}" "${APP_ID}"
    DeleteRegValue HKCU "${NOT_AT_LOGIN}" "${APP_ID}"
  ${endIf}
!macroend

; ── An update ──
;
; Nobody is asked anything, and nothing waits for a click. Ours comes without a window. The app before this one starts it
; with its pages: then only the one with the bar is seen, as long as it takes.

; For whom it is installed: for whom it is there.
!macro customInstallMode
  ${if} ${isUpdated}
    ${if} $installMode == "all"
      StrCpy $isForceMachineInstall "1"
    ${else}
      StrCpy $isForceCurrentInstall "1"
    ${endIf}
  ${endIf}
!macroend

; The last page with its "Run Zekktris" is the packer's, except for `startByItself`.
!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endIf}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  Function startByItself
    ${if} ${isForceRun}
      ; The app comes to the front for whoever waits for it. Only a window that is there itself can hand that on.
      System::Call 'user32::AllowSetForegroundWindow(i -1)'
      HideWindow
      Call StartApp
      Abort
    ${endIf}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE startByItself
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend
