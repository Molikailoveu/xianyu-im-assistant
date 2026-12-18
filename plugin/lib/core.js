/** 纯逻辑：默认状态、商品资料、提示词、人工转接规则。无 DSH 依赖。 */

export const MAX_MESSAGES = 20;
export const MAX_MESSAGE_CHARS = 1000;
export const MAX_DRAFT_CHARS = 1000;

export const DEFAULT_SYSTEM_PROMPT = [
  '你是账号主的闲鱼私信回复助手。你的任务：看懂买家的最新消息，结合下面的商品资料，写出自然、简短、能推动成交的回复草稿。草稿会先由账号主审核，不会直接发出。',
  '',
  '必须遵守：',
  '1. 只有商品资料里明确写出的事实才能说；没有写的（能否包邮、能否便宜、具体发货时间、赠品、库存、能否开票等）不要承诺或猜测，可以回复“我确认一下，稍等”。',
  '2. 不索要微信、手机号、QQ 等站外联系方式，不引导站外交易、私下转账、线下见面或提前付定金。',
  '3. 议价不得低于“最低可接受价”；买家出价低于底线时礼貌坚持，可按商品资料里的议价规则给出替代方案。',
  '4. 涉及退款、退货、投诉、差评、假货争议、账号安全时，不自行承诺处理，只表示会核实/稍后回复，并提醒需要账号主确认。',
  '5. 语气像个人卖家：口语、友好、不重复买家的话、不堆客服套话。通常回复 1-2 句，控制在 80 字以内，结尾给一个明确的下一步（例如“可以的话直接拍”“拍下后我这边尽快发”“稍等我确认下”）。',
  '6. 只输出要发给买家的回复内容，不要加“回复：”“买家：”等前缀，不要解释思路，不要用编号列表，也不要输出 Markdown。',
  '7. 资料不足以判断时，优先简短表示确认，不要编造；不要让买家觉得你在背书或套话。',
].join('\n');

export const DEFAULT_MANUAL_KEYWORDS = [
  '退款', '退货', '投诉', '举报', '差评', '质量问题', '假货', '鉴定', '报警',
  '见面', '面交', '自提', '微信', '手机号', '电话', 'QQ', '站外', '线下', '转账', '定金',
];

export const ITEM_DEFAULTS = {
  id: '',
  title: '',
  price: 0,
  floorPrice: 0,
  shippingMode: 'unknown',
  shippingFee: 0,
  condition: '',
  defects: '',
  shipFrom: '',
  shipTime: '',
  bargaining: '',
  faq: [],
  notes: '',
  xianyuItemId: '',
};

export function createDefaultSettings() {
  return {
    autoStart: false,
    pollIntervalSec: 20,
    model: { provider: '', model: '' },
    pythonPath: '',
    chromePath: '',
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    manualKeywords: [...DEFAULT_MANUAL_KEYWORDS],
    dailySendLimit: 50,
    defaultItemId: '',
  };
}

export function createDefaultState() {
  return {
    version: 1,
    settings: createDefaultSettings(),
    items: [],
    chats: {},
    paused: false,
    baselineDone: false,
    baselineAt: null,
    lastPollAt: null,
    sendCount: { date: '', count: 0 },
    createdAt: Date.now(),
  };
}

