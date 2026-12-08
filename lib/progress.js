/**
 * 数据库 / LoreCodex：进度浮层 + 接管弹窗 + 失败重试 + 一键停止。
 *
 * 只盯两家，都靠「套壳」实现（ST 在 runGenerationInterceptors 里每次调用时
 * 才去 globalThis 上取函数，所以换掉全局名就能接管）：
 *   - vectors_rearrangeChat          → 数据库（向量检索）
 *   - loreCodexGenerateInterceptor   → LoreCodex
 *
 * 状态：等待 → 执行中（秒数实时跳）→ 完成 / 失败 / 已停止
 *
 * 三件事：
 *   1. 弹窗接管：这两家都把自己的异常 catch 掉了，只会 toastr 一下。
 *      生成期间把它们的 toast 全部吞掉，转成浮层上的红点 —— 顺便，这个
 *      toast 也是「它失败了」的唯一可靠信号。
 *   2. 失败处理：真抛错 / 超时 / 吞掉异常但弹了 toast，都算失败。
 *      这时酒馆那一步先别放行，浮层给「重试 / 跳过 / 停止」。
 *   3. 停止：点浮层右上角的 ✕（或酒馆自己的停止按钮）→ 两家的状态立刻
 *      变「已停止」，并且调 abort(true) 让酒馆跳过剩下的拦截器、
 *      这一轮消息**不发送**。
 *
 * 两家都不往 chat 数组里塞消息（Vector 是**移走**被检索到的消息再写成提示词
 * 槽位，LoreCodex 完全不碰数组、只写自己的槽位），所以谁先算完都不冲突。
 *
 * 所有回调都包了 try/catch：这里出错最多是浮层不显示，绝不能让生成挂掉。
 */

const LOG = '[SceneForge/progress]';
const HUD_ID = 'sf_pg';
/** 超过这么久还没结束 = 卡住了，给用户重试的机会（放 state 里方便调/测） */
const STUCK_MS = 45000;
/** 成功后浮层再留一下，让用户看见「完成」 */
const HIDE_OK_MS = 1400;
/** 失败后等用户选，最多等这么久就自动跳过（防止人走开了生成一直挂着） */
const ASK_TIMEOUT_MS = 90000;

/**
 * 这两家的 toast 特征。宁可宽一点 —— 生成期间它们弹的每一句都是噪音，
 * 而漏掉一句就会前功尽弃（用户看到的就是「没接管」）。
 * 覆盖：
 *   向量：'Vector Storage' / 'Vectorization aborted|failed|partial' /
 *         'Failed to vectorize file' / 'Ingesting file ...' / 'WebLLM ...'
 *   Lore：'LoreCodex 检索失败: ...' / 'LoreCodex ...'
 */
const TOAST_MATCH = /vector\s*storage|vectoriz|vectoriz(e|ing)|webllm|lore\s*codex|树检索|向量|书库/i;

const TARGETS = [
    { id: 'db', key: 'vectors_rearrangeChat', label: '数据库', ext: 'vectors' },
    { id: 'lore', key: 'loreCodexGenerateInterceptor', label: 'LoreCodex', ext: 'lorecodex' },
];

export const state = {
    installed: false,
    /** 「并发」开关：LoreCodex 提前到 generation_started 起跑 */
    parallel: false,
    /** 上一轮 LoreCodex 提前了多久（毫秒） */
    headMs: 0,
    /** 多久没结束算卡住 */
    stuckMs: STUCK_MS,
    /** 这一轮被用户停了 */
    stopping: false,
};

const items = new Map();
let es = null;
let el = null;
let ticker = 0;
let hideTimer = 0;
let askPending = null;
/** 失败问询的串行链：两家同时挂时一格一格问 */
let askChain = Promise.resolve();
let generating = false;
/** 酒馆发给拦截器的 abort 回调，停止时用它把这一轮掐掉 */
let runAbort = null;
/** 一次性的「停止闸门」，让还在 await 的 tracked() 立刻醒过来 */
let stopGate = null;
/** 这一轮的去重表：chat 数组 → (拦截器 id → 那一次的 promise) */
let runSlots = new WeakMap();

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctxOf = () => window.SillyTavern.getContext();
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

