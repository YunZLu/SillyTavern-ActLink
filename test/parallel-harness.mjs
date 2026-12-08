/**
 * SceneForge parallel.js 行为验证台（v1.9：等 MESSAGE_SENT 再起跑）。
 *
 * 直接加载仓库里的 lib/parallel.js（data: URL，不改一个字节），
 * 外面套一个「行为等价」的假酒馆 + 假 LoreCodex：
 *
 *   酒馆顺序（script.js:4231 同一个 Generate 里）：
 *     generation_started → generation_after_commands → 读输入框 → chat.push
 *     → saveChat → MESSAGE_SENT → 渲染 → USER_MESSAGE_RENDERED → 拦截器
 *
 *   假 LoreCodex：
 *     - runLoreRetrieval：第一个 await 之前同步读 ctx.chat（真实代码 1099 行）
 *     - runLoreSenseWorldbook：先 await 两次，再读 ctx.chat（真实代码 1348/1357-1358 行）
 *     - loreRagRunning 守卫：已有在飞的检索 → abort 旧的 + 清空注入 + 直接 return（1082-1089 行）
 *
 *   假数据库：
 *     - AFTER_COMMANDS 只记格号就返回（init.ts:1155）
 *     - 真正的向量召回挂在 USER_MESSAGE_RENDERED 的等待门上被 await（init.ts:1027-1039）
 *
 * 用法：node test/parallel-harness.mjs A|B|C|D|E|F|G|H|I|J
 */

import { readFile } from 'node:fs/promises';

const T0 = Date.now();
const rel = () => Date.now() - T0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 假酒馆 ----------
const chat = [];
function makeEmitter() {
    const map = new Map();
    return {
        on(ev, fn) { if (!map.has(ev)) map.set(ev, []); map.get(ev).push(fn); },
        // 对齐 public/lib/eventemitter.js:92-109（unshift 到最前）
        makeFirst(ev, fn) { if (!map.has(ev)) map.set(ev, []); const a = map.get(ev); const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); a.unshift(fn); },
        removeListener(ev, fn) { const a = map.get(ev) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
        // 对齐 eventemitter.js:144-152：逐个 await
        async emit(ev, ...args) { for (const fn of [...(map.get(ev) || [])]) { try { await fn(...args); } catch (e) { console.error(e); } } },
    };
}
const emitter = makeEmitter();
let textarea = '';
const ctx = { chat, name1: 'User', name2: 'AI', chatId: 'chat-1', eventSource: emitter, extensionSettings: { st_tree_lore: { loreSenseEnabled: false } } };
ctx.substituteParams = (s) => String(s)
    .replace(/\{\{user\}\}/gi, ctx.name1)
    .replace(/\{\{char\}\}/gi, ctx.name2)
    .replace(/<USER>/gi, ctx.name1)
    .replace(/<BOT>/gi, ctx.name2);
globalThis.window = { SillyTavern: { getContext: () => ctx } };
globalThis.document = { getElementById: (id) => (id === 'send_textarea' ? { value: textarea } : null) };

// ---------- 假 LoreCodex ----------
const lc = { calls: 0, log: [], injected: '', sense: '', running: false, activeAbort: null, aborts: 0, failOnce: false };
const lastUser = (msgs) => (msgs || []).filter((m) => m && m.is_user && !m.is_system && m.mes).slice(-1)[0];
const lastUserMes = (msgs) => lastUser(msgs)?.mes || '';

