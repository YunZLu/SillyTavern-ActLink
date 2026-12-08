/**
 * 生成时的进度浮层：数据库（龙血玄黄·数据库）的召回 ∥ LoreCodex 的检索。
 *
 * ── 只做两件事 ─────────────────────────────────────────────────────────────
 *   1. 让 LoreCodex 的检索**提前起跑**，和数据库的召回重叠（并行）；
 *   2. 顶部浮一条横条，两家在跑什么、跑完了没有，随时能 ✕ 停掉。
 *
 * **不接管任何提示消息。** 数据库的通知气泡、LoreCodex 的 toastr 都原样保留，
 * 我们只是看，不动它们的设置。（v1.9.1~v1.9.3 试过接管，坑太多，已放弃。）
 *
 * ── 并行的原理 ─────────────────────────────────────────────────────────────
 * 数据库把 `eventSource.emit` 替换掉了，在 user_message_rendered 里 await 召回，
 * 宿主要等它做完才会往下走，所以 LoreCodex 天然排在它后面。
 *
 * 做法：**用户消息一渲染完（这时 chat 里已经有这句话了）就先把 LoreCodex 拉起来跑**，
 * 酒馆待会儿真调它时直接等这一次的结果，不再跑第二遍。
 *
 * 敢提前调是因为 LoreCodex 的拦截器长这样：
 *
 *     async function (chat, _contextSize, _abort, type) {
 *         if (type === 'quiet') return;
 *         await Promise.allSettled([runLoreRetrieval(chat), runLoreSenseWorldbook(chat)]);
 *     }
 *
 *   - `_contextSize` / `_abort` 是下划线参数，它根本没用；
 *   - `runLoreRetrieval` 读的是 `getContext().chat`，不是传进来的 chat。
 *
 * 保底：提前那次失败 / 类型对不上 → 老老实实调用原函数，行为跟没开一样。
 *
 * 所有回调都包了 try/catch：这里出错最多是浮层不显示，绝不能让生成挂掉。
 */

const LOG = '[SceneForge/progress]';
const HUD_ID = 'sf_pg';
/** 超过这么久还没结束 = 卡住了，给用户重试的机会（放 state 里方便调/测） */
const STUCK_MS = 45000;
/** 两家都收工后浮层再留这么久 */
const HIDE_MS = 2000;
/** 失败后等用户选，最多等这么久就自动跳过（防止人走开了生成一直挂着） */
const ASK_TIMEOUT_MS = 90000;
/** 数据库那一发 emit 要卡这么久才值得报成「召回」 */
const RECALL_MIN_MS = 150;
/**
 * 两家都一直挂着「等待 / 准备中」多久，就判定这一轮根本没走到拦截器。
 * 生成被中断、宿主没发 generation_ended 时会卡成这样 —— 浮层会一直挂着不更新，
 * 超时后当成「未参与」，让它照常退休。
 */
const STALE_MS = 15000;
/** LoreCodex 的拦截器名，写死在它 manifest.json 的 generate_interceptor 里 */
const LORE_KEY = 'loreCodexGenerateInterceptor';
/**
 * 数据库会在这几个事件里卡住宿主做召回。全都是小写 ——
 * 酒馆的 event_types 就是小写字符串，写大写永远匹配不上。
 */
const GATED_EVENTS = [
    'user_message_rendered',
    'worldinfo_entries_loaded',
    'generate_after_data',
    'chat_completion_prompt_ready',
];

const TARGETS = [
    { id: 'db', label: '数据库', kind: 'acu' },
    { id: 'lore', label: 'LoreCodex', kind: 'wrap', key: LORE_KEY },
];

