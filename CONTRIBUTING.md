# 贡献指南

感谢你愿意改进「闲鱼私信助手」。提交 issue 或 pull request 前，请先阅读本指南、[README](README.md)、[风险与合规](docs/风险与合规.md) 和 [行为准则](CODE_OF_CONDUCT.md)。

## 最重要的事：不要提交真实数据

本仓库是公开仓库。以下内容**绝不能**进入 commit、issue、PR 描述、截图附件或测试 fixture：

- `.secrets/`、`data/`、`.tmp/`、`__pycache__/`、`*.log`、`.env`、`node_modules/`、`.venv/` 等本地目录或文件；
- 真实闲鱼账号、昵称、头像、手机号、收货地址、订单号、商品 ID、会话 ID、聊天原文或截图；
- Cookie、登录态、`data/runtime.json` 中的 Worker 令牌、模型 API Key、其他密码、私密 Webhook URL；
- 带本机用户名、主机名、绝对路径的日志或截图。

提交测试数据和截图时请使用虚构的 mock 数据，或先替换、删减所有可识别信息。`.gitignore` 只是兜底，提交前请自己运行 `git status` 检查。若不慎公开了凭据，请立即在对应平台吊销/轮换（如退出闲鱼登录、重置模型 Key），仅删除提交不能消除已泄露的风险。

## 开发环境

- Windows 10/11（运行时当前仅支持 Windows）；
- Python 3.11+，安装 Worker 依赖（`websockets>=17.4`）：`python -m pip install -r worker/requirements.txt`；
- Node.js 20+（仅测试需要；也可使用 DSH 自带的 Electron 以 Node 模式运行）；
- 手工联调需要 DSH 桌面端、Google Chrome 与本人闲鱼账号；
- UI mock 冒烟需要 Chrome，并需要能访问 React CDN 的网络。

仓库根目录的 `package.json` 只用于开发测试，DSH 插件包位于 `plugin/package.json`。Node 测试只使用内置模块，不需要 `npm install`。

## 运行测试

在仓库根目录执行：

```powershell
npm test
```

它等价于分别运行：

```powershell
node --test tests/core.test.mjs
node tests/service.test.mjs
```

其他检查：

```powershell
python -m compileall -q worker scripts
node --check plugin/index.js
node --check plugin/client.js
```

可选的 UI mock 冒烟（需要本机 Chrome 与网络，不连接真实 Worker、模型或闲鱼）：

```powershell
python scripts/ui_harness.py
```

截图写入 `.tmp/ui-harness/`，不要提交。CI 配置见 `.github/workflows/ci.yml`：除 Node 测试、插件入口语法检查与 Python 编译检查外，CI 还会在 Python 3.11/3.12 矩阵上安装 Worker 依赖（`worker/requirements.txt`，即 `websockets>=17.4`）后再编译；不运行需要真实 Chrome、闲鱼账号或真实模型的 UI harness 与收发测试。

手工联调或运行 M0 探针会用真实闲鱼登录态读取页面。请只在自己的账号和测试会话中进行，使用完清理 `data/`、`.tmp/` 中的产物，不要把这些数据带入 PR。

## 代码结构

- `plugin/index.js`：DSH Host 入口与本地 API 路由。
- `plugin/lib/core.js`：纯逻辑（默认状态、商品资料、提示词、转人工规则、摘要），无 DSH 依赖，适合加单测。
- `plugin/lib/service.js`：Host 服务（Worker 生命周期、轮询、草稿生成、发送、状态）。
- `plugin/client.js`、`plugin/locale/*.json`：管理面板与文案。
- `worker/worker.py`：CDP 侧的会话读取、发送校验与本地 HTTP 服务。
- `worker/cdp.py`：最小 Chrome DevTools Protocol 封装。
- `tests/core.test.mjs`、`tests/service.test.mjs`、`tests/ui-harness.html`：自动化测试与 mock UI。
- `scripts/`：M0 探针与 UI harness；`docs/`：设计与验收文档。

## 提交 Pull Request

1. 先开 issue 描述问题或建议（安全漏洞除外，见下），大改动先对齐范围，避免重复劳动。
2. 从主分支创建主题分支，一件 PR 聚焦一个改动，避免夹带无关重排或格式化。
3. 更新或补充测试；行为变化时同步更新 `docs/`、`README.md` 等文档；用户可见的变化请在 `CHANGELOG.md` 的 `Unreleased` 或适当地点记录。
4. 运行相关测试与检查，并在 PR 中写明实际运行的命令与结果；未运行的项请如实说明。
5. 填写 PR 模板中的隐私与安全检查，确认 diff 中没有真实数据、密钥或生成产物。

评审关注：是否越过了产品边界（自动发送、自动上架、读取非单聊或非文本内容等）、隐私与凭据处理、是否能离线测试、错误是否明确提示且不误发。首版范围见 [需求与范围](docs/需求与范围.md)。

## 安全问题

请不要在公开 issue 中发布漏洞细节或任何真实凭据/聊天数据。报告方式见 [SECURITY.md](SECURITY.md)。

## 许可与行为准则

提交贡献即表示你同意以 [MIT License](LICENSE) 授权你的贡献，并遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。请只提交你有权贡献的代码、文档和素材。