async function runLoreRetrieval(chatArg, tag) {
    // 真实代码：getSettings() 同步 → ctx.chat 同步 → buildRetrievalInput 同步（都在第一个 await 之前）
    const c = window.SillyTavern.getContext();
    const msgs = Array.isArray(c?.chat) && c.chat.length ? c.chat : (Array.isArray(chatArg) ? chatArg : []);
    const hit = lastUser(msgs);
    lc.log.push({ t: rel(), fn: 'retrieval', phase: 'query', tag, query: hit?.mes || '', idx: msgs.indexOf(hit), chatLen: msgs.length });
    if (lc.running) {
        try { lc.activeAbort?.abort(); } catch { /* ignore */ }
        lc.aborts++;
        lc.injected = '';
        lc.log.push({ t: rel(), fn: 'retrieval', phase: 'guard:abort-stale+clear', tag });
        return;
    }
    lc.running = true;
    const ctrl = new AbortController();
    lc.activeAbort = ctrl;
    try {
        await sleep(300); // 模拟网络检索
        if (ctrl.signal.aborted) { lc.injected = ''; lc.log.push({ t: rel(), fn: 'retrieval', phase: 'aborted', tag }); return; }
        lc.injected = `LORE(${hit?.mes || ''})`;
        lc.log.push({ t: rel(), fn: 'retrieval', phase: 'injected', tag, value: lc.injected });
    } finally { lc.running = false; lc.activeAbort = null; }
}

async function runLoreSense(chatArg) {
    if (!window.SillyTavern.getContext()?.extensionSettings?.st_tree_lore?.loreSenseEnabled) return; // 真实代码 1339
    await sleep(5);  // loadActiveStWorldbookEntries
    await sleep(5);  // idbGetMeta
    const c = window.SillyTavern.getContext();
    const msgs = Array.isArray(c?.chat) && c.chat.length ? c.chat : (Array.isArray(chatArg) ? chatArg : []);
    lc.sense = `SENSE(${lastUserMes(msgs)})`;
    lc.log.push({ t: rel(), fn: 'loresense', query: lastUserMes(msgs), chatLen: msgs.length });
}

window.loreCodexGenerateInterceptor = async function (chatArg, _cs, _abort, type) {
    if (type === 'quiet') return;
    lc.calls++;
    if (lc.failOnce) { lc.failOnce = false; throw new Error('模拟提前跑失败'); }
    lc.log.push({ t: rel(), fn: 'interceptor', phase: 'enter', type, chatLen: chatArg?.length });
    await Promise.allSettled([runLoreRetrieval(chatArg, lc.calls), runLoreSense(chatArg)]);
    lc.log.push({ t: rel(), fn: 'interceptor', phase: 'exit', type });
};

// ---------- 假数据库 ----------
const db = { messageIndex: -1, rendered: [], recallMs: 0, plotMs: 0 };
emitter.on('generation_after_commands', async () => {
    // 剧情推进：LLM 规划在 AFTER_COMMANDS 里被 await（init.ts:1204），比消息入 chat 还早
    if (db.plotMs) await sleep(db.plotMs);
    // 真实代码：输入框有字 → 记 chat.length 当「下一格」，挂 pending 就返回（init.ts:1155）
    db.messageIndex = chat.length;
});
emitter.on('user_message_rendered', async (id) => {
    // 真实代码：wait gate 在 emit 之后 await 召回（init.ts:1027-1039）
    db.rendered.push({ id, expect: db.messageIndex, ok: id === db.messageIndex });
    if (db.recallMs) await sleep(db.recallMs);
});

const msg = (mes, isUser) => ({ name: isUser ? 'User' : 'AI', is_user: isUser, is_system: false, mes, send_date: 'x', extra: {} });
const primePrevTurn = () => { chat.push(msg('第一句', true), msg('回复一', false)); };

// 直接吃仓库里的源码：.js 在 Node 里默认按 CJS 解析，所以转成 data: URL 再 import
const SRC = await readFile(new URL('../lib/parallel.js', import.meta.url), 'utf8');
const { setEnabled, state } = await import('data:text/javascript;base64,' + Buffer.from(SRC, 'utf8').toString('base64'));

const out = (o) => { console.log(JSON.stringify(o, null, 2)); };
const reset = () => {
    chat.length = 0; textarea = '';
    lc.calls = 0; lc.log.length = 0; lc.injected = ''; lc.sense = ''; lc.aborts = 0; lc.running = false; lc.failOnce = false;
    db.messageIndex = -1; db.rendered.length = 0; db.recallMs = 0; db.plotMs = 0;
};

