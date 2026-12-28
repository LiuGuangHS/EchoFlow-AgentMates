; The assisted installer expands this hook immediately before PAGE_INSTALL_MODE.
; Keep its two radio buttons, registration detection, command-line overrides and
; UAC leave handler. Only the interactive install page gets a visual layer.
!macro customWelcomePage
  !include "${BUILD_RESOURCES_DIR}\installer-user-mode.nsh"
  !define MUI_PAGE_HEADER_TEXT "安装位置"
  !define MUI_PAGE_HEADER_SUBTEXT "${ECHOFLOW_PRODUCT_NAME}"
  !define MUI_DIRECTORYPAGE_TEXT_TOP "可以使用默认位置，或点击“浏览”选择其他文件夹。"
  !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "安装位置"
  !define MUI_FINISHPAGE_TITLE "安装完成"
  !define MUI_FINISHPAGE_TEXT "${ECHOFLOW_PRODUCT_NAME} 已安装。"
  !define MUI_FINISHPAGE_RUN_TEXT "启动 ${ECHOFLOW_PRODUCT_NAME}"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW AgentMatesShowScope
!macroend

!macro customHeader
  SetFont "Microsoft YaHei UI" 8
  Caption "安装程序"

  Function AgentMatesLoadStyle
    !tempfile SCOPE_TEMP
    !define SCOPE_LIBRARY "${SCOPE_TEMP}.dll"
    !ifdef NSIS_WIN32_MAKENSIS
      !system 'call "${BUILD_RESOURCES_DIR}\build-scope.cmd" "${SCOPE_LIBRARY}"' = 0
    !else
      !system 'i686-w64-mingw32-g++ -std=c++17 -Os -Wall -Wextra -Werror -shared -static -s -o "${SCOPE_LIBRARY}" "${BUILD_RESOURCES_DIR}/installer-scope.cpp" -lgdiplus -lcomctl32 -lgdi32' = 0
    !endif
    InitPluginsDir
    ; Going back from the directory page reuses the loaded plugin.
    SetOverwrite off
    File "/oname=$PLUGINSDIR\installer-scope.dll" "${SCOPE_LIBRARY}"
    SetOverwrite on
    !delfile "${SCOPE_LIBRARY}"
    !delfile "${SCOPE_TEMP}"
    !undef SCOPE_TEMP
    !undef SCOPE_LIBRARY
  FunctionEnd

  Function AgentMatesShowScope
    Call AgentMatesLoadStyle
    ; The plugin reads the existing HWNDs and captions from the saved register
    ; block. No stack arguments to unbalance if the OS refuses a visual plugin.
    System::Store S
    StrCpy $0 $MultiUser.InstallModePage
    StrCpy $1 $MultiUser.InstallModePage.AllUsers
    StrCpy $2 $MultiUser.InstallModePage.CurrentUser
    StrCpy $3 $MultiUser.InstallModePage.Text
    StrCpy $4 $RadioButtonLabel1
    StrCpy $5 "安装 ${ECHOFLOW_PRODUCT_NAME}"
    ; Short native captions also serve high contrast and plugin fallback.
    SendMessage $3 ${WM_SETTEXT} 0 "STR:$5"
    SendMessage $1 ${WM_SETTEXT} 0 "STR:所有用户"
    SendMessage $2 ${WM_SETTEXT} 0 "STR:仅当前用户"
    StrCpy $6 "0"
    ${IfNot} ${UAC_IsAdmin}
      StrCpy $6 "1"
    ${EndIf}
    StrCpy $7 $hasPerMachineInstallation
    StrCpy $8 $hasPerUserInstallation
    CallInstDLL "$PLUGINSDIR\installer-scope.dll" /NOUNLOAD Attach
    System::Store L
  FunctionEnd

  Function AgentMatesShowDirectory
    ; /currentuser and the inner UAC instance can bypass the scope page.
    Call AgentMatesLoadStyle
    System::Store S
    StrCpy $0 $mui.DirectoryPage
    StrCpy $1 $mui.DirectoryPage.Directory
    StrCpy $2 $mui.DirectoryPage.BrowseButton
    StrCpy $3 $mui.DirectoryPage.Text
    StrCpy $4 $mui.DirectoryPage.DirectoryBox
    StrCpy $5 "安装 ${ECHOFLOW_PRODUCT_NAME}"
    StrCpy $6 $mui.DirectoryPage.SpaceRequired
    StrCpy $7 $mui.DirectoryPage.SpaceAvailable
    StrCpy $8 "directory"
    CallInstDLL "$PLUGINSDIR\installer-scope.dll" /NOUNLOAD Attach
    System::Store L
  FunctionEnd
!macroend
