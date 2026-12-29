# 思译 · ThinkTranslate

为 **Google Antigravity** 打造的 AI 思考过程（`Thought` / `Thinking`）实时翻译插件。

支持 **免补丁 Sidecar 控制台只读译文视图** 与 **主窗口无损内联补丁** 双模式运行；零第三方依赖（纯 Node.js CommonJS 内置模块），默认使用免 Key 的微软 Bing 翻译接口，支持 Google 免 Key 降级与自定义 OpenAI 兼容 LLM。

---

## 功能特性

- **双模式使用**
  - **免补丁实时思考译文**：打开侧栏即可只读拉取当前会话的思考步骤，支持 **译文 / 原文 / 双语** 三态切换、自动轮询与一键重译，无需修改客户端 `app.asar`。
  - **主窗口无损补丁（可选）**：参考 DeepSeek Harness 的极简交互，在聊天的思考折叠块内原地自动翻译，顶部仅保留轻量的 **`查看原文 / 查看译文`** 切换链接（悬停可切换 **`双语`**），完整保留 React 管理的原始 DOM 节点。
- **深浅色背景自适应与文字配色**
  - 通过检测对话区**真实背景亮度**自动切换深/浅色对比度（不误用系统 `prefers-color-scheme`）；
  - 控制台内置 **「思考译文文字颜色」** 色板（自动适配 / 柔和白 / 亮白 / 浅灰 / 暖米 / 浅蓝 / 浅绿 / 浅紫 / 深灰 + 自定义取色器），保存后主窗口约 4 秒内热更新。
- **多引擎与自动降级**
  - 默认引擎：`bing`（免 Key，自动获取并缓存 Edge 翻译 JWT，过期/401 自动刷新，兼容备用端点）
  - 备选引擎：`google`（免 Key，短文本 GET / 长文本 POST）
  - 可选引擎：`llm`（自定义 OpenAI 兼容接口，如 DeepSeek 等，支持 Base URL、Model、Temperature 与安全 API Key 存储）
  - 默认降级链：`['bing', 'google']`，支持单次请求超时与自定义顺序。
- **代码与技术片段保护**
  - 自动使用稳定占位符保护三反引号代码块、行内代码、URL、Windows/POSIX/UNC 文件路径以及 CLI 参数与环境变量（`--flag`、`$ENV`、`%VAR%`），译后可靠还原。
- **长文切分、启发式跳过与缓存**
  - 按段落切分且单块不超过 `3500` 字符（可调）；目标为中文且正文汉字占比已足够高时自动跳过翻译。
  - 内存 LRU + 节流原子落盘 JSON 缓存，按 `sha256(provider|sourceLang|targetLang|text)` 精确索引。
- **与现有补丁无损共存**
  - 仅增删 `THINK_TRANSLATE_MAIN_BEGIN/END` 与 `THINK_TRANSLATE_RENDERER_BEGIN/END` 独立区块，保留现有的中文汉化引擎（`Antigravity 2.0 Chinese Localization Engine` / `AG_ZH`）与 `GEMINI_NEKO_HUD` 猫娘挂件区块。

---

## 目录结构

```text
antigravity-think-translate/
├── plugin.json                        # Antigravity 原生插件清单
├── assets/
│   └── logo.svg                       # 插件矢量图标（深浅主题自适应）
├── skills/
│   └── think-translate/
│       └── SKILL.md                   # 对话触发与侧栏引导技能
├── lib/                               # 零依赖 CommonJS 翻译核心
│   ├── config.cjs                     # 配置原子读写、规范化与脱敏
│   ├── protect.cjs                    # 代码 / URL / 路径 / CLI 占位保护
│   ├── chunker.cjs                    # 段落切分与跳过启发式
│   ├── cache.cjs                      # LRU 持久化缓存
│   ├── providers.cjs                  # Bing / Google / OpenAI LLM 适配器
│   └── translator.cjs                 # 统一调度、降级链与批量翻译
├── sidecars/
│   └── think-translate/
│       ├── sidecar.json               # Sidecar 注册配置（AUX_PANE）
│       ├── server.cjs                 # 本地 HTTP API 与只读 LS 桥接服务
│       └── ui.html                    # 单文件自适应暗/亮控制台（无外链 CDN）
├── patch/                             # 主窗口无损补丁与安装脚本
│   ├── main_bridge.js                 # 主进程 IPC / Sidecar 转发桥接
│   ├── inject_renderer.js             # 渲染层思考块翻译注入脚本
│   ├── setup.cjs                      # 幂等安装 / 卸载 / 检测 / 同步工具
│   ├── 双击安装翻译补丁.bat
│   ├── 卸载还原.bat
│   └── 检查状态.bat
├── tests/                             # Node 内置 node:test 测试
└── README.md
```

---

## 快速启动

### 1. 同步插件到 Antigravity 目录