/** 一次真实发送：完全按 script.js:4231 的顺序走 */
async function sendTurn({ type = 'normal', text = '', dbRecallMs = 0, plotMs = 0, rewriteInput = null, insertAt = null, abortSink = null } = {}) {
    const t0 = Date.now();
    db.recallMs = dbRecallMs;
    db.plotMs = plotMs;
    textarea = text;                       // 用户刚打完字
    await emitter.emit('generation_started', type, {}, false);
    // 数据库在 AFTER_COMMANDS 里可能改写输入框（剧情模式：把用户消息取回来注入再发送）
    if (rewriteInput !== null) textarea = rewriteInput;
    await emitter.emit('generation_after_commands', type, {}, false);
    const textareaText = textarea;
    textarea = '';
    if (textareaText) {
        const m = msg(textareaText, true);
        if (typeof insertAt === 'number') { chat.splice(insertAt, 0, m); }
        else { chat.push(m); }
        await emitter.emit('message_sent', chat.indexOf(m));
        await emitter.emit('user_message_rendered', chat.indexOf(m));
    }
    const abort = (imm) => { if (abortSink) abortSink.push(imm); };
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, abort, type);
    return Date.now() - t0;
}

// ---------- 场景 ----------

async function A() {
    // 正常路径：消息入 chat 之后才起跑，两趟都该拿到本轮这句话
    reset(); primePrevTurn(); setEnabled(true);
    const total = await sendTurn({ text: '第二句' });
    const q = lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query');
    out({
        scenario: 'A 正常路径（LoreSense 关 → 抢跑）',
        totalMs: total,
        interceptorCalls: lc.calls,
        query: q?.query, queryIdx: q?.idx, chatLenAtQuery: q?.chatLen,
        sense: lc.sense,
        injected: lc.injected,
        headMs: state.last?.headMs,
        via: state.last?.via,
        dbIndex: db.messageIndex, dbRendered: db.rendered,
        chatLen: chat.length, lastMes: chat[chat.length - 1]?.mes,
    });
}

async function B() {
    // 数据库召回 800ms：总耗时应≈800，而不是 800+检索
    reset(); primePrevTurn(); setEnabled(true);
    const total = await sendTurn({ text: '第二句', dbRecallMs: 800 });
    out({
        scenario: 'B 向量表格召回 800ms（消息进 chat 之后）',
        totalMs: total,
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        sense: lc.sense,
        injected: lc.injected,
        headMs: state.last?.headMs,
    });
}

async function C() {
    // 主线在飞的时候别的插件插了一次 quiet 生成：不能把主线这一轮清掉
    reset(); primePrevTurn(); setEnabled(true);
    await emitter.emit('generation_started', 'normal', {}, false);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await emitter.emit('generation_started', 'quiet', {}, false);
    await emitter.emit('generation_ended', 0);
    await emitter.emit('user_message_rendered', chat.length - 1);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    out({
        scenario: 'C quiet 中途插入',
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        injected: lc.injected,
    });
}

async function D() {
    // 剧情模式 + LoreSense 关（默认）：抢跑用的是输入框里的原话
    reset(); primePrevTurn(); setEnabled(true);
    await sendTurn({ text: '我原本打的话', rewriteInput: '数据库注入后的最终指令' });
    out({
        scenario: 'D 剧情模式改写输入框（LoreSense 关 → 抢跑用原话）',
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        chatLenAtQuery: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.chatLen,
        lastMes: chat[chat.length - 1]?.mes,
        via: state.last?.via,
    });
}

async function E() {
    // 按停止：abort(true) 必须递进去，且不能因为停止而重复检索
    reset(); primePrevTurn(); setEnabled(true);
    const aborts = [];
    const p = sendTurn({ text: '第二句', abortSink: aborts });
    await sleep(60);
    await emitter.emit('generation_stopped', {});
    await p;
    await sleep(350);   // 等 LoreCodex 那一趟自己收尾，看最终状态
    out({
        scenario: 'E 停止',
        aborts,
        interceptorCalls: lc.calls,
        injected: lc.injected,
    });
}

