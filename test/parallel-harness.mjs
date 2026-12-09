/**
 * 分幕联动 lib/parallel.js 测试台（v1.9.1）。
 *
 * 直接加载仓库里的 lib/parallel.js（data: URL，一个字节都不改），
 * 外面套一个「行为等价」的假酒馆 + 假 LoreCodex + 假数据库，跑三组断言：
 *
 *   正常场景 N：消息准不准、有没有重叠、chat 有没有被弄脏
 *   分支场景 B：LoreSense / 剧情模式 / 重生成 / insertAt / quiet / 空输入框
 *   异常场景 E：提前跑抛错、拦截器不存在、按停止、getContext 炸、关开关
 *
 * 假酒馆顺序（script.js:4231 同一个 Generate 里）：
 *   generation_started → generation_after_commands → 读输入框 → chat.push
 *   → saveChat → MESSAGE_SENT → 渲染 → USER_MESSAGE_RENDERED → 拦截器
 *
 * 假 LoreCodex：
 *   - runLoreRetrieval：第一个 await 之前同步读 ctx.chat（真实代码 1099 行）
 *   - runLoreSenseWorldbook：先 await 两次，再读 ctx.chat（真实代码 1348/1357-1358 行）
 *   - loreRagRunning 守卫：已有在飞的检索 → abort 旧的 + 清空注入 + return（1082-1089）
 *
 * 假数据库：
 *   - LLM / 交火模式：慢活在 AFTER_COMMANDS 里被 await（init.ts:1204）
 *   - 向量表格模式：AFTER_COMMANDS 只挂待办，召回在 USER_MESSAGE_RENDERED（init.ts:1027-1039）
 *
 * 用法：
 *   node test/parallel-harness.mjs            跑全部
 *   node test/parallel-harness.mjs N          只跑正常场景
 *   node test/parallel-harness.mjs N1         只跑一条
 * 退出码 0 = 全过，1 = 有失败。
 */

import { readFile } from 'node:fs/promises';

// 用例里会故意制造失败，插件会 console.warn 出带 data: URL 的长栈，先静音
const muted = [];
const realWarn = console.warn;
const realError = console.error;
console.warn = (...a) => { muted.push(a.map(String).join(' ').slice(0, 200)); };
console.error = (...a) => { muted.push(a.map(String).join(' ').slice(0, 200)); };

const T0 = Date.now();
const rel = () => Date.now() - T0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'loreCodexGenerateInterceptor';

// ---------- 假酒馆 ----------
const chat = [];
function makeEmitter() {
    const map = new Map();
    return {
        on(ev, fn) { if (!map.has(ev)) map.set(ev, []); map.get(ev).push(fn); },
        // 对齐 public/lib/eventemitter.js:92-109（unshift 到最前）
        makeFirst(ev, fn) { if (!map.has(ev)) map.set(ev, []); const a = map.get(ev); const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); a.unshift(fn); },
        removeListener(ev, fn) { const a = map.get(ev) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
        // 对齐 eventemitter.js:144-152：逐个 await，单个监听器抛错只记日志
        async emit(ev, ...args) {
            for (const fn of [...(map.get(ev) || [])]) {
                try { await fn(...args); } catch (e) { console.error(e); }
            }
        },
    };
}
const emitter = makeEmitter();
let textarea = '';
const ctx = {
    chat, name1: 'User', name2: 'AI', chatId: 'chat-1', eventSource: emitter,
    extensionSettings: { st_tree_lore: { loreSenseEnabled: false } },
};
// 酒馆真的会做这一步（script.js:5823），假酒馆照做
ctx.substituteParams = (s) => String(s)
    .replace(/\{\{user\}\}/gi, ctx.name1)
    .replace(/\{\{char\}\}/gi, ctx.name2)
    .replace(/<USER>/gi, ctx.name1)
    .replace(/<BOT>/gi, ctx.name2);
globalThis.window = { SillyTavern: { getContext: () => ctx } };
/**
 * 真实 LoreCodex 的「上次检索结果」面板（`#lorecodex_last_preview`，它 index.js:819）。
 * 正常收尾的每一条路都会重写它，**abort 那条路不会** —— 我们就是靠「这一趟有没有写过」
 * 分辨「撞了上限」和「没命中」。
 *
 * 注意判据是**写过没有**，不是「内容变没变」：`box.html(...)` 每次都重建子节点，
 * 所以哪怕两次「跳过注入」渲染出一模一样的 HTML 也算写过。测试台照这个语义来 ——
 * 用假的 MutationObserver 记「被写过」，而不是比字符串。
 */
const previewEl = { html: '' };
const moList = [];
class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.targets = []; }
    observe(el) { this.targets.push(el); moList.push(this); }
    disconnect() { this.targets = []; }
    static fire(el) {
        for (const mo of moList) if (mo.targets.includes(el)) mo.cb([{ type: 'childList' }], mo);
    }
}
globalThis.MutationObserver = FakeMutationObserver;
/** 假 LoreCodex 写结果面板。哪怕内容一样也算写过（跟 jQuery 的 .html() 一致） */
function writePreview(html) {
    previewEl.html = html;
    FakeMutationObserver.fire(previewEl);
}
globalThis.document = {
    getElementById: (id) => (id === 'send_textarea' ? { value: textarea } : null),
    // 真实 LoreCodex 用 .lorecodex-progress 标记「翻书那一趟还在跑」（startRetrievalProgress
    // 挂上、finally 里的 stopRetrievalProgress 摘掉）。默认不挂 —— 老用例都是按
    // 「没有进度条」写的（E4 就断言了这种情况下不该多调一次）。要验取消行为的用例
    // 自己把 lc.progressBar 置 true。
    querySelector: (sel) => {
        if (sel === '.lorecodex-progress') return lc.progressBar ? { sel } : null;
        if (sel === '#lorecodex_last_preview') return previewEl;
        return null;
    },
};

