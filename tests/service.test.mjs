import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeState } from '../plugin/lib/core.js';
import { XianyuService } from '../plugin/lib/service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const temp = path.join(root, '.tmp', 'service-test-' + process.pid);

function json(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length });
  res.end(body);
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); }
    });
  });
}

const T0 = Date.now() + 60_000;

const state = {
  chats: [
    { sessionId: 's1', name: '买家一', preview: '可以优惠吗', timeText: '08-03', unread: 1, order: 0 },
  ],
  messages: {
    s1: [{ id: 'm1', time: T0, kind: 'text', text: '可以优惠吗', isMyMsg: false, itemId: null }],
  },
  sent: [],
  llmCalls: 0,
  llmPrompts: [],
  llmOptions: null,
  baselineMessageCalls: 0,
};

const llm = {
  async resolveModelInfo() {
    return { reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } };
  },
  async *stream(options) {
    state.llmCalls++;
    state.llmOptions = options;
    state.llmPrompts.push({ system: options.system, user: options.messages[0].content[0].text });
    yield { type: 'text-delta', index: 0, text: '包邮的，直接拍' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  },
};

const ctx = {
  get(name) {
    if (name === 'llm') return llm;
    if (name === 'modelController') {
      return { catalog: async () => ({ default: { provider: 'test', model: 'm' }, groups: [], failures: [] }) };
    }
    return undefined;
  },
};

