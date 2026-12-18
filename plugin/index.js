/** 闲鱼私信助手 Host 入口：注册本地 API，生命周期内管理 Worker 与轮询。 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { XianyuService } from './lib/service.js';

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(pluginDir, '..');

const paths = {
  projectDir,
  pluginDir,
  workerDir: path.join(projectDir, 'worker'),
  dataDir: path.join(projectDir, 'data'),
  profileDir: path.join(projectDir, '.secrets', 'chrome-profile'),
  stateFile: path.join(projectDir, 'data', 'state.json'),
  runtimeFile: path.join(projectDir, 'data', 'runtime.json'),
  hostLog: path.join(projectDir, 'data', 'host.log'),
};

const API_PREFIX = '/xianyu-im/api';

export const name = 'xianyu-im-assistant';
export const inject = ['webServer'];

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function readJson(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(data && typeof data === 'object' ? data : {});
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function apply(ctx) {
  const service = new XianyuService(ctx, paths);

  async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith(API_PREFIX)) {
        sendJson(res, 404, { ok: false, error: '接口不存在' });
        return;
      }
      // 前缀路由下 req.url 可能保留完整路径，也可能由载体去掉前缀；两种都兼容
      let sub = url.pathname;
      if (sub.startsWith(API_PREFIX)) sub = sub.slice(API_PREFIX.length);
      sub = sub.replace(/\/+$/, '') || '/';
      const method = req.method || 'GET';

      if (method === 'GET' && sub === '/state') {
        sendJson(res, 200, await service.getState());
        return;
      }
      if (method === 'GET' && sub === '/models') {
        sendJson(res, 200, await service.listModels());
        return;
      }
      if (method === 'POST' && sub === '/worker/start') {
        await service.startWorker();
        sendJson(res, 200, { ok: true, worker: service.workerPublic() });
        return;
      }
      if (method === 'POST' && sub === '/worker/stop') {
        await service.stopWorker();
        sendJson(res, 200, { ok: true, worker: service.workerPublic() });
        return;
      }
      if (method === 'POST' && sub === '/worker/login') {
        await service.openLogin();
        sendJson(res, 200, { ok: true, worker: service.workerPublic() });
        return;
      }
      if (method === 'POST' && sub === '/pause') {
        const body = await readJson(req);
        service.setPaused(!!body.paused);
        sendJson(res, 200, { ok: true, paused: service.state.paused });
        return;
      }
      if (method === 'POST' && sub === '/items/save') {
        const body = await readJson(req);
        const item = service.saveItem(body.item || {});
        sendJson(res, 200, { ok: true, item });
        return;
      }
      if (method === 'POST' && sub === '/items/delete') {
        const body = await readJson(req);
        service.deleteItem(body.id);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && sub === '/settings') {
        const body = await readJson(req);
        const settings = await service.saveSettings(body.settings || {});
        sendJson(res, 200, { ok: true, settings });
        return;
      }

      const chatMatch = sub.match(/^\/chats\/([^/]+)\/(messages|generate|send|ignore|item)$/);
      if (chatMatch) {
        const sessionId = decodeURIComponent(chatMatch[1]);
        const action = chatMatch[2];
        if (action === 'messages' && method === 'GET') {
          if (url.searchParams.get('cache') === '1') {
            sendJson(res, 200, { ok: true, ...service.getCachedChatMessages(sessionId) });
          } else {
            sendJson(res, 200, { ok: true, ...(await service.getChatMessages(sessionId)) });
          }
          return;
        }
        if (action === 'generate' && method === 'POST') {
          const result = await service.generateForChat(sessionId);
          sendJson(res, 200, { ok: true, result });
          return;
        }
        if (action === 'send' && method === 'POST') {
          const body = await readJson(req);
          const result = await service.sendDraft(sessionId, body.text);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (action === 'ignore' && method === 'POST') {
          service.ignoreDraft(sessionId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === 'item' && method === 'POST') {
          const body = await readJson(req);
          service.bindItem(sessionId, body.itemId);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: '接口不存在' });
    } catch (err) {
      const message = err?.message || String(err);
      service.log(`API 错误 ${req.method} ${req.url}: ${message}`);
      sendJson(res, 200, { ok: false, code: err?.code || 'error', error: message });
    }
  }

  ctx.effect(() => {
    let disposeRoute = () => {};
    try {
      disposeRoute = ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        auth: 'required',
        handler,
      });
      service.log(`API 路由已注册: ${API_PREFIX}`);
    } catch (err) {
      service.log(`注册 API 路由失败: ${err?.message || err}`);
    }
    try {
      service.init();
      service.log(`插件已激活，项目目录: ${projectDir}`);
    } catch (err) {
      service.log(`初始化失败: ${err?.message || err}`);
    }
    return () => {
      try { disposeRoute(); } catch { /* ignore */ }
      service.dispose();
    };
  });
}
