## 改动说明

<!-- 这个 PR 解决什么问题？包含哪些行为变化？关联的 issue 请写 #编号。 -->

## 验证

请粘贴实际运行的命令与结果；未运行的项请写明原因。

- [ ] `npm test`（或分别运行 `node --test tests/core.test.mjs` 与 `node tests/service.test.mjs`）
- [ ] `python -m compileall -q worker scripts`
- [ ] `node --check plugin/index.js` 与 `node --check plugin/client.js`
- [ ] 涉及界面时：已人工检查，或运行 `python scripts/ui_harness.py`（需要 Chrome 与网络）
- [ ] 涉及真实 Worker、Chrome 或模型时：已用本人账号与测试会话验证，未使用真实买家会话

## 隐私与安全

- [ ] 未提交 `.secrets/`、`data/`、`.tmp/`、`__pycache__/`、`*.log`、`.env`、`node_modules/` 等本地文件
- [ ] 未包含真实账号、昵称、头像、手机号、地址、订单号、会话 ID、聊天原文或真实截图
- [ ] 未包含 Cookie、Worker 令牌、模型 API Key、密码、私密 Webhook URL 或带本机用户名/绝对路径的日志
- [ ] 新增截图、测试数据、示例和文档均已脱敏或为虚构内容
- [ ] 若改动涉及新的外部请求、发送动作或数据留存，已在说明中写明，并仍遵守「人工确认、不自动发送、不自动上架」的边界

## 兼容性与文档

- [ ] 已更新相关文档（README、docs、plugin/README、CHANGELOG 等）
- [ ] 若修改了面板文案，已同步 `plugin/locale/zh.json` 与 `plugin/locale/en.json`（如适用）
- [ ] 没有把内部测试数据、个人反馈或本机路径写入公开文档