async function F() {
    // 拦截器来得很早（检索比它慢）：只能调一次，不能重复
    reset(); primePrevTurn(); setEnabled(true);
    await emitter.emit('generation_started', 'normal', {}, false);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    const t0 = Date.now();
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    const waited = Date.now() - t0;
    out({
        scenario: 'F 拦截器先到（等提前那一发）',
        waitedMs: waited,
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        injected: lc.injected,
        headMs: state.last?.headMs,
    });
}

async function G() {
    // LoreSense 开着：以前整轮不提前，现在应该照样提前且两趟都对
    reset(); primePrevTurn(); setEnabled(true);
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
    const total = await sendTurn({ text: '第二句' });
    out({
        scenario: 'G LoreSense 开着',
        totalMs: total,
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        sense: lc.sense,
        headMs: state.last?.headMs,
    });
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = false;
}

async function H() {
    // 重生成：不发 MESSAGE_SENT → 不起跑，交回酒馆正常调用
    reset(); primePrevTurn(); setEnabled(true);
    await sendTurn({ type: 'regenerate', text: '' });
    out({
        scenario: 'H 重生成（没有 MESSAGE_SENT）',
        interceptorCalls: lc.calls,
        injected: lc.injected,
    });
}

async function I() {
    // insertAt：消息插在中间，最后一条不是本轮这句 → 不起跑
    reset(); primePrevTurn(); setEnabled(true);
    await sendTurn({ text: '插队的一句', insertAt: 1 });
    out({
        scenario: 'I 插到中间（insertAt）',
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        lastMes: chat[chat.length - 1]?.mes,
    });
}

async function J() {
    // 提前那一发失败 → 酒馆来调时老老实实再跑一遍
    reset(); primePrevTurn(); setEnabled(true);
    lc.failOnce = true;
    await sendTurn({ text: '第二句' });
    out({
        scenario: 'J 提前跑失败后回退',
        interceptorCalls: lc.calls,
        injected: lc.injected,
        sense: lc.sense,
    });
}

async function K() {
    // 剧情模式 + LoreSense 开：让路，等真消息进 chat 再跑，query 是改写后的 finalMessage
    reset(); primePrevTurn(); setEnabled(true);
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
    await sendTurn({ text: '我原本打的话', rewriteInput: '数据库注入后的最终指令' });
    out({
        scenario: 'K 剧情模式改写输入框（LoreSense 开 → 等真消息）',
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        sense: lc.sense,
        lastMes: chat[chat.length - 1]?.mes,
        via: state.last?.via,
    });
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = false;
}

async function L() {
    // 剧情推进要跑 2 秒。LoreSense 关 → 抢跑在它前面，重叠掉这 2 秒
    reset(); primePrevTurn(); setEnabled(true);
    const total = await sendTurn({ text: '第二句', plotMs: 2000 });
    out({
        scenario: 'L LLM / 交火 2s（LoreSense 关 → 抢跑重叠）',
        totalMs: total,
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        headMs: state.last?.headMs,
        via: state.last?.via,
    });
}

async function M() {
    // 同样的 2 秒，LoreSense 开着 → 让路，等真消息，重叠归零（这是已知代价）
    reset(); primePrevTurn(); setEnabled(true);
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
    const total = await sendTurn({ text: '第二句', plotMs: 2000 });
    out({
        scenario: 'M LLM / 交火 2s（LoreSense 开 → 让路，不重叠）',
        totalMs: total,
        interceptorCalls: lc.calls,
        query: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        sense: lc.sense,
        headMs: state.last?.headMs,
        via: state.last?.via,
    });
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = false;
}

const scenarios = { A, B, C, D, E, F, G, H, I, J, K, L, M };
const which = (process.argv[2] || 'A').toUpperCase();
if (which === 'ALL') {
    for (const k of Object.keys(scenarios)) { await scenarios[k](); }
} else {
    await scenarios[which]();
}
