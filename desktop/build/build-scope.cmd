@echo off
setlocal
rem NSIS itself runs as x86, including when the application payload is ARM64.
set "vs="
pushd "%ProgramFiles(x86)%\Microsoft Visual Studio\Installer" || exit /b 1
for /f "delims=" %%i in ('vswhere.exe -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath') do set "vs=%%i"
popd
if not defined vs (
  echo Visual Studio C++ x86 build tools are required for the NSIS scope page. 1>&2
  exit /b 1
)
set "VSCMD_SKIP_SENDTELEMETRY=1"
call "%vs%\Common7\Tools\VsDevCmd.bat" -no_logo -arch=x86
if errorlevel 1 exit /b 1
cl /nologo /LD /MT /W4 /WX /O1 /utf-8 /std:c++17 /EHsc /Fo"%~1.obj" "%~dp0installer-scope.cpp" /link /OUT:"%~1" /NOIMPLIB user32.lib gdi32.lib comctl32.lib gdiplus.lib
set "result=%errorlevel%"
del /q "%~1.obj"
exit /b %result%
