; CLI Server 资源管理器右键菜单注册（当前用户 HKCU，无需管理员）。
!macro customInstall
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLIServer" "" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLIServer" "MUIVerb" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLIServer" "Icon" '"$INSTDIR\cli-server-desktop.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\CLIServer\command" "" '"$INSTDIR\cli-server-desktop.exe" --open-path "%1\\"'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLIServer" "" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLIServer" "MUIVerb" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLIServer" "Icon" '"$INSTDIR\cli-server-desktop.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\CLIServer\command" "" '"$INSTDIR\cli-server-desktop.exe" --open-path "%V\\"'
  WriteRegStr HKCU "Software\Classes\Drive\shell\CLIServer" "" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\Drive\shell\CLIServer" "MUIVerb" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\Drive\shell\CLIServer" "Icon" '"$INSTDIR\cli-server-desktop.exe",0'
  WriteRegStr HKCU "Software\Classes\Drive\shell\CLIServer\command" "" '"$INSTDIR\cli-server-desktop.exe" --open-path "%1\\"'
  WriteRegStr HKCU "Software\Classes\*\shell\CLIServer" "" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\*\shell\CLIServer" "MUIVerb" "使用 CLI Server 打开"
  WriteRegStr HKCU "Software\Classes\*\shell\CLIServer" "Icon" '"$INSTDIR\cli-server-desktop.exe",0'
  WriteRegStr HKCU "Software\Classes\*\shell\CLIServer\command" "" '"$INSTDIR\cli-server-desktop.exe" --open-path "%1"'
!macroend
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\CLIServer"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\CLIServer"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\CLIServer"
  DeleteRegKey HKCU "Software\Classes\*\shell\CLIServer"
!macroend
