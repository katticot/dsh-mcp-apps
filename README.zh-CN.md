# dsh-mcp-apps

[English](README.md) | 简体中文

[![npm](https://img.shields.io/npm/v/dsh-mcp-apps.svg?style=flat-square)](https://www.npmjs.com/package/dsh-mcp-apps)
[![Downloads](https://img.shields.io/npm/dw/dsh-mcp-apps.svg?style=flat-square)](https://www.npmjs.com/package/dsh-mcp-apps)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-18.3-61dafb.svg?style=flat-square&logo=react)](https://react.dev/)
[![Cordis](https://img.shields.io/badge/Cordis-v4.0-7952b3.svg?style=flat-square)](https://cordis.moe/)
[![CI](https://github.com/katticot/dsh-mcp-apps/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/katticot/dsh-mcp-apps/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](https://opensource.org/licenses/MIT)

**DeepSeek Harness (DSH) MCP Apps 插件 —— 在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web 对话中以沙箱 iframe 渲染交互式 [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)（SEP-1865），内置 MCP 服务器管理面板、Elicitation、Tasks 与原生 OAuth。**

![DSH Web 对话中渲染的 MCP App](docs/screenshots/hero-mcp-app.png)
*在 DSH 对话中内联渲染的交互式 MCP App（点击 **Refresh** 需开启 `allowAppToolCalls`）。*

[快速开始](#快速开始) · [在线 Demo](#体验托管-demo-服务器) · [功能对比](#功能对比) · [配置文档](docs/configuration.md) · [安全模型](docs/security.md) · [兼容性](docs/dsh-compatibility.md)

---

## 核心特性

- **交互式 MCP Apps（`ui://`）**：自动识别声明 `_meta.ui.resourceUri`（SEP-1865）的工具，在沙箱 iframe 中渲染交互界面，自动生成 CSP，带 `Interactive App` 标识与防折叠处理。
- **内置 MCP Servers 管理界面**：在 **Plugins → MCP Servers**（或 **Plugins → `dsh-mcp-apps`**）中直接添加、探测、编辑与热重载远程 MCP 服务器，无需重启 DSH。
- **应用操作权限管控（`tools/call` 与 `ui/message`）**：按服务器粒度配置 `allowAppToolCalls`（默认 `'deny'`）和 `allowAppMessages`（默认 `'approve'`，带来源标记与限流）。
- **MCP Elicitation（`form` + `url`）**：支持 [MCP Elicitation (`2025-11-25`)](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation) 全局弹窗（`shell.overlay`），并在收到 `-32042`（`UrlElicitationRequired`）时自动单次重试。
- **可选 MCP Tasks**：支持 [MCP Tasks (`2025-11-25`)](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)（`enableTasks: true`），实时展示任务进度并支持单个任务 **Cancel**。
- **原生 OAuth 认证**：支持浏览器 PKCE + 动态客户端注册 DCR（[MCP Authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)）以及服务端 M2M [OAuth Client Credentials](https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials)（`client_secret_basic`）。
- **兼容无头与 TUI 模式**：在 `tui`/`headless` profile 下同样可安全注册主机侧 MCP 工具，不强依赖 `webServer`。

## 功能对比

| 能力 | `dsh-mcp-apps`（本插件） | `@deepseek-ai/dsh-mcp-client` | `@sugarforever/dsh-mcp-apps` | `@openma/dsh-mcp-apps` |
| :--- | :---: | :---: | :---: | :---: |
| 交互式 MCP Apps（`ui://` SEP-1865） | 支持 | 不支持 | 支持 | 支持 |
| 内置 MCP Servers 管理界面（热重载） | 支持 | 不支持 | 不支持 | 不支持 |
| 原生 OAuth（PKCE + DCR + M2M） | 支持 | 不支持 | 不支持 | 不支持 |
| MCP Elicitation（`form` + `url` + `-32042`） | 支持 | 不支持 | 不支持 | 不支持 |
| MCP Tasks（进度追踪与取消） | 支持 | 不支持 | 不支持 | 不支持 |
| 按服务器管控应用反向调用 | 支持 | 不适用 | 不支持 | 不支持 |
| 兼容 `tui` / `headless` 模式 | 支持 | 支持 | 不支持 | 不支持 |
| 适配 DSH `^0.2.1-rc.5` | 支持 | 支持 | 旧版本 | 旧版本 |

## 环境要求

- Node.js `>= 22`，Cordis `>= 4.0.2`
- `0.2.5+` 需匹配 DSH `^0.2.1-rc.5`（`>=0.2.1-rc.5 <0.3.0`）。完整版本对照见 [docs/dsh-compatibility.md](docs/dsh-compatibility.md)。

---

## 快速开始

### 1. 安装插件

在 DSH 界面中打开 **Plugins → + Add plugin**，输入 `dsh-mcp-apps`（官方 npm 源），点击 **Install**。

或通过 CLI 安装：

```bash
pnpm dlx @deepseek-ai/dsh@0.2.1-rc.5 plugin --profile web add dsh-mcp-apps
```

`dsh-mcp-apps` 为自激活 DSH bundle（`id: mcp-apps`），无需手动编写 `insert:`。

### 2. 添加 MCP 服务器

**方式一：通过 DSH 界面（推荐用于远程服务器）**

1. 打开 **Plugins → MCP Servers**（或 **Plugins → `dsh-mcp-apps`**）。
2. 点击 **Add server**，粘贴远程 MCP 端点 URL（支持 `streamable-http` 或 `sse`）。
3. DSH 自动探测传输协议与鉴权模式（`None`、`Header`、`OAuth` 或 `M2M`），保存至 `~/.dsh/mcp-apps/servers.json` 并立即连接，无需重启。

**方式二：通过 YAML（适用于本地 `stdio` 服务器或高权限策略）**

在 `~/.dsh/profiles/web/cordis.patch.yml` 中添加针对 `id: mcp-apps` 的补丁：

```yaml
- id: mcp-apps
  config:
    servers:
      my-server:
        transport: streamable-http
        url: 'https://your-mcp-server.example.com/mcp'
```

更多 `stdio`、`${VAR}` 密钥、`OAuth PKCE / client_credentials`、Elicitation 与 Tasks 配置示例，见 [docs/configuration.md](docs/configuration.md)。

### 3. 体验托管 Demo 服务器

无需自建服务器即可一键体验 OAuth `client_credentials`、表单/URL/带外（`-32042`）Elicitation 与可取消的 MCP Tasks：

1. 打开 **Plugins → MCP Servers → Add server**，填入：`https://dsh-demo-all-in-one.keita-atticot.workers.dev/mcp`
2. DSH 自动识别为 **M2M**，输入 client id `demo-client` 与 secret `demo-secret`。
3. 让 Agent 调用 `demo_form_elicit`、`demo_url_elicit`、`demo_oob_auth`、`demo_long_task`、`expire_token` 等工具即可体验。

> 该地址为公开测试 Demo（固定凭证、300 秒令牌），请勿用于私密数据。本地运行或自部署见 [deploy/cloudflare-demo](deploy/cloudflare-demo)。

## 相关文档

- **[Configuration & How-To Recipes](docs/configuration.md)** — UI 与 YAML 能力对照、配置示例与完整参数表
- **[Security Model](docs/security.md)** — 反向工具调用、`ui/message` 校验、Elicitation 与 Tasks 安全边界
- **[DSH Compatibility](docs/dsh-compatibility.md)** — 版本兼容范围与宿主服务契约
- **[How It Works](docs/how-it-works.md)** — 架构设计与内部实现细节

## License

MIT © [katticot](https://github.com/katticot)