// ── 安装 ────────────────────────────────────────────────────────────────────

export function install() {
    const eventSource = ctxOf()?.eventSource;
    if (!eventSource?.on) return;
    es = eventSource;
    for (const t of TARGETS) {
        if (!items.has(t.id)) {
            items.set(t.id, {
                ...t,
                state: 'idle', ms: 0, err: '', toastErr: '',
                t0: 0, earlyAt: 0, timer: 0, early: null, orig: null,
                found: false, off: false,
            });
        }
    }
    if (!state.installed) {
        es.on('generation_started', onStarted);
        es.on('generate_after_data', onEnded);
        es.on('generation_ended', onEnded);
        // 用户点了酒馆自己的停止按钮：把两家一起停掉，并且别再往下发消息
        es.on('generation_stopped', onStopped);
        window.addEventListener('resize', place);
        // 酒馆的停止按钮在拦截器阶段是隐藏的，但真点到了也要认
        document.addEventListener('click', (ev) => {
            if (ev.target?.closest?.('#mes_stop, .mes_stop')) requestStop(true);
        }, true);
        state.installed = true;
    }
    // 弹窗接管从加载那一刻就生效，不依赖设置面板有没有注入成功
    hookToastr();
    for (const t of items.values()) wrap(t);
    retryWrap();
}

/**
 * 别家扩展可能比我们加载得晚（面板初始化时全局函数还没定义），
 * 先盯 15 秒，出现了就套上。
 */
function retryWrap(n = 0) {
    if (n > 30 || [...items.values()].every((t) => t.found)) return;
    setTimeout(() => {
        for (const t of items.values()) wrap(t);
        retryWrap(n + 1);
    }, 500);
}

export function setParallel(v) {
    state.parallel = !!v;
}

/** 两家里有几家真的在（扩展被停用就没有全局函数） */
export function available() {
    const out = {};
    for (const t of items.values()) out[t.id] = !!t.found && !t.off;
    return out;
}

export function uninstall() {
    for (const t of items.values()) {
        if (t.orig && window[t.key]?.__sfProgress) window[t.key] = t.orig;
    }
}

/** 扩展被停用时全局函数可能还在，但酒馆根本不会调它 —— 别显示成「等待」 */
function isDisabled(t) {
    const list = ctxOf()?.extensionSettings?.disabledExtensions;
    return Array.isArray(list) && list.includes(t.ext);
}

function wrap(t) {
    const fn = window[t.key];
    if (typeof fn !== 'function') { t.found = false; return false; }
    t.found = true;
    t.off = isDisabled(t);
    // 已经被我们套过：把原函数找回来，别套两层
    if (fn.__sfProgress) { t.orig = fn.__sfOrig || t.orig; return true; }
    t.orig = fn;
    const wrapped = function (chat, contextSize, abort, type) {
        try {
            return tracked(t, chat, contextSize, abort, type);
        } catch (err) {
            console.warn(LOG, `${t.label} 进度跟踪出错，直接放行`, err);
            return fn(chat, contextSize, abort, type);
        }
    };
    wrapped.__sfProgress = true;
    wrapped.__sfOrig = fn;
    window[t.key] = wrapped;
    return true;
}

// ── 一轮的生命周期 ──────────────────────────────────────────────────────────

