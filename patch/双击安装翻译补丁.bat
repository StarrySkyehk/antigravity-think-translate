@echo off
chcp 65001 >nul
setlocal
echo ============================================
echo   思译 · ThinkTranslate 安装与同步工具
echo ============================================
echo.
echo [说明] 本脚本不会强杀 Antigravity 进程，也不会覆盖 AG_ZH / 中文汉化 或 猫娘挂件补丁。
echo [提示] 如果 Antigravity 正在运行，请先完全退出后再继续安装主窗口补丁。
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)

echo [1/2] 同步插件文件到用户配置目录（保留已有 config.json 与缓存）...
node "%~dp0setup.cjs" --sync-plugin
if errorlevel 1 (
  echo.
  echo [错误] 插件同步失败，请查看上方提示。
  pause
  exit /b 1
)

echo.
echo [2/2] 注入主窗口无损补丁（仅追加 THINK_TRANSLATE 独立区块）...
node "%~dp0setup.cjs" --install
if errorlevel 1 (
  echo.
  echo [提示] 未完成补丁注入。请确认 Antigravity 已完全退出后重新双击本脚本。
  pause
  exit /b 1
)

echo.
echo [完成] 安装成功！现在可以重新启动 Antigravity 体验思考过程实时翻译。
pause
