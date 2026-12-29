---
name: think-translate
description: 打开思译（ThinkTranslate）控制台，查看当前会话的 AI 思考过程实时译文，检查主窗口补丁状态，或切换翻译引擎、显示模式与目标语言。
---

# 思译 · ThinkTranslate

当用户想要查看 AI 思考过程（Thought / Thinking）的中文或其他语言译文、打开思译控制台、检查翻译补丁是否已安装或是否与现有补丁共存、清理翻译缓存，或切换翻译引擎（Bing / Google / 自定义 LLM）与目标语言时：

1. 直接在回复中提供原生伴生侧栏跳转胶囊链接：
   `[思译控制台](sidecar://think-translate/think-translate/ui.html)`
2. 控制台三大功能页：
   - **实时思考译文（免补丁可用）**：自动列出当前 Antigravity 会话并只读提取思考过程文本，支持 **译文 / 原文 / 双语** 三态切换、自动轮询与一键重译。
   - **翻译设置**：管理总开关、自动翻译、默认显示模式、目标语言（`zh-CN` / `zh-TW` / `ja` / `ko` / `en` / `fr` / `de` / `es` / `ru`）、默认引擎（`bing` / `google` / `llm`）、降级顺序、代码与路径占位保护开关，以及自定义 OpenAI 兼容 LLM（含连接测试）。
   - **缓存与补丁**：查看缓存条目与命中率、清空缓存，并只读检测 `app.asar` 中 `THINK_TRANSLATE` 与 `AG_ZH` / `GEMINI_NEKO_HUD` 的共存状态。
3. 常用只读检查与维护命令（仓库或插件目录下）：
   - `node patch/setup.cjs --check` 检查补丁与插件安装状态
   - `node patch/setup.cjs --doctor` 执行 Antigravity 契约与共存自检
   - 关闭 Antigravity 后双击 `patch/双击安装翻译补丁.bat` 应用主窗口内联思考块翻译补丁；卸载请双击 `patch/卸载还原.bat`（仅剥离 `THINK_TRANSLATE` 区块，不影响其他汉化或挂件补丁）。
4. 安全与隐私说明：
   - 切勿在回复或日志中打印 `config.json` 中的明文 `apiKey` 或环境变量 `ANTIGRAVITY_CSRF_TOKEN`。
   - 修改配置时建议引导用户在思译控制台的「翻译设置」页操作，或通过本地 Sidecar API 进行脱敏更新。