const server = http.createServer(async (req, res) => {
  if (req.headers['x-worker-token'] !== 'test-token') {
    json(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/health') {
    json(res, 200, { ok: true, browser: true, loggedIn: true, url: 'https://www.goofish.com/im', itemCount: 10, version: 'test' });
    return;
  }
  if (url.pathname === '/chats' && req.method === 'GET') {
    const chats = state.chats.map(chat => {
      const messages = state.messages[chat.sessionId] || [];
      const last = messages[messages.length - 1];
      return {
        ...chat,
        lastMessageId: chat.lastMessageId ?? last?.id ?? '',
        lastMessageAt: chat.lastMessageAt ?? last?.time ?? null,
      };
    });
    json(res, 200, { ok: true, chats });
    return;
  }
  const match = url.pathname.match(/^\/chats\/([^/]+)\/messages$/);
  if (match && req.method === 'GET') {
    const sid = decodeURIComponent(match[1]);
    state.baselineMessageCalls++;
    const chat = state.chats.find(item => item.sessionId === sid);
    if (chat) chat.unread = 0;
    const messages = state.messages[sid] || [];
    json(res, 200, {
      ok: true, sessionId: sid, name: chat?.name || '', displayName: chat?.name || '', messages,
      lastMessageId: messages.length ? messages[messages.length - 1].id : '',
    });
    return;
  }
  if (url.pathname === '/send' && req.method === 'POST') {
    const body = await readBody(req);
    const messages = state.messages[body.sessionId] || [];
    const last = messages[messages.length - 1];
    if (!last || last.isMyMsg || last.id !== body.expectedLastMessageId) {
      json(res, 200, { ok: false, code: 'stale', error: '会话已经出现新消息，请重新生成草稿' });
      return;
    }
    const message = {
      id: 'sent-' + (state.sent.length + 1), time: Date.now(), kind: 'text',
      text: body.text, isMyMsg: true, itemId: null,
    };
    messages.push(message);
    state.sent.push(body);
    const chat = state.chats.find(item => item.sessionId === body.sessionId);
    if (chat) { chat.preview = body.text; chat.unread = 0; }
    json(res, 200, { ok: true, message, sessionId: body.sessionId, name: chat?.name || '' });
    return;
  }
  json(res, 404, { ok: false, error: 'not found' });
});

async function main() {
  fs.mkdirSync(temp, { recursive: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const paths = {
    projectDir: temp,
    pluginDir: temp,
    workerDir: temp,
    dataDir: temp,
    profileDir: path.join(temp, 'profile'),
    stateFile: path.join(temp, 'state.json'),
    runtimeFile: path.join(temp, 'runtime.json'),
    hostLog: path.join(temp, 'host.log'),
  };
  fs.writeFileSync(paths.runtimeFile, JSON.stringify({
    url: `http://127.0.0.1:${port}`, port, token: 'test-token', pid: process.pid,
  }));

  const service = new XianyuService(ctx, paths);
  service.loadState();
  service.workerProc = { exitCode: null }; // 模拟已启动的 Worker；不参与真实子进程管理
  service.state.items = [{
    id: 'item-1', title: '台灯', price: 88, floorPrice: 70, shippingMode: 'free', shippingFee: 0,
    condition: '九成新', defects: '边角轻微划痕', shipFrom: '广州', shipTime: '当天发货',
    bargaining: '最低 70', faq: [], notes: '', xianyuItemId: '',
  }];
  service.state.settings.defaultItemId = 'item-1';
  service.saveState();

  // 1) 基线：不打开会话、不生成草稿
  await service.pollOnce();
  assert.equal(service.state.baselineDone, false, 'baseline waits for a stable reading');
  assert.equal(state.llmCalls, 0);
  assert.equal(state.baselineMessageCalls, 0, 'first reading must not open chats');
  await service.pollOnce();
  assert.equal(service.state.baselineDone, true);
  assert.equal(state.llmCalls, 0);
  assert.equal(state.baselineMessageCalls, 0, 'baseline must not open chats');
  assert.equal(service.state.chats.s1.draft, null);

  // 1a) 只有 preview 变化、未读没有增加时不应触发处理
  state.chats[0].preview = '只是渲染变了';
  await service.pollOnce();
  assert.equal(state.baselineMessageCalls, 0);
  assert.equal(state.llmCalls, 0);

  // 1b) 旧消息（列表渲染变化导致的误触发）不生成草稿
  state.chats.push({ sessionId: 'old', name: '旧会话', preview: '旧问题', timeText: '07-02', unread: 1, order: 9 });
  state.messages.old = [{ id: 'old-1', time: 1000, kind: 'text', text: '旧问题', isMyMsg: false, itemId: null }];
  await service.pollOnce();
  assert.equal(service.state.chats.old.draft, null);
  assert.equal(service.state.chats.old.attention, null);

  // 2) 新消息 -> 自动生成草稿，草稿基于商品资料
  state.messages.s1.push({ id: 'm2', time: T0 + 1000, kind: 'text', text: '包邮吗', isMyMsg: false, itemId: null });
  state.chats[0].preview = '包邮吗';
  state.chats[0].unread = 2;
  await service.pollOnce();
  assert.equal(state.llmCalls, 1);
  const draft = service.state.chats.s1.draft;
  assert.ok(draft);
  assert.equal(draft.status, 'pending_review');
  assert.equal(draft.text, '包邮的，直接拍');
  assert.equal(draft.sourceMessageId, 'm2');
  assert.match(state.llmPrompts[0].system, /台灯/);
  assert.match(state.llmPrompts[0].system, /包邮/);
  assert.match(state.llmPrompts[0].user, /包邮吗/);
  assert.equal(state.llmOptions.reasoningEffort, 'low');
  assert.equal(state.llmOptions.sessionId, 'xianyu-im-s1');
  assert.ok(state.llmOptions.signal, 'model call has a timeout signal');
  assert.equal(draft.model, 'test/m');
  assert.equal(draft.modelId, 'm');
  assert.ok(service.getCachedChatMessages('s1').messages.length >= 2);
  assert.equal(service.state.chats.s1.name, '买家一');
  assert.equal(service.state.chats.s1.nameSource, 'topbar');

  // 3) 同一状态再次轮询，不重复生成
  await service.pollOnce();
  assert.equal(state.llmCalls, 1);

  // 顶部栏读到的昵称锁住，不被列表渲染的兜底文本覆盖
  state.chats[0].name = '渲染兜底';
  await service.pollOnce();
  assert.equal(service.state.chats.s1.name, '买家一');
  assert.equal(service.state.chats.s1.nameSource, 'topbar');
  state.chats[0].name = '买家一';

  // 4) 确认发送；重复发送被拒绝
  await service.sendDraft('s1', '包邮');
  assert.equal(service.state.chats.s1.draft.status, 'sent');
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].text, '包邮');
  await assert.rejects(() => service.sendDraft('s1', '包邮'), /过期|已处理/);

  // 5) 新消息在发送前到达：发送请求被 Worker 判 stale
  state.messages.s1.push({ id: 'm3', time: T0 + 2000, kind: 'text', text: '能便宜点吗', isMyMsg: false, itemId: null });
  state.chats[0].preview = '能便宜点吗';
  state.chats[0].unread = 1;
  await service.pollOnce();
  const secondDraft = service.state.chats.s1.draft;
  assert.equal(secondDraft.status, 'pending_review');
  assert.equal(secondDraft.sourceMessageId, 'm3');
  state.messages.s1.push({ id: 'm4', time: T0 + 3000, kind: 'text', text: '在吗', isMyMsg: false, itemId: null });
  await assert.rejects(() => service.sendDraft('s1', '在的'), /过期|重新生成/);
  assert.equal(service.state.chats.s1.draft.status, 'stale');
  await service.pollOnce();
  assert.equal(service.state.chats.s1.draft?.sourceMessageId, 'm4');

  // 6) 关键词 -> 转人工，不调用模型
  const callsBefore = state.llmCalls;
  state.chats.push({ sessionId: 's2', name: '买家二', preview: '我要退款', timeText: '08-04', unread: 1, order: 1 });
  state.messages.s2 = [{ id: 'k1', time: T0 + 4000, kind: 'text', text: '我要退款', isMyMsg: false, itemId: null }];
  await service.pollOnce();
  assert.equal(state.llmCalls, callsBefore);
  assert.equal(service.state.chats.s2.attention?.type, 'keyword');
  assert.equal(service.state.chats.s2.draft, null);

  // 7) 非文本 -> 转人工
  state.chats.push({ sessionId: 's3', name: '买家三', preview: '[图片]', timeText: '08-05', unread: 1, order: 2 });
  state.messages.s3 = [{ id: 'p1', time: T0 + 5000, kind: 'other', text: '', isMyMsg: false, itemId: null }];
  await service.pollOnce();
  assert.equal(service.state.chats.s3.attention?.type, 'non_text');

  // 7b) 会话已被手动打开过（未读为 0）时的新消息，仍通过列表消息 ID 触发草稿
  state.chats.push({ sessionId: 's7', name: '买家七', preview: '第一句', timeText: '08-09', unread: 0, order: 6 });
  state.messages.s7 = [{ id: 'r7a', time: T0 + 9000, kind: 'text', text: '第一句', isMyMsg: false, itemId: null }];
  await service.pollOnce();
  assert.equal(service.state.chats.s7.draft?.sourceMessageId, 'r7a');
  await service.sendDraft('s7', '回复');
  state.messages.s7.push({ id: 'r7b', time: T0 + 10000, kind: 'text', text: '第二句', isMyMsg: false, itemId: null });
  const liveS7 = state.chats.find(item => item.sessionId === 's7');
  liveS7.preview = '第二句';
  liveS7.unread = 0;
  await service.getChatMessages('s7');
  await service.pollOnce();
  assert.equal(service.state.chats.s7.draft?.status, 'pending_review');
  assert.equal(service.state.chats.s7.draft?.sourceMessageId, 'r7b');

  // 8) 未配置商品 -> 提示先配置
  service.state.items = [];
  service.state.settings.defaultItemId = '';
  state.chats.push({ sessionId: 's4', name: '买家四', preview: '还在吗', timeText: '08-06', unread: 1, order: 3 });
  state.messages.s4 = [{ id: 'q1', time: T0 + 6000, kind: 'text', text: '还在吗', isMyMsg: false, itemId: null }];
  await service.pollOnce();
  assert.equal(service.state.chats.s4.attention?.type, 'setup');

  // 9) 暂停时不轮询
  service.setPaused(true);
  state.chats.push({ sessionId: 's5', name: '买家五', preview: '你好', timeText: '08-07', unread: 1, order: 4 });
  state.messages.s5 = [{ id: 'r1', time: T0 + 7000, kind: 'text', text: '你好', isMyMsg: false, itemId: null }];
  await service.pollOnce();
  assert.equal(service.state.chats.s5, undefined);
  service.setPaused(false);

  // 10) 最后一条是我发的消息 -> 不生成草稿
  state.chats.push({ sessionId: 's6', name: '买家六', preview: '好', timeText: '08-08', unread: 1, order: 5 });
  state.messages.s6 = [{ id: 'w1', time: T0 + 8000, kind: 'text', text: '好', isMyMsg: true, itemId: null }];
  state.chats[0].preview = '好';
  state.messages.s1.push({ id: 'm5', time: T0 + 8500, kind: 'text', text: '好', isMyMsg: true, itemId: null });
  await service.pollOnce();
  assert.equal(service.state.chats.s6.draft, null);

  // 11) 状态摘要与持久化
  const saved = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
  assert.ok(saved.chats.s1);
  const snapshot = await service.getState();
  assert.equal(snapshot.ok, true);
  assert.ok(Array.isArray(snapshot.chats));
  assert.ok(snapshot.chats.every(chat => !('messages' in chat)));

  console.log('service tests passed');
}

try {
  await main();
} finally {
  await new Promise(resolve => server.close(resolve));
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ }
}
