import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSystemPrompt,
  buildUserPrompt,
  cleanDraftText,
  createDefaultState,
  manualReasonForMessage,
  normalizeItem,
  normalizeState,
  resolveItem,
  summarizeChat,
} from '../plugin/lib/core.js';

test('normalizeState merges defaults', () => {
  const state = normalizeState({ chats: {}, items: [] });
  assert.equal(state.settings.pollIntervalSec, 20);
  assert.equal(state.baselineDone, false);
  assert.ok(Array.isArray(state.settings.manualKeywords));
  assert.deepEqual(state.settings.model, { provider: '', model: '' });
});

test('normalizeItem coerces numbers and faq lines', () => {
  const item = normalizeItem({ id: 'a', title: ' 台灯 ', price: '88', floorPrice: '70', faq: 'A\n\nB' });
  assert.equal(item.title, '台灯');
  assert.equal(item.price, 88);
  assert.equal(item.floorPrice, 70);
  assert.deepEqual(item.faq, ['A', 'B']);
});

test('manualReasonForMessage routes non-text and keywords', () => {
  assert.match(manualReasonForMessage({ kind: 'other', text: '' }, []), /非文本/);
  assert.match(manualReasonForMessage({ kind: 'text', text: '我要退款' }, ['退款']), /退款/);
  assert.equal(manualReasonForMessage({ kind: 'text', text: '还能便宜吗' }, ['退款', '微信']), null);
});

test('resolveItem priority: bound > default > single > none', () => {
  const state = createDefaultState();
  state.items = [
    normalizeItem({ id: 'a', title: 'A', price: 10 }),
    normalizeItem({ id: 'b', title: 'B', price: 20 }),
  ];
  state.settings.defaultItemId = 'a';
  assert.equal(resolveItem(state, { itemId: 'b' }).id, 'b');
  assert.equal(resolveItem(state, {}).id, 'a');
  state.settings.defaultItemId = '';
  assert.equal(resolveItem(state, {}), null);
  state.items = [state.items[0]];
  assert.equal(resolveItem(state, {}).id, 'a');
});

test('prompts include only item facts and recent dialogue', () => {
  const settings = { systemPrompt: '规则' };
  const item = normalizeItem({ id: 'a', title: '台灯', price: 88, floorPrice: 70, shippingMode: 'free' });
  const system = buildSystemPrompt(settings, item);
  assert.match(system, /台灯/);
  assert.match(system, /¥88/);
  assert.match(system, /包邮/);
  assert.match(system, /最低可接受价/);
  const user = buildUserPrompt([
    { isMyMsg: true, kind: 'text', text: '还在' },
    { isMyMsg: false, kind: 'text', text: '能便宜吗' },
  ]);
  assert.match(user, /我：还在/);
  assert.match(user, /最新买家消息/);
  assert.match(user, /能便宜吗/);
});

test('cleanDraftText strips prefixes and quotes', () => {
  assert.equal(cleanDraftText('“回复：可以，直接拍”'), '可以，直接拍');
  assert.equal(cleanDraftText('买家回复: 还在的'), '还在的');
});

test('summarizeChat keeps actionable fields', () => {
  const summary = summarizeChat({
    sessionId: '1', name: '买家', draft: { id: 'd', text: 'hi', status: 'pending_review' },
    attention: null, generating: false, processedIds: ['x'], messages: [{ id: 'x' }],
  });
  assert.equal(summary.draft.status, 'pending_review');
  assert.equal(summary.processedIds, undefined);
  assert.equal(summary.messages, undefined);
});
