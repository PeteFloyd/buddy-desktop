!define BUDDY_SSO_HELPERS "${__FILEDIR__}"

!macro buddyPublishPrivateSso
  ; The upstream installation status is saved in $0. Complete registration even
  ; on config failure so that repair/uninstall still targets the installed app.
  ${If} $0 == 0
    ClearErrors
    File "/oname=$PLUGINSDIR\private-sso-install.ps1" "${BUDDY_SSO_HELPERS}\private-sso-install.ps1"
    File "/oname=$PLUGINSDIR\private-sso-config.mjs" "${BUDDY_SSO_HELPERS}\private-sso-config.mjs"
    IfErrors buddySsoFailed
    nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\private-sso-install.ps1" -Action Prepare -Stage "$PLUGINSDIR\private-sso"'
    Pop $1
    StrCmp $1 "0" 0 buddySsoFailed
    File "/oname=$PLUGINSDIR\private-sso\config" "${BUDDY_PRIVATE_SSO_FILE}"
    IfErrors buddySsoFailed
    nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\private-sso-install.ps1" -Action Publish -Stage "$PLUGINSDIR\private-sso" -Node "$INSTDIR\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"'
    Pop $1
    StrCmp $1 "0" 0 buddySsoFailed
    RMDir /r "$PLUGINSDIR\private-sso"
    Goto buddySsoDone
  ${EndIf}
buddySsoFailed:
  RMDir /r "$PLUGINSDIR\private-sso"
  SetErrorLevel 2
  MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_FAILED)" /SD IDOK
  Quit
buddySsoDone:
!macroend