function onStarted(type, _params, dryRun) {
    if (dryRun) return;
    // 同一轮可能被触发两次（Generate() 自己会 emit 一次，外面再 emit 就重复了），
    // 重复触发不能把已经跑起来的状态清掉，否则会二次起跑、HUD 闪回「等待」
    if (generating && !state.stopping) return;
    generating = true;
    hookToastr();
    // 别家扩展可能比我们加载得晚，每轮开头再套一次
    for (const t of items.values()) wrap(t);
    for (const t of items.values()) {
        clearTimeout(t.timer);
        t.state = t.found && !t.off ? 'wait' : 'off';
        t.ms = 0;
        t.err = '';
        t.toastErr = '';
        t.early = null;
        t.earlyAt = 0;
    }
    state.headMs = 0;
    state.stopping = false;
    stopGate = null;
    runSlots = new WeakMap();
    runAbort = null;
    // 注意：这里不 show()。等真的有一家跑起来再出现，
    // 免得每次生成都先闪一个「等待」出来（那正是之前让人困惑的「排队」）。
    if (state.parallel) startEarly(items.get('lore'), type);
}

function onEnded() {
    generating = false;
    // 这一轮要是异常结束了（还有人在等用户选），别把生成挂死
    const fn = askPending;
    askPending = null;
    fn?.('skip');
    // 这一轮酒馆没调用的（停用了 / 提前结束），别让它一直停在「等待」
    for (const t of items.values()) {
        if (t.state === 'wait') { t.state = 'off'; }
    }
    const failed = [...items.values()].some((t) => t.state === 'error');
    render();
    if (failed) { show(); return; } // 失败就留在最下面等用户处理
    hideSoon(HIDE_OK_MS);
}

function onStopped() {
    generating = false;
    requestStop(true);
    hideSoon(400);
}

/**
 * 停掉这一轮：两家标「已停止」，等着的 ask 立刻收工，
 * 并且调 abort(true) —— 酒馆的 runGenerationInterceptors 看到这个标记会
 * 直接 break 掉剩下的拦截器，Generate() 随即 return，**消息不会发出去**。
 *
 * @param {boolean} native 是不是酒馆自己的停止按钮触发的（避免回头再调它）
 */
function requestStop(native) {
    if (state.stopping) return;
    state.stopping = true;
    for (const t of items.values()) {
        if (t.state === 'run' || t.state === 'wait') t.state = 'stop';
    }
    const fn = askPending;
    askPending = null;
    fn?.('stop');
    armStopGate().res('stop');
    try { runAbort?.(true); } catch (_) { /* 没有就说明酒馆还没轮到我们 */ }
    if (!native) {
        // 还在拦截器阶段的话 stopGeneration 其实没按钮可点，这里只是兜底：
        // 万一浮层是在流式阶段被点的，把酒馆那边也收干净。
        try { ctxOf().stopGeneration?.(); } catch (_) { /* 忽略 */ }
    }
    render();
}

// ── 弹窗接管 ────────────────────────────────────────────────────────────────

/**
 * 把这两家的 toastr 全部接过来。
 *
 * 拦掉不是为了藏错：它们弹出来的时候浮层上已经有红点了，再弹一次纯属噪音。
 * 更关键的是，两家都把自己的异常 catch 掉了（不会抛给我们），
 * 所以这个 toast 是「它失败了」的唯一可靠信号 —— 吞掉的同时记下来。
 */
function hookToastr() {
    const t = window.toastr;
    if (!t || t.__sfProgress) return;
    for (const kind of ['error', 'warning', 'info', 'success']) {
        const orig = t[kind];
        if (typeof orig !== 'function') continue;
        t[kind] = function (msg, title, opts) {
            if (generating && TOAST_MATCH.test(`${msg || ''} ${title || ''}`)) {
                console.info(LOG, '拦下弹窗：', title || '', msg || '');
                if (kind !== 'success') noteFailure(msg, title);
                return undefined;
            }
            return orig.call(this, msg, title, opts);
        };
    }
    t.__sfProgress = true;
}

