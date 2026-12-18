# 闲鱼私信助手

[![CI](https://github.com/Molikailoveu/xianyu-im-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/Molikailoveu/xianyu-im-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Molikailoveu/xianyu-im-assistant?display_name=tag&sort=semver)](https://github.com/Molikailoveu/xianyu-im-assistant/releases)

在 DSH（DeepSeek Harness）中使用的本机插件：读取本人闲鱼账号的网页版单聊私信，结合你维护的商品资料和 DSH 已配置的模型生成成交引导草稿；**只有你在面板中确认后才会发送**。

> 首版只做「AI 草稿 + 人工确认」，不自动发送，也不提供自动上架、改价、下架或商品同步。
> 本项目是个人开源项目，与闲鱼、淘宝、DeepSeek 官方无关。

当前版本：`0.1.0`（2026-12-15）。详见 [更新日志](CHANGELOG.md)。

## 核心特性

- **新私信 → 待确认草稿**：Worker 在本机 Chrome 中读取单聊，Host 按默认 20 秒轮询（可调），发现新的买家文本消息后调用 DSH 已配置的模型生成草稿。
- **按商品资料回复**：在面板里维护售价、最低可接受价、运费、成色、瑕疵、发货地、发货时间、议价规则与 FAQ；支持默认资料和按会话绑定。提示词要求只使用资料中写明的事实，未配置的内容不承诺。
- **人工把关后再发出**：草稿可编辑、重新生成、忽略；点「确认并发送」时再次核对当前会话和最后一条消息，出现新消息则旧草稿过期，避免答非所问。支持暂停与每日发送上限。
- **该转人工的转人工**：图片、商品卡、语音等非文本消息，以及命中「退款」「投诉」「微信」「线下」等可配置关键词的消息，不生成草稿并提示人工处理。
- **不自动行动的边界**：没有自动发送路径；商品资料只用于生成回复，不会同步或上架到闲鱼。
- **登录态复用与断线提示**：每次启动 Worker 打开本机 Chrome 进入闲鱼 IM，复用项目内 profile 的登录态；关闭 Chrome 窗口不会退出登录，面板会提示并可重新打开。最小化不影响运行。
- **旧会话与缓存**：打开旧会话时 Worker 会滚动虚拟列表查找；消息先读 Host 本地缓存再刷新，读取失败给出错误与重试。
- **已读会话也能触发**：新消息按会话最新消息 ID 变化识别，并按已处理消息 ID 去重，不只依赖未读数。

## 界面预览

以下均为 `tests/ui-harness.html` 的**虚构 mock 数据**截图，不来自真实闲鱼账号。实际面板跟随 DSH 主题，内容会是你的真实会话与商品资料。

![对话与草稿（mock 数据）](docs/界面预览-对话-20261215.png)

| 商品资料 | 设置 |
| --- | --- |
| ![商品资料（mock 数据）](docs/界面预览-商品资料-20261215.png) | ![设置（mock 数据）](docs/界面预览-设置-20261215.png) |

更多状态见 [界面预览文档](docs/界面预览-20261215.md)（含发送后、忽略后的界面）。

## 工作流程

```mermaid
flowchart LR
    A[闲鱼网页版单聊] --> B[本机 Chrome 窗口]
    B -->|CDP| C[Python Worker]
    C -->|本机 HTTP + 令牌| D[DSH 插件 Host]
    D -->|最近对话 + 商品资料| E[DSH 已配置的模型]
    E -->|草稿文本| D
    D --> F[面板展示待确认草稿]
    F -->|编辑并确认| D
    D -->|再次校验后发送| C
    C --> B
```

1. Worker 通过 CDP 操作本机 Chrome 中的闲鱼网页版 IM，采集会话列表与消息。
2. Host 定时拉取并去重；启动后的新入站文本消息会连同相关商品资料和最近对话交给模型，生成回复草稿。
3. 草稿显示在面板「对话」页，只有 `pending_review` 状态、且对应消息仍是最新入站消息时才能发送。
4. 你确认后，Worker 重新校验当前会话、最后一条消息和输入框状态，再点击发送，并按页面上的新消息 ID 与文本确认发送结果。
5. 新入站消息会使待确认草稿过期；已处理消息按 ID 去重。

更完整的数据流、状态机与接口见 [架构与数据模型](docs/架构与数据模型.md)。

## 环境要求

- **Windows 10/11**：当前仅支持 Windows；Worker 按 Windows 常见路径查找 Chrome（内置 Edge 兜底路径），也可在设置中填写浏览器路径。
- **DSH 桌面端**：支持本地插件的版本。
- **Python 3.11+**：Worker 依赖 `websockets>=17.4`，见 [worker/requirements.txt](worker/requirements.txt)。
- **Google Chrome**：用于打开闲鱼网页版 IM；可以用自己的闲鱼 App 扫码登录。
- **网络**：本机能访问 `https://www.goofish.com/im` 以及 DSH 中配置的模型提供商。
- **Node.js 20+**：仅运行自动化测试和语法检查时需要，不是运行时依赖。

## 安装

1. 克隆本仓库并进入仓库根目录：

   ```powershell
   git clone https://github.com/Molikailoveu/xianyu-im-assistant.git xianyu-im-assistant
   Set-Location xianyu-im-assistant
   ```

2. 安装 Python 依赖（Worker 需要 `websockets>=17.4`，请先确认实际使用的 Python 不低于 3.11）：

   ```powershell
   python --version
   python -m pip install -r worker/requirements.txt
   ```

   如果 `python` 不在 PATH 或版本低于 3.11，可使用 `py -3.11` 或虚拟环境，并确保实际运行 Worker 的 Python >= 3.11，再在下一步的插件设置里填写该 Python 路径。也可以在启动 DSH 前设置环境变量 `XIANYU_PYTHON`。

3. 打开 DSH 的插件页，选择添加本地插件，指向本仓库的 `plugin/` 目录并启用。**请保留仓库目录结构**：插件会从 `plugin/` 的上一级查找 `worker/`，不要把 `plugin/` 单独复制到别处。

4. 点击 DSH 侧边栏底部「闲鱼私信」打开面板，点「启动 Worker」。本机会打开一个 Chrome 窗口进入闲鱼 IM；用闲鱼 App 扫码登录。登录后 Chrome 可以最小化，不要关闭。

5. 在「商品资料」页新增至少一条资料并设为默认（也可以给单个会话绑定资料）。然后在设置里确认模型、检查间隔、每日发送上限、人工转接关键词等。

6. 等买家发来新私信：面板会出现待确认草稿。检查或修改后点「确认并发送」。

更面向使用者的简版说明见 [plugin/README.md](plugin/README.md)。

## 配置与使用

面板分为「对话」「商品资料」「设置」三页。

### 模型与轮询

- **模型**：默认跟随 DSH 当前默认模型，也可以在设置中选择其他已配置模型。模型不可用或报错时只显示失败原因，不发送消息。
- **检查间隔**：默认 20 秒，可调（5–300 秒）；页面不可见时面板会跳过轮询。
- **每日发送上限**：默认 50 条，`0` 表示不限制；达到上限后拒绝继续发送。
- **Python / Chrome 路径**：留空时 Python 使用 `python`（或环境变量 `XIANYU_PYTHON`），Chrome 自动查找；修改后重启 Worker 生效。
- **人工转接关键词**：按行配置，默认包含退款、投诉、微信、线下等词；命中后草稿区显示需人工处理。
- **系统提示词**：可在设置中调整，或恢复默认。

### 商品资料

这里的资料是给 AI 生成回复用的知识库：售价、最低可接受价、运费、成色、瑕疵、发货地、发货时间、议价规则、FAQ、备注等。支持默认资料与会话级绑定；没有绑定时用默认资料，只有一个资料时也会自动使用。**它不是在售商品管理**：不会同步、上架、改价或下架闲鱼商品，上架请到闲鱼 App 或网页版。

### 启动与登录

- 启动 Worker 会打开本机 Chrome 并进入闲鱼 IM；已登录时直接复用 `.secrets/chrome-profile` 中的登录态。默认不随 DSH 自动启动，可在设置中开启「DSH 启动时自动启动 Worker」。
- 关闭闲鱼 Chrome 窗口不会退出登录，但 Worker 会停止读取和发送并在面板提示；点面板顶部「打开闲鱼窗口」可重新打开并继续，通常不需要重新扫码。最小化不影响运行。
- 登录失效时按面板提示重新扫码。DSH 关闭或 Worker 停止后不再检查新消息；托管期间需要这台电脑和 DSH 保持运行。

### 消息处理规则

- 启动时已有的历史未读只建立基线，不自动生成草稿；只有启动后的新消息才自动处理。你可以在面板打开旧会话后手动点「生成草稿」。
- 新消息以会话列表的最新消息 ID 变化为准，即使会话已在 Chrome 中打开阅读、未读数为 0，也会生成草稿。
- 自动轮询只扫描当前渲染在列表顶部的单聊；旧会话可在面板中点击，由 Worker 滚动虚拟列表查找，但不会补处理启动前的历史未读。
- 仅处理单聊（不处理通知、系统会话等）；当前只对文本消息生成草稿。
- 草稿生成或发送失败不会自动重试发送；发送结果无法确认时需先到闲鱼窗口人工核对，避免重复发送。

## 隐私与数据边界

- **本机数据**：登录 Cookie 存在本机 `.secrets/chrome-profile`；业务状态、Worker 访问令牌和日志在 `data/`；测试与临时产物在 `.tmp/`。这些目录及 `__pycache__/`、`*.log` 已在 [.gitignore](.gitignore) 中忽略，**不要提交**。
- **会离开本机的数据**：生成草稿时，最近的对话内容与所选商品资料会发送给 **DSH 当前配置的模型提供商**。请自行确认该提供商的隐私政策与数据处理方式。Worker 的本地 HTTP 服务只监听 `127.0.0.1`，并要求令牌。
- **不会自动发送**：任何发送都必须由账号主在面板中确认。首版没有自动发送路径，也没有自动上架、改价、下架、发货、多账号或手机 App 自动化。
- **对外分享前先脱敏**：提交 issue、PR、截图或日志时，请移除真实昵称、账号、手机号、地址、聊天原文、Cookie、令牌、Webhook URL、本机用户名与路径。请使用 mock 数据或替换后的文本。
- **平台合规**：仅托管账号主本人的账号，遵守闲鱼及淘宝的平台规则。浏览器自动化可能触发验证码、滑块、限流、登录失效或账号限制，需要账号主自行处理并承担相应风险。不要用本项目群发、骚扰或绕过平台风控。

更多风险说明见 [风险与合规](docs/风险与合规.md)。

## 已知限制

- 首版只生成草稿并由人工确认发送；不会自动回复、自动发送、自动上架、自动改价/下架或自动同步在售商品。
- 仅处理单聊中的文本私信。图片、商品卡、语音、文件等非文本消息，以及命中人工关键词的消息只提示转人工，不做内容理解。
- 依赖闲鱼网页版 IM 的页面结构与 React 内部字段（会话列表、消息行、输入框、发送按钮等）；站点改版或登录失效时可能无法读取或发送。适配器识别失败会报错并停止相关操作。
- 自动轮询只看当前渲染在列表顶部的会话，历史未读不会自动补处理；旧会话可在面板手动打开并滚动查找。
- 发送成功的依据是发送方页面出现新的本人消息且 ID、文本匹配；无法确认时会标记失败并要求人工核对，不代表对方一定已收到或已读。
- 模型生成的内容可能不准确或不符合预期，发送前请自行核对；提示词约束不能替代人工判断。
- 只支持 Windows；当前需要本机 Chrome、Python 3.11+ 与 DSH 常驻运行。
- 残余风险与验收范围：Chrome 窗口关闭场景已现场演练；Worker 被杀、登录失效、页面改版、重复点击等场景尚未逐一现场触发，详见 [验收记录](docs/验收记录-20261215.md)。

## 开发与测试

仓库根目录的 [package.json](package.json) 仅用于开发测试（`private: true`、`type: module`）；DSH 插件包位于 [plugin/package.json](plugin/package.json)，两者不是同一个包。

```powershell
# 运行 Host 核心逻辑单测（7 项）和服务集成测试
npm test

# 或分别运行
node --test tests/core.test.mjs
node tests/service.test.mjs

# Python 源码编译检查
python -m compileall -q worker scripts

# 插件入口语法检查
node --check plugin/index.js
node --check plugin/client.js
```

- 需要 Node.js 20+。如果本机没有独立 Node，也可以使用 DSH 自带的 Electron 以 Node 模式运行测试：设置 `ELECTRON_RUN_AS_NODE=1`，并以 `$env:DSH_NODE_EXECUTABLE` 作为可执行文件，参数同上。
- `tests/core.test.mjs` 使用 `node:test` 和内置断言，不依赖第三方包。
- `tests/service.test.mjs` 使用本地假 Worker HTTP 服务和假模型覆盖基线、草稿生成、人工确认发送、重复发送保护、过期、转人工、暂停与消息缓存等逻辑，不需要真实 Chrome、真实模型或闲鱼账号。
- **UI 冒烟（可选）** 需要本机 Chrome 和网络（加载 React CDN），只使用 mock 数据，不连接真实 Worker、模型或闲鱼账号：

  ```powershell
  python scripts/ui_harness.py
  ```

  截图输出到 `.tmp/ui-harness/`，不进 git。
- `scripts/probe_m0*.py` 是早期的 M0 探针脚本，会读取或写入真实页面/会话数据，普通用户不需要运行；如运行，请仅在本人账号的测试会话中进行，并确保产物留在被忽略的 `data/` 中。
- 仓库提供 GitHub Actions CI 配置（[.github/workflows/ci.yml](.github/workflows/ci.yml)）：在 `ubuntu-latest` 上运行 Node 测试和插件入口语法检查；Python 侧使用 3.11/3.12 矩阵，先安装 Worker 依赖（`worker/requirements.txt`，即 `websockets>=17.4`），再执行 Python 编译检查。不运行需要真实 Chrome、闲鱼账号或真实模型的 UI 冒烟与收发测试。

贡献流程和禁止事项见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 项目结构

```text
.
├─ plugin/            DSH 插件包（Host 入口、Client 面板、lib、locale、图标、README）
├─ worker/            Python Worker（worker.py、cdp.py、requirements.txt）
├─ scripts/           M0 探针与 UI mock 冒烟脚本
├─ tests/             Node 单元/集成测试与 mock UI 页面
├─ docs/              需求、架构、风险、验收记录与界面预览
├─ .github/           Issue 表单、PR 模板、Dependabot 与 CI
├─ README.md
├─ CHANGELOG.md
├─ CONTRIBUTING.md
├─ SECURITY.md
├─ CODE_OF_CONDUCT.md
└─ LICENSE            MIT
```

## 文档索引

- [需求与范围](docs/需求与范围.md)
- [架构与数据模型](docs/架构与数据模型.md)
- [探针报告（2026-12-15）](docs/探针报告-20261215.md)
- [决策记录](docs/决策记录.md)
- [里程碑进展（2026-12-15）](docs/里程碑进展-20261215.md)
- [验收清单](docs/验收清单.md)
- [验收记录（2026-12-15）](docs/验收记录-20261215.md)
- [风险与合规](docs/风险与合规.md)
- [界面预览（2026-12-15）](docs/界面预览-20261215.md)
- [插件使用说明](plugin/README.md)
- [更新日志](CHANGELOG.md)

## 贡献与许可

欢迎提交 issue 和 pull request。提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)：**不要提交真实账号、凭据、Cookie/令牌、聊天记录、含个人信息的截图或日志**。安全漏洞请按 [SECURITY.md](SECURITY.md) 通过 GitHub 私密漏洞报告提交，不要发到公开 issue。参与贡献即表示同意遵守 [行为准则](CODE_OF_CONDUCT.md)。

本项目基于 [MIT License](LICENSE) 开源，Copyright (c) 2026 The Project Authors。