// ---------- 假 LoreCodex ----------
const lc = {
    calls: 0, log: [], injected: '', sense: '', captured: null,
    running: false, activeAbort: null, aborts: 0, failOnce: false,
    /** 检索永不结束 —— 模拟「卡在第四轮精读 / LoreSense 挂住」 */
    hang: false,
    /** 挂个假进度条，让 cancelInFlight 认得出来 */
    progressBar: false,
    /** 撞它自己的上限：不抛错、不 toastr，只把注入位清空（真代码 1113-1136） */
    silent: false,
    /** 真没命中：槽位也空，但结果面板会写「跳过注入」—— 跟 abort 的分界线 */
    noHit: false,
    /** 检索那一趟结束前调一下，用来把假时钟推过 90 秒 */
    onRetrieval: null,
};
const lastUser = (msgs) => (msgs || []).filter((m) => m && m.is_user && !m.is_system && m.mes).slice(-1)[0];
const lastUserMes = (msgs) => lastUser(msgs)?.mes || '';

/**
 * 真 LoreCodex 写的是 extensionPrompts['lorecodex_context']（PROMPT_TAG，index.js:61），
 * 假货也照写 —— 否则「撞上限 vs 没命中」就分不出来（两者都是槽位空）。
 */
function setSlot(v) {
    if (!ctx.extensionPrompts) ctx.extensionPrompts = {};
    ctx.extensionPrompts.lorecodex_context = { value: String(v || '') };
}

