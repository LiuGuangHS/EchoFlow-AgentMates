; Adapted from app-builder-lib 26.8.1 templates/nsis/multiUser.nsh.
; The upstream fixed-size struct read copies NSIS_MAX_STRLEN characters from
; a shell allocation sized for just one path. On Windows this can cross the
; allocation boundary. Stop at NUL while keeping the registered and /D paths.
; The MIT License (MIT)
;
; Copyright (c) 2015 Loopline Systems
;
; Permission is hereby granted, free of charge, to any person obtaining a copy
; of this software and associated documentation files (the "Software"), to deal
; in the Software without restriction, including without limitation the rights
; to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
; copies of the Software, and to permit persons to whom the Software is
; furnished to do so, subject to the following conditions:
;
; The above copyright notice and this permission notice shall be included in all
; copies or substantial portions of the Software.
;
; THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
; IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
; FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
; AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
; LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
; OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
; SOFTWARE.

; The builder reads /D through the end of the raw command line in both
; install modes. PowerShell can append a space after the final argument.
; Retain interior spaces, including those in the product name.
!ifdef StdUtils.GetAllParameters
  !define AgentMatesOriginalParameters "${StdUtils.GetAllParameters}"
  !macro AgentMatesReadParameters output flags
    ${AgentMatesOriginalParameters} ${output} ${flags}
    ${StdUtils.TrimStrRight} ${output}
  !macroend
  !define /redef StdUtils.GetAllParameters "!insertmacro AgentMatesReadParameters"
!endif

!macroundef setInstallModePerUser
!macro setInstallModePerUser
  StrCpy $installMode CurrentUser
  SetShellVarContext current
  ReadRegStr $perUserInstallationFolder HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $perUserInstallationFolder != ""
    StrCpy $INSTDIR $perUserInstallationFolder
  ${Else}
    StrCpy $0 "$LOCALAPPDATA\Programs"
    System::Store S
    ; Resolving the default must not create a folder when the user cancels.
    System::Call 'shell32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i 0, p 0, *p .r2)i.r1'
    ${If} $1 == 0
      System::Call 'kernel32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})'
      System::Call 'ole32::CoTaskMemFree(p r2)'
    ${EndIf}
    StrCpy $INSTDIR "$0\${APP_FILENAME}"
    System::Store L
  ${EndIf}
  !insertmacro GetDParameter $R0
  ${If} $R0 != ""
    StrCpy $INSTDIR $R0
  ${EndIf}
!macroend

!ifmacrodef MUI_PAGE_DIRECTORY
!ifndef BUILD_UNINSTALLER
  ; The assisted template inserts the directory page directly after the
  ; scope page. Supply its show hook at declaration time, after MUI consumes
  ; the first hook. Keep MUI's actual path control, Browse and validation.
  !macroundef MUI_PAGE_DIRECTORY
  !macro MUI_PAGE_DIRECTORY
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW AgentMatesShowDirectory
    !insertmacro MUI_PAGE_INIT
    !insertmacro MUI_PAGEDECLARATION_DIRECTORY
  !macroend
!endif
!endif