function noteFailure(msg, title) {
    const text = `${msg || ''} ${title || ''}`;
    const t = /lore\s*codex|树检索/i.test(text) ? items.get('lore') : items.get('db');
    if (!t || t.state !== 'run') return; // 不是这一轮跑出来的，别赖在它头上
    t.toastErr = String(msg || title || '失败').replace(/<[^>]+>/g, '').trim().slice(0, 90);
}

// ── 执行 ────────────────────────────────────────────────────────────────────

/** 并发开关：把 LoreCodex 提前拉起来，和世界书 / 向量召回重叠 */
function startEarly(t, type) {
    if (!t || !t.found || t.off || typeof t.orig !== 'function') return;
    const chat = Array.isArray(ctxOf()?.chat) ? ctxOf().chat : [];
    if (!chat.length) return;
    t.earlyAt = now();
    t.early = attempt(t, { chat, size: 8192, abort: () => {}, type });
}

async function tracked(t, chat, contextSize, abort, type) {
    if (typeof t.orig !== 'function') return undefined;
    // 已经被停掉了：告诉酒馆「跳过剩下的」，别发消息
    if (state.stopping) { try { abort?.(true); } catch (_) { /* 忽略 */ } return undefined; }
    runAbort = abort;

    // 同一轮里同一个拦截器可能被调用两次 —— 最常见的原因是装了两个同名的
    // 扩展目录（比如 lorecodex 和 lorecodex.bak.xxx），两个 manifest 都声明了
    // 同一个 generate_interceptor，酒馆就会连着调两遍。
    // 这里按「这一轮的 chat 数组 + 拦截器」去重，第二遍直接复用第一遍的结果，
    // 免得同一个检索白跑两次（还多花一次 LLM 钱）。
    let slot = runSlots.get(chat);
    if (!slot) { slot = new Map(); runSlots.set(chat, slot); }
    let p = slot.get(t.id);
    if (!p) {
        p = runOne(t, chat, contextSize, abort, type);
        slot.set(t.id, p);
    }

    // ── 并发 ──
    // 酒馆的循环是串行的：`for (...) await interceptor(...)`。第一家的 wrapper
    // 只要还堵着，第二家就永远轮不到，所谓「并发」就成了假的。
    //
    // 规则：**等所有别家都已经被调用过的那一家，才负责等结果**；在那之前的
    // 调用一律先放行（活已经在跑了），让酒馆接着去调下一家。
    //   [lore, db]        → lore 先放行，db 等齐
    //   [db, lore]        → db 先放行，lore 等齐
    //   [lore, lore, db]  → 前两次放行，db 等齐（重复的扩展目录也不会卡住）
    //   只有一家          → 没有别家，自己等自己
    // 提示词是在整个循环之后才组装的，所以最后一家返回时两家的槽位都写好了。
    const others = [...items.values()].filter((x) => x !== t && x.found && !x.off);
    const lastOne = others.length === 0 || others.every((o) => slot.has(o.id));
    if (state.parallel && !lastOne) {
        return undefined;
    }

    const waits = [p];
    for (const o of others) {
        const op = slot.get(o.id);
        if (op) waits.push(op);
    }

    const res = await Promise.race([Promise.all(waits), armStopGate().p]);
    if (res === 'stop' || state.stopping) {
        try { abort?.(true); } catch (_) { /* 忽略 */ }
    }
    return undefined;
}

/** 真正跑一家（去重之后只会跑一次） */
async function runOne(t, chat, contextSize, abort, type) {
    if (t.early) state.headMs = Math.round(now() - t.earlyAt);
    const args = { chat, size: contextSize, abort, type };
    if (!t.early) t.early = attempt(t, args);

    let ok = await t.early;
    t.early = null;

    // 失败 → 先不放行，等用户选
    while (!state.stopping && ok !== true) {
        const act = await ask(t);
        if (act === 'retry') {
            try { abort?.(true); } catch (_) { /* 让卡住那次自己退 */ }
            await sleep(150);
            ok = await attempt(t, args);
            // LoreCodex 有「正在跑就中止旧的、立刻返回」的保护，重试要再补一次才真的重跑
            if (ok === true && t.ms < 250 && !state.stopping) {
                await sleep(400);
                ok = await attempt(t, args);
            }
            continue;
        }
        if (act === 'stop') { requestStop(false); break; }
        t.state = 'skip';
        render();
        return false;
    }
    return ok;
}

