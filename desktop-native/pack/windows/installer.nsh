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

; zekktris:// links, as the app before this one has them.
!macro customInstall
  WriteRegStr SHELL_CONTEXT "${LINKS}" "" "URL:zekktris"
  WriteRegStr SHELL_CONTEXT "${LINKS}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "${LINKS}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

; What the app itself has written goes with it. But not when a newer version takes its place in the same moment.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey SHELL_CONTEXT "${LINKS}"
    DeleteRegKey HKCU "Software\Classes\AppUserModelId\${APP_ID}"
    DeleteRegValue HKCU "${AT_LOGIN}" "${APP_ID}"
    DeleteRegValue HKCU "${NOT_AT_LOGIN}" "${APP_ID}"
  ${endIf}
!macroend