export const state = {
    installed: false,
    /** 多久没结束算卡住 */
    stuckMs: STUCK_MS,
    /** 这一轮被用户停了 */
    stopping: false,
    /** 数据库插件（shujuku）在不在 */
    acu: false,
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
let startedAt = 0;
let lastType = 'normal';
/** 酒馆发给拦截器的 abort 回调，停止时用它把这一轮掐掉 */
let runAbort = null;
/** 一次性的「停止闸门」，让还在 await 的 tracked() 立刻醒过来 */
let stopGate = null;
/** 这一轮的去重表：chat 数组 → (拦截器 id → 那一次的 promise) */
let runSlots = new WeakMap();
/** 提前跑起来的 LoreCodex：{ consumed, ok, promise } */
let earlyLore = null;
/** 从什么时候开始「没人在跑」，用来数那 2 秒 */
let idleSince = 0;
/** 浮层是什么时候亮起来的，用来判断「一直挂着却没动静」 */
let shownAt = 0;
/** 心跳：每秒把两个包装补一次（别家扩展可能后来才加载 / 重新赋值） */
let rewrapTimer = 0;

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctxOf = () => window.SillyTavern.getContext();
const acu = () => window.AutoCardUpdaterAPI;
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
                state: 'idle', ms: 0, err: '', stage: '',
                t0: 0, timer: 0, orig: null, found: false, preEvent: '',
            });
        }
    }
    if (!state.installed) {
        es.on('generation_started', onStarted);
        // 只认 generation_ended。generate_after_data 是**请求发出之前**就发的，
        // 挂上去会让浮层在回复还在生成时自己收掉（v1.9.2 的「只显示一两秒」就是这么来的）。
        es.on('generation_ended', onEnded);
        es.on('generation_stopped', onStopped);
        // 用户消息一进 chat，就把 LoreCodex 拉起来跑 —— 并行的关键
        es.on('user_message_rendered', onUserMessageRendered);
        window.addEventListener('resize', place);
        document.addEventListener('click', (ev) => {
            if (ev.target?.closest?.('#mes_stop, .mes_stop')) requestStop(true);
        }, true);
        state.installed = true;
    }
    rewrap();
    // 别家扩展可能比我们加载得晚，也可能后来把全局函数重新赋值了。
    // 每秒补一次，比「只盯 15 秒」可靠得多（这也是「浮层不更新」的根因）。
    if (!rewrapTimer) {
        rewrapTimer = setInterval(() => {
            try { rewrap(); } catch (_) { /* 忽略 */ }
        }, 1000);
    }
}

/** 把两个壳子重新确认一遍（幂等，重复调用不会套两层） */
function rewrap() {
    wrapLore();
    hookEmit();
    const db = items.get('db');
    if (db) {
        db.found = !!acu()?.features?.set;
        state.acu = db.found;
    }
}

// ── LoreCodex：提前起跑 ─────────────────────────────────────────────────────

/** 把 LoreCodex 的拦截器换成我们的壳子。被它自己重新赋值过就再套一次。 */
function wrapLore() {
    const t = items.get('lore');
    if (!t) return false;
    const fn = window[LORE_KEY];
    if (typeof fn !== 'function') { t.found = false; return false; }
    t.found = true;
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
    window[LORE_KEY] = wrapped;
    return true;
}

/** 用户消息进 chat 了 —— 就在这一刻把 LoreCodex 拉起来，和数据库的召回重叠 */
function onUserMessageRendered() {
    if (!generating) return;
    if (earlyLore) return;
    const lore = items.get('lore');
    if (!lore || !lore.found || typeof lore.orig !== 'function') return;
    const type = lastType || 'normal';
    if (type === 'quiet') return;
    const chat = ctxOf()?.chat;
    if (!Array.isArray(chat) || !chat.length) return;
    // 只认「用户消息」，别把角色回复的渲染也当起跑信号
    if (!chat[chat.length - 1]?.is_user) return;

    const slot = { consumed: false, ok: false, promise: null };
    earlyLore = slot;
    lore.state = 'run';
    lore.t0 = now();
    lore.err = '';
    lore.stage = '';
    show();
    render();
    slot.promise = Promise.resolve()
        // contextSize 只影响按 token 预算裁剪的拦截器，LoreCodex 不看这个参数
        .then(() => lore.orig(chat, 8192, () => {}, type))
        .then(() => { slot.ok = true; return true; },
            (err) => {
                console.warn(LOG, '提前跑失败，这一轮改回酒馆正常调用', err);
                return false;
            });
}

// ── 数据库：只用来显示「召回中」 ─────────────────────────────────────────────

let emitDepth = 0;

/**
 * 把 eventSource.emit 包一层，量出数据库在它卡住的事件里花了多久。
 * **只影响显示**，不改任何行为；量不准最多少显示一格。
 */
function hookEmit() {
    const src = ctxOf()?.eventSource;
    if (!src || typeof src.emit !== 'function') return;
    if (src.emit.__sfEmit) return;
    const orig = src.emit;
    const wrapped = function (event, ...args) {
        if (emitDepth > 0 || !generating || !GATED_EVENTS.includes(event)) {
            return orig.call(this, event, ...args);
        }
        emitDepth += 1;
        const t0 = now();
        try { recallBegin(event); } catch (_) { /* 显示而已，别影响宿主 */ }
        const done = (failed) => {
            emitDepth -= 1;
            try { recallEnd(event, now() - t0, failed); } catch (_) { /* 忽略 */ }
        };
        let out;
        try {
            out = orig.call(this, event, ...args);
        } catch (err) {
            done(true);
            throw err;
        }
        if (out && typeof out.then === 'function') {
            return out.then(
                (v) => { done(false); return v; },
                (e) => { done(true); throw e; },
            );
        }
        done(false);
        return out;
    };
    wrapped.__sfEmit = true;
    src.emit = wrapped;
}

