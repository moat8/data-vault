# Match NSIS's per-user / per-machine installation context. Never register unpacked apps.
!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\${MOAT8_URL_SCHEME}" "" "URL:Moat8 Data Vault"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${MOAT8_URL_SCHEME}" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\${MOAT8_URL_SCHEME}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  # Another installation may now own this scheme; only remove this install's command.
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\${MOAT8_URL_SCHEME}\shell\open\command" ""
  ${if} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    DeleteRegKey SHELL_CONTEXT "Software\Classes\${MOAT8_URL_SCHEME}"
  ${endIf}
!macroend
