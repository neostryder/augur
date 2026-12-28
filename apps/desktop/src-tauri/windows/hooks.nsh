Var AugurServiceWasInstalled

!macro AugurTrace TEXT
  Push $R9
  ClearErrors
  CreateDirectory "$LOCALAPPDATA\Augur"
  FileOpen $R9 "$LOCALAPPDATA\Augur\update-install.log" a
  FileSeek $R9 0 END
  FileWrite $R9 "${TEXT}$\r$\n"
  FileClose $R9
  ClearErrors
  Pop $R9
!macroend

; Windows permits a running executable to move aside while its process keeps the old image.
!macro AugurAside FILE ID
  IfFileExists "$INSTDIR\service\${FILE}" 0 augur_${ID}_done
  StrCpy $R0 0
  augur_${ID}_aside:
    IfFileExists "$INSTDIR\service\${FILE}.old$R0" 0 augur_${ID}_rename
    IntOp $R0 $R0 + 1
    Goto augur_${ID}_aside
  augur_${ID}_rename:
    ClearErrors
    Rename "$INSTDIR\service\${FILE}" "$INSTDIR\service\${FILE}.old$R0"
    IfErrors augur_aside_failed
    !if "${ID}" == "host"
      StrCpy $R1 "$INSTDIR\service\${FILE}.old$R0"
    !endif
    !if "${ID}" == "browser"
      StrCpy $R2 "$INSTDIR\service\${FILE}.old$R0"
    !endif
  augur_${ID}_done:
!macroend

!macro AugurStopService
  !insertmacro AugurTrace "AugurStopService start"
  StrCpy $AugurServiceWasInstalled "0"
  IfFileExists "$INSTDIR\service\augur.mjs" 0 augur_skip_stop
    StrCpy $AugurServiceWasInstalled "1"
    DetailPrint "Stopping the Augur service. Running jobs and open chats keep running."
    nsExec::ExecToStack '"$INSTDIR\service\augur-node.exe" "$INSTDIR\service\augur.mjs" service stop --keep-jobs'
    Pop $0
    Pop $1
    StrCmp $0 "0" 0 augur_stop_failed
    Delete "$INSTDIR\service\augur-node.exe.old*"
    Delete "$INSTDIR\service\jobhost.exe.old*"
    Delete "$INSTDIR\service\augur-browser-host.exe.old*"
    StrCpy $R1 ""
    StrCpy $R2 ""
    !insertmacro AugurAside "jobhost.exe" "host"
    !insertmacro AugurAside "augur-browser-host.exe" "browser"
    !insertmacro AugurAside "augur-node.exe" "node"
    Goto augur_skip_stop
  augur_aside_failed:
    StrCmp $R2 "" augur_restore_jobhost
    ClearErrors
    Rename "$R2" "$INSTDIR\service\augur-browser-host.exe"
    IfErrors augur_stop_failed
  augur_restore_jobhost:
    StrCmp $R1 "" augur_restore_service
    ClearErrors
    Rename "$R1" "$INSTDIR\service\jobhost.exe"
    IfErrors augur_stop_failed
  augur_restore_service:
    nsExec::ExecToStack '"$INSTDIR\service\augur-node.exe" "$INSTDIR\service\augur.mjs" service start'
    Pop $0
    Pop $1
  augur_stop_failed:
    !insertmacro AugurTrace "AugurStopService failed"
    SetErrorLevel 1
    MessageBox MB_ICONEXCLAMATION|MB_OK "Augur could not prepare the service upgrade. Running workers were left alone." /SD IDOK
    Abort
  augur_skip_stop:
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro AugurTrace "NSIS_HOOK_PREINSTALL start"
  !insertmacro AugurStopService
  !insertmacro AugurTrace "NSIS_HOOK_PREINSTALL end"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro AugurTrace "NSIS_HOOK_POSTINSTALL"
  IfFileExists "$INSTDIR\browser-extension\bundle.json" augur_browser_seeded
  IfFileExists "$INSTDIR\service\browser-extension\manifest.json" 0 augur_browser_seeded
  CreateDirectory "$INSTDIR\browser-extension"
  ClearErrors
  CopyFiles /SILENT "$INSTDIR\service\browser-extension\*" "$INSTDIR\browser-extension"
  IfErrors 0 augur_browser_seeded
  Delete "$INSTDIR\browser-extension\bundle.json"
  augur_browser_seeded:
  StrCmp $AugurServiceWasInstalled "1" 0 augur_no_service_restart
    nsExec::ExecToStack '"$INSTDIR\service\augur-node.exe" "$INSTDIR\service\augur.mjs" service start'
    Pop $0
    Pop $1
    StrCmp $0 "0" augur_no_service_restart
    !insertmacro AugurTrace "Augur replacement service failed to start"
    SetErrorLevel 1
    MessageBox MB_ICONEXCLAMATION|MB_OK "Augur was installed. Open Augur to retry starting the service." /SD IDOK
  augur_no_service_restart:
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AugurTrace "NSIS_HOOK_PREUNINSTALL start"
  !insertmacro AugurStopService
!macroend

!macro AugurUnregisterBrowser VENDOR NAME
  ReadRegStr $R0 HKCU "${VENDOR}\NativeMessagingHosts\com.augur.browser" ""
  StrCmp $R0 "$INSTDIR\browser-hosts\com.augur.browser-${NAME}.json" 0 +3
  DeleteRegKey HKCU "${VENDOR}\NativeMessagingHosts\com.augur.browser"
  Delete "$INSTDIR\browser-hosts\com.augur.browser-${NAME}.json"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; A copy still running when Augur is removed goes at the next restart.
  Delete /REBOOTOK "$INSTDIR\service\augur-node.exe.old*"
  Delete /REBOOTOK "$INSTDIR\service\jobhost.exe.old*"
  Delete /REBOOTOK "$INSTDIR\service\augur-browser-host.exe.old*"
  !insertmacro AugurUnregisterBrowser "Software\BraveSoftware\Brave-Browser" "Brave"
  !insertmacro AugurUnregisterBrowser "Software\Google\Chrome" "Chrome"
  !insertmacro AugurUnregisterBrowser "Software\Microsoft\Edge" "Edge"
  Delete "$INSTDIR\browser-hosts\managed-extension.json"
  RMDir "$INSTDIR\service"
  RMDir "$INSTDIR"
!macroend