function recallBegin(event) {
    const db = items.get('db');
    if (!db || !db.found || db.state !== 'wait') return;
    db.state = 'run';
    db.stage = '召回';
    db.t0 = now();
    db.preEvent = event;
    show();
    render();
}

function recallEnd(event, ms, failed) {
    const db = items.get('db');
    if (!db || db.preEvent !== event) return;
    db.preEvent = '';
    if (db.state !== 'run') return;
    db.ms = Math.round(ms);
    if (failed) { db.state = 'error'; db.err = '召回出错'; }
    else if (ms >= RECALL_MIN_MS) { db.state = 'ok'; db.stage = '召回'; }
    else { db.state = 'wait'; db.stage = ''; db.t0 = 0; }
    render();
    checkIdle();
}

// ── 一轮的生命周期 ──────────────────────────────────────────────────────────

function onStarted(type, _params, dryRun) {
    if (dryRun) return;
    if (generating && now() - startedAt < 150) return;
    generating = true;
    startedAt = now();
    lastType = type || 'normal';
    earlyLore = null;
    idleSince = 0;
    rewrap();
    for (const t of items.values()) {
        clearTimeout(t.timer);
        t.state = t.found ? 'wait' : 'off';
        t.ms = 0;
        t.err = '';
        t.stage = '';
        t.preEvent = '';
    }
    state.stopping = false;
    stopGate = null;
    runSlots = new WeakMap();
    runAbort = null;
    if ([...items.values()].some((t) => t.found)) show();
    render();
}

function onEnded() {
    generating = false;
    const fn = askPending;
    askPending = null;
    fn?.('skip');
    earlyLore = null;
    for (const t of items.values()) if (t.state === 'wait') t.state = 'off';
    render();
    checkIdle();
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
        try { ctxOf().stopGeneration?.(); } catch (_) { /* 忽略 */ }
    }
    render();
}

/** 每 200ms 由 ticker 调一次：没人在跑就数那 2 秒，数满就淡出 */
function checkIdle() {
    if (!el || !el.classList.contains('is-on')) return;
    const list = [...items.values()];
    if (list.some((t) => t.state === 'error')) { idleSince = 0; return; }
    // 真有人在跑 → 浮层就该留着，计时清零
    if (list.some((t) => t.state === 'run')) { idleSince = 0; return; }
    // 一直「等待 / 准备中」：正常情况几秒内就会转成「执行中」。
    // 一直不转，说明这一轮根本没走到拦截器（生成被中断 / 宿主没发 generation_ended），
    // 不能就这么永远挂着 —— 超时后当作「未参与」，浮层照常退休。
    if (list.some((t) => t.state === 'wait')) {
        if (!shownAt) shownAt = now();
        if (now() - shownAt < STALE_MS) { idleSince = 0; return; }
        generating = false;
        for (const t of list) if (t.state === 'wait') t.state = 'off';
        render();
        idleSince = now();
        return;
    }
    if (!idleSince) { idleSince = now(); return; }
    if (now() - idleSince < HIDE_MS) return;
    hideNow();
}

// ── LoreCodex 执行 ──────────────────────────────────────────────────────────

async function tracked(t, chat, contextSize, abort, type) {
    if (typeof t.orig !== 'function') return undefined;
    if (state.stopping) { try { abort?.(true); } catch (_) { /* 忽略 */ } return undefined; }
    runAbort = abort;

    // 同一轮里同一个拦截器可能被调用两次（装了 lorecodex 和 lorecodex.bak 两份），
    // 按「这一轮的 chat 数组 + 拦截器」去重，第二遍直接复用第一遍的结果。
    let slot = runSlots.get(chat);
    if (!slot) { slot = new Map(); runSlots.set(chat, slot); }
    let p = slot.get(t.id);
    if (!p) {
        p = runOne(t, chat, contextSize, abort, type);
        slot.set(t.id, p);
    }

    const res = await Promise.race([p, armStopGate().p]);
    if (res === 'stop' || state.stopping) {
        try { abort?.(true); } catch (_) { /* 忽略 */ }
    }
    return undefined;
}

