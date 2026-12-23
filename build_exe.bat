@echo off
setlocal
title Build PyRevise Studio (.exe)

cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [INFO] Virtual environment missing. Run start.bat once first to create .venv.
    pause
    exit /b 1
)

echo [INFO] Installing PyInstaller in .venv ...
.venv\Scripts\python.exe -m pip install --upgrade pyinstaller
if errorlevel 1 (
    echo [ERROR] Failed to install PyInstaller.
    pause
    exit /b 1
)

echo [INFO] Building standalone folder dist\PyReviseStudio\PyReviseStudio.exe ...
.venv\Scripts\python.exe -m PyInstaller --clean --noconfirm pyrevise.spec
if errorlevel 1 (
    echo [ERROR] PyInstaller build failed.
    pause
    exit /b 1
)

echo.
echo [SUCCESS] Built dist\PyReviseStudio\PyReviseStudio.exe
echo Distribute the entire dist\PyReviseStudio folder to run without system Python!
pause
