/** Xianyu Host service：Worker 生命周期、状态存储、轮询与草稿生成。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DEFAULT_SYSTEM_PROMPT,
  MAX_DRAFT_CHARS,
  buildSystemPrompt,
  buildUserPrompt,
  cleanDraftText,
  manualReasonForMessage,
  normalizeItem,
  normalizeSettings,
  normalizeState,
  resolveItem,
  summarizeChat,
  todayString,
} from './core.js';

const WORKER_VERSION = '0.1.0';
const MAX_MESSAGES = 30;
const PRECLICK_SEND_CODES = new Set([
  'stale', 'input_busy', 'no_input', 'no_button', 'send_unavailable',
  'empty_text', 'too_long', 'page_error', 'browser_unavailable', 'not_visible', 'open_failed',
]);

const REASONING_LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 选最低推理档：一条一两句的客服回复不需要长篇思考，
 * 高推理档会占用输出预算并可能让模型返回空文本（参考 DSH 内置辅助调用）。
 */
async function lowestReasoningEffort(llm, provider, model) {
  try {
    if (typeof llm?.resolveModelInfo !== 'function') return undefined;
    const info = await llm.resolveModelInfo(provider, model);
    const efforts = info?.reasoning?.efforts;
    if (!Array.isArray(efforts)) return undefined;
    const ids = efforts
      .map(entry => (entry && typeof entry === 'object' ? entry.id : undefined))
      .filter(id => typeof id === 'string' && id.length > 0);
    let best;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const id of ids) {
      const rank = REASONING_LEVEL_ORDER.indexOf(id);
      if (rank >= 0 && rank < bestRank) {
        best = id;
        bestRank = rank;
      }
    }
    return best ?? ids[0];
  } catch {
    return undefined;
  }
}

export class WorkerCallError extends Error {
  constructor(message, code = 'worker_error') {
    super(message);
    this.name = 'WorkerCallError';
    this.code = code;
  }
}

export class XianyuService {
  constructor(ctx, paths) {
    this.ctx = ctx;
    this.paths = paths;
    this.state = null;
    this.workerProc = null;
    this.workerStartedAt = 0;
    this.workerStopping = false;
    this.workerSpawnError = '';
    this.lastHealth = null;
    this.lastHealthAt = 0;
    this.healthInFlight = null;
    this.pollTimer = null;
    this.polling = false;
    this.disposed = false;
    this.baselineSnapshot = null;
    this.generating = new Set();
    this.sending = new Set();
    this.lastError = '';
    this.defaultModelCache = null;
  }

  // ------------------------------------------------------------ lifecycle
  init() {
    this.loadState();
    this.rotateLogs();
    if (this.state.settings.autoStart) {
      this.startWorker().catch(err => this.log(`自动启动 Worker 失败: ${err.message}`));
    }
    this.restartPollTimer();
  }

