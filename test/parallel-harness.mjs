/**
 * SceneForge parallel.js 行为验证台。
 *
 * 直接加载仓库里的 lib/parallel.js（data: URL，不改一个字节），
 * 外面套一个「行为等价」的假 LoreCodex 拦截器：
 *   - runLoreRetrieval：第一个 await 之前同步读 ctx.chat（真实代码 1097-1098 行）
 *   - runLoreSenseWorldbook：先 await 两次，再读 ctx.chat（真实代码 1338/1347-1348 行）
 *   - loreRagRunning 守卫：已有在飞的检索 → abort 旧的 + 清空注入 + 直接 return（1080-1087 行）
 *
 * 用法：node test/parallel-harness.mjs A|B|B2|C|D|E|F|G|H|I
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
        // 对齐 public/lib/eventemitter.js:90-107（unshift 到最前）
        makeFirst(ev, fn) { if (!map.has(ev)) map.set(ev, []); const a = map.get(ev); const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); a.unshift(fn); },
        removeListener(ev, fn) { const a = map.get(ev) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
        async emit(ev, ...args) { for (const fn of [...(map.get(ev) || [])]) { try { await fn(...args); } catch (e) { console.error(e); } } },
    };
}
const emitter = makeEmitter();
let textarea = '';
const ctx = { chat, name1: 'User', name2: 'AI', chatId: 'chat-1', eventSource: emitter };
globalThis.window = { SillyTavern: { getContext: () => ctx } };
globalThis.document = { getElementById: (id) => (id === 'send_textarea' ? { value: textarea } : null) };

// ---------- 假 LoreCodex ----------
const lc = { calls: 0, log: [], injected: '', sense: '', running: false, activeAbort: null, aborts: 0 };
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
    lc.log.push({ t: rel(), fn: 'interceptor', phase: 'enter', type, chatLen: chatArg?.length });
    await Promise.allSettled([runLoreRetrieval(chatArg, lc.calls), runLoreSense(chatArg)]);
    lc.log.push({ t: rel(), fn: 'interceptor', phase: 'exit', type });
};

const msg = (mes, isUser) => ({ name: isUser ? 'User' : 'AI', is_user: isUser, is_system: false, mes, send_date: 'x', extra: {} });
const primePrevTurn = () => { chat.push(msg('第一句', true), msg('回复一', false)); };

// 直接吃仓库里的源码：.js 在 Node 里默认按 CJS 解析，所以转成 data: URL 再 import
const SRC = await readFile(new URL('../lib/parallel.js', import.meta.url), 'utf8');
const { setEnabled, state } = await import('data:text/javascript;base64,' + Buffer.from(SRC, 'utf8').toString('base64'));

const out = (o) => { console.log(JSON.stringify(o, null, 2)); };

// ---------- 场景 ----------
async function A() {
    // 正常路径：输入框有字 → 拼假消息 → 酒馆随后调拦截器（消息已入 chat）
    primePrevTurn();
    textarea = '第二句';
    const baseLen = chat.length;
    setEnabled(true);

    await emitter.emit('generation_started', 'normal', {}, false);
    const afterKick = chat.length;

    await sleep(150);
    chat.push(msg('第二句', true));            // sendMessageAsUser
    await emitter.emit('message_sent', chat.length - 1);

    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await emitter.emit('generation_ended', 0);

    out({
        scenario: 'A 正常路径',
        chatLenBackToBase: afterKick === baseLen,
        afterKick, baseLen,
        interceptorCalls: lc.calls,
        retrievalQuery: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        loreSenseQuery: lc.log.find((x) => x.fn === 'loresense')?.query,
        injected: lc.injected,
        senseInjected: lc.sense,
        finalChatLen: chat.length,
        stateLast: state.last,
        log: lc.log,
    });
}

async function B() {
    // 兜底路径：generation_started 时输入框没字 → watch 盯 chat；
    // 酒馆先调拦截器（run=null → 跑真的），消息随后才入 chat
    primePrevTurn();
    textarea = '';
    const baseLen = chat.length;
    setEnabled(true);

    await emitter.emit('generation_started', 'normal', {}, false);
    const watchArmed = chat.length === baseLen;

    const p = window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await sleep(100);
    chat.push(msg('第二句', true));            // 消息晚于拦截器入 chat
    await emitter.emit('message_sent', chat.length - 1);
    await p;
    await sleep(400);
    await emitter.emit('generation_ended', 0);

    out({
        scenario: 'B watch 兜底路径',
        watchArmed,
        interceptorCalls: lc.calls,
        staleAborts: lc.aborts,
        injected: lc.injected,
        finalChatLen: chat.length,
        log: lc.log,
    });
}

async function C() {
    // 中途来一次 quiet 生成（别的插件做摘要），run 被清掉
    primePrevTurn();
    textarea = '第二句';
    setEnabled(true);

    await emitter.emit('generation_started', 'normal', {}, false);
    await sleep(30);
    await emitter.emit('generation_started', 'quiet', {}, false); // ← 另一路 quiet
    await sleep(100);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await emitter.emit('generation_ended', 0);

    out({
        scenario: 'C quiet 清掉 run',
        interceptorCalls: lc.calls,
        staleAborts: lc.aborts,
        injected: lc.injected,
        log: lc.log,
    });
}

async function D() {
    // 数据库自己已经建过楼：chat 末尾就是这句，输入框里也还有这句
    primePrevTurn();
    chat.push(msg('第二句', true));            // 数据库 createUserMessage_ACU 先建楼
    textarea = '第二句';
    const baseLen = chat.length;
    setEnabled(true);

    await emitter.emit('generation_started', 'normal', {}, false);
    const q = lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query');
    await sleep(350);

    out({
        scenario: 'D 重复拼消息',
        baseLen,
        queryIdx: q?.idx,
        queryChatLen: q?.chatLen,
        dupText: q?.query,
        realIdxHasSameText: chat[baseLen - 1]?.mes,
        finalChatLen: chat.length,
        log: lc.log,
    });
}

async function E() {
    // 按停止 → 立刻再发一条
    primePrevTurn();
    textarea = '第二句';
    setEnabled(true);

    await emitter.emit('generation_started', 'normal', {}, false);
    await sleep(20);
    await emitter.emit('generation_stopped', 0);   // 用户按停止

    const abortCalls = [];
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, (v) => abortCalls.push(v), 'normal');

    // 马上再发一条
    textarea = '第三句';
    await emitter.emit('generation_started', 'normal', {}, false);
    await sleep(100);
    chat.push(msg('第三句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await emitter.emit('generation_ended', 0);

    out({
        scenario: 'E 停止后立刻再发',
        abortTrueSentToST: abortCalls.includes(true),
        interceptorCalls: lc.calls,
        staleAborts: lc.aborts,
        injectedAfterSecondTurn: lc.injected,
        log: lc.log,
    });
}

async function F() {
    // 同一轮拦截器被调两次（两份 manifest 声明同一个 generate_interceptor）
    primePrevTurn();
    textarea = '第二句';
    setEnabled(true);

    await emitter.emit('generation_started', 'normal', {}, false);
    await sleep(100);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');

    out({ scenario: 'F 同轮调两次', interceptorCalls: lc.calls, staleAborts: lc.aborts, injected: lc.injected, log: lc.log });
}

const scenarios = { A, B, B2, C, D, E, F, G, H, I };
const which = (process.argv[2] || 'A').toUpperCase();
await scenarios[which]();

async function G() {
    // 对照实验：同一套时序，开关关 vs 开关开，看 LoreSense 拿到哪一句
    const reset = () => { chat.length = 0; lc.log.length = 0; lc.calls = 0; lc.injected = ''; lc.sense = ''; lc.aborts = 0; lc.running = false; };

    async function once(enabled) {
        reset();
        primePrevTurn();
        textarea = '第二句';
        if (enabled) setEnabled(true);
        const t = rel();
        await emitter.emit('generation_started', 'normal', {}, false);
        await sleep(60);
        chat.push(msg('第二句', true));          // 消息在拦截器之前入 chat（酒馆原生顺序）
        await emitter.emit('message_sent', chat.length - 1);
        await sleep(100);
        await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
        await sleep(50);
        await emitter.emit('generation_ended', 0);
        if (enabled) setEnabled(false);
        return {
            enabled,
            interceptorCalls: lc.calls,
            retrieval: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
            loreSense: lc.log.find((x) => x.fn === 'loresense')?.query,
            injected: lc.injected,
            sense: lc.sense,
        };
    }

    const off = await once(false);
    const on = await once(true);
    out({ scenario: 'G 开关关/开 对照（消息先入 chat）', off, on });
}

async function B2() {
    // B 的对照：兜底路径但消息先入 chat（酒馆原生顺序）
    primePrevTurn();
    textarea = '';
    setEnabled(true);
    await emitter.emit('generation_started', 'normal', {}, false);
    await sleep(60);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await sleep(100);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await emitter.emit('generation_ended', 0);
    out({ scenario: 'B2 兜底路径（消息先入 chat）', interceptorCalls: lc.calls, staleAborts: lc.aborts, injected: lc.injected, log: lc.log });
}

async function H() {
    // 监听器顺序：一个比我们早注册的「数据库」监听器要跑 800ms
    primePrevTurn();
    textarea = '第二句';
    let dbDoneAt = 0;
    emitter.on('generation_started', async () => { await sleep(800); dbDoneAt = rel(); });
    setEnabled(true);
    await emitter.emit('generation_started', 'normal', {}, false);
    const kickAt = lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.t;
    await sleep(100);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    out({
        scenario: 'H 监听器顺序（数据库监听器先注册且慢）',
        dbListenerDoneAt: dbDoneAt,
        preRunStartedAt: kickAt,
        headMs: state.last?.headMs,
        interceptorCalls: lc.calls,
        injected: lc.injected,
    });
}

async function I() {
    // 数据库在 watch 窗口里整表替换 chat（table-fill-boundary-staging.ts:865 的写法）
    primePrevTurn();
    textarea = '';                       // 输入框没字 → 走 watch
    const baseLen = chat.length;
    setEnabled(true);
    await emitter.emit('generation_started', 'normal', {}, false);

    await sleep(30);
    const candidate = [msg('第一句', true), msg('回复一', false), msg('数据库补记的楼', true)];
    chat.length = 0;                     // ← 整表替换
    chat.push(...candidate);
    await sleep(120);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');

    out({
        scenario: 'I 数据库整表替换触发误起跑',
        baseLen,
        preRunQuery: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        interceptorCalls: lc.calls,
        injected: lc.injected,
        log: lc.log,
    });
}