/** 真正跑一家（去重之后只会跑一次） */
async function runOne(t, chat, contextSize, abort, type) {
    const args = { chat, size: contextSize, abort, type };
    let ok = await attempt(t, args);

    while (!state.stopping && ok !== true) {
        const act = await ask(t);
        if (act === 'retry') {
            try { abort?.(true); } catch (_) { /* 让卡住那次自己退 */ }
            await sleep(150);
            ok = await attempt(t, args);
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
    // 抢跑过就直接等它 —— 计时从抢跑那一刻算，别重置
    const early = t.kind === 'wrap' && earlyLore && !earlyLore.consumed ? earlyLore : null;
    if (early) early.consumed = true;
    t.state = 'run';
    if (!early) t.t0 = now();
    t.err = '';
    // 轮到 LoreCodex 了，说明数据库的召回阶段已经过去（它卡的事件全在拦截器之前）
    if (t.kind === 'wrap') {
        const db = items.get('db');
        if (db && db.state === 'wait') db.state = 'off';
    }
    show();
    render();
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok, err) => {
            if (settled) return;
            settled = true;
            clearTimeout(t.timer);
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
        const real = () => Promise.resolve()
            .then(() => t.orig(args.chat, args.size, args.abort, args.type));
        if (early) {
            early.promise.then((ok) => {
                if (ok) { finish(true, null); return; }
                // 抢跑失败 → 老老实实再跑一遍，别把这一轮搞坏
                real().then(() => finish(true), (e) => finish(false, e));
            });
        } else {
            real().then(() => finish(true), (e) => finish(false, e));
        }
    });
}

/**
 * 问用户：重试 / 跳过 / 停止。
 * 两家同时失败时必须排队，只有一格浮层，后一个不能把前一个顶掉。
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
            if (!askPending) el?.classList.remove('has-error');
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
    const stage = t.stage && (t.state === 'run' || t.state === 'ok') ? ` · ${t.stage}` : '';
    switch (t.state) {
        case 'wait': return t.kind === 'acu' ? '准备中' : '等待';
        case 'run': return `执行中 ${secs(now() - t.t0)}${stage}`;
        case 'ok': return `完成 ${secs(t.ms)}${stage}`;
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
        case 'wait': return t.kind === 'acu'
            ? '正在等它动手（它的召回会卡在「用户消息渲染」这些宿主事件里）'
            : '还没轮到它';
        case 'off': return t.kind === 'acu'
            ? '这一轮它的召回没花时间：没到阈值，或者没开召回'
            : '这一轮酒馆没调用它：扩展被停用了，或这一轮提前结束';
        case 'stop': return '已停止，这一轮消息不会发送';
        case 'ok': return t.stage ? `阶段：${t.stage}` : '';
        default: return '';
    }
}

/**
 * 固定在顶栏（菜单栏）下面。
 *
 * 用 top 不用 bottom：酒馆给 <html> 加了 transform（而且 html 高度是 0），
 * 于是 fixed 的包含块变成那个 0 高的盒子，`bottom: 0` 会跑到屏幕外面去。
 */
function place() {
    if (!el) return;
    const bar = document.getElementById('top-bar') || document.getElementById('top-settings-holder');
    const box = bar?.getBoundingClientRect?.();
    const bottom = box && box.height > 0 ? box.bottom : 0;
    el.style.top = `${Math.max(6, Math.round(bottom) + 8)}px`;

    const shell = document.getElementById('sheld');
    const s = shell?.getBoundingClientRect?.();
    el.style.left = s && s.width > 120 ? `${Math.round(s.left + s.width / 2)}px` : '50%';
}

function show() {
    ensureEl();
    // 定位失败绝不能让浮层不出现，也不能拖累后面的渲染
    try { place(); } catch (_) { /* 忽略 */ }
    shownAt = now();
    el.classList.add('is-on');
    document.body.classList.add('sf-pg-on');
    clearTimeout(hideTimer);
    if (!ticker) {
        ticker = setInterval(() => {
            // 三个各管各的：定位/渲染任一出错，都不能把心跳和计时带死
            try { place(); } catch (_) { /* 忽略 */ }
            try { render(); } catch (_) { /* 忽略 */ }
            try { checkIdle(); } catch (_) { /* 绝不让心跳停掉 */ }
        }, 200);
    }
}

function hideNow() {
    clearInterval(ticker);
    ticker = 0;
    idleSince = 0;
    shownAt = 0;
    document.body.classList.remove('sf-pg-on');
    el?.classList.remove('is-on', 'has-error', 'is-live');
    el?.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.remove('is-current'));
}

function hideSoon(ms) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideNow, ms);
}

// ── 对外 ────────────────────────────────────────────────────────────────────

/** 两家里有几家真的在 */
export function available() {
    const out = {};
    for (const t of items.values()) out[t.id] = !!t.found;
    return out;
}

export function uninstall() {
    clearInterval(rewrapTimer);
    rewrapTimer = 0;
    for (const t of items.values()) {
        clearTimeout(t.timer);
        if (t.kind === 'wrap' && t.orig) {
            try { window[t.key] = t.orig; } catch (_) { /* 忽略 */ }
        }
    }
    clearInterval(ticker);
    ticker = 0;
    clearTimeout(hideTimer);
    el?.remove();
    el = null;
}