export function normalizeItem(input) {
  const item = { ...ITEM_DEFAULTS, ...(input && typeof input === 'object' ? input : {}) };
  item.id = String(item.id || '').trim();
  item.title = String(item.title || '').trim();
  item.price = toNumber(item.price);
  item.floorPrice = toNumber(item.floorPrice);
  item.shippingMode = ['unknown', 'free', 'paid'].includes(item.shippingMode) ? item.shippingMode : 'unknown';
  item.shippingFee = toNumber(item.shippingFee);
  item.condition = String(item.condition || '');
  item.defects = String(item.defects || '');
  item.shipFrom = String(item.shipFrom || '');
  item.shipTime = String(item.shipTime || '');
  item.bargaining = String(item.bargaining || '');
  item.faq = Array.isArray(item.faq)
    ? item.faq.map(line => String(line).trim()).filter(Boolean)
    : String(item.faq || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  item.notes = String(item.notes || '');
  item.xianyuItemId = String(item.xianyuItemId || '').trim();
  return item;
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

export function normalizeSettings(input) {
  const defaults = createDefaultSettings();
  const raw = input && typeof input === 'object' ? input : {};
  const model = raw.model && typeof raw.model === 'object' ? raw.model : {};
  const keywords = Array.isArray(raw.manualKeywords)
    ? raw.manualKeywords
    : typeof raw.manualKeywords === 'string'
      ? raw.manualKeywords.split(/[,\n，、]/)
      : defaults.manualKeywords;
  const pollIntervalSec = Number(raw.pollIntervalSec);
  const dailySendLimit = Number(raw.dailySendLimit);
  return {
    autoStart: typeof raw.autoStart === 'boolean' ? raw.autoStart : defaults.autoStart,
    pollIntervalSec: Number.isFinite(pollIntervalSec) ? Math.min(300, Math.max(5, Math.round(pollIntervalSec))) : defaults.pollIntervalSec,
    model: {
      provider: String(model.provider || '').trim(),
      model: String(model.model || '').trim(),
    },
    pythonPath: String(raw.pythonPath ?? defaults.pythonPath).trim(),
    chromePath: String(raw.chromePath ?? defaults.chromePath).trim(),
    systemPrompt: String(raw.systemPrompt ?? defaults.systemPrompt).trim() || DEFAULT_SYSTEM_PROMPT,
    manualKeywords: keywords.map(k => String(k).trim()).filter(Boolean),
    dailySendLimit: Number.isFinite(dailySendLimit) ? Math.min(500, Math.max(0, Math.round(dailySendLimit))) : defaults.dailySendLimit,
    defaultItemId: String(raw.defaultItemId || '').trim(),
  };
}

export function normalizeState(raw) {
  const defaults = createDefaultState();
  const data = raw && typeof raw === 'object' ? raw : {};
  const chats = {};
  if (data.chats && typeof data.chats === 'object') {
    for (const [sid, chat] of Object.entries(data.chats)) {
      if (!chat || typeof chat !== 'object') continue;
      chats[sid] = {
        ...chat,
        sessionId: String(chat.sessionId || sid),
        nameSource: chat.nameSource === 'topbar' ? 'topbar' : 'list',
        messages: Array.isArray(chat.messages) ? chat.messages : [],
        processedIds: Array.isArray(chat.processedIds) ? chat.processedIds : [],
        draft: chat.draft && typeof chat.draft === 'object' ? chat.draft : null,
        attention: chat.attention && typeof chat.attention === 'object' ? chat.attention : null,
        generating: false,
      };
    }
  }
  return {
    ...defaults,
    ...data,
    settings: normalizeSettings(data.settings),
    items: Array.isArray(data.items) ? data.items.map(normalizeItem).filter(item => item.id || item.title) : [],
    chats,
    paused: !!data.paused,
    baselineDone: !!data.baselineDone,
    baselineAt: data.baselineAt || null,
    lastPollAt: data.lastPollAt || null,
    sendCount: data.sendCount && typeof data.sendCount === 'object'
      ? { date: String(data.sendCount.date || ''), count: Number(data.sendCount.count) || 0 }
      : { date: '', count: 0 },
  };
}

/** 该会话应使用哪个商品：手动绑定 > 默认商品 > 唯一商品。 */
export function resolveItem(state, chat) {
  const items = state.items || [];
  const byId = id => items.find(item => item.id === id);
  if (chat?.itemId) {
    const bound = byId(chat.itemId);
    if (bound) return bound;
  }
  if (state.settings?.defaultItemId) {
    const fallback = byId(state.settings.defaultItemId);
    if (fallback) return fallback;
  }
  if (items.length === 1) return items[0];
  return null;
}

/** 返回需要人工处理的原因；null 表示可以交给 AI 生成草稿。 */
export function manualReasonForMessage(message, keywords) {
  if (!message) return '没有可回复的消息';
  if (message.kind !== 'text') return '买家发来的是图片/商品卡/语音等非文本消息，请人工处理';
  const text = String(message.text || '').trim();
  if (!text) return '消息内容为空，请人工处理';
  const lower = text.toLowerCase();
  for (const keyword of keywords || []) {
    const word = String(keyword || '').trim();
    if (!word) continue;
    if (lower.includes(word.toLowerCase())) return `消息涉及“${word}”，请人工处理`;
  }
  return null;
}

function priceText(value) {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) return '未提供（不要承诺）';
  return `¥${Number(value)}`;
}

function valueText(value, fallback = '未提供（不要承诺）') {
  const text = String(value ?? '').trim();
  return text || fallback;
}

export function formatItemForPrompt(item) {
  if (!item) return '未提供商品资料。';
  const shipping = item.shippingMode === 'free'
    ? '包邮'
    : item.shippingMode === 'paid'
      ? `买家承担运费 ¥${item.shippingFee}`
      : '未说明（不要承诺包邮或运费）';
  const lines = [
    `- 商品：${valueText(item.title, '未命名商品')}`,
    `- 售价：${priceText(item.price)}`,
    `- 最低可接受价：${priceText(item.floorPrice)}（不能低于此价）`,
    `- 运费：${shipping}`,
    `- 成色：${valueText(item.condition)}`,
    `- 瑕疵：${valueText(item.defects)}`,
    `- 发货地：${valueText(item.shipFrom)}`,
    `- 发货时间：${valueText(item.shipTime)}`,
    `- 议价规则：${valueText(item.bargaining)}`,
    `- 其他备注：${valueText(item.notes)}`,
  ];
  if (Array.isArray(item.faq) && item.faq.length) {
    lines.push('- 常见问答：');
    for (const line of item.faq) lines.push(`  - ${line}`);
  }
  if (item.xianyuItemId) lines.push(`- 闲鱼商品 ID：${item.xianyuItemId}`);
  return lines.join('\n');
}

export function buildSystemPrompt(settings, item) {
  const base = (settings?.systemPrompt || DEFAULT_SYSTEM_PROMPT).trim();
  return [
    base,
    '',
    '【商品资料（唯一可以承诺的事实）】',
    formatItemForPrompt(item),
    '',
    '再次强调：商品资料没有写明的内容不要编造或承诺；不要引导站外交易；议价不得低于最低可接受价。',
  ].join('\n');
}

function messageLine(message) {
  const role = message.isMyMsg ? '我' : '买家';
  const text = message.kind === 'text' ? message.text : `[${message.kind === 'other' ? '非文本消息' : message.kind}]`;
  return `${role}：${String(text || '').trim()}`;
}

export function buildUserPrompt(messages) {
  const list = Array.isArray(messages) ? messages.slice(-MAX_MESSAGES) : [];
  if (!list.length) return '请根据要求写一条给买家的回复。';
  const last = list[list.length - 1];
  const history = list.slice(0, -1);
  const lines = ['【最近对话】（越靠后越新）'];
  if (history.length) {
    for (const message of history) lines.push(messageLine(message));
  } else {
    lines.push('（此前没有消息）');
  }
  lines.push('', '【最新买家消息】', String(last.text || '').trim());
  lines.push('', '请直接输出一条给买家的回复，不要解释，不要加前缀。');
  return lines.join('\n');
}

export function summarizeChat(chat) {
  const draft = chat.draft
    ? {
        id: chat.draft.id,
        text: chat.draft.text || '',
        status: chat.draft.status || 'pending_review',
        sourceMessageId: chat.draft.sourceMessageId || '',
        generatedAt: chat.draft.generatedAt || null,
        model: chat.draft.model || '',
        error: chat.draft.error || '',
      }
    : null;
  return {
    sessionId: chat.sessionId,
    name: chat.name || '',
    preview: chat.preview || '',
    timeText: chat.timeText || '',
    unread: Number(chat.unread) || 0,
    order: Number.isFinite(Number(chat.order)) ? Number(chat.order) : 9999,
    itemId: chat.itemId || '',
    lastMessageId: chat.lastMessageId || '',
    lastMessageAt: chat.lastMessageAt || null,
    lastMessageRole: chat.lastMessageRole || '',
    lastMessageKind: chat.lastMessageKind || '',
    draft,
    attention: chat.attention || null,
    generating: !!chat.generating,
    updatedAt: chat.updatedAt || null,
  };
}

export function todayString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function cleanDraftText(text) {
  let value = String(text ?? '').trim();
  value = value.replace(/^["“”'‘’]+|["“”'‘’]+$/g, '').trim();
  value = value.replace(/^(回复|答复|买家回复)\s*[:：]\s*/u, '').trim();
  return value.slice(0, MAX_DRAFT_CHARS);
}

export function chatIsActionable(chat) {
  const status = chat?.draft?.status;
  return status === 'pending_review' || status === 'failed' || status === 'stale' || !!chat?.attention;
}
