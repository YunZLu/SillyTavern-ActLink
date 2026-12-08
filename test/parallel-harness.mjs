/**
 * SceneForge parallel.js 行为验证台。
 *
 * 直接加载仓库里的 lib/parallel.js（data: URL，不改一个字节），
 * 外面套一个「行为等价」的假 LoreCodex 拦截器：
 *   - runLoreRetrieval：第一个 await 之前同步读 ctx.chat（真实代码 1099 行）
 *   - runLoreSenseWorldbook：先 await 两次，再读 ctx.chat（真实代码 1348/1357-1358 行）
 *   - loreRagRunning 守卫：已有在飞的检索 → abort 旧的 + 清空注入 + 直接 return（1082-1089 行）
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
const ctx = { chat, name1: 'User', name2: 'AI', chatId: 'chat-1', eventSource: emitter, extensionSettings: { st_tree_lore: { loreSenseEnabled: false } } };
// 酒馆的 getContext() 里真的有 substituteParams（scripts/st-context.js:162）。
// 这里按它最常用的四个宏做等价实现，用来验证「假消息的 mes 有没有过这一道」。
ctx.substituteParams = (s) => String(s)
    .replace(/\{\{user\}\}/gi, ctx.name1)
    .replace(/\{\{char\}\}/gi, ctx.name2)
    .replace(/<USER>/gi, ctx.name1)
    .replace(/<BOT>/gi, ctx.name2);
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
    lc.captured = hit ? { ...hit } : null;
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

// ---------- J：真实消息 vs 假消息，逐字段对比 ----------
// 下面三个函数逐字抄自 lorecodex/extension/st-tree-lore/index.js:305-400 区段（cleanMessage 333 / buildRetrievalInput 1067 / collectRecentChat 386）
const AUTO_STRIP_TAG_RE = /<([^\s<>/"'=]*(?:think|thought|cot|reason|analy|scratchpad|monolog|inner_|plan|reflect|ooc|status|hud|panel|style|script|updatevar|tableedit|details|recall|supplement|bbi_image|source_reference|思考|思维|推理|推演|分析|构思|草稿|自检|内心|心里话|独白|幕后|状态栏|面板|变量)[^\s<>/"'=]*)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;

function cleanMessage(mes, stripTags = '') {
    if (!mes) return '';
    let s = String(mes);
    s = s.replace(AUTO_STRIP_TAG_RE, '');
    s = s.replace(/```html[\s\S]*?```/gi, '').replace(/<[^>]+>/g, '');
    return s.replace(/\n{3,}/g, '\n\n').trim();
}

function buildRetrievalInput(chat, stripTags = '') {
    const lastUserMsg = (chat || []).filter((m) => m && m.is_user && !m.is_system && m.mes).slice(-1)[0];
    const rawQ = lastUserMsg ? cleanMessage(lastUserMsg.mes, stripTags) : '';
    const query = rawQ.length <= 3500 ? rawQ : (rawQ.slice(0, 1200) + '\n…\n' + rawQ.slice(-2300));
    return { query };
}

function collectRecentChat(chat, maxTurns = 5, stripTags = '') {
    const turns = Math.max(1, Number(maxTurns) || 5);
    return (chat || [])
        .filter((m) => m && !m.is_system && m.mes && !String(m.mes).startsWith('[Pi 工作流]'))
        .slice(-(turns * 2))
        .map((m) => ({ role: m.is_user ? 'user' : 'assistant', name: m.name || '', text: cleanMessage(m.mes, stripTags) }))
        .filter((m) => m.text);
}

async function J() {
    const cases = [
        { label: '纯文本', raw: '第二句' },
        { label: '带宏', raw: '{{user}} 抓住 {{char}} 的手' },
        { label: '带标签', raw: '<div>旁白</div>{{user}} 笑了' },
    ];

    setEnabled(true);
    const rows = [];

    for (const { label, raw } of cases) {
        chat.length = 0;
        primePrevTurn();
        lc.log.length = 0;
        lc.calls = 0;
        lc.captured = null;
        lc.injected = '';
        textarea = raw;

        // 走真路径：让 parallel.js 自己 push，假 LoreCodex 在同步读 ctx.chat 时抓下来
        await emitter.emit('generation_started', 'normal', {}, false);
        const fake = lc.captured;

        // 酒馆真流程会造出来的那条（script.js:5815-5853）
        const real = { name: ctx.name1, is_user: true, is_system: false, mes: ctx.substituteParams(raw), send_date: '2026-12-09T00:00:00.000Z', extra: { isSmallSys: false } };

        const base = [{ name: 'User', is_user: true, is_system: false, mes: '第一句', extra: {} }, { name: 'AI', is_user: false, is_system: false, mes: '回复一', extra: {} }];
        const qReal = buildRetrievalInput([...base, real]).query;
        const qFake = buildRetrievalInput([...base, fake]).query;
        const rcReal = collectRecentChat([...base, real]).slice(-1)[0];
        const rcFake = collectRecentChat([...base, fake]).slice(-1)[0];

        rows.push({
            case: label,
            input: raw,
            pushed_by_plugin: fake,
            mes_real: real.mes,
            mes_fake: fake?.mes,
            mes_equal: real.mes === fake?.mes,
            query_real: qReal,
            query_fake: qFake,
            query_equal: qReal === qFake,
            recentChat_equal: JSON.stringify(rcReal) === JSON.stringify(rcFake),
            fields: {
                name: [real.name, fake?.name],
                is_user: [real.is_user, fake?.is_user],
                is_system: [real.is_system, fake?.is_system],
                send_date: [typeof real.send_date, typeof fake?.send_date],
                extra: [Object.keys(real.extra), Object.keys(fake?.extra || {})],
            },
        });

        await sleep(320);
        await emitter.emit('generation_ended', 0);
    }

    out({ scenario: 'J 真实消息 vs 假消息', rows });
}

async function K() {
    // LoreSense 开着：插件应该放弃提前起跑，交给酒馆正常调用
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
    primePrevTurn();
    textarea = '第二句';
    setEnabled(true);
    await emitter.emit('generation_started', 'normal', {}, false);
    const preRunCalls = lc.calls;
    await sleep(60);
    chat.push(msg('第二句', true));
    await emitter.emit('message_sent', chat.length - 1);
    await sleep(100);
    await window.loreCodexGenerateInterceptor(chat.slice(), 4096, () => {}, 'normal');
    await sleep(50);
    await emitter.emit('generation_ended', 0);
    out({
        scenario: 'K LoreSense 开着',
        preRunCalls,
        totalCalls: lc.calls,
        retrieval: lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.query,
        loreSense: lc.log.find((x) => x.fn === 'loresense')?.query,
        skipped: state.last?.skipped,
    });
}

const scenarios = { A, B, B2, C, D, E, F, G, H, I, J, K };
const which = (process.argv[2] || 'A').toUpperCase();
await scenarios[which]();

async function G() {
    // 对照实验：同一套时序，开关关 vs 开关开，看 LoreSense 拿到哪一句
    const reset = () => { chat.length = 0; lc.log.length = 0; lc.calls = 0; lc.injected = ''; lc.sense = ''; lc.aborts = 0; lc.running = false; };

    async function once(enabled) {
        reset();
        ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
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
    out({ scenario: 'G 开关关/开 对照（LoreSense 开着，消息先入 chat）', off, on });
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