async function runLoreRetrieval(chatArg, tag) {
    // 真实代码：getSettings() 同步 → ctx.chat 同步 → buildRetrievalInput 同步（都在第一个 await 之前）
    const c = window.SillyTavern.getContext();
    const msgs = Array.isArray(c?.chat) && c.chat.length ? c.chat : (Array.isArray(chatArg) ? chatArg : []);
    const hit = lastUser(msgs);
    lc.captured = hit ? { name: hit.name, is_user: hit.is_user, is_system: hit.is_system, mes: hit.mes } : null;
    lc.log.push({ t: rel(), fn: 'retrieval', phase: 'query', tag, query: hit?.mes || '', idx: msgs.indexOf(hit), chatLen: msgs.length });
    if (lc.running) {
        try { lc.activeAbort?.abort(); } catch { /* ignore */ }
        lc.aborts++;
        lc.injected = '';
        setSlot('');
        lc.log.push({ t: rel(), fn: 'retrieval', phase: 'guard:abort-stale+clear', tag });
        return;
    }
    lc.running = true;
    const ctrl = new AbortController();
    lc.activeAbort = ctrl;
    try {
        if (lc.hang) {
            // 卡死：promise 永远不 resolve。finally 也不会跑，lc.running 一直是 true，
            // 正好模拟「进度条还挂着、那一趟还在飞」。
            await new Promise(() => {});
            return;
        }
        await sleep(300); // 模拟网络检索
        if (ctrl.signal.aborted) { lc.injected = ''; lc.log.push({ t: rel(), fn: 'retrieval', phase: 'aborted', tag }); return; }
        if (lc.onRetrieval) lc.onRetrieval();
        if (lc.silent) {
            // 撞上限那一路：清空注入位，一声不响地正常返回。
            // **不动结果面板** —— 真实代码 abort 分支在写 snapshot 之前就 return 了
            lc.injected = '';
            setSlot('');
            lc.log.push({ t: rel(), fn: 'retrieval', phase: 'silent-timeout', tag });
            return;
        }
        if (lc.noHit) {
            // 真没命中：槽位也是空的，但**结果面板会写「跳过注入」** —— 这是两者的分界
            lc.injected = '';
            setSlot('');
            writePreview('<span class="lorecodex-pill skip">跳过注入</span>');
            lc.log.push({ t: rel(), fn: 'retrieval', phase: 'no-hit', tag });
            return;
        }
        lc.injected = `LORE(${hit?.mes || ''})`;
        setSlot(lc.injected);
        // 正常收尾都会更新结果面板（命中 / 没命中都更新，见它 index.js:819-825）
        writePreview(lc.injected
            ? `<span class="lorecodex-pill hit">命中</span>${lc.injected}`
            : '<span class="lorecodex-pill skip">跳过注入</span>');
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

/** 行为等价的假 LoreCodex 拦截器 */
async function fakeInterceptor(chatArg, _cs, _abort, type) {
    if (type === 'quiet') return;            // 真实代码 1474
    lc.calls++;
    if (lc.failOnce) { lc.failOnce = false; throw new Error('模拟提前跑失败'); }
    lc.log.push({ t: rel(), fn: 'interceptor', phase: 'enter', type, chatLen: chatArg?.length });
    await Promise.allSettled([runLoreRetrieval(chatArg, lc.calls), runLoreSense(chatArg)]);
    lc.log.push({ t: rel(), fn: 'interceptor', phase: 'exit', type });
}
window[KEY] = fakeInterceptor;

// ---------- 假数据库 ----------
const db = { messageIndex: -1, rendered: [], recallMs: 0, plotMs: 0, plotDoneAt: 0, lenAtPlotEnd: -1 };
emitter.on('generation_after_commands', async () => {
    // 剧情推进 / 交火：LLM 规划在 AFTER_COMMANDS 里被 await（init.ts:1204），比消息入 chat 还早
    if (db.plotMs) await sleep(db.plotMs);
    // 输入框有字 → 记 chat.length 当「下一格」，挂待办就返回（init.ts:1155）
    db.messageIndex = chat.length;
    db.lenAtPlotEnd = chat.length;
    db.plotDoneAt = rel();
});
emitter.on('user_message_rendered', async (id) => {
    // 向量表格：wait gate 在 emit 之后 await 召回（init.ts:1027-1039）
    db.rendered.push({ id, expect: db.messageIndex, ok: id === db.messageIndex });
    if (db.recallMs) await sleep(db.recallMs);
});

const msg = (mes, isUser) => ({ name: isUser ? 'User' : 'AI', is_user: isUser, is_system: false, mes, send_date: 'x', extra: {} });
const primePrevTurn = () => { chat.push(msg('第一句', true), msg('回复一', false)); };

// 直接吃仓库里的源码：.js 在 Node 里默认按 CJS 解析，所以转成 data: URL 再 import。
// data: URL 解析不了相对路径，`from './x.js'` 递归换成它自己的 data URL，其余字节不动。
async function dataUrl(url) {
    let src = await readFile(url, 'utf8');
    const specs = [...new Set([...src.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]))];
    for (const spec of specs) {
        const dep = await dataUrl(new URL(spec, url));
        src = src.split(`'${spec}'`).join(`'${dep}'`);
    }
    return 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
}

const sf = await import(await dataUrl(new URL('../lib/parallel.js', import.meta.url)));
const { setEnabled, state, available } = sf;
// ---------- 断言 + 用例框架 ----------
const results = [];
class Fail extends Error {}
function ok(cond, message) { if (!cond) throw new Fail(message); }
function eq(actual, expected, what) {
    if (actual !== expected) throw new Fail(`${what}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

/** 每个用例开始前彻底复位：关开关 → 还原假拦截器 → 清数据 → 开开关 */
async function reset() {
    try { setEnabled(false); } catch { /* 忽略 */ }
    window[KEY] = fakeInterceptor;
    chat.length = 0;
    textarea = '';
    lc.calls = 0; lc.log.length = 0; lc.injected = ''; lc.sense = ''; lc.captured = null;
    lc.running = false; lc.activeAbort = null; lc.aborts = 0; lc.failOnce = false;
    lc.hang = false; lc.progressBar = false;
    lc.silent = false; lc.noHit = false; lc.onRetrieval = null;
    ctx.extensionPrompts = {};
    previewEl.html = ''; moList.length = 0;
    db.messageIndex = -1; db.rendered.length = 0; db.recallMs = 0; db.plotMs = 0; db.plotDoneAt = 0; db.lenAtPlotEnd = -1;
    state.last = null;
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = false;
    setEnabled(true);
}

/** 酒馆把一句话推进 chat：push → save → MESSAGE_SENT → 渲染 → USER_MESSAGE_RENDERED */
async function stPush(rawText) {
    const mes = ctx.substituteParams(rawText);     // script.js:5823
    const m = msg(mes, true);
    chat.push(m);
    const idx = chat.length - 1;
    await emitter.emit('message_sent', idx);
    await emitter.emit('user_message_rendered', idx);
    return m;
}

/**
 * 走完一次真实发送。
 * plotMs：数据库在 AFTER_COMMANDS 里花多久（LLM / 交火）
 * recallMs：数据库在 USER_MESSAGE_RENDERED 里花多久（向量表格）
 * rewriteInput：数据库在 AFTER_COMMANDS 里把输入框改写成什么（剧情模式）
 */
async function sendTurn({ type = 'normal', text = '', plotMs = 0, recallMs = 0, rewriteInput = null, insertAt = null, abortSink = null } = {}) {
    const t0 = Date.now();
    db.plotMs = plotMs;
    db.recallMs = recallMs;
    textarea = text;
    await emitter.emit('generation_started', type, {}, false);
    if (rewriteInput !== null) textarea = rewriteInput;
    await emitter.emit('generation_after_commands', type, {}, false);
    const textareaText = textarea;
    textarea = '';
    let pushed = null;
    if (textareaText) {
        if (typeof insertAt === 'number') {
            const m = msg(ctx.substituteParams(textareaText), true);
            chat.splice(insertAt, 0, m);
            await emitter.emit('message_sent', insertAt);
            await emitter.emit('user_message_rendered', insertAt);
            pushed = m;
        } else {
            pushed = await stPush(textareaText);
        }
    }
    const abort = (imm) => { if (abortSink) abortSink.push(imm); };
    if (typeof window[KEY] === 'function') {
        await window[KEY](chat.slice(), 4096, abort, type);
    }
    return { totalMs: Date.now() - t0, pushed };
}

function test(group, name, fn) { results.push({ group, name, fn }); }

async function runAll(filter = '') {
    const list = results.filter((t) => !filter || t.name.startsWith(filter) || t.group === filter);
    let failed = 0;
    let lastGroup = '';
    for (const t of list) {
        if (t.group !== lastGroup) { console.log(`\n${t.group}`); lastGroup = t.group; }
        try {
            await t.fn();
            console.log(`  PASS  ${t.name}`);
        } catch (e) {
            failed++;
            console.log(`  FAIL  ${t.name}`);
            console.log(`        ${e instanceof Fail ? e.message : (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e)}`);
        }
    }
    console.log(`\n共 ${list.length} 条，通过 ${list.length - failed}，失败 ${failed}`);
    if (muted.length) console.log(`（期间插件打了 ${muted.length} 条 warn，已静音）`);
    return failed;
}

// =====================================================================
// 正常场景：消息准不准、有没有重叠、chat 有没有被弄脏
// =====================================================================

test('正常场景', 'N1 LLM / 交火：抢跑在数据库之前，query 就是本轮这句话', async () => {
    await reset(); primePrevTurn();
    const { totalMs } = await sendTurn({ text: '第二句', plotMs: 800 });

    eq(lc.calls, 1, 'LoreCodex 真跑次数');
    eq(lc.captured?.mes, '第二句', 'LoreCodex 读到的消息');
    eq(state.last?.via, 'early', '起跑路径');
    ok(state.last.headMs > 700, `提前量应该接近 800ms，实际 ${state.last.headMs}`);
    ok(totalMs < 1000, `总耗时应该被重叠掉，实际 ${totalMs}ms（串行会是 1100+）`);
    // 抢跑发生在这句进 chat 之前 —— 数据库的 AFTER_COMMANDS 还没跑完
    const started = lc.log.find((x) => x.fn === 'retrieval' && x.phase === 'query')?.t || 0;
    ok(started < db.plotDoneAt, `抢跑应该早于数据库跑完（${started} vs ${db.plotDoneAt}）`);
});

test('正常场景', 'N2 抢跑不弄脏 chat，也不污染数据库视野', async () => {
    await reset(); primePrevTurn();
    await sendTurn({ text: '第二句', plotMs: 200 });

    eq(chat.length, 3, '本轮结束后 chat 长度');
    eq(chat[2].mes, '第二句', '最后一条');
    eq(db.lenAtPlotEnd, 2, '数据库在 AFTER_COMMANDS 时看到的 chat 长度（临时消息必须已撤走）');
    eq(db.messageIndex, 2, '数据库记的格号');
    eq(db.rendered[0]?.ok, true, '数据库按格号核对');
    // 全程没有重复楼层
    eq(chat.filter((m) => m.is_user && m.mes === '第二句').length, 1, '重复楼层数');
});

test('正常场景', 'N3 向量表格模式：召回在消息之后，也能重叠', async () => {
    await reset(); primePrevTurn();
    const { totalMs } = await sendTurn({ text: '第二句', recallMs: 800 });

    eq(lc.calls, 1, 'LoreCodex 真跑次数');
    eq(lc.captured?.mes, '第二句', 'LoreCodex 读到的消息');
    ok(totalMs < 1000, `总耗时应该 ≈800ms，实际 ${totalMs}ms`);
    eq(chat.length, 3, 'chat 长度');
});

test('正常场景', 'N4 带宏的消息：抢跑拼的消息与真消息一致', async () => {
    await reset(); primePrevTurn();
    await sendTurn({ text: '{{user}} 抓住 {{char}} 的手', plotMs: 100 });

    eq(lc.captured?.mes, 'User 抓住 AI 的手', 'LoreCodex 读到的消息（宏应已展开）');
    eq(chat[2].mes, 'User 抓住 AI 的手', '酒馆真正入楼的消息');
    eq(lc.captured?.mes, chat[2].mes, '两边必须一模一样');
    eq(lc.captured?.is_user, true, 'is_user');
    eq(lc.captured?.is_system, false, 'is_system');
    eq(lc.captured?.name, 'User', 'name');
});

test('正常场景', 'N5 一轮里拦截器被调两次，也只真跑一次', async () => {
    await reset(); primePrevTurn();
    await sendTurn({ text: '第二句', plotMs: 100 });
    const before = lc.calls;
    // 模拟 lorecodex/ 与 lorecodex.bak/ 两份 manifest 声明同一个拦截器
    await window[KEY](chat.slice(), 4096, () => {}, 'normal');
    eq(before, 1, '第一次调用后的真跑次数');
    eq(lc.calls, 1, '第二次调用不应再真跑');
    eq(lc.injected, 'LORE(第二句)', '注入内容');
});

// =====================================================================
// 分支场景
// =====================================================================

test('分支场景', 'B1 LoreSense 开：让路，等消息入 chat，两趟都读真消息', async () => {
    await reset(); primePrevTurn();
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
    await sendTurn({ text: '第二句', plotMs: 100 });

    eq(lc.calls, 1, '真跑次数');
    eq(state.last?.via, 'sent', '起跑路径');
    eq(lc.captured?.mes, '第二句', '翻书读到的消息');
    eq(lc.sense, 'SENSE(第二句)', '世界书那趟读到的消息');
    eq(state.last?.headMs, 0, '提前量（让路时应该是 0）');
});

test('分支场景', 'B2 剧情模式改写输入框：LoreSense 关 → 用改写前的原话', async () => {
    await reset(); primePrevTurn();
    await sendTurn({ text: '我原本打的话', rewriteInput: '数据库注入后的最终指令', plotMs: 100 });

    eq(lc.calls, 1, '真跑次数');
    eq(lc.captured?.mes, '我原本打的话', '检索用的 query');
    eq(chat[chat.length - 1].mes, '数据库注入后的最终指令', '真正发出去的消息');
    eq(state.last?.via, 'early', '起跑路径');
});

test('分支场景', 'B3 剧情模式改写输入框：LoreSense 开 → 用改写后的最终指令', async () => {
    await reset(); primePrevTurn();
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = true;
    await sendTurn({ text: '我原本打的话', rewriteInput: '数据库注入后的最终指令', plotMs: 100 });

    eq(lc.calls, 1, '真跑次数');
    eq(lc.captured?.mes, '数据库注入后的最终指令', '检索用的 query');
    eq(lc.sense, 'SENSE(数据库注入后的最终指令)', '世界书那趟');
    eq(state.last?.via, 'sent', '起跑路径');
});

test('分支场景', 'B4 重生成：不起跑，交回酒馆正常调用', async () => {
    await reset(); primePrevTurn();
    await sendTurn({ type: 'regenerate', text: '' });

    eq(lc.calls, 1, '真跑次数');
    eq(state.last, null, '不应该有提前记录');
    eq(lc.injected, 'LORE(第一句)', '检索到的是上一句用户消息');
});

test('分支场景', 'B5 消息插到中间（insertAt）：检索用的还是这句话', async () => {
    await reset(); primePrevTurn();
    await sendTurn({ text: '插队的一句', insertAt: 1 });

    eq(lc.calls, 1, '真跑次数');
    eq(lc.captured?.mes, '插队的一句', '检索用的 query');
    eq(chat[chat.length - 1].mes, '回复一', '最后一条不是本轮这句，但本轮这句仍是最新的一条 user');
    eq(chat.length, 3, 'chat 长度');
});

test('分支场景', 'B6 抢跑没拿到输入框内容：回落到 MESSAGE_SENT', async () => {
    await reset(); primePrevTurn();
    await emitter.emit('generation_started', 'normal', {}, false);
    eq(state.last, null, '还没起跑');
    await emitter.emit('generation_after_commands', 'normal', {}, false);
    await stPush('send_if_empty 的默认句');   // 输入框是空的，酒馆自己补一句
    await window[KEY](chat.slice(), 4096, () => {}, 'normal');

    eq(lc.calls, 1, '真跑次数');
    eq(state.last?.via, 'sent', '起跑路径');
    eq(lc.captured?.mes, 'send_if_empty 的默认句', '检索用的 query');
});

test('分支场景', 'B7 中途插一次 quiet 生成：主线这一轮不受影响', async () => {
    await reset(); primePrevTurn();
    await emitter.emit('generation_started', 'normal', {}, false);
    await emitter.emit('generation_after_commands', 'normal', {}, false);
    // 抢跑已经开始（临时消息已撤），这时别的插件来一次 quiet
    await emitter.emit('generation_started', 'quiet', {}, false);
    await emitter.emit('generation_ended', 0);
    await stPush('第二句');
    await window[KEY](chat.slice(), 4096, () => {}, 'normal');

    eq(lc.calls, 1, '真跑次数');
    eq(lc.injected, 'LORE(第二句)', '注入内容');
});

test('分支场景', 'B8 拦截器被别家重新赋值：下一轮自动补回', async () => {
    await reset(); primePrevTurn();
    // 模拟 LoreCodex 重新加载：全局函数被换成一个新的（内容等价）
    window[KEY] = function (...a) { return fakeInterceptor(...a); };
    await sendTurn({ text: '第二句', plotMs: 50 });

    ok(window[KEY].__sfParallel === true, '应该被重新套壳');
    eq(lc.calls, 1, '真跑次数');
    eq(lc.captured?.mes, '第二句', '检索用的 query');
});

// =====================================================================
// 跳过：用户随时可能按「跳过」，按了就必须立刻放行
// =====================================================================

test('分支场景', 'B9 数据库还没跑完就点跳过：壳开始等的时候看见标记，直接放行', async () => {
    await reset(); primePrevTurn();
    lc.hang = true; lc.progressBar = true;
    const p = sendTurn({ text: '第二句', plotMs: 120 });
    await sleep(60);
    // 这会儿数据库还在 AFTER_COMMANDS 里跑，酒馆还没来调拦截器 —— 闸门根本还没架起来。
    // 一次性 resolve 会落空，所以壳必须靠 skipped 这个标记记住「用户说不要了」。
    eq(sf.skipNow(), false, '闸门还没架起来时 skipNow 只留标记');
    const r = await Promise.race([p, sleep(3000).then(() => null)]);
    ok(r, '点了跳过之后这一轮必须放行，不能一直等下去');
    ok(r.totalMs < 800, `不该再等 lore，实际 ${r.totalMs}ms`);
    eq(lc.aborts, 1, '还在飞的那一趟应该被掐掉（进度条在 = 它真的还在跑）');
});

test('分支场景', 'B10 壳正卡在等 lore 时点跳过：闸门立刻放下', async () => {
    await reset(); primePrevTurn();
    lc.hang = true;
    const p = sendTurn({ text: '第二句', plotMs: 0 });
    await sleep(80);              // 已经进 firstPass，正 await 那一趟永不结束的检索
    eq(sf.skipNow(), true, '这时候闸门应该在');
    const r = await Promise.race([p, sleep(3000).then(() => null)]);
    ok(r, '应该立刻放行');
    ok(r.totalMs < 600, `不该再等 lore，实际 ${r.totalMs}ms`);
    // 没有进度条 → 不认识的「在飞」，别乱调一次拦截器（会白起一趟新检索）
    eq(lc.aborts, 0, '没有进度条时不该调 cancelInFlight');
});

test('分支场景', 'B11 跳过是持久的：同一轮后面的调用也不会再等', async () => {
    await reset(); primePrevTurn();
    lc.hang = true;
    const p = sendTurn({ text: '第二句', plotMs: 0 });
    await sleep(60);
    sf.skipNow();
    await Promise.race([p, sleep(3000)]);
    // 酒馆同一轮里可能再调一次拦截器（真实 script.js:4505 只调一次，
    // 但别的插件也会转发）。跳过之后不该又被拖住
    const t0 = Date.now();
    await Promise.race([
        window[KEY](chat.slice(), 4096, () => {}, 'normal'),
        sleep(3000),
    ]);
    ok(Date.now() - t0 < 500, `第二次调用也不该等，实际 ${Date.now() - t0}ms`);
});

// =====================================================================
// 检索预算：读到了就跟着它走，读不到宁可不判超时
// =====================================================================

test('预算探测', 'P1 读到 90 秒：判据 88 秒、兜底 100 秒', async () => {
    const d = sf.__setLoreBudgetForTest(90000);
    eq(d.silent, 88000, '静默超时判据');
    eq(d.guard, 100000, '兜底放行');
});

test('预算探测', 'P2 读不到（它改了常量 / 改了路径 / 离线）：时间兜底放宽到 3 分钟', async () => {
    const d = sf.__setLoreBudgetForTest(0);
    // v2.3.5 这里曾是 Infinity（永不判超时），结果「它 90 秒静默放弃、我们报成功」。
    // v2.3.9 退回 88 秒，但那还是短：它要是把上限调大（120 秒），110 秒才跑完的会被误杀。
    // 现在真正的判据换成了「它的结果面板有没有被写过」（见 P4/P7），
    // 所以时间这个兜底可以放宽 —— 它得比任何一次正常检索都长才配叫兜底。
    eq(d.silent, 180000, '未知预算时的时间兜底 = 3 分钟');
    eq(d.guard, 300000, '真卡死了还是得放行，不能把酒馆永远转下去');
    sf.__setLoreBudgetForTest(0);
});

test('预算探测', 'P3 未知预算下长检索照样算成功（不误杀）', async () => {
    sf.__setLoreBudgetForTest(0);
    await reset(); primePrevTurn();
    await sendTurn({ text: '第二句', plotMs: 50 });
    eq(state.last?.ok, true, '这一轮应该算成功');
    sf.__setLoreBudgetForTest(0);
});

test('预算探测', 'P4 撞了 90 秒 + 槽位空 + 面板没被写过 → 必须判失败（哪怕读不到预算）', async () => {
    sf.__setLoreBudgetForTest(0);          // 模拟「读不到预算」
    ctx.extensionPrompts = {};
    // 没写过 = 它压根没走到收尾（abort 分支在写 snapshot 之前就 return 了）
    const msg = sf.__silentTimeoutForTest(90000, false);
    ok(msg, '90 秒 + 槽位空 + 面板没被写过，必须认出来 —— 这跟读没读到预算无关');
    ok(/没有典籍/.test(msg), `原因要写清楚，实际：${msg}`);
    sf.__setLoreBudgetForTest(0);
    delete ctx.extensionPrompts;
});

test('预算探测', 'P7 面板被写过（「跳过注入」也算写过）→ 是真没命中，不许判超时', async () => {
    sf.__setLoreBudgetForTest(0);          // 故意用「读不到预算」，证明这条不靠时间
    ctx.extensionPrompts = {};
    eq(sf.__silentTimeoutForTest(90000, true), '',
        '写过 = 它写回了本次结果（哪怕是「跳过注入」）→ 真没命中，不是超时');
    eq(sf.__silentTimeoutForTest(600000, true), '', '跑再久也一样');
    sf.__setLoreBudgetForTest(0);
    delete ctx.extensionPrompts;
});

test('预算探测', 'P5 槽位里有东西 → 跑多久都算成功（不误判）', async () => {
    sf.__setLoreBudgetForTest(90000);
    ctx.extensionPrompts = { lorecodex_context: { value: '【典籍】某段正文' } };
    eq(sf.__silentTimeoutForTest(200000), '', '注入了东西就不是超时');
    ctx.extensionPrompts = { lorecodex_context: { value: '   ' } };
    ok(sf.__silentTimeoutForTest(200000), '全是空白等于没注入');
    delete ctx.extensionPrompts;
    sf.__setLoreBudgetForTest(0);
});

test('预算探测', 'P6 短跑 + 槽位空 → 不当超时（没命中而已）', async () => {
    sf.__setLoreBudgetForTest(0);
    ctx.extensionPrompts = {};
    eq(sf.__silentTimeoutForTest(30000), '', '30 秒没命中不是超时');
    eq(sf.__silentTimeoutForTest(87000), '', '时间兜底放宽到 3 分钟了，87 秒更不算');
    ok(sf.__silentTimeoutForTest(180000), '到时间兜底才算');
    // 几秒就返回的：多半是「没输入 / 被停用」，它压根没跑起来 —— 就算面板没写过也不判
    eq(sf.__silentTimeoutForTest(1200, false), '', '1.2 秒的空槽位不是超时');
    sf.__setLoreBudgetForTest(0);
    delete ctx.extensionPrompts;
});

// =====================================================================
// 异常场景
// =====================================================================

test('异常场景', 'E1 提前跑异步抛错：回退重跑一次，最终注入正常', async () => {
    await reset(); primePrevTurn();
    lc.failOnce = true;
    await sendTurn({ text: '第二句', plotMs: 50 });

    eq(lc.calls, 2, '真跑次数（失败一次 + 重跑一次）');
    eq(lc.injected, 'LORE(第二句)', '最终注入');
    eq(chat.length, 3, 'chat 长度');
});

test('异常场景', 'E2 提前跑同步抛错：同样回退重跑', async () => {
    await reset(); primePrevTurn();
    let n = 0;
    function syncThrower(c, cs, abort, type) {
        n++;
        if (n === 1) throw new Error('同步炸');
        return fakeInterceptor(c, cs, abort, type);
    }
    setEnabled(false);
    window[KEY] = syncThrower;
    setEnabled(true);
    await sendTurn({ text: '第二句', plotMs: 50 });

    eq(n, 2, '调用次数（同步炸一次 + 重跑一次）');
    eq(lc.calls, 1, '真跑次数');
    eq(lc.injected, 'LORE(第二句)', '最终注入');
});

test('异常场景', 'E3 LoreCodex 没加载：不崩，只是不提前', async () => {
    await reset();
    setEnabled(false);
    delete window[KEY];
    setEnabled(true);                       // 应该只 warn，不抛
    eq(available(), false, 'available()');
    primePrevTurn();
    textarea = '第二句';
    await emitter.emit('generation_started', 'normal', {}, false);
    await emitter.emit('generation_after_commands', 'normal', {}, false);
    await stPush('第二句');                  // 没有拦截器可调，这一步不应抛
    eq(chat.length, 3, 'chat 长度');
    eq(state.last, null, '不应该有提前记录');
});

test('异常场景', 'E4 按停止：abort(true) 递进去，且不重复检索', async () => {
    await reset(); primePrevTurn();
    const aborts = [];
    const p = sendTurn({ text: '第二句', plotMs: 50, abortSink: aborts });
    await sleep(60);
    await emitter.emit('generation_stopped', {});
    await p;
    await sleep(350);

    ok(aborts.includes(true), 'abort(true) 应该被调用');
    eq(lc.calls, 1, '真跑次数');
});

test('异常场景', 'E5 chat 为空 + 拿不到消息：不崩', async () => {
    await reset();
    await emitter.emit('generation_started', 'normal', {}, false);
    await emitter.emit('generation_after_commands', 'normal', {}, false);
    eq(chat.length, 0, 'chat 仍为空');
    eq(state.last, null, '没有起跑');
});

test('异常场景', 'E6 getContext 抛错：不把生成流程搞崩', async () => {
    await reset(); primePrevTurn();
    const real = window.SillyTavern.getContext;
    window.SillyTavern.getContext = () => { throw new Error('context 炸了'); };
    let threw = false;
    try {
        await emitter.emit('generation_started', 'normal', {}, false);
    } catch { threw = true; }
    window.SillyTavern.getContext = real;
    eq(threw, false, 'emit 不应该把异常抛出去');
});

test('异常场景', 'E7 关掉开关：完全还原，不再提前', async () => {
    await reset(); primePrevTurn();
    setEnabled(false);
    ok(window[KEY].__sfParallel !== true, '全局函数应该还原');
    ok(window[KEY] === fakeInterceptor, '应该还原成原来的函数');
    textarea = '第二句';
    await emitter.emit('generation_started', 'normal', {}, false);
    await emitter.emit('generation_after_commands', 'normal', {}, false);
    await stPush('第二句');
    eq(state.last, null, '不应该有提前记录');
    eq(lc.calls, 0, '关掉后不该被提前调用');
});

test('异常场景', 'E8 提前那一发撞 90 秒静默返回 → 当场判失败，绝不重跑一遍', async () => {
    await reset(); primePrevTurn();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.silent = true;                              // 清空注入位、正常返回
    lc.onRetrieval = () => { clock += 90000; };    // 检索自己跑了 90 秒
    try {
        const evs = [];
        const off = sf.onEvent((e) => evs.push(e));
        const r = await sendTurn({ text: '撞上限的那一句' });
        off();

        eq(lc.calls, 1, '撞了上限就别再跑一遍 —— 重跑只会再等一个 90 秒');
        eq(lc.injected, '', '槽位是空的，这一轮没有典籍');
        const settled = evs.find((e) => e.kind === 'lore-settled');
        ok(!!settled, '提前那发自己结束时就要报一次');
        eq(settled.ok, false, '落地时就得认出静默超时，不能先报绿');
        const first = evs.find((e) => e.kind === 'lore-first');
        eq(first.ok, false, '壳里也要判失败');
        ok(/90 秒/.test(String(first.err || '')), `原因要说清是它的上限：${first.err}`);
        ok(r.totalMs < 3000, '不该再等第二趟');
    } finally {
        globalThis.performance = real;
    }
});

test('异常场景', 'E9 跑满 90 秒但槽位真有东西 → 成功，不许误杀', async () => {
    await reset(); primePrevTurn();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.onRetrieval = () => { clock += 90000; };    // 慢，但检索到了东西
    try {
        const evs = [];
        const off = sf.onEvent((e) => evs.push(e));
        const r = await sendTurn({ text: '慢但有结果' });
        off();

        eq(lc.calls, 1, '跑完了就不用再跑');
        ok(lc.injected, '槽位里应该有典籍');
        const settled = evs.find((e) => e.kind === 'lore-settled');
        eq(settled.ok, true, '槽位有东西就不是超时');
        const first = evs.find((e) => e.kind === 'lore-first');
        eq(first.ok, true, '壳里也该算成功');
        ok(r.totalMs < 3000, '不该再等第二趟');
    } finally {
        globalThis.performance = real;
    }
});

test('异常场景', 'E10 进度条被摘掉就该去看结果，不陪着永远不落地的 promise 干等', async () => {
    await reset(); primePrevTurn();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    // LoreSense 那一趟挂着 → 拦截器的 promise 永远不落地。
    // 但翻书那趟结束了，进度条会被 finally 摘掉 —— 那就是「该看结果了」的信号。
    lc.hang = true;
    lc.progressBar = true;
    // 先把假钟推到 90 秒，再让进度条在「已经被看见过一次」之后被摘掉
    // （轮询 500ms 一次，真实里它活满 90 秒，不用操心这个）
    setTimeout(() => { clock += 90000; }, 100);
    setTimeout(() => { lc.progressBar = false; }, 700);
    try {
        const evs = [];
        const off = sf.onEvent((e) => evs.push(e));
        const r = await sendTurn({ text: 'LoreSense 挂着的那一轮' });
        off();

        eq(lc.calls, 1, '只跑了这一趟');
        eq(lc.injected, '', '槽位是空的');
        const first = evs.find((e) => e.kind === 'lore-first');
        ok(!!first, '得有个结论');
        eq(first.ok, false, '槽位空 + 面板没动 = 被掐掉了');
        ok(/90 秒|掐掉/.test(String(first.err || '')), `原因要写清楚：${first.err}`);
        // 关键：不能等到 3 分钟的时间兜底
        ok(r.totalMs < 3000, `进度条一没就该收手，实际等了 ${r.totalMs}ms`);
    } finally {
        globalThis.performance = real;
    }
});

test('异常场景', 'E11 进度条还在（翻书那趟真的还在跑）→ 不许提前认输', async () => {
    await reset(); primePrevTurn();
    lc.hang = true;
    lc.progressBar = true;      // 一直在，没人摘
    const p = sendTurn({ text: '真的还在跑' });
    await sleep(1200);          // 轮询 500ms 一次，给它几拍
    eq(lc.progressBar, true, '进度条还在');
    const settledEarly = await Promise.race([p.then(() => true), sleep(50).then(() => false)]);
    eq(settledEarly, false, '进度条还在的时候不该有结论');
    sf.skipNow();               // 别真等 3 分钟
    await Promise.race([p, sleep(3000)]);
});

test('异常场景', 'E13 连续两轮「跳过注入」、面板 HTML 一模一样 → 都不许判失败', async () => {
    await reset(); primePrevTurn();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.noHit = true;
    // 两轮都跑 60 秒、都写「跳过注入」，渲染出来的 HTML 一个字都不差。
    // 如果判据是「比 innerHTML 前后差」，第二轮就会被当成「没写过」→ 假失败。
    // 真实代码里那行摘要是 `${took_ms}ms · ${turns}轮`，服务端不给这两个数时确实会一模一样。
    lc.onRetrieval = () => { clock += 60000; };
    try {
        const runs = [];
        for (const text of ['第一轮没命中', '第二轮也没命中']) {
            const evs = [];
            const off = sf.onEvent((e) => evs.push(e));
            await sendTurn({ text });
            off();
            runs.push(evs.find((e) => e.kind === 'lore-first'));
        }
        eq(previewEl.html, '<span class="lorecodex-pill skip">跳过注入</span>', '两轮写的是同一份 HTML');
        eq(runs[0].ok, true, '第一轮：跳过注入不是失败');
        eq(runs[1].ok, true, '第二轮：内容一样也照样算「写过」，不能判失败');
        eq(runs[1].err, '', '不该有任何失败原因');
    } finally {
        globalThis.performance = real;
    }
});

test('异常场景', 'E12 面板被写过 → 慢检索也算成功，不许误杀', async () => {
    await reset(); primePrevTurn();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.noHit = true;                               // 真没命中：槽位空，但面板会写「跳过注入」
    lc.onRetrieval = () => { clock += 200000; };   // 慢得离谱（远超 3 分钟兜底）
    try {
        const evs = [];
        const off = sf.onEvent((e) => evs.push(e));
        await sendTurn({ text: '慢但没命中' });
        off();
        const first = evs.find((e) => e.kind === 'lore-first');
        eq(first.ok, true, '面板写了「跳过注入」= 真没命中，不是超时');
    } finally {
        globalThis.performance = real;
    }
});

// =====================================================================
const filter = process.argv[2] || '';
const failed = await runAll(filter);
process.exit(failed ? 1 : 0);