```powershell
node patch/setup.cjs --sync-plugin
```

同步目标默认为：`C:\Users\<你的用户名>\.gemini\config\plugins\think-translate\`（会保留已有的 `config.json` 与 `cache.json`，不会同步 `tests/`）。

### 2. 在 Antigravity 中打开控制台

在对话中直接点击或让助手输出以下原生侧栏链接：

```markdown
[思译控制台](sidecar://think-translate/think-translate/ui.html)
```

也可以在本地独立启动服务预览（无 LS 环境下可使用「快速试译」体验翻译与代码保护）：

```powershell
node sidecars/think-translate/server.cjs
```

服务优先监听 Antigravity 注入的 `ANTIGRAVITY_SIDECAR_WEB_PORT`（兜底 `SIDECAR_PORT` / `PORT` 或 `127.0.0.1` 随机空闲端口），并将 `{ port, pid, updatedAt, url }` 写入插件数据目录的 `runtime_server.json`。

---

## 主窗口补丁安装、卸载与共存说明

### 安装补丁

1. **完全关闭** Antigravity 客户端（脚本检测到占用会友好提示，不会强杀进程）。
2. 进入 `patch\` 目录，双击运行 **`双击安装翻译补丁.bat`**（或在终端运行 `node patch/setup.cjs --install`）。
3. 重启 Antigravity，展开任意思考折叠块即可看到顶部切换条。

### 检查状态与自检

```powershell
node patch/setup.cjs --check
node patch/setup.cjs --doctor
```

或双击 `patch\检查状态.bat`。你也可以直接在思译控制台的 **「缓存与补丁」** 标签页只读查看 `THINK_TRANSLATE`、`AG_ZH`（含 `Antigravity 2.0 Chinese Localization Engine` / 启动弹窗）以及 `GEMINI_NEKO_HUD` 的共存状态。

### 卸载还原

1. **完全关闭** Antigravity 客户端。
2. 双击运行 **`patch\卸载还原.bat`**（或执行 `node patch/setup.cjs --uninstall`）。
3. 卸载**仅剥离** `THINK_TRANSLATE_*_BEGIN/END` 区块，不会用旧 `.bak` 覆盖整个 `app.asar`，因此不会误删你后来更新的汉化或猫娘挂件补丁。

---

## 本地 HTTP API（Sidecar 服务）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/ui.html` | 思译控制台 Web UI |
| `GET` | `/healthz` | 服务健康状态与 LS 连接检测 |
| `GET` | `/api/config` | 获取脱敏配置（不含明文 `apiKey`） |
| `POST` | `/api/config` | 更新配置（留空/占位符保留原 `apiKey`，`llm.clearApiKey: true` 清空） |
| `POST` | `/api/translate` | 单段翻译（供控制台与主窗口桥接共用） |
| `POST` | `/api/translate/batch` | 批量翻译段落（最多 100 项） |
| `POST` | `/api/providers/test` | 使用短测试句直测指定引擎可用性与耗时 |
| `GET` | `/api/cache/stats` | 获取缓存条目数、命中率与淘汰统计 |
| `POST` | `/api/cache/clear` | 清空内存与磁盘缓存 |
| `GET` | `/api/patch/status` | 只读检测 `app.asar` 补丁及共存状态 |
| `GET` | `/api/ls/trajectories` | 只读拉取 Antigravity 会话列表 |
| `GET` | `/api/ls/thinking?cascadeId=...` | 只读提取指定会话的思考文本步骤 |

---

## 配置与缓存位置

默认数据目录为：

```text
~/.gemini/config/plugins/think-translate/
├── config.json          # 用户配置（含可选自定义 LLM API Key，本地保存）
├── cache.json           # 持久化翻译缓存
└── runtime_server.json  # Sidecar 运行端口信息 { port, pid, updatedAt, url }（无敏感 token）
```

可通过环境变量 `THINK_TRANSLATE_DATA_DIR` 自定义数据目录。

---

## 隐私与安全说明

- Sidecar HTTP 服务仅绑定回环地址 `127.0.0.1`，并对 `Origin` 执行严格校验（仅允许 `localhost` / `127.0.0.1` / `::1` 或无 `Origin` 的本地 IPC 调用），防止跨站网页发起 CSRF 请求。
- `runtime_server.json` 仅记录端口、PID、更新时间与本地 URL，**绝不写入**任何 token 或密钥。
- `/api/config` 永不返回明文 `llm.apiKey`，仅返回 `hasApiKey` 与脱敏掩码 `apiKeyMasked`。
- `/api/ls/*` 接口仅在服务端通过 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` 发起只读 RPC 请求，**绝不**将 CSRF Token 或 `thinkingSignature` 泄露给前端。
- 思考文本仅在你启用并触发翻译时发送至你所选择的翻译引擎（Bing / Google / 自定义 LLM）；前端控制台无任何外部 CDN 依赖。
