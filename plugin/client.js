window.__ModuleLoader__.load({
  id: '@local/xianyu-im-assistant',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef, useMemo } = React;

    let panelOpen = false;
    const panelListeners = new Set();
    function setPanelOpen(value) {
      panelOpen = value;
      for (const listener of panelListeners) listener();
    }
    function usePanelOpen() {
      return React.useSyncExternalStore(
        callback => { panelListeners.add(callback); return () => panelListeners.delete(callback); },
        () => panelOpen,
        () => panelOpen,
      );
    }

    const API = '/xianyu-im/api';

    async function api(pathname, options = {}) {
      const init = {
        method: options.method || 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      };
      if (options.body !== undefined) {
        init.method = 'POST';
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(options.body);
      }
      let response;
      try {
        response = await fetch(API + pathname, init);
      } catch (err) {
        throw new Error('无法连接插件后台：' + (err?.message || err));
      }
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error('接口未授权，请刷新 DSH 页面后重试');
      }
      if (!response.ok) {
        throw new Error(data?.error || `请求失败（HTTP ${response.status}）`);
      }
      if (!data || typeof data !== 'object') {
        throw new Error('插件后台返回异常（非 JSON 响应）');
      }
      if (data.ok === false) {
        throw new Error(data.error || '请求失败');
      }
      return data;
    }

    const STATUS = {
      running: { zh: '运行中', en: 'Running', color: 'var(--dsw-alias-state-success-primary)' },
      login_required: { zh: '等待扫码登录', en: 'Login required', color: 'var(--dsw-alias-state-warn-primary)' },
      starting: { zh: '启动中', en: 'Starting', color: 'var(--dsw-alias-state-idle-primary)' },
      stopped: { zh: '已停止', en: 'Stopped', color: 'var(--dsw-alias-state-idle-primary)' },
      error: { zh: '异常', en: 'Error', color: 'var(--dsw-alias-state-error-primary)' },
    };

    /**
     * 轮询状态签名：忽略 checkedAt、serverTime、chat.updatedAt 等字段，
     * 避免 Worker/列表的纯时间戳变化每 3 秒触发整个面板重绘。
     */
    function stateSignature(value) {
      if (!value) return '';
      const worker = value.worker || {};
      return JSON.stringify({
        worker: {
          state: worker.state || '',
          running: !!worker.running,
          browser: !!worker.browser,
          loggedIn: !!worker.loggedIn,
          error: worker.error || '',
          loginHint: worker.loginHint || '',
          url: worker.url || '',
          itemCount: worker.itemCount ?? null,
        },
        paused: !!value.paused,
        baselineDone: !!value.baselineDone,
        settings: value.settings || null,
        items: value.items || [],
        chats: (value.chats || []).map(chat => {
          if (!chat) return chat;
          const { updatedAt, ...rest } = chat;
          return rest;
        }),
        generating: value.generating || [],
        sendCountToday: value.sendCountToday ?? null,
        lastError: value.lastError || '',
        defaultSystemPrompt: value.defaultSystemPrompt || '',
      });
    }

    function draftStatus(zh, draft) {
      if (!draft) return null;
      switch (draft.status) {
        case 'pending_review': return { label: zh ? '待确认' : 'Needs review', cls: 'warn' };
        case 'generating': return { label: zh ? '生成中' : 'Generating', cls: 'muted' };
        case 'sending': return { label: zh ? '发送中' : 'Sending', cls: 'muted' };
        case 'sent': return { label: zh ? '已发送' : 'Sent', cls: 'ok' };
        case 'failed': return { label: zh ? '失败' : 'Failed', cls: 'error' };
        case 'stale': return { label: zh ? '已过期' : 'Stale', cls: 'error' };
        case 'ignored': return { label: zh ? '已忽略' : 'Ignored', cls: 'muted' };
        default: return { label: draft.status, cls: 'muted' };
      }
    }

    function formatTime(ms, zh) {
      if (!ms) return '';
      try {
        return new Date(ms).toLocaleString(zh ? 'zh-CN' : 'en-US', {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        });
      } catch {
        return '';
      }
    }

    function emptyItem() {
      return {
        title: '', price: '', floorPrice: '', shippingMode: 'unknown', shippingFee: '',
        condition: '', defects: '', shipFrom: '', shipTime: '', bargaining: '',
        faq: '', notes: '', xianyuItemId: '',
      };
    }

    function itemToForm(item) {
      return {
        ...emptyItem(),
        ...item,
        price: item?.price ?? '',
        floorPrice: item?.floorPrice ?? '',
        shippingFee: item?.shippingFee ?? '',
        faq: Array.isArray(item?.faq) ? item.faq.join('\n') : (item?.faq || ''),
      };
    }

    const CSS = `
.xy-backdrop{position:fixed;inset:0;z-index:2500;background:rgba(0,0,0,.34);display:flex;align-items:center;justify-content:center;padding:24px;pointer-events:auto;}
.xy-panel{width:min(1180px,100%);height:min(840px,100%);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;box-shadow:0 20px 60px rgba(0,0,0,.24);display:flex;flex-direction:column;overflow:hidden;font-size:13px;line-height:1.45;outline:none;}
.xy-panel *{box-sizing:border-box;}
.xy-header{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.xy-title{margin:0;font-size:16px;font-weight:600;}
.xy-status{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);}
.xy-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex-shrink:0;}
.xy-pill{display:inline-block;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;}
.xy-header-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.xy-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 11px;font-size:12px;cursor:pointer;white-space:nowrap;line-height:1.4;}
.xy-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.xy-btn:disabled{opacity:.45;cursor:default;}
.xy-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);}
.xy-btn.small{padding:4px 8px;font-size:12px;}
.xy-btn.danger{color:var(--dsw-alias-state-error-primary);}
.xy-tabs{display:flex;gap:4px;padding:0 14px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.xy-tab{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);padding:9px 10px;cursor:pointer;font-size:13px;border-bottom:2px solid transparent;}
.xy-tab.active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600;}
.xy-body{flex:1;display:flex;min-height:0;min-width:0;}
.xy-chats{width:300px;flex-shrink:0;border-right:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;min-height:0;}
.xy-chat-list{flex:1;overflow:auto;}
.xy-chat-item{display:block;width:100%;text-align:left;background:transparent;border:none;border-bottom:1px solid var(--dsw-alias-border-l1);color:inherit;padding:10px 12px;cursor:pointer;font:inherit;}
.xy-chat-item:hover{background:var(--dsw-alias-bg-layer-1);}
.xy-chat-item.selected{background:var(--dsw-alias-bg-layer-2);}
.xy-chat-name-row{display:flex;justify-content:space-between;align-items:center;gap:8px;}
.xy-chat-name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.xy-chat-time{font-size:11px;color:var(--dsw-alias-label-secondary);flex-shrink:0;}
.xy-chat-preview{color:var(--dsw-alias-label-secondary);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.xy-chat-chips{display:flex;gap:5px;flex-wrap:wrap;margin-top:5px;}
.xy-chip{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}
.xy-chip.warn{color:var(--dsw-alias-state-warn-primary);}
.xy-chip.ok{color:var(--dsw-alias-state-success-primary);}
.xy-chip.error{color:var(--dsw-alias-state-error-primary);}
.xy-thread{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;}
.xy-thread-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.xy-thread-name{font-weight:600;font-size:14px;}
.xy-thread-head .xy-spacer{flex:1;}
.xy-messages{flex:1;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:10px;min-height:0;}
.xy-msg{max-width:80%;padding:7px 10px;border-radius:10px;white-space:pre-wrap;word-break:break-word;line-height:1.5;}
.xy-msg.mine{align-self:flex-end;background:var(--dsw-alias-bg-layer-2);}
.xy-msg.theirs{align-self:flex-start;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);}
.xy-msg-role{font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:3px;}
.xy-draft{border-top:1px solid var(--dsw-alias-border-l1);padding:12px 14px;background:var(--dsw-alias-bg-base);}
.xy-draft-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;}
.xy-draft-title{font-weight:600;}
.xy-draft textarea{width:100%;min-height:78px;resize:vertical;}
.xy-draft-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;}
.xy-input{width:100%;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 9px;font:inherit;outline:none;}
.xy-input:focus{border-color:var(--dsw-alias-brand-primary);}
.xy-input:disabled{opacity:.55;}
.xy-callout{border-radius:8px;padding:8px 11px;font-size:12px;margin:8px 14px 0;white-space:pre-wrap;}
.xy-callout.warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary);}
.xy-callout.error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);}
.xy-callout.info{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}
.xy-page{flex:1;overflow:auto;padding:16px 18px;min-width:0;}
.xy-section{margin-bottom:18px;}
.xy-section-title{font-size:14px;font-weight:600;margin:0 0 8px;}
.xy-note{color:var(--dsw-alias-label-secondary);font-size:12px;margin:6px 0;}
.xy-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px;}
.xy-field{display:flex;flex-direction:column;gap:4px;min-width:0;}
.xy-field>label{font-size:12px;color:var(--dsw-alias-label-secondary);}
.xy-empty{padding:26px 18px;color:var(--dsw-alias-label-secondary);text-align:center;}
.xy-item-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;display:flex;justify-content:space-between;gap:12px;align-items:center;margin-bottom:8px;}
.xy-item-main{min-width:0;}
.xy-item-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.xy-item-actions{display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end;}
.xy-list-head{padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);}
.xy-footer{padding:7px 14px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary);}
.xy-icon-btn{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;padding:4px 6px;border-radius:6px;}
.xy-icon-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.xy-check{display:flex;align-items:center;gap:6px;font-size:13px;}
.xy-kv{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
@media (max-width:820px){
  .xy-backdrop{padding:8px;}
  .xy-chats{width:230px;}
  .xy-grid2{grid-template-columns:1fr;}
}
`;

    const UI_CSS = `
.xy-backdrop{position:fixed;inset:0;z-index:2500;background:rgba(15,23,42,.32);display:flex;align-items:center;justify-content:center;padding:20px;pointer-events:auto;}
.xy-panel{position:relative;width:min(1240px,100%);height:min(880px,100%);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:18px;box-shadow:0 24px 80px rgba(15,23,42,.28);display:flex;flex-direction:column;overflow:hidden;font-size:14px;line-height:1.55;outline:none;}
.xy-header{display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:18px 24px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);}
.xy-brand{display:flex;align-items:center;gap:10px;min-width:0;}
.xy-logo{width:38px;height:38px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary);flex-shrink:0;}
.xy-logo svg{width:22px;height:22px;display:block;}
.xy-title-block{min-width:0;display:flex;flex-direction:column;gap:1px;}
.xy-title{margin:0;font-size:17px;font-weight:650;letter-spacing:-.01em;}
.xy-subtitle{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.xy-status{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:5px 11px;white-space:nowrap;}
.xy-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex-shrink:0;}
.xy-pill{display:inline-block;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;}
.xy-header-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.xy-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:10px;padding:8px 14px;font-size:13px;cursor:pointer;white-space:nowrap;line-height:1.4;transition:background .15s ease,border-color .15s ease,opacity .15s ease;font-weight:500;font-family:inherit;}
.xy-btn:hover{background:var(--dsw-alias-bg-layer-2);}
.xy-btn:disabled{opacity:.45;cursor:default;}
.xy-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-weight:600;}
.xy-btn.primary:hover{filter:brightness(.96);}
.xy-btn.small{padding:5px 10px;font-size:12px;border-radius:8px;}
.xy-btn.danger{color:var(--dsw-alias-state-error-primary);}
.xy-icon-btn{appearance:none;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;padding:6px 9px;border-radius:9px;line-height:1;}
.xy-icon-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
.xy-close{font-size:22px;width:36px;height:36px;padding:0;display:inline-flex;align-items:center;justify-content:center;}
.xy-tabs{display:flex;gap:22px;padding:0 24px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.xy-tab{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);padding:13px 0 12px;cursor:pointer;font-size:13px;border-bottom:2px solid transparent;font-weight:500;margin-bottom:-1px;font-family:inherit;}
.xy-tab:hover{color:var(--dsw-alias-label-primary);}
.xy-tab.active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:650;}
.xy-chats{width:320px;flex-shrink:0;border-right:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-layer-1);}
.xy-list-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px;color:var(--dsw-alias-label-secondary);}
.xy-list-title{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);}
.xy-count{font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:999px;padding:2px 7px;font-weight:400;}
.xy-switch{display:inline-flex;align-items:center;gap:7px;appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;padding:2px;font-family:inherit;}
.xy-switch:disabled{opacity:.45;cursor:default;}
.xy-switch-track{position:relative;width:28px;height:16px;border-radius:999px;background:var(--dsw-alias-border-l2);display:inline-block;transition:background .15s ease;flex-shrink:0;}
.xy-switch-knob{position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-bg-base);box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .15s ease;}
.xy-switch.on .xy-switch-track{background:var(--dsw-alias-brand-primary);}
.xy-switch.on .xy-switch-knob{transform:translateX(12px);}
.xy-switch-label{white-space:nowrap;}
.xy-chat-list{flex:1;overflow:auto;padding:6px 8px;}
.xy-chat-item{display:flex;align-items:flex-start;gap:10px;width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:12px;color:inherit;padding:10px;cursor:pointer;font:inherit;margin-bottom:2px;font-family:inherit;}
.xy-chat-item:hover{background:var(--dsw-alias-bg-layer-2);}
.xy-chat-item.selected{background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-border-l2);box-shadow:0 1px 3px rgba(15,23,42,.08);}
.xy-avatar{width:34px;height:34px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:650;}
.xy-chat-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
.xy-chat-name-row{display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;}
.xy-chat-name{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.xy-chat-time{font-size:11px;color:var(--dsw-alias-label-secondary);flex-shrink:0;}
.xy-chat-preview{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.xy-chat-chips{display:flex;gap:5px;flex-wrap:wrap;margin-top:3px;min-height:16px;}
.xy-chip{display:inline-flex;align-items:center;font-size:10.5px;line-height:1.6;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.xy-chip.warn{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);}
.xy-chip.ok{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);}
.xy-chip.error{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);}
.xy-chip.muted{color:var(--dsw-alias-label-secondary);}
.xy-thread{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--dsw-alias-bg-base);}
.xy-thread-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:14px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.xy-thread-name{font-size:15px;font-weight:650;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.xy-thread-head .xy-spacer{flex:1;}
.xy-thread-head .xy-kv{gap:8px;}
.xy-thread-head .xy-note{font-size:11px;white-space:nowrap;}
.xy-thread-head .xy-input{height:34px;font-size:12px;padding:6px 9px;}
.xy-messages{flex:1;overflow:auto;padding:20px 20px 12px;display:flex;flex-direction:column;gap:12px;min-height:0;background:var(--dsw-alias-bg-base);}
.xy-msg{max-width:74%;padding:9px 12px;border-radius:12px;white-space:pre-wrap;word-break:break-word;line-height:1.55;font-size:13.5px;}
.xy-msg.mine{align-self:flex-end;background:var(--dsw-alias-bg-layer-2);border-bottom-right-radius:4px;}
.xy-msg.theirs{align-self:flex-start;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-bottom-left-radius:4px;}
.xy-msg-role{font-size:10.5px;color:var(--dsw-alias-label-secondary);margin-bottom:3px;letter-spacing:.01em;}
.xy-draft{margin:0 16px 16px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);flex-shrink:0;}
.xy-draft-resolved{display:flex;align-items:center;gap:8px;margin:0 16px 12px;padding:8px 12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:12px;flex-shrink:0;}
.xy-draft-resolved .xy-note{margin:0;flex:1;}
.xy-draft-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;}
.xy-draft-title{font-size:13px;font-weight:650;}
.xy-draft textarea{width:100%;min-height:88px;resize:vertical;}
.xy-draft .xy-note{font-size:12px;line-height:1.6;}
.xy-draft-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center;}
.xy-input{width:100%;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:9px;padding:8px 10px;font:inherit;font-size:13px;outline:none;min-height:36px;transition:border-color .15s ease, box-shadow .15s ease;font-family:inherit;}
.xy-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.65;}
.xy-input:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);}
.xy-input:disabled{opacity:.55;}
textarea.xy-input{line-height:1.6;resize:vertical;}
.xy-callout{border-radius:10px;padding:9px 12px;font-size:12px;margin:10px 24px 0;white-space:pre-wrap;line-height:1.55;border:1px solid transparent;}
.xy-callout.warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 22%,transparent);}
.xy-callout.error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 20%,transparent);}
.xy-callout.info{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l1);}
.xy-page{flex:1;overflow:auto;padding:22px 28px 34px;min-width:0;width:100%;max-width:1080px;margin:0 auto;}
.xy-section{margin-bottom:16px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);}
.xy-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;}
.xy-section-title{font-size:14px;font-weight:650;margin:0 0 12px;}
.xy-note{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;margin:6px 0;}
.xy-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px;}
.xy-field{display:flex;flex-direction:column;gap:5px;min-width:0;}
.xy-field>label{font-size:12px;color:var(--dsw-alias-label-secondary);}
.xy-empty{padding:34px 18px;color:var(--dsw-alias-label-secondary);text-align:center;font-size:13px;line-height:1.7;}
.xy-banner{display:flex;gap:8px;align-items:flex-start;margin:0 0 14px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.65;}
.xy-item-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px;margin-bottom:10px;}
.xy-item-card{margin-bottom:0;display:flex;flex-direction:column;align-items:stretch;gap:12px;padding:14px 15px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base);}
.xy-item-main{min-width:0;display:flex;flex-direction:column;gap:4px;}
.xy-item-title{font-size:13px;font-weight:600;line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
.xy-item-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-start;align-items:center;}
.xy-check{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);}
.xy-kv{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.xy-footer{padding:9px 24px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);}
.xy-toast{position:absolute;right:24px;bottom:54px;z-index:5;max-width:min(460px,70%);padding:10px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);box-shadow:0 8px 24px rgba(15,23,42,.18);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.55;white-space:pre-wrap;pointer-events:none;}
.xy-toast.ok{color:var(--dsw-alias-state-success-primary);}
.xy-toast.warn{color:var(--dsw-alias-state-warn-primary);}
.xy-toast.error{color:var(--dsw-alias-state-error-primary);}
@media (max-width:920px){
  .xy-backdrop{padding:10px;}
  .xy-panel{height:100%;border-radius:14px;}
  .xy-header{padding:14px 16px;gap:10px;}
  .xy-subtitle{display:none;}
  .xy-status{order:3;}
  .xy-header-actions{order:2;margin-left:auto;}
  .xy-chats{width:250px;}
  .xy-grid2{grid-template-columns:1fr;}
  .xy-page{padding:16px 16px 26px;}
  .xy-tabs{padding:0 16px;gap:18px;}
  .xy-callout{margin:10px 16px 0;}
  .xy-draft{margin:0 10px 10px;}
}
`;

    function SidebarButton({ ctx, ...props }) {
      const locale = React.useSyncExternalStore(
        callback => ctx.locale.subscribe(callback),
        () => ctx.locale.getLocale().active,
        () => ctx.locale.getLocale().active,
      );
      const zh = String(locale).toLowerCase().startsWith('zh');
      const wide = props.wide !== false;
      return h('button', {
        type: 'button',
        onClick: () => setPanelOpen(true),
        title: zh ? '闲鱼私信助手' : 'Xianyu DM assistant',
        'aria-label': zh ? '打开闲鱼私信助手' : 'Open Xianyu DM assistant',
        style: {
          appearance: 'none', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
          display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 8px', borderRadius: '8px',
          cursor: 'pointer', font: 'inherit', fontSize: '13px', lineHeight: 1.4, whiteSpace: 'nowrap',
        },
      },
      h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('path', {
          d: 'M4 12c0-4 3.6-7 8.2-7 4.4 0 7.8 2.7 7.8 6.3 0 4.1-3.7 7.2-8.6 7.2-1.3 0-2.6-.2-3.7-.6L4 20l.9-3.6C4.3 15.1 4 13.6 4 12Z',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round',
        }),
        h('circle', { cx: 9.5, cy: 11.5, r: 1.1, fill: 'currentColor' }),
      ),
      wide ? h('span', null, zh ? '闲鱼私信' : 'Xianyu DMs') : null);
    }

    function Overlay({ ctx }) {
      const open = usePanelOpen();
      if (!open) return null;
      return h(Panel, { ctx });
    }

    function Panel({ ctx }) {
      const locale = React.useSyncExternalStore(
        callback => ctx.locale.subscribe(callback),
        () => ctx.locale.getLocale().active,
        () => ctx.locale.getLocale().active,
      );
      const zh = String(locale).toLowerCase().startsWith('zh');
      const t = (zhText, enText) => (zh ? zhText : enText);

      const [data, setData] = useState(null);
      const [loadError, setLoadError] = useState('');
      const [tab, setTab] = useState('chats');
      const [selectedId, setSelectedId] = useState(null);
      const [messages, setMessages] = useState([]);
      const [messagesFor, setMessagesFor] = useState(null);
      const [messagesError, setMessagesError] = useState('');
      const [draftText, setDraftText] = useState('');
      const [busy, setBusy] = useState('');
      const [notice, setNotice] = useState('');
      const [noticeTone, setNoticeTone] = useState('info');
      const [editingItem, setEditingItem] = useState(null);
      const [itemError, setItemError] = useState('');
      const [settingsDraft, setSettingsDraft] = useState(null);
      const [settingsError, setSettingsError] = useState('');
      const [models, setModels] = useState(null);
      const [modelsError, setModelsError] = useState('');

      const selected = data && selectedId ? (data.chats || []).find(chat => chat.sessionId === selectedId) || null : null;
      const selectedLastId = selected?.lastMessageId || '';
      const selectedDraftId = selected?.draft?.id || '';
      const selectedGenerating = !!selected?.generating || !!(data?.generating || []).includes(selectedId);

      const selectedIdRef = useRef(null);
      const lastStateSignatureRef = useRef('');
      const requestedKeyRef = useRef('');
      const draftKeyRef = useRef('');
      const messagesRef = useRef(null);
      const panelRef = useRef(null);
      const closeRef = useRef(null);
      const prevTabRef = useRef('');
      const settingsLoadedRef = useRef(false);

      const flash = (message, tone = 'info') => {
        setNotice(message || '');
        setNoticeTone(tone);
      };

      const applyState = useCallback(next => {
        const signature = stateSignature(next);
        if (signature === lastStateSignatureRef.current) return;
        lastStateSignatureRef.current = signature;
        setData(next);
      }, []);

      const refreshState = useCallback(async () => {
        try {
          const next = await api('/state');
          applyState(next);
          setLoadError('');
        } catch (err) {
          setLoadError(err.message);
        }
      }, [applyState]);

      const loadMessages = useCallback(async (sid, cacheFirst = false) => {
        if (!sid) return;
        // 先显示本地缓存，再由实时读取替换；缓存读取失败不阻塞实时读取。
        if (cacheFirst) {
          try {
            const cached = await api(`/chats/${encodeURIComponent(sid)}/messages?cache=1`);
            if (selectedIdRef.current === sid && Array.isArray(cached.messages) && cached.messages.length) {
              setMessages(cached.messages);
              setMessagesFor(sid);
            }
          } catch {
            // 继续走实时读取，由实时读取给出最终错误
          }
        }
        if (selectedIdRef.current !== sid) return;
        setMessagesError('');
        try {
          const response = await api(`/chats/${encodeURIComponent(sid)}/messages`);
          if (selectedIdRef.current === sid) {
            setMessages(Array.isArray(response.messages) ? response.messages : []);
            setMessagesFor(sid);
            setMessagesError('');
          }
        } catch (err) {
          if (selectedIdRef.current === sid) setMessagesError(err.message);
        }
      }, []);

      const loadModels = useCallback(async () => {
        setModelsError('');
        try {
          const response = await api('/models');
          setModels(response);
        } catch (err) {
          setModelsError(err.message);
        }
      }, []);

      // 3 秒轮询状态
      useEffect(() => {
        let alive = true;
        const tick = async () => {
          if (document.hidden) return;
          try {
            const next = await api('/state');
            if (!alive) return;
            applyState(next);
            setLoadError('');
          } catch (err) {
            if (alive) setLoadError(err.message);
          }
        };
        tick();
        const timer = setInterval(tick, 3000);
        return () => { alive = false; clearInterval(timer); };
      }, [applyState]);

      // 打开时自动选一个有动作的会话
      useEffect(() => {
        if (!data || selectedId) return;
        const list = data.chats || [];
        if (!list.length) return;
        const pick = list.find(chat => chat.draft && chat.draft.status === 'pending_review')
          || list.find(chat => chat.attention)
          || list.find(chat => chat.draft)
          || list[0];
        setSelectedId(pick.sessionId);
      }, [data, selectedId]);

      // 选择会话或收到新消息时刷新消息
      useEffect(() => {
        selectedIdRef.current = selectedId;
        if (!selectedId) return;
        const key = `${selectedId}::${selectedLastId}`;
        if (requestedKeyRef.current === key) return;
        requestedKeyRef.current = key;
        loadMessages(selectedId, true);
      }, [selectedId, selectedLastId, loadMessages]);

      // 会话切换时清掉上一个会话的消息显示
      useEffect(() => {
        setMessagesError('');
        if (selectedId && messagesFor && messagesFor !== selectedId) {
          setMessages([]);
          setMessagesFor(null);
        }
      }, [selectedId, messagesFor]);

      // 操作反馈用浮层提示，不挤占对话区布局
      useEffect(() => {
        if (!notice) return;
        const timer = setTimeout(() => setNotice(''), 3500);
        return () => clearTimeout(timer);
      }, [notice]);

      // 草稿文本跟随草稿 ID 更新，不覆盖用户正在编辑的文本
      useEffect(() => {
        const key = `${selectedId || ''}::${selectedDraftId}`;
        if (draftKeyRef.current === key) return;
        draftKeyRef.current = key;
        setDraftText(selected?.draft?.text || '');
      }, [selectedId, selectedDraftId, selected?.draft?.text]);

      // 新消息滚动到底部
      useEffect(() => {
        const el = messagesRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [messages, selectedId]);

      // 进入设置页时取一次设置和模型列表
      useEffect(() => {
        if (tab === 'settings' && prevTabRef.current !== 'settings') {
          if (data) {
            setSettingsDraft(data.settings);
            setSettingsError('');
            loadModels();
            prevTabRef.current = tab;
          }
          return;
        }
        prevTabRef.current = tab;
      }, [tab, data, loadModels]);

      // ESC 关闭（输入框内不关闭）
      useEffect(() => {
        const onKey = event => {
          if (event.key !== 'Escape') return;
          const tag = event.target && event.target.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
          setPanelOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, []);

      useEffect(() => {
        if (panelRef.current) panelRef.current.focus();
      }, []);

      const worker = data?.worker || { state: 'stopped' };
      const status = STATUS[worker.state] || STATUS.stopped;
      const statusLabel = zh ? status.zh : status.en;

      async function runWorkerAction(action, label) {
        setBusy('worker');
        setNotice('');
        try {
          await api(`/worker/${action}`, { method: 'POST', body: {} });
          await refreshState();
          flash(label, 'info');
        } catch (err) {
          flash(err.message, 'error');
        } finally {
          setBusy('');
        }
      }

      async function togglePause() {
        if (!data) return;
        setBusy('worker');
        try {
          await api('/pause', { method: 'POST', body: { paused: !data.paused } });
          await refreshState();
        } catch (err) {
          flash(err.message, 'error');
        } finally {
          setBusy('');
        }
      }

      async function refreshMessages() {
        if (!selectedId) return;
        try {
          await loadMessages(selectedId);
          await refreshState();
        } catch (err) {
          flash(err.message, 'error');
        }
      }

      async function generate() {
        if (!selectedId) return;
        setBusy('generate');
        setNotice('');
        try {
          const response = await api(`/chats/${encodeURIComponent(selectedId)}/generate`, { method: 'POST', body: {} });
          const action = response.result?.action;
          if (action === 'my_last') flash(t('最后一条是你已发出的消息，无需回复。', 'The last message is yours; no reply needed.'), 'info');
          else if (action === 'attention') flash(response.result?.attention?.reason || t('已转人工处理。', 'Marked for manual handling.'), 'warn');
          else if (action === 'failed') flash(response.result?.error || t('生成失败。', 'Generation failed.'), 'error');
          else if (action === 'already') flash(t('已有待确认草稿。', 'A draft is already pending.'), 'info');
          else flash(t('草稿已生成，请确认后发送。', 'Draft generated. Review before sending.'), 'info');
          await refreshState();
          await loadMessages(selectedId);
        } catch (err) {
          flash(err.message, 'error');
          await refreshState();
        } finally {
          setBusy('');
        }
      }

      async function sendDraft() {
        if (!selectedId || !draftText.trim()) return;
        setBusy('send');
        setNotice('');
        try {
          await api(`/chats/${encodeURIComponent(selectedId)}/send`, { method: 'POST', body: { text: draftText } });
          flash(t('已发送。', 'Sent.'), 'ok');
          await refreshState();
          await loadMessages(selectedId);
        } catch (err) {
          flash(err.message, 'error');
          await refreshState();
        } finally {
          setBusy('');
        }
      }

      async function ignoreDraft() {
        if (!selectedId) return;
        setBusy('ignore');
        try {
          await api(`/chats/${encodeURIComponent(selectedId)}/ignore`, { method: 'POST', body: {} });
          flash(t('已忽略该草稿。', 'Draft ignored.'), 'info');
          await refreshState();
        } catch (err) {
          flash(err.message, 'error');
        } finally {
          setBusy('');
        }
      }

      async function bindItem(itemId) {
        if (!selectedId) return;
        setBusy('item');
        try {
          await api(`/chats/${encodeURIComponent(selectedId)}/item`, { method: 'POST', body: { itemId } });
          await refreshState();
        } catch (err) {
          flash(err.message, 'error');
        } finally {
          setBusy('');
        }
      }

      async function saveItem() {
        if (!editingItem) return;
        setItemError('');
        setBusy('item-save');
        try {
          await api('/items/save', { method: 'POST', body: { item: editingItem } });
          setEditingItem(null);
          flash(t('商品已保存。', 'Item saved.'), 'ok');
          await refreshState();
        } catch (err) {
          setItemError(err.message);
        } finally {
          setBusy('');
        }
      }

      async function deleteItem(item) {
        if (!window.confirm(t(`确定删除「${item.title}」？`, `Delete "${item.title}"?`))) return;
        setBusy('item-delete');
        try {
          await api('/items/delete', { method: 'POST', body: { id: item.id } });
          if (editingItem && editingItem.id === item.id) setEditingItem(null);
          flash(t('商品已删除。', 'Item deleted.'), 'info');
          await refreshState();
        } catch (err) {
          flash(err.message, 'error');
        } finally {
          setBusy('');
        }
      }

      async function setDefaultItem(itemId) {
        if (!data) return;
        setBusy('item');
        try {
          await api('/settings', { method: 'POST', body: { settings: { ...data.settings, defaultItemId: itemId } } });
          await refreshState();
          flash(t('默认商品资料已更新。', 'Default item info updated.'), 'info');
        } catch (err) {
          flash(err.message, 'error');
        } finally {
          setBusy('');
        }
      }

      async function saveSettings() {
        if (!settingsDraft) return;
        setSettingsError('');
        setBusy('settings');
        try {
          const response = await api('/settings', { method: 'POST', body: { settings: settingsDraft } });
          setSettingsDraft(response.settings);
          flash(t('设置已保存。修改 Python/Chrome 路径后请重启 Worker。', 'Settings saved. Restart the Worker after changing Python/Chrome paths.'), 'ok');
          await refreshState();
        } catch (err) {
          setSettingsError(err.message);
        } finally {
          setBusy('');
        }
      }

      function renderItemField(label, node) {
        return h('div', { className: 'xy-field' }, h('label', null, label), node);
      }

      function textInput(key, extra = {}) {
        return h('input', {
          className: 'xy-input',
          value: editingItem?.[key] ?? '',
          onChange: event => setEditingItem({ ...editingItem, [key]: event.target.value }),
          'aria-label': extra.label || key,
          ...extra,
        });
      }

      const cards = useMemo(() => {
        const list = data?.chats || [];
        const rank = chat => {
          if (chat.draft?.status === 'pending_review') return 0;
          if (chat.generating || chat.draft?.status === 'failed') return 1;
          if (chat.draft?.status === 'stale') return 2;
          if (chat.attention) return 3;
          if (chat.draft?.status === 'sent' || chat.draft?.status === 'ignored') return 5;
          return 4;
        };
        return [...list].sort((a, b) => {
          const ra = rank(a);
          const rb = rank(b);
          if (ra !== rb) return ra - rb;
          return (a.order ?? 9999) - (b.order ?? 9999);
        });
      }, [data]);

      const header = h('div', { className: 'xy-header' },
        h('div', { className: 'xy-brand' },
          h('span', { className: 'xy-logo', 'aria-hidden': true },
            h('svg', { viewBox: '0 0 24 24', fill: 'none' },
              h('path', {
                d: 'M4 12c0-4 3.6-7 8.2-7 4.4 0 7.8 2.7 7.8 6.3 0 4.1-3.7 7.2-8.6 7.2-1.3 0-2.6-.2-3.7-.6L4 20l.9-3.6C4.3 15.1 4 13.6 4 12Z',
                stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round',
              }),
              h('circle', { cx: 9.5, cy: 11.5, r: 1.1, fill: 'currentColor' }),
            ),
          ),
          h('div', { className: 'xy-title-block' },
            h('h2', { className: 'xy-title' }, t('闲鱼私信助手', 'Xianyu DM assistant')),
            h('div', { className: 'xy-subtitle' }, t('AI 草稿，由你确认后发送', 'AI drafts, sent only after you confirm')),
          ),
        ),
        h('div', { className: 'xy-status' },
          h('span', { className: 'xy-dot', style: { background: status.color } }),
          h('span', null, statusLabel),
          data?.paused ? h('span', { className: 'xy-pill' }, t('已暂停', 'Paused')) : null,
        ),
        h('div', { className: 'xy-header-actions' },
          worker.running
            ? h('button', { type: 'button', className: 'xy-btn', disabled: busy === 'worker', onClick: () => runWorkerAction('stop', t('Worker 已停止', 'Worker stopped')) }, t('停止 Worker', 'Stop Worker'))
            : h('button', { type: 'button', className: 'xy-btn primary', disabled: busy === 'worker', onClick: () => runWorkerAction('start', t('Worker 已启动', 'Worker started')) }, t('启动 Worker', 'Start Worker')),
          worker.running
            ? h('button', { type: 'button', className: 'xy-btn', disabled: busy === 'worker', onClick: () => runWorkerAction('login', worker.browser && worker.loggedIn ? t('已显示闲鱼窗口', 'Xianyu window shown') : t('已打开闲鱼窗口', 'Xianyu window opened')) }, worker.browser && worker.loggedIn ? t('显示闲鱼窗口', 'Show Xianyu window') : t('打开闲鱼窗口', 'Open Xianyu window'))
            : null,
          h('button', { ref: closeRef, type: 'button', className: 'xy-icon-btn xy-close', onClick: () => setPanelOpen(false), 'aria-label': t('关闭', 'Close'), title: t('关闭', 'Close') }, '×'),
        ),
      );

      const tabs = h('div', { className: 'xy-tabs' },
        h('button', { type: 'button', className: `xy-tab${tab === 'chats' ? ' active' : ''}`, onClick: () => setTab('chats') }, t('对话', 'Chats')),
        h('button', { type: 'button', className: `xy-tab${tab === 'items' ? ' active' : ''}`, onClick: () => setTab('items') }, t('商品资料', 'Item info')),
        h('button', { type: 'button', className: `xy-tab${tab === 'settings' ? ' active' : ''}`, onClick: () => setTab('settings') }, t('设置', 'Settings')),
      );

      const callouts = [];
      if (loadError) callouts.push(h('div', { key: 'load', className: 'xy-callout error' }, loadError));
      if (worker.error) callouts.push(h('div', { key: 'werr', className: 'xy-callout error' }, worker.error));
      if (worker.loginHint) callouts.push(h('div', { key: 'login', className: 'xy-callout warn' }, worker.loginHint));
      if (data?.paused) callouts.push(h('div', { key: 'paused', className: 'xy-callout warn' }, t('自动检查已暂停。恢复后才会处理新消息。', 'Automatic checks are paused. Resume to handle new messages.')));
      if (data?.lastError) callouts.push(h('div', { key: 'poll', className: 'xy-callout warn' }, data.lastError));

      let body;
      if (!data) {
        body = h('div', { className: 'xy-page' }, h('div', { className: 'xy-empty' }, t('正在读取状态…', 'Loading…')));
      } else if (tab === 'chats') {
        const chatList = cards.length
          ? cards.map(chat => {
              const chip = draftStatus(zh, chat.draft);
              const initial = Array.from((chat.name || '?').trim())[0] || '?';
              return h('button', {
                key: chat.sessionId,
                type: 'button',
                className: `xy-chat-item${chat.sessionId === selectedId ? ' selected' : ''}`,
                onClick: () => setSelectedId(chat.sessionId),
              },
                h('span', { className: 'xy-avatar', 'aria-hidden': true }, initial),
                h('span', { className: 'xy-chat-main' },
                  h('div', { className: 'xy-chat-name-row' },
                    h('span', { className: 'xy-chat-name' }, chat.name || chat.sessionId),
                    h('span', { className: 'xy-chat-time' }, chat.timeText || ''),
                  ),
                  h('div', { className: 'xy-chat-preview' }, chat.preview || t('（暂无预览）', '(no preview)')),
                  h('div', { className: 'xy-chat-chips' },
                    chip ? h('span', { className: `xy-chip ${chip.cls}` }, chip.label) : null,
                    chat.attention ? h('span', { className: 'xy-chip warn' }, t('需人工', 'Needs human')) : null,
                    chat.generating ? h('span', { className: 'xy-chip muted' }, t('生成中', 'Generating')) : null,
                    chat.unread > 0 ? h('span', { className: 'xy-chip' }, t(`${chat.unread} 条未读`, `${chat.unread} unread`)) : null,
                  ),
                ),
              );
            })
          : h('div', { className: 'xy-empty' },
              data.worker.state === 'stopped'
                ? t('先启动 Worker，再等待买家发来新私信。', 'Start the Worker, then wait for new buyer messages.')
                : !data.baselineDone
                  ? t('正在读取会话列表…', 'Reading conversation list…')
                  : t('还没有单聊会话。历史未读不会自动处理，只处理启动之后的新消息。', 'No direct chats yet. Old unread chats are not processed automatically; only new messages after start are handled.'));

        const draftBusy = busy === 'send' || busy === 'generate' || busy === 'ignore';
        const thread = selected
          ? h('div', { className: 'xy-thread' },
              h('div', { className: 'xy-thread-head' },
                h('span', { className: 'xy-thread-name' }, selected.name || selected.sessionId),
                selected.unread > 0 ? h('span', { className: 'xy-pill' }, t(`${selected.unread} 条未读`, `${selected.unread} unread`)) : null,
                h('span', { className: 'xy-spacer' }),
                h('div', { className: 'xy-kv' },
                  h('span', { className: 'xy-note' }, t('引用资料', 'Item info')),
                  h('select', {
                    className: 'xy-input',
                    style: { width: '190px' },
                    value: selected.itemId || '',
                    disabled: busy === 'item',
                    onChange: event => bindItem(event.target.value),
                    'aria-label': t('引用资料', 'Bound item info'),
                  },
                  h('option', { value: '' }, t('未绑定（用默认资料）', 'Unbound (default item info)')),
                  (data.items || []).map(item => h('option', { key: item.id, value: item.id }, item.title || item.id)),
                  ),
                ),
                h('button', { type: 'button', className: 'xy-btn small', onClick: refreshMessages }, t('刷新消息', 'Refresh')),
              ),
              h('div', { className: 'xy-messages', ref: messagesRef },
                messagesFor === selected.sessionId
                  ? (messages.length
                    ? messages.map(message => h('div', { key: message.id, className: `xy-msg ${message.isMyMsg ? 'mine' : 'theirs'}` },
                        h('div', { className: 'xy-msg-role' }, `${message.isMyMsg ? t('我', 'Me') : t('买家', 'Buyer')} · ${formatTime(message.time, zh)}`),
                        h('div', null, message.kind === 'text' ? message.text : t('[非文本消息]', '[non-text message]')),
                      ))
                    : h('div', { className: 'xy-empty' }, messagesError
                        ? t('消息加载失败：', 'Failed to load messages: ') + messagesError
                        : t('这个会话还没有加载到消息。', 'No messages loaded for this chat.')))
                  : (messagesError
                    ? h('div', { className: 'xy-empty' },
                        h('div', null, t('消息加载失败：', 'Failed to load messages: ') + messagesError),
                        h('button', { type: 'button', className: 'xy-btn small', style: { marginTop: '8px' }, onClick: refreshMessages }, t('重试', 'Retry')))
                    : h('div', { className: 'xy-empty' }, t('正在加载消息…', 'Loading messages…')))),
              messagesError && messagesFor === selected.sessionId && messages.length
                ? h('div', { className: 'xy-callout warn', style: { margin: '0 16px 10px' } }, t('消息刷新失败：', 'Failed to refresh messages: ') + messagesError)
                : null,
              selectedGenerating
                ? h('div', { className: 'xy-callout info', style: { margin: '0 16px 10px' } }, t('正在生成草稿…', 'Generating draft…'))
                : null,
              selected.attention
                ? h('div', { className: `xy-callout ${selected.attention.type === 'keyword' || selected.attention.type === 'non_text' ? 'warn' : 'error'}`, style: { margin: '0 16px 10px' } },
                    selected.attention.reason || t('需要人工处理', 'Needs manual handling'))
                : null,
              h('div', { className: 'xy-draft', style: selected.draft && ['sent', 'ignored'].includes(selected.draft.status) ? { display: 'none' } : undefined },
                h('div', { className: 'xy-draft-head' },
                  h('span', { className: 'xy-draft-title' }, t('回复草稿', 'Reply draft')),
                  chipOfDraft(zh, selected.draft),
                  selected.draft?.model ? h('span', { className: 'xy-note' }, selected.draft.model) : null,
                  selected.draft?.generatedAt ? h('span', { className: 'xy-note' }, formatTime(selected.draft.generatedAt, zh)) : null,
                ),
                selected.draft?.error ? h('div', { className: `xy-callout ${selected.draft.status === 'failed' || selected.draft.status === 'stale' ? 'error' : 'warn'}`, style: { margin: '0 0 8px' } }, selected.draft.error) : null,
                selected.draft
                  ? h('textarea', {
                      className: 'xy-input',
                      value: draftText,
                      onChange: event => setDraftText(event.target.value),
                      placeholder: t('在这里修改后确认发送…', 'Edit, then confirm to send…'),
                      'aria-label': t('回复草稿', 'Reply draft'),
                      readOnly: selected.draft.status !== 'pending_review' || busy === 'send',
                    })
                  : h('div', { className: 'xy-note' },
                      selected.lastMessageRole === 'me'
                        ? t('最后一条是你已发出的消息，不需要生成回复。', 'The last message is yours; no reply needed.')
                        : selected.lastMessageRole === ''
                          ? t('还没有加载该会话的最新消息。', 'Latest messages are not loaded yet.')
                          : t('这条消息还没有草稿。可以生成后人工确认。', 'No draft for this message yet. You can generate one and review it.')),
                h('div', { className: 'xy-draft-actions' },
                  selected.draft && selected.draft.status === 'pending_review'
                    ? h('button', { type: 'button', className: 'xy-btn', disabled: draftBusy, onClick: generate }, busy === 'generate' ? t('生成中…', 'Generating…') : t('重新生成', 'Regenerate'))
                    : null,
                  selected.draft && ['pending_review', 'failed', 'stale'].includes(selected.draft.status)
                    ? h('button', { type: 'button', className: 'xy-btn', disabled: draftBusy, onClick: ignoreDraft }, t('忽略', 'Ignore'))
                    : null,
                  (!selected.draft || ['failed', 'stale', 'ignored'].includes(selected.draft.status))
                    && !selectedGenerating && selected.attention?.type !== 'keyword' && selected.attention?.type !== 'non_text'
                    && selected.lastMessageRole !== 'me'
                    ? h('button', { type: 'button', className: 'xy-btn', disabled: draftBusy, onClick: generate }, busy === 'generate' ? t('生成中…', 'Generating…') : t('生成草稿', 'Generate draft'))
                    : null,
                  selected.attention && (selected.attention.type === 'keyword' || selected.attention.type === 'non_text')
                    ? h('span', { className: 'xy-note' }, t('请到闲鱼窗口人工回复。', 'Reply manually in the Xianyu window.'))
                    : null,
                  selected.draft && selected.draft.status === 'pending_review'
                    ? h('button', { type: 'button', className: 'xy-btn primary', style: { marginLeft: 'auto' }, disabled: draftBusy || !draftText.trim(), onClick: sendDraft }, busy === 'send' ? t('发送中…', 'Sending…') : t('确认并发送', 'Confirm and send'))
                    : null,
                ),
              ),
              selected?.draft?.status === 'ignored'
                ? h('div', { className: 'xy-draft-resolved' },
                    h('span', { className: 'xy-note' }, t('这条草稿已忽略。', 'This draft was ignored.')),
                    selected.lastMessageRole !== 'me'
                      ? h('button', { type: 'button', className: 'xy-btn small', disabled: draftBusy, onClick: generate }, busy === 'generate' ? t('生成中…', 'Generating…') : t('生成草稿', 'Generate draft'))
                      : null,
                  )
                : null,
              )
          : h('div', { className: 'xy-empty' }, t('从左侧选择会话。', 'Select a chat on the left.'));

        body = h('div', { className: 'xy-body' },
          h('div', { className: 'xy-chats' },
            h('div', { className: 'xy-list-head' },
              h('div', { className: 'xy-list-title' },
                h('span', null, t('会话', 'Chats')),
                h('span', { className: 'xy-count' }, cards.length),
              ),
              h('button', {
                type: 'button',
                className: `xy-switch${data?.paused ? '' : ' on'}`,
                role: 'switch',
                'aria-checked': !data?.paused,
                'aria-label': t('自动检查', 'Automatic checks'),
                title: t('自动检查新消息；暂停后不会自动生成草稿', 'Check for new messages automatically; when paused, no drafts are generated'),
                disabled: busy === 'worker' || !data,
                onClick: togglePause,
              },
                h('span', { className: 'xy-switch-track' }, h('span', { className: 'xy-switch-knob' })),
                h('span', { className: 'xy-switch-label' }, data?.paused ? t('已暂停', 'Paused') : t('自动检查', 'Auto checks')),
              ),
            ),
            h('div', { className: 'xy-chat-list' }, chatList),
          ),
          thread,
        );
      } else if (tab === 'items') {
        const itemsBanner = h('div', { className: 'xy-banner' },
          t('这里维护的是给 AI 生成回复用的商品资料，不会同步或上架到闲鱼。要上架商品，请到闲鱼 App 或网页版。', 'This page stores item facts used to draft replies. It does not sync to or publish on Xianyu. To list an item, use the Xianyu app or website.'),
        );
        if (editingItem) {
          const saveDisabled = busy === 'item-save';
          body = h('div', { className: 'xy-page' },
            itemsBanner,
            h('div', { className: 'xy-section' },
              h('h3', { className: 'xy-section-title' }, editingItem.id ? t('编辑商品资料', 'Edit item info') : t('新增商品资料', 'New item info')),
              itemError ? h('div', { className: 'xy-callout error', style: { margin: '0 0 10px' } }, itemError) : null,
              h('div', { className: 'xy-grid2' },
                renderItemField(t('标题', 'Title'), textInput('title', { label: t('标题', 'Title') })),
                renderItemField(t('闲鱼商品 ID（仅备注，不同步）', 'Xianyu item ID (note only, not synced)'), textInput('xianyuItemId', { label: t('闲鱼商品 ID（仅备注）', 'Xianyu item ID (note only)') })),
                renderItemField(t('售价（元）', 'Price (CNY)'), textInput('price', { label: t('售价', 'Price'), inputMode: 'decimal' })),
                renderItemField(t('最低可接受价（元）', 'Floor price (CNY)'), textInput('floorPrice', { label: t('最低可接受价', 'Floor price'), inputMode: 'decimal' })),
              ),
            ),
            h('div', { className: 'xy-section' },
              h('h3', { className: 'xy-section-title' }, t('交易与发货', 'Trade and shipping')),
              h('div', { className: 'xy-grid2' },
                renderItemField(t('运费方式', 'Shipping mode'),
                  h('select', {
                    className: 'xy-input',
                    value: editingItem.shippingMode,
                    onChange: event => setEditingItem({ ...editingItem, shippingMode: event.target.value }),
                    'aria-label': t('运费方式', 'Shipping mode'),
                  },
                  h('option', { value: 'unknown' }, t('未说明', 'Unknown')),
                  h('option', { value: 'free' }, t('包邮', 'Free shipping')),
                  h('option', { value: 'paid' }, t('买家承担运费', 'Buyer pays shipping')),
                  )),
                renderItemField(t('运费（元）', 'Shipping fee (CNY)'), textInput('shippingFee', { label: t('运费', 'Shipping fee'), inputMode: 'decimal' })),
                renderItemField(t('成色', 'Condition'), textInput('condition', { label: t('成色', 'Condition') })),
                renderItemField(t('瑕疵/使用痕迹', 'Defects'), textInput('defects', { label: t('瑕疵', 'Defects') })),
                renderItemField(t('发货地', 'Ships from'), textInput('shipFrom', { label: t('发货地', 'Ships from') })),
                renderItemField(t('发货时间', 'Shipping time'), textInput('shipTime', { label: t('发货时间', 'Shipping time') })),
                renderItemField(t('议价规则', 'Bargaining rule'), textInput('bargaining', { label: t('议价规则', 'Bargaining rule') })),
              ),
            ),
            h('div', { className: 'xy-section' },
              h('h3', { className: 'xy-section-title' }, t('补充说明', 'Extra context')),
              h('div', { className: 'xy-field', style: { marginTop: '10px' } },
                h('label', null, t('常见问答（每行一条，例如 Q: 能便宜吗？A: 最低 160）', 'FAQ (one per line, e.g. Q: Can it be cheaper? A: Floor is 160)')),
                h('textarea', {
                  className: 'xy-input',
                  style: { minHeight: '72px' },
                  value: editingItem.faq || '',
                  onChange: event => setEditingItem({ ...editingItem, faq: event.target.value }),
                  'aria-label': t('常见问答', 'FAQ'),
                }),
              ),
              h('div', { className: 'xy-field', style: { marginTop: '10px' } },
                h('label', null, t('其他备注', 'Notes')),
                h('textarea', {
                  className: 'xy-input',
                  style: { minHeight: '60px' },
                  value: editingItem.notes || '',
                  onChange: event => setEditingItem({ ...editingItem, notes: event.target.value }),
                  'aria-label': t('其他备注', 'Notes'),
                }),
              ),
            ),
            h('div', { className: 'xy-draft-actions' },
              h('button', { type: 'button', className: 'xy-btn', disabled: saveDisabled, onClick: () => { setEditingItem(null); setItemError(''); } }, t('取消', 'Cancel')),
              h('button', { type: 'button', className: 'xy-btn primary', style: { marginLeft: 'auto' }, disabled: saveDisabled, onClick: saveItem }, saveDisabled ? t('保存中…', 'Saving…') : t('保存商品资料', 'Save item info')),
            ),
            h('div', { className: 'xy-note' }, t('草稿只会使用这里写明的事实。没有填写的（比如包邮、能否便宜、发货时间）不会被承诺。这里维护的资料也不会自动同步到闲鱼商品。', 'Drafts can only state facts written here. Unspecified facts (shipping, discounts, timing) will not be promised. Item info here is not synced to Xianyu listings.')),
          );
        } else {
          body = h('div', { className: 'xy-page' },
            itemsBanner,
            h('div', { className: 'xy-section' },
              h('div', { className: 'xy-section-head' },
                h('h3', { className: 'xy-section-title', style: { margin: 0 } }, t('用于回复的商品资料', 'Item info for replies')),
                h('button', { type: 'button', className: 'xy-btn primary', onClick: () => { setEditingItem(emptyItem()); setItemError(''); } }, t('新增商品资料', 'Add item info')),
              ),
              (data.items || []).length
                ? h('div', { className: 'xy-item-grid' }, data.items.map(item => h('div', { key: item.id, className: 'xy-item-card' },
                    h('div', { className: 'xy-item-main' },
                      h('div', { className: 'xy-item-title' }, item.title || t('未命名', 'Untitled')),
                      h('div', { className: 'xy-note' }, t(`售价 ¥${item.price} · 最低价 ${item.floorPrice > 0 ? '¥' + item.floorPrice : '未填'}`, `Price ¥${item.price} · floor ${item.floorPrice > 0 ? '¥' + item.floorPrice : 'unset'}`)),
                    ),
                    h('div', { className: 'xy-item-actions' },
                      data.settings.defaultItemId === item.id ? h('span', { className: 'xy-chip ok' }, t('默认', 'Default')) : h('button', { type: 'button', className: 'xy-btn small', disabled: busy === 'item', onClick: () => setDefaultItem(item.id) }, t('设为默认', 'Set default')),
                      h('button', { type: 'button', className: 'xy-btn small', onClick: () => { setEditingItem(itemToForm(item)); setItemError(''); } }, t('编辑', 'Edit')),
                      h('button', { type: 'button', className: 'xy-btn small danger', disabled: busy === 'item-delete', onClick: () => deleteItem(item) }, t('删除', 'Delete')),
                    ),
                  )))
                : h('div', { className: 'xy-empty' }, t('还没有商品资料。先新增一条，否则不会生成草稿。', 'No item info yet. Add one first, otherwise no drafts will be generated.')),
              h('div', { className: 'xy-note' }, t('商品资料越完整，回复越准。每个会话可以选择引用哪一条资料；未选择时使用默认资料。这里维护的资料不会上架到闲鱼。', 'More complete item info gives better drafts. Each chat can choose which item info to use; unbound chats use the default. Item info here is not published to Xianyu.')),
            ),
          );
        }
      } else {
        if (!settingsDraft) {
          body = h('div', { className: 'xy-page' }, h('div', { className: 'xy-empty' }, t('正在加载设置…', 'Loading settings…')));
        } else {
          const modelValue = settingsDraft.model?.provider && settingsDraft.model?.model
            ? `${settingsDraft.model.provider}::${settingsDraft.model.model}` : '';
          const modelOptions = [];
          let found = !modelValue;
          for (const group of (models?.groups || [])) {
            const children = (group.models || []).map(model => {
              const value = `${group.id}::${model.id}`;
              if (value === modelValue) found = true;
              return h('option', { key: value, value }, `${model.name} (${group.name})`);
            });
            modelOptions.push(h('optgroup', { key: group.id, label: group.name }, children));
          }
          if (!found) modelOptions.push(h('option', { key: 'current', value: modelValue }, modelValue.replace('::', ' / ')));
          body = h('div', { className: 'xy-page' },
            settingsError ? h('div', { className: 'xy-callout error', style: { margin: '0 0 10px' } }, settingsError) : null,
            h('div', { className: 'xy-section' },
              h('h3', { className: 'xy-section-title' }, t('模型', 'Model')),
              h('div', { className: 'xy-grid2' },
                renderItemField(t('生成草稿使用的模型', 'Model for drafts'),
                  h('select', {
                    className: 'xy-input',
                    value: modelValue,
                    onChange: event => {
                      const value = event.target.value;
                      if (!value) {
                        setSettingsDraft({ ...settingsDraft, model: { provider: '', model: '' } });
                      } else {
                        const index = value.indexOf('::');
                        setSettingsDraft({ ...settingsDraft, model: { provider: value.slice(0, index), model: value.slice(index + 2) } });
                      }
                    },
                    'aria-label': t('生成草稿使用的模型', 'Draft model'),
                  },
                  h('option', { value: '' }, models?.default ? t(`跟随 DSH 默认（${models.default.provider}/${models.default.model}）`, `Follow DSH default (${models.default.provider}/${models.default.model})`) : t('跟随 DSH 默认模型', 'Follow DSH default')),
                  modelOptions,
                  )),
              ),
              modelsError ? h('div', { className: 'xy-note' }, t('读取模型列表失败：', 'Failed to load models: ') + modelsError) : null,
              h('div', { className: 'xy-note' }, t('使用 DSH 已配置的模型提供商。模型不可用时只会显示失败，不会发送消息。', 'Uses providers configured in DSH. If the model fails, nothing is sent.')),
            ),
            h('div', { className: 'xy-section' },
              h('h3', { className: 'xy-section-title' }, t('检查与发送', 'Checks and sending')),
              h('div', { className: 'xy-grid2' },
                renderItemField(t('检查间隔（秒）', 'Poll interval (seconds)'),
                  h('input', {
                    className: 'xy-input', type: 'number', min: 5, max: 300,
                    value: settingsDraft.pollIntervalSec,
                    onChange: event => setSettingsDraft({ ...settingsDraft, pollIntervalSec: event.target.value }),
                    'aria-label': t('检查间隔（秒）', 'Poll interval'),
                  })),
                renderItemField(t('每日发送上限（0 为不限）', 'Daily send limit (0 = unlimited)'),
                  h('input', {
                    className: 'xy-input', type: 'number', min: 0, max: 500,
                    value: settingsDraft.dailySendLimit,
                    onChange: event => setSettingsDraft({ ...settingsDraft, dailySendLimit: event.target.value }),
                    'aria-label': t('每日发送上限', 'Daily send limit'),
                  })),
                renderItemField(t('默认商品资料', 'Default item info'),
                  h('select', {
                    className: 'xy-input',
                    value: settingsDraft.defaultItemId || '',
                    onChange: event => setSettingsDraft({ ...settingsDraft, defaultItemId: event.target.value }),
                    'aria-label': t('默认商品资料', 'Default item info'),
                  },
                  h('option', { value: '' }, t('未设置', 'Not set')),
                  (data.items || []).map(item => h('option', { key: item.id, value: item.id }, item.title || item.id)),
                  )),
                renderItemField(t('DSH 启动时自动启动 Worker', 'Start Worker with DSH'),
                  h('label', { className: 'xy-check' },
                    h('input', {
                      type: 'checkbox',
                      checked: !!settingsDraft.autoStart,
                      onChange: event => setSettingsDraft({ ...settingsDraft, autoStart: event.target.checked }),
                    }),
                    h('span', null, t('下次 DSH 启动时生效（会打开本机 Chrome）', 'Applies on next DSH start (opens local Chrome)')),
                  )),
              ),
              h('div', { className: 'xy-grid2', style: { marginTop: '10px' } },
                renderItemField(t('Python 路径（留空用 python）', 'Python path (blank = python)'),
                  h('input', { className: 'xy-input', value: settingsDraft.pythonPath || '', onChange: event => setSettingsDraft({ ...settingsDraft, pythonPath: event.target.value }), 'aria-label': t('Python 路径', 'Python path') })),
                renderItemField(t('Chrome 路径（留空自动查找）', 'Chrome path (blank = auto)'),
                  h('input', { className: 'xy-input', value: settingsDraft.chromePath || '', onChange: event => setSettingsDraft({ ...settingsDraft, chromePath: event.target.value }), 'aria-label': t('Chrome 路径', 'Chrome path') })),
              ),
              h('div', { className: 'xy-note' }, t('修改 Python/Chrome 路径后需要重启 Worker。', 'Restart the Worker after changing Python/Chrome paths.')),
              h('div', { className: 'xy-note' }, t('Chrome 窗口：关闭窗口不会退出闲鱼登录，但 Worker 会停止读取和发送；面板提示后点「打开闲鱼窗口」即可恢复。最小化不影响运行。', 'Chrome window: closing it does not log you out, but the Worker stops reading and sending until you reopen it with "Open Xianyu window". Minimizing does not affect it.')),
            ),
            h('div', { className: 'xy-section' },
              h('h3', { className: 'xy-section-title' }, t('人工转接关键词', 'Manual-handoff keywords')),
              h('textarea', {
                className: 'xy-input', style: { minHeight: '80px' },
                value: (settingsDraft.manualKeywords || []).join('\n'),
                onChange: event => setSettingsDraft({ ...settingsDraft, manualKeywords: event.target.value.split(/\r?\n/) }),
                'aria-label': t('人工转接关键词', 'Manual-handoff keywords'),
              }),
              h('div', { className: 'xy-note' }, t('买家消息包含这些词时不生成草稿，转人工处理。每行一个。', 'Messages containing these words are not drafted; they go to manual handling. One per line.')),
            ),
            h('div', { className: 'xy-section' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' } },
                h('h3', { className: 'xy-section-title', style: { margin: 0 } }, t('回复口吻与规则', 'Tone and rules')),
                h('button', { type: 'button', className: 'xy-btn small', onClick: () => setSettingsDraft({ ...settingsDraft, systemPrompt: data.defaultSystemPrompt }) }, t('恢复默认', 'Reset to default')),
              ),
              h('textarea', {
                className: 'xy-input', style: { minHeight: '180px' },
                value: settingsDraft.systemPrompt || '',
                onChange: event => setSettingsDraft({ ...settingsDraft, systemPrompt: event.target.value }),
                'aria-label': t('回复口吻与规则', 'Tone and rules'),
              }),
              h('div', { className: 'xy-note' }, t('商品资料始终会追加在提示词后面；这里改的是账号主口吻和规则。', 'Item data is always appended to the prompt; this text sets the seller persona and rules.')),
            ),
            h('div', { className: 'xy-draft-actions' },
              h('button', { type: 'button', className: 'xy-btn primary', disabled: busy === 'settings', onClick: saveSettings }, busy === 'settings' ? t('保存中…', 'Saving…') : t('保存设置', 'Save settings')),
            ),
          );
        }
      }

      return h(React.Fragment, null,
        h('style', null, CSS + UI_CSS),
        h('div', {
          className: 'xy-backdrop',
          onMouseDown: event => { if (event.target === event.currentTarget) setPanelOpen(false); },
        },
          h('div', {
            className: 'xy-panel',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('闲鱼私信助手', 'Xianyu DM assistant'),
            tabIndex: -1,
            ref: panelRef,
          },
            header,
            tabs,
            callouts,
            body,
            notice ? h('div', { className: `xy-toast ${noticeTone === 'error' ? 'error' : noticeTone === 'warn' ? 'warn' : noticeTone === 'ok' ? 'ok' : 'info'}`, role: 'status', 'aria-live': 'polite' }, notice) : null,
            h('div', { className: 'xy-footer' },
              t('只托管本人账号。发送必须由你确认；请遵守平台规则。', 'Your own account only. Sending always requires your confirmation. Follow the platform rules.'),
            ),
          ),
        ),
      );
    }

    function chipOfDraft(zh, draft) {
      const info = draftStatus(zh, draft);
      if (!info) return null;
      return h('span', { className: `xy-chip ${info.cls}` }, info.label);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'xianyu-im-assistant',
          order: 60,
          label: () => (String(ctx.locale.getLocale().active).toLowerCase().startsWith('zh') ? '闲鱼私信助手' : 'Xianyu DM assistant'),
        }, props => h(SidebarButton, { ctx, ...props })));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'xianyu-im-assistant',
          order: 60,
          label: () => (String(ctx.locale.getLocale().active).toLowerCase().startsWith('zh') ? '闲鱼私信助手' : 'Xianyu DM assistant'),
        }, props => h(Overlay, { ctx, ...props })));
      },
    };
  },
});