  dispose() {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      this.saveState();
    } catch (err) {
      this.log(`保存状态失败: ${err.message}`);
    }
    if (this.workerProc) {
      this.stopWorker().catch(err => this.log(`停止 Worker 失败: ${err.message}`));
    }
  }

  // ------------------------------------------------------------ logging
  rotateLogs() {
    try {
      const file = this.paths.hostLog;
      if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
        const backup = file + '.1';
        try { fs.rmSync(backup, { force: true }); } catch { /* ignore */ }
        fs.renameSync(file, backup);
      }
    } catch { /* ignore */ }
  }

  log(message) {
    const line = `${new Date().toISOString()} ${message}`;
    try {
      fs.mkdirSync(this.paths.dataDir, { recursive: true });
      fs.appendFileSync(this.paths.hostLog, line + '\n', 'utf8');
    } catch { /* ignore */ }
    try { console.log(`[xianyu-im] ${message}`); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------ state
  loadState() {
    fs.mkdirSync(this.paths.dataDir, { recursive: true });
    let raw = null;
    try {
      if (fs.existsSync(this.paths.stateFile)) {
        raw = JSON.parse(fs.readFileSync(this.paths.stateFile, 'utf8'));
      }
    } catch (err) {
      this.log(`读取状态失败，将使用空状态: ${err.message}`);
      try {
        fs.copyFileSync(this.paths.stateFile, this.paths.stateFile + '.corrupt');
      } catch { /* ignore */ }
    }
    this.state = normalizeState(raw);
    if (!raw) this.saveState();
  }

  saveState() {
    fs.mkdirSync(this.paths.dataDir, { recursive: true });
    const tmp = this.paths.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, this.paths.stateFile);
    } catch {
      fs.copyFileSync(tmp, this.paths.stateFile);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  // ------------------------------------------------------------ worker process
  readRuntime() {
    try {
      if (!fs.existsSync(this.paths.runtimeFile)) return null;
      const runtime = JSON.parse(fs.readFileSync(this.paths.runtimeFile, 'utf8'));
      if (!runtime || typeof runtime.url !== 'string' || typeof runtime.token !== 'string') return null;
      return runtime;
    } catch {
      return null;
    }
  }

  async workerRequest(method, pathname, body, timeoutMs = 30000) {
    const runtime = this.readRuntime();
    if (!runtime) throw new WorkerCallError('Worker 尚未就绪', 'no_runtime');
    const init = {
      method,
      headers: { 'X-Worker-Token': runtime.token },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(runtime.url + pathname, init);
    } catch (err) {
      const code = err?.name === 'TimeoutError' ? 'timeout' : 'unreachable';
      throw new WorkerCallError(code === 'timeout' ? 'Worker 响应超时' : `无法连接 Worker：${err.message}`, code);
    }
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    if (!response.ok) {
      throw new WorkerCallError(data?.error || `Worker 返回 HTTP ${response.status}`, data?.code || `http_${response.status}`);
    }
    if (!data || typeof data !== 'object') {
      throw new WorkerCallError('Worker 返回了无法解析的响应', 'bad_response');
    }
    if (data.ok === false) {
      throw new WorkerCallError(data.error || 'Worker 请求失败', data.code || 'worker_error');
    }
    return data;
  }

  async stopExistingWorker() {
    const runtime = this.readRuntime();
    if (!runtime) return;
    try {
      await fetch(runtime.url + '/shutdown', {
        method: 'POST',
        headers: { 'X-Worker-Token': runtime.token, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(2500),
      });
    } catch { /* ignore */ }
    await delay(700);
  }

  async startWorker() {
    if (this.disposed) return this.workerPublic();
    if (this.workerProc && this.workerProc.exitCode === null) {
      return this.workerPublic();
    }
    await this.stopExistingWorker();
    try { fs.rmSync(this.paths.runtimeFile, { force: true }); } catch { /* ignore */ }
    this.workerSpawnError = '';
    this.workerStopping = false;
    this.lastHealth = null;
    this.lastHealthAt = 0;
    this.healthInFlight = null;

    const settings = this.state.settings;
    const python = settings.pythonPath || process.env.XIANYU_PYTHON || 'python';
    const args = [
      '-u',
      path.join(this.paths.workerDir, 'worker.py'),
      '--data-dir', this.paths.dataDir,
      '--profile-dir', this.paths.profileDir,
    ];
    if (settings.chromePath) args.push('--chrome-path', settings.chromePath);

    let proc;
    try {
      proc = spawn(python, args, {
        cwd: this.paths.workerDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      });
    } catch (err) {
      this.workerSpawnError = `启动 Python Worker 失败：${err.message}`;
      this.log(this.workerSpawnError);
      return this.workerPublic();
    }
    this.workerProc = proc;
    this.workerStartedAt = Date.now();
    proc.stdout?.on('data', chunk => this.log(`[worker] ${String(chunk).trimEnd()}`));
    proc.stderr?.on('data', chunk => this.log(`[worker-err] ${String(chunk).trimEnd()}`));
    proc.on('error', err => {
      this.workerSpawnError = `启动 Python Worker 失败：${err.message}。可在设置中填写 pythonPath。`;
      this.log(this.workerSpawnError);
      if (this.workerProc === proc) this.workerProc = null;
    });
    proc.on('exit', (code, signal) => {
      this.log(`Worker 退出 code=${code} signal=${signal}`);
      if (this.workerProc === proc) this.workerProc = null;
      this.lastHealth = null;
      this.lastHealthAt = 0;
    });
    this.log(`启动 Worker: ${python} ${args.join(' ')}`);
    this.maybeRefreshWorker(true).catch(() => {});
    return this.workerPublic();
  }

  async stopWorker() {
    const proc = this.workerProc;
    this.workerStopping = true;
    this.polling = false;
    const runtime = this.readRuntime();
    if (runtime) {
      try {
        await fetch(runtime.url + '/shutdown', {
          method: 'POST',
          headers: { 'X-Worker-Token': runtime.token, 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(3000),
        });
      } catch { /* ignore */ }
    }
    if (proc && proc.exitCode === null) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && proc.exitCode === null) {
        await delay(150);
      }
      if (proc.exitCode === null) {
        try { proc.kill(); } catch { /* ignore */ }
        await delay(400);
      }
    }
    if (this.workerProc === proc) this.workerProc = null;
    this.lastHealth = null;
    this.lastHealthAt = 0;
    this.healthInFlight = null;
    try { fs.rmSync(this.paths.runtimeFile, { force: true }); } catch { /* ignore */ }
    this.log('Worker 已停止');
    return this.workerPublic();
  }

  async maybeRefreshWorker(force = false) {
    if (!this.workerProc) return;
    if (!force && Date.now() - this.lastHealthAt < 2000) return;
    if (this.healthInFlight) return this.healthInFlight;
    const job = (async () => {
      try {
        const health = await this.workerRequest('GET', '/health', undefined, 8000);
        this.lastHealth = { ...health, checkedAt: Date.now() };
        this.workerSpawnError = '';
      } catch (err) {
        this.lastHealth = { ok: false, browser: false, loggedIn: false, error: err.message, checkedAt: Date.now() };
      } finally {
        this.lastHealthAt = Date.now();
        this.healthInFlight = null;
      }
    })();
    this.healthInFlight = job;
    await job;
  }

  workerState() {
    if (!this.workerProc) return 'stopped';
    if (this.workerSpawnError) return 'error';
    const health = this.lastHealth;
    if (!health) return 'starting';
    if (health.browser === false) {
      return Date.now() - this.workerStartedAt < 20000 ? 'starting' : 'error';
    }
    if (!health.loggedIn) return 'login_required';
    return 'running';
  }

  workerPublic() {
    const health = this.lastHealth || {};
    return {
      state: this.workerState(),
      running: !!this.workerProc && this.workerProc.exitCode === null,
      browser: !!health.browser,
      loggedIn: !!health.loggedIn,
      error: this.workerSpawnError || health.error || '',
      url: health.url || '',
      itemCount: health.itemCount ?? null,
      startedAt: this.workerStartedAt || null,
      checkedAt: this.lastHealthAt || null,
      version: WORKER_VERSION,
      loginHint: this.workerState() === 'login_required'
        ? '请在弹出的 Chrome 窗口里用闲鱼 App 扫码登录，登录后会自动继续。'
        : '',
    };
  }

  async openLogin() {
    if (!this.workerProc) throw new Error('Worker 未运行，请先启动');
    await this.workerRequest('POST', '/login/open', {}, 45000);
    this.lastHealthAt = 0;
    await this.maybeRefreshWorker(true);
  }

  // ------------------------------------------------------------ polling
  restartPollTimer() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const seconds = Math.max(5, Number(this.state.settings.pollIntervalSec) || 20);
    this.pollTimer = setInterval(() => {
      this.pollOnce().catch(err => this.log(`轮询异常: ${err.message}`));
    }, seconds * 1000);
    try { this.pollTimer.unref?.(); } catch { /* ignore */ }
  }

  async pollOnce() {
    if (this.disposed || this.polling || this.state.paused) return;
    if (!this.workerProc) return;
    this.polling = true;
    try {
      const health = await this.workerRequest('GET', '/health', undefined, 12000);
      this.lastHealth = { ...health, checkedAt: Date.now() };
      this.lastHealthAt = Date.now();
      if (!health.loggedIn) {
        this.lastError = '';
        return;
      }
      const response = await this.workerRequest('GET', '/chats', undefined, 20000);
      const chats = Array.isArray(response.chats) ? response.chats : [];
      this.state.lastPollAt = Date.now();
      this.lastError = '';

      if (!this.state.baselineDone) {
        const snapshot = JSON.stringify(
          chats.map(item => [item.sessionId, item.name, item.preview, item.unread, item.order, item.lastMessageId]),
        );
        if (this.baselineSnapshot !== snapshot) {
          this.baselineSnapshot = snapshot;
          this.log(`基线读数未稳定，等待下一次轮询（${chats.length} 个会话）`);
          return;
        }
        for (const item of chats) {
          const chat = this.state.chats[item.sessionId] || this.createChat(item);
          this.applyMeta(chat, item);
          if (item.lastMessageId) this.markProcessed(chat, item.lastMessageId);
          chat.lastSeenPreview = item.preview || '';
          chat.lastSeenUnread = Number(item.unread) || 0;
        }
        this.state.baselineDone = true;
        this.state.baselineAt = Date.now();
        this.baselineSnapshot = null;
        this.saveState();
        this.log(`建立基线：当前可见单聊 ${chats.length} 个，只处理此后出现的新消息`);
        return;
      }

      const changed = [];
      for (const item of chats) {
        const isNew = !this.state.chats[item.sessionId];
        const chat = this.state.chats[item.sessionId] || this.createChat(item);
        if (isNew) {
          chat.lastSeenPreview = '';
          chat.lastSeenUnread = 0;
        } else {
          this.applyMeta(chat, item);
        }
        const unreadIncreased = (Number(item.unread) || 0) > (Number(chat.lastSeenUnread) || 0);
        const listId = item.lastMessageId || '';
        const processed = !!listId && Array.isArray(chat.processedIds) && chat.processedIds.includes(listId);
        // 主动会话里新消息可能不会让未读数增加；列表里的最新消息 ID 变化是更可靠的信号。
        const listChanged = !!listId && !processed
          && (listId !== (chat.lastMessageId || '') || chat.lastMessageRole === 'buyer');
        // 极少数拿不到会话摘要消息 ID 时，才退回预览变化信号。
        const previewChanged = !listId && !item.loading && !!item.preview
          && item.preview !== (chat.lastSeenPreview || '');
        if (unreadIncreased || listChanged || previewChanged) changed.push(item.sessionId);
      }
      if (!changed.length) {
        this.saveState();
        return;
      }

      let processed = 0;
      for (const sid of changed) {
        if (processed >= 5) break;
        const chat = this.state.chats[sid];
        if (!chat || this.generating.has(sid)) continue;
        try {
          await this.processChat(sid, 'auto');
          processed++;
        } catch (err) {
          if (err?.code === 'input_busy') {
            this.log(`会话 ${sid} 输入框有未发送文字，稍后重试`);
            continue;
          }
          processed++;
          this.log(`处理会话 ${sid} 失败: ${err.message}`);
        }
      }
      this.saveState();
    } catch (err) {
      this.lastError = err?.message || String(err);
      this.log(`轮询失败: ${this.lastError}`);
      await this.maybeRefreshWorker(true);
    } finally {
      this.polling = false;
    }
  }

  createChat(item) {
    const chat = {
      sessionId: String(item.sessionId),
      name: item.name || '',
      nameSource: 'list',
      preview: item.preview || '',
      timeText: item.timeText || '',
      unread: Number(item.unread) || 0,
      order: Number(item.order) || 0,
      messages: [],
      lastMessageId: '',
      lastMessageAt: null,
      lastMessageRole: '',
      lastMessageKind: '',
      draft: null,
      attention: null,
      itemId: '',
      processedIds: [],
      lastSeenPreview: '',
      lastSeenUnread: 0,
      updatedAt: Date.now(),
    };
    this.state.chats[chat.sessionId] = chat;
    return chat;
  }

  applyMeta(chat, item) {
    if (chat.nameSource !== 'topbar') chat.name = item.name || chat.name || '';
    chat.preview = item.preview || '';
    chat.timeText = item.timeText || '';
    chat.unread = Number(item.unread) || 0;
    chat.order = Number.isFinite(Number(item.order)) ? Number(item.order) : chat.order;
    chat.updatedAt = Date.now();
  }

  markSeen(chat) {
    chat.lastSeenPreview = chat.preview || '';
    chat.lastSeenUnread = 0;
    chat.updatedAt = Date.now();
  }

  markProcessed(chat, messageId) {
    if (!messageId) return;
    if (!Array.isArray(chat.processedIds)) chat.processedIds = [];
    if (!chat.processedIds.includes(messageId)) chat.processedIds.push(messageId);
    if (chat.processedIds.length > 100) chat.processedIds = chat.processedIds.slice(-100);
  }

  expirePendingDraft(chat, reason) {
    if (chat.draft && chat.draft.status === 'pending_review') {
      chat.draft.status = 'stale';
      chat.draft.error = reason || '会话有新消息，旧草稿已作废';
    }
  }

  setAttention(chat, type, messageId, reason) {
    chat.attention = { type, messageId: messageId || '', reason, at: Date.now() };
  }

  // ------------------------------------------------------------ per-chat processing
  async processChat(sessionId, source = 'auto') {
    const chat = this.state.chats[sessionId];
    if (!chat) throw new Error('会话不存在');
    if (this.generating.has(sessionId)) {
      throw new Error('该会话正在处理中，请稍等');
    }
    if (!this.workerProc) throw new Error('Worker 未运行，请先启动');
    this.generating.add(sessionId);
    chat.generating = true;
    try {
      const response = await this.workerRequest('GET', `/chats/${encodeURIComponent(sessionId)}/messages?limit=20`, undefined, 35000);
      const messages = Array.isArray(response.messages) ? response.messages : [];
      chat.messages = messages.slice(-MAX_MESSAGES);
      if (response.displayName) {
        chat.name = response.displayName;
        chat.nameSource = 'topbar';
      } else if (response.name && !chat.name) {
        chat.name = response.name;
      }
      if (messages.length) {
        const last = messages[messages.length - 1];
        chat.lastMessageId = last.id || '';
        chat.lastMessageAt = last.time || null;
        chat.lastMessageRole = last.isMyMsg ? 'me' : 'buyer';
        chat.lastMessageKind = last.kind || '';
      } else {
        this.markSeen(chat);
        return { action: 'empty' };
      }
      const last = messages[messages.length - 1];

      if (last.isMyMsg) {
        if (chat.draft && chat.draft.status === 'pending_review') {
          chat.draft.status = 'stale';
          chat.draft.error = '最后一条是已经发出的消息，草稿作废';
        }
        chat.attention = null;
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'my_last' };
      }

      // 旧会话可能因为列表渲染变化而被误判为“有新消息”：仅处理启动后（基线之后）的消息。
      if (source === 'auto' && this.state.baselineAt && last.time
        && last.time < this.state.baselineAt - 10 * 60 * 1000) {
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'old' };
      }

      if (source !== 'manual' && Array.isArray(chat.processedIds) && chat.processedIds.includes(last.id)) {
        this.markSeen(chat);
        this.saveState();
        return { action: 'already_processed' };
      }

      if (last.kind !== 'text') {
        this.expirePendingDraft(chat, '买家发来非文本消息');
        chat.draft = null;
        this.setAttention(chat, 'non_text', last.id, '买家发来的是图片/商品卡/语音等非文本消息，请人工处理');
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'attention', attention: chat.attention };
      }

      const reason = manualReasonForMessage(last, this.state.settings.manualKeywords);
      if (reason) {
        this.expirePendingDraft(chat, '消息需要人工处理');
        chat.draft = null;
        this.setAttention(chat, 'keyword', last.id, reason);
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'attention', attention: chat.attention };
      }

      if (chat.draft && chat.draft.sourceMessageId === last.id && chat.draft.status === 'pending_review' && source !== 'manual') {
        chat.attention = null;
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'already' };
      }

      const item = resolveItem(this.state, chat);
      if (!item) {
        this.expirePendingDraft(chat, '未配置商品');
        chat.draft = null;
        this.setAttention(chat, 'setup', last.id, '还没有可用的商品资料。请先在“商品”页新增商品并设为默认，或给该会话绑定商品。');
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'attention', attention: chat.attention };
      }

      if (chat.draft && chat.draft.status === 'pending_review' && chat.draft.sourceMessageId !== last.id) {
        chat.draft.status = 'stale';
        chat.draft.error = '会话有新消息，旧草稿已作废';
      }

      this.saveState();
      let draft;
      try {
        draft = await this.generateDraft(chat, last, messages, item);
      } catch (err) {
        draft = {
          id: randomUUID(),
          text: '',
          status: 'failed',
          sourceMessageId: last.id,
          generatedAt: Date.now(),
          model: '',
          error: err?.message || String(err),
        };
        chat.draft = draft;
        chat.attention = null;
        this.markProcessed(chat, last.id);
        this.markSeen(chat);
        this.saveState();
        return { action: 'failed', error: draft.error };
      }
      chat.draft = draft;
      chat.attention = null;
      this.markProcessed(chat, last.id);
      this.markSeen(chat);
      this.saveState();
      return { action: 'draft', draft };
    } catch (err) {
      if (err?.code === 'input_busy') throw err;
      chat.draft = null;
      chat.attention = {
        type: 'error',
        messageId: chat.lastMessageId || '',
        reason: err?.message || String(err),
        at: Date.now(),
      };
      this.markSeen(chat);
      this.saveState();
      throw err;
    } finally {
      chat.generating = false;
      this.generating.delete(sessionId);
    }
  }

  // ------------------------------------------------------------ LLM
  async resolveModel() {
    const configured = this.state.settings.model;
    if (configured?.provider && configured?.model) {
      return { provider: configured.provider, model: configured.model };
    }
    const now = Date.now();
    if (this.defaultModelCache && now - this.defaultModelCache.at < 30000) {
      return this.defaultModelCache.value;
    }
    const controller = this.ctx.get('modelController');
    if (!controller) throw new Error('当前 DSH 没有可用的模型目录服务，请在设置中指定模型');
    const catalog = await controller.catalog();
    const value = catalog?.default;
    if (!value?.provider || !value?.model) throw new Error('没有可用的默认模型，请在设置中选择模型');
    this.defaultModelCache = { at: now, value };
    return value;
  }

  async generateDraft(chat, last, messages, item) {
    const llm = this.ctx.get('llm');
    if (!llm) throw new Error('当前 DSH 没有可用的模型服务（llm）');
    const { provider, model } = await this.resolveModel();
    const system = buildSystemPrompt(this.state.settings, item);
    const userText = buildUserPrompt(messages);
    this.log(`为会话 ${chat.sessionId} 生成草稿，模型 ${provider}/${model}`);
    const reasoningEffort = await lowestReasoningEffort(llm, provider, model);
    let text = '';
    let finish = null;
    const stream = llm.stream({
      provider,
      model,
      // opencode-go 等网关要求请求携带会话标识，否则会返回 MissingSessionID；
      // 用闲鱼会话 id 作为稳定的调用身份。
      sessionId: `xianyu-im-${chat.sessionId}`,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      maxTokens: 800,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      signal: AbortSignal.timeout(60000),
    });
    try {
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta') {
          text += chunk.text || '';
        } else if (chunk?.type === 'finish') {
          finish = chunk.reason || null;
        }
      }
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error('模型响应超时（60 秒）');
      }
      throw err;
    }
    if (finish && finish.kind !== 'stop') {
      const failure = finish.failure || {};
      throw new Error(`模型调用失败：${failure.message || finish.kind}`);
    }
    const cleaned = cleanDraftText(text);
    if (!cleaned) throw new Error('模型返回了空内容');
    return {
      id: randomUUID(),
      text: cleaned.slice(0, MAX_DRAFT_CHARS),
      status: 'pending_review',
      sourceMessageId: last.id || '',
      generatedAt: Date.now(),
      model: `${provider}/${model}`,
      provider,
      modelId: model,
    };
  }

  // ------------------------------------------------------------ public operations
  async getState() {
    await this.maybeRefreshWorker();
    const chats = Object.values(this.state.chats).map(summarizeChat);
    return {
      ok: true,
      worker: this.workerPublic(),
      paused: this.state.paused,
      baselineDone: this.state.baselineDone,
      settings: this.state.settings,
      items: this.state.items,
      chats,
      generating: Array.from(this.generating),
      sendCountToday: this.todaySendCount(),
      lastError: this.lastError,
      defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
      lastPollAt: this.state.lastPollAt,
      serverTime: Date.now(),
    };
  }

  todaySendCount() {
    return this.state.sendCount?.date === todayString() ? Number(this.state.sendCount.count) || 0 : 0;
  }

  recordSend() {
    const today = todayString();
    if (this.state.sendCount?.date !== today) this.state.sendCount = { date: today, count: 0 };
    this.state.sendCount.count++;
  }

  async getChatMessages(sessionId) {
    if (!this.workerProc) throw new Error('Worker 未运行，请先启动');
    const chat = this.state.chats[sessionId];
    if (!chat) throw new Error('会话不存在');
    const response = await this.workerRequest('GET', `/chats/${encodeURIComponent(sessionId)}/messages?limit=30`, undefined, 40000);
    const messages = Array.isArray(response.messages) ? response.messages : [];
    chat.messages = messages.slice(-MAX_MESSAGES);
    if (response.displayName) {
      chat.name = response.displayName;
      chat.nameSource = 'topbar';
    } else if (response.name && !chat.name) {
      chat.name = response.name;
    }
    if (messages.length) {
      const last = messages[messages.length - 1];
      chat.lastMessageId = last.id || '';
      chat.lastMessageAt = last.time || null;
      chat.lastMessageRole = last.isMyMsg ? 'me' : 'buyer';
      chat.lastMessageKind = last.kind || '';
    }
    chat.updatedAt = Date.now();
    this.saveState();
    return { messages, chat: summarizeChat(chat) };
  }

  /** 只读本地缓存，供面板先快速显示；不依赖 Worker/Chrome。 */
  getCachedChatMessages(sessionId) {
    const chat = this.state.chats[sessionId];
    if (!chat) throw new Error('会话不存在');
    return {
      messages: (chat.messages || []).slice(-MAX_MESSAGES),
      chat: summarizeChat(chat),
    };
  }

  async generateForChat(sessionId) {
    if (!this.state.chats[sessionId]) throw new Error('会话不存在');
    const result = await this.processChat(sessionId, 'manual');
    this.saveState();
    return result;
  }

  async sendDraft(sessionId, text) {
    const chat = this.state.chats[sessionId];
    if (!chat) throw new Error('会话不存在');
    const draft = chat.draft;
    if (!draft) throw new Error('没有待发送的草稿');
    if (draft.status !== 'pending_review') throw new Error('草稿已过期或已处理，请重新生成');
    if (this.sending.has(sessionId)) throw new Error('正在发送，请稍候');
    if (this.generating.has(sessionId)) throw new Error('正在生成草稿，请稍候');
    if (!this.workerProc) throw new Error('Worker 未运行，请先启动');
    const finalText = cleanDraftText(text);
    if (!finalText) throw new Error('回复内容为空');
    const limit = Number(this.state.settings.dailySendLimit) || 0;
    if (limit > 0 && this.todaySendCount() >= limit) {
      throw new Error(`已达到今天的发送上限（${limit} 条）`);
    }
    const sourceId = draft.sourceMessageId;
    this.sending.add(sessionId);
    draft.status = 'sending';
    draft.text = finalText;
    draft.error = '';
    this.saveState();
    try {
      const response = await this.workerRequest('POST', '/send', {
        sessionId,
        text: finalText,
        expectedLastMessageId: sourceId,
      }, 70000);
      const message = response.message || null;
      draft.status = 'sent';
      draft.sentAt = Date.now();
      draft.sentMessageId = message?.id || '';
      draft.error = '';
      if (message) {
        chat.lastMessageId = message.id || chat.lastMessageId;
        chat.lastMessageAt = message.time || Date.now();
        chat.lastMessageRole = 'me';
        chat.lastMessageKind = 'text';
        chat.messages = [...(chat.messages || []), message].slice(-MAX_MESSAGES);
        this.markProcessed(chat, message.id);
      }
      chat.attention = null;
      this.recordSend();
      try {
        const list = await this.workerRequest('GET', '/chats', undefined, 15000);
        const member = Array.isArray(list.chats) ? list.chats.find(item => item.sessionId === sessionId) : null;
        if (member) {
          chat.preview = member.preview || chat.preview;
          chat.unread = Number(member.unread) || 0;
          chat.order = Number.isFinite(Number(member.order)) ? Number(member.order) : chat.order;
          chat.lastSeenPreview = member.preview || '';
          chat.lastSeenUnread = Number(member.unread) || 0;
        }
      } catch { /* 忽略刷新失败，发送已经确认成功 */ }
      this.saveState();
      return { draft, message };
    } catch (err) {
      const code = err?.code || '';
      if (code === 'stale') {
        draft.status = 'stale';
        draft.error = err.message;
      } else if (PRECLICK_SEND_CODES.has(code)) {
        draft.status = 'pending_review';
        draft.error = err.message;
      } else {
        draft.status = 'failed';
        draft.error = `${err.message}；发送结果未确认，请先到闲鱼窗口检查，不要直接重试`;
        this.setAttention(chat, 'send_unknown', sourceId, '发送结果未确认，请先到闲鱼窗口检查后再处理');
      }
      this.saveState();
      throw err;
    } finally {
      this.sending.delete(sessionId);
    }
  }

  ignoreDraft(sessionId) {
    const chat = this.state.chats[sessionId];
    if (!chat || !chat.draft) throw new Error('没有可忽略的草稿');
    if (!['pending_review', 'failed', 'stale'].includes(chat.draft.status)) {
      throw new Error('当前草稿状态不能忽略');
    }
    chat.draft.status = 'ignored';
    chat.draft.error = '';
    this.markProcessed(chat, chat.draft.sourceMessageId);
    chat.attention = null;
    this.saveState();
  }

  bindItem(sessionId, itemId) {
    const chat = this.state.chats[sessionId];
    if (!chat) throw new Error('会话不存在');
    const value = String(itemId || '').trim();
    if (value && !this.state.items.some(item => item.id === value)) {
      throw new Error('商品不存在');
    }
    chat.itemId = value;
    chat.updatedAt = Date.now();
    this.saveState();
  }

  saveItem(input) {
    const item = normalizeItem(input);
    if (!item.title) throw new Error('商品标题不能为空');
    if (item.price <= 0) throw new Error('售价需要大于 0');
    if (item.floorPrice > item.price) throw new Error('最低可接受价不能高于售价');
    if (!item.id) item.id = randomUUID();
    const index = this.state.items.findIndex(existing => existing.id === item.id);
    if (index >= 0) this.state.items[index] = item;
    else this.state.items.push(item);
    if (!this.state.settings.defaultItemId) this.state.settings.defaultItemId = item.id;
    this.saveState();
    return item;
  }

  deleteItem(itemId) {
    const id = String(itemId || '').trim();
    if (!id) throw new Error('缺少商品 ID');
    this.state.items = this.state.items.filter(item => item.id !== id);
    if (this.state.settings.defaultItemId === id) {
      this.state.settings.defaultItemId = this.state.items[0]?.id || '';
    }
    this.saveState();
  }

  async saveSettings(patch) {
    const next = normalizeSettings({ ...this.state.settings, ...(patch && typeof patch === 'object' ? patch : {}) });
    if (next.defaultItemId && !this.state.items.some(item => item.id === next.defaultItemId)) {
      next.defaultItemId = '';
    }
    this.state.settings = next;
    this.defaultModelCache = null;
    this.restartPollTimer();
    this.saveState();
    return next;
  }

  async listModels() {
    const controller = this.ctx.get('modelController');
    if (!controller) return { ok: true, default: null, groups: [], failures: [] };
    const catalog = await controller.catalog();
    return {
      ok: true,
      default: catalog?.default || null,
      groups: Array.isArray(catalog?.groups)
        ? catalog.groups.map(group => ({
            id: group.id,
            name: group.name,
            models: Array.isArray(group.models)
              ? group.models.map(model => ({ id: model.id, name: model.name || model.id }))
              : [],
          }))
        : [],
      failures: Array.isArray(catalog?.failures) ? catalog.failures : [],
    };
  }

  setPaused(paused) {
    this.state.paused = !!paused;
    this.saveState();
  }
}