function armStopGate() {
    if (!stopGate) {
        let res = null;
        const p = new Promise((r) => { res = r; });
        stopGate = { p, res };
    }
    return stopGate;
}

function attempt(t, args) {
    t.state = 'run';
    t.t0 = now();
    t.err = '';
    t.toastErr = '';
    show();
    render();
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok, err) => {
            if (settled) return;
            settled = true;
            clearTimeout(t.timer);
            // 它自己把异常吃掉了，但弹了 toast —— 那就是失败了
            if (ok && t.toastErr) { ok = false; err = new Error(t.toastErr); }
            t.ms = Math.round(now() - t.t0);
            if (state.stopping) {
                t.state = 'stop';
                t.err = '';
                render();
                resolve('stop');
                return;
            }
            t.state = ok ? 'ok' : 'error';
            t.err = ok ? '' : String(err?.message || err || '失败');
            render();
            resolve(ok);
        };
        t.timer = setTimeout(() => finish(false, new Error('超时')), state.stuckMs || STUCK_MS);
        Promise.resolve()
            .then(() => t.orig(args.chat, args.size, args.abort, args.type))
            .then(() => finish(true), (e) => finish(false, e));
    });
}

/**
 * 问用户：重试 / 跳过 / 停止。
 *
 * 两家同时失败时必须**排队**：只有一格浮层，后一个不能把前一个顶掉
 * （否则第一个失败项会被直接判成「已跳过」，用户根本没机会重试）。
 */
function ask(t) {
    const go = () => new Promise((resolve) => {
        if (state.stopping) { resolve('stop'); return; }
        show();
        el?.classList.add('has-error');
        el?.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.toggle('is-current', n.dataset.id === t.id));
        place();
        let done = false;
        const settle = (act) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (askPending === settle) askPending = null;
            el?.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.remove('is-current'));
            resolve(act);
        };
        const timer = setTimeout(() => settle('skip'), ASK_TIMEOUT_MS);
        askPending = settle;
    });
    const p = askChain.then(go, go);
    askChain = p.then(() => {}, () => {});
    return p;
}

// ── 浮层 ────────────────────────────────────────────────────────────────────

function ensureEl() {
    if (el && document.body.contains(el)) return el;
    const box = document.createElement('div');
    box.id = HUD_ID;
    box.className = 'sf-pg';
    box.innerHTML = `
        <div class="sf-pg-row">
            ${[...items.values()].map((t) => `
                <span class="sf-pg-item" data-id="${t.id}" data-state="idle">
                    <i class="sf-pg-dot"></i>
                    <b class="sf-pg-name">${t.label}</b>
                    <em class="sf-pg-val">—</em>
                </span>`).join('')}
            <button type="button" class="sf-pg-x" data-act="stop" title="停止这一轮，消息不发送">✕</button>
        </div>
        <div class="sf-pg-acts">
            <button type="button" class="menu_button sf-pg-btn" data-act="retry">重试</button>
            <button type="button" class="menu_button sf-pg-btn" data-act="skip">跳过</button>
            <button type="button" class="menu_button sf-pg-btn sf-pg-btn-stop" data-act="stop">停止</button>
        </div>`;
    box.addEventListener('click', (ev) => {
        const btn = ev.target?.closest?.('[data-act]');
        if (!btn) return;
        ev.preventDefault();
        ev.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'stop' && !askPending) { requestStop(false); return; }
        const fn = askPending;
        askPending = null;
        box.classList.remove('has-error');
        box.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.remove('is-current'));
        place();
        fn?.(act);
    });
    document.body.appendChild(box);
    el = box;
    return box;
}

