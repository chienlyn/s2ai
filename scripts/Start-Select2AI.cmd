@echo off
setlocal
rem Extract to a writable folder and use this launcher for isolated test data.
set "APPDATA=%~dp0data"
set "WEBVIEW2_USER_DATA_FOLDER=%~dp0data\webview"
if not exist "%APPDATA%\Select2AI" mkdir "%APPDATA%\Select2AI"
if not exist "%APPDATA%\Select2AI" (
  echo Cannot create portable data folder. Extract to a writable location.
  pause
  exit /b 1
)
start "" /D "%~dp0" "%~dp0Select2AI.exe"
endlocal
