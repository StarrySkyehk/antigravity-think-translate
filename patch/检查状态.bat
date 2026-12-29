@echo off
chcp 65001 >nul
setlocal
echo ============================================
echo   思译 · ThinkTranslate 状态诊断
echo ============================================
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)

node "%~dp0setup.cjs" --doctor
echo.
pause