function render() {
    if (!el) return;
    const list = [...items.values()];
    for (const t of list) {
        const node = el.querySelector(`.sf-pg-item[data-id="${t.id}"]`);
        if (!node) continue;
        node.dataset.state = t.state;
        node.querySelector('.sf-pg-val').textContent = labelOf(t);
        node.title = tipOf(t);
    }
    el.classList.toggle('has-error', list.some((t) => t.state === 'error'));
    el.classList.toggle('is-live', list.some((t) => t.state === 'run' || t.state === 'wait'));
}

/** 浮层上一格就那么大，把错误折成几个字，全文放 title 里 */
function shortErr(msg) {
    const s = String(msg || '').replace(/<[^>]+>/g, '').trim();
    if (!s) return '失败';
    if (/连接|connect|502|503|504|timeout|超时|ECONN|Failed to fetch/i.test(s)) return '连不上服务';
    if (/aborted|interceptor/i.test(s)) return '检索出错';
    if (/失败|failed|error/i.test(s)) return '检索失败';
    return s.length > 10 ? `${s.slice(0, 10)}…` : s;
}

function labelOf(t) {
    switch (t.state) {
        case 'wait': return '等待';
        case 'run': return `执行中 ${secs(now() - t.t0)}`;
        case 'ok': return `完成 ${secs(t.ms)}`;
        case 'error': return `失败 · ${shortErr(t.err)}`;
        case 'stop': return '已停止';
        case 'skip': return '已跳过';
        case 'off': return '未参与';
        default: return '—';
    }
}

function tipOf(t) {
    switch (t.state) {
        case 'error': return t.err || '失败';
        case 'wait': return '酒馆还没轮到它（前面的拦截器还在跑）';
        case 'off': return '这一轮酒馆没调用它：扩展被停用了，或这一轮提前结束';
        case 'stop': return '已停止，这一轮消息不会发送';
        default: return '';
    }
}

/**
 * 固定在顶栏（菜单栏）下面。
 *
 * 之前贴在输入框上沿，手机上键盘弹起 / 输入框换行变高时浮层会跟着上下跳，
 * 而且正好压住刚发出去的消息。现在改成钉在顶部：位置只跟菜单栏有关，不动。
 *
 * 用 top 不用 bottom：酒馆给 <html> 加了 transform（而且 html 高度是 0），
 * 于是 fixed 的包含块变成那个 0 高的盒子，`bottom: 0` 会跑到屏幕外面去。
 * top 相对那个盒子的顶边算，反而正好等于视口坐标。
 */
function place() {
    if (!el) return;
    const bar = document.getElementById('top-bar') || document.getElementById('top-settings-holder');
    const box = bar?.getBoundingClientRect?.();
    // 顶栏被收起（手机滚动时 display:none / 高度 0）就退回贴着视口顶部
    const bottom = box && box.height > 0 ? box.bottom : 0;
    el.style.top = `${Math.max(6, Math.round(bottom) + 8)}px`;

    // 桌面上左侧有书架栏，居中要相对聊天区（#sheld），不然会飘到分界线上
    const shell = document.getElementById('sheld');
    const s = shell?.getBoundingClientRect?.();
    el.style.left = s && s.width > 120 ? `${Math.round(s.left + s.width / 2)}px` : '50%';
}

function show() {
    ensureEl();
    place();
    el.classList.add('is-on');
    document.body.classList.add('sf-pg-on');
    clearTimeout(hideTimer);
    if (!ticker) ticker = setInterval(() => { place(); render(); }, 200);
}

function hideSoon(ms) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        clearInterval(ticker);
        ticker = 0;
        document.body.classList.remove('sf-pg-on');
        el?.classList.remove('is-on', 'has-error', 'is-live');
        el?.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.remove('is-current'));
    }, ms);
}
