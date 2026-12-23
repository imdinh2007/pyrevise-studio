@echo off
setlocal EnableDelayedExpansion
title PyRevise Studio

cd /d "%~dp0"

set "PY_CMD="
where py >nul 2>nul && (
    py -3 --version >nul 2>nul && set "PY_CMD=py -3"
)
if "%PY_CMD%"=="" (
    where python >nul 2>nul && set "PY_CMD=python"
)
if "%PY_CMD%"=="" (
    echo [ERROR] Python 3.10+ was not found on PATH.
    echo Please install Python from https://www.python.org/downloads/ and check "Add Python to PATH".
    pause
    exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
    echo [INFO] Creating local virtual environment in .venv ...
    %PY_CMD% -m venv .venv
    if errorlevel 1 (
        echo [ERROR] Failed to create virtual environment.
        pause
        exit /b 1
    )
)

set "REQ_HASH_FILE=.venv\.req_stamp"
set "INSTALL_DEPS=0"
if not exist "%REQ_HASH_FILE%" set "INSTALL_DEPS=1"
if exist "%REQ_HASH_FILE%" (
    for %%F in (requirements.txt) do set "CUR_STAMP=%%~tF_%%~zF"
    set /p SAVED_STAMP=<"%REQ_HASH_FILE%"
    if not "!CUR_STAMP!"=="!SAVED_STAMP!" set "INSTALL_DEPS=1"
)

if "%INSTALL_DEPS%"=="1" (
    echo [INFO] Installing/updating dependencies from requirements.txt ...
    .venv\Scripts\python.exe -m pip install --upgrade pip >nul
    .venv\Scripts\python.exe -m pip install -r requirements.txt
    if errorlevel 1 (
        echo [ERROR] Dependency installation failed.
        pause
        exit /b 1
    )
    for %%F in (requirements.txt) do echo %%~tF_%%~zF>"%REQ_HASH_FILE%"
)

echo [INFO] Launching PyRevise Studio ...
.venv\Scripts\python.exe run.py
if errorlevel 1 pause
