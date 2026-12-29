@echo off
chcp 65001 >nul
setlocal
echo ============================================
echo   思译 · ThinkTranslate 卸载还原工具
echo ============================================
echo.
echo [说明] 本工具仅剥离 THINK_TRANSLATE 独立区块，绝不会使用旧 .bak 覆盖，
echo        不会影响 AG_ZH / 中文汉化引擎 或 GEMINI_NEKO_HUD 猫娘挂件补丁。
echo [提示] 请先完全退出 Antigravity 后再继续。
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)

node "%~dp0setup.cjs" --uninstall
if errorlevel 1 (
  echo.
  echo [提示] 卸载未执行完成，请确认 Antigravity 已完全退出后重试。
  pause
  exit /b 1
)

echo.
echo [完成] 已无损移除思译主窗口补丁（插件配置文件与缓存保留在用户目录）。
pause
