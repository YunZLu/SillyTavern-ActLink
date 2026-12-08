/**
 * 生成时的进度浮层：数据库（龙血玄黄·数据库 / shujuku）的召回 + LoreCodex 的检索。
 *
 * ── 只管「生成之前」那一段 ──────────────────────────────────────────────────
 * 这一版只接管两件事：数据库的**召回**、LoreCodex 的**检索**。
 * 回复出来之后的**填表不接管** —— 那一步由数据库自己弹气泡，我们不抢。
 * 两家都收工后浮层再留 2 秒就消失，把屏幕还回去。
 *
 * ── 两家的介入方式完全不同 ─────────────────────────────────────────────────
 *   LoreCodex → manifest 里声明了 `generate_interceptor`，酒馆串行调用它。
 *               套壳就能拿到「开始 / 结束 / 抛错」，还能用 abort(true) 掐掉这一轮。
 *   数据库     → 没有 `generate_interceptor`。它把 `eventSource.emit` **替换掉了**，
 *               在 user_message_rendered / worldinfo_entries_loaded 这些事件里
 *               先 await 派发监听器、再 await wait() 做召回，
 *               **整个 emit 的 promise 要等召回做完才 resolve**，宿主要等它。
 *               这几个事件全都早于 runGenerationInterceptors，所以它天然跑在
 *               LoreCodex 前面 —— 不干预的话就是一前一后。
 *
 * ── 怎么做到并行 ───────────────────────────────────────────────────────────
 * 既然数据库卡的是 emit，那就在它开始卡的那一瞬间，**我们替 LoreCodex 先跑**：
 *   recallBegin('user_message_rendered') → startLoreEarly()
 * 敢这么做是因为 LoreCodex 的拦截器只用了 `chat` 和 `type`（`_contextSize`/`_abort`
 * 都是下划线参数，根本没用），而且它读的是 `getContext().chat` 而不是传进来的 chat
 * —— 提前调用和酒馆后来调用，拿到的输入完全一样。
 * 等酒馆真的调到拦截器时，`attempt()` 直接 await 那个已经在跑的 promise，不会跑第二遍。
 *
 * ── 弹窗 ───────────────────────────────────────────────────────────────────
 *   LoreCodex → 酒馆的 toastr，生成期间拦掉。
 *   数据库     → 自己的通知气泡，用它的官方开关 `features.set('silentModeEnabled', …)`。
 *               生成前打开（免得召回的气泡压住浮层），两家收工后**关掉**，
 *               把提示还给数据库 —— 填表的气泡就照常弹了。
 *
 * 所有回调都包了 try/catch：这里出错最多是浮层不显示，绝不能让生成挂掉。
 */

const LOG = '[SceneForge/progress]';
const HUD_ID = 'sf_pg';
/** 超过这么久还没结束 = 卡住了，给用户重试的机会（放 state 里方便调/测） */
const STUCK_MS = 45000;
/** 两家都收工后浮层再留这么久，让用户看清「完成」 */
const HIDE_MS = 2000;
/** 失败后等用户选，最多等这么久就自动跳过（防止人走开了生成一直挂着） */
const ASK_TIMEOUT_MS = 90000;
/**
 * 数据库在宿主事件里插队做的活儿有多久才值得报出来。
 * 低于这个数就是事件本身的正常开销，别拿它当「它在跑」。
 */
const RECALL_MIN_MS = 150;
/**
 * 数据库会在这几个事件里**卡住宿主**做召回。全都是小写 —— 酒馆的
 * `event_types` 就是小写字符串，写大写永远匹配不上。
 */
const GATED_EVENTS = [
    'user_message_rendered',
    'worldinfo_entries_loaded',
    'generate_after_data',
    'chat_completion_prompt_ready',
];

/** LoreCodex 的 toast 特征（它用酒馆的 toastr） */
const TOAST_MATCH = /lore\s*codex|树检索/i;

const TARGETS = [
    { id: 'db', label: '数据库', kind: 'acu' },
    { id: 'lore', label: 'LoreCodex', kind: 'wrap', key: 'loreCodexGenerateInterceptor', ext: 'lorecodex' },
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
/** 这一轮是什么时候开始的（用来忽略同一轮里的重复 generation_started） */
let startedAt = 0;
/** 这一轮的生成类型（提前跑 LoreCodex 时要原样传给它） */
let lastType = 'normal';
/** 酒馆发给拦截器的 abort 回调，停止时用它把这一轮掐掉 */
let runAbort = null;
/** 一次性的「停止闸门」，让还在 await 的 tracked() 立刻醒过来 */
let stopGate = null;
/** 这一轮的去重表：chat 数组 → (拦截器 id → 那一次的 promise) */
let runSlots = new WeakMap();
/** 数据库的填表回调是否已经挂过（这一版不挂，留着给以后） */
let acuHooked = false;
/** 提前跑起来的 LoreCodex：{ consumed, err, promise } */
let earlyLore = null;
/** 「两家都收工」这件事做过没有（要保证只做一次） */
let phaseEnded = false;
/** 从什么时候开始「没人在跑」，用来数那 2 秒 */
let idleSince = 0;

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
                state: 'idle', ms: 0, err: '', toastErr: '', stage: '',
                t0: 0, timer: 0, orig: null, found: false, off: false, preEvent: '',
            });
        }
    }
    if (!state.installed) {
        es.on('generation_started', onStarted);
        // 只认 generation_ended。以前还挂了 generate_after_data，可它是在**请求发出之前**
        // 就发的 —— 浮层会在回复还在生成的时候就自己收掉，表现就是「只显示一两秒」。
        es.on('generation_ended', onEnded);
        // 用户点了酒馆自己的停止按钮：把两家一起停掉，并且别再往下发消息
        es.on('generation_stopped', onStopped);
        window.addEventListener('resize', place);
        document.addEventListener('click', (ev) => {
            if (ev.target?.closest?.('#mes_stop, .mes_stop')) requestStop(true);
        }, true);
        state.installed = true;
    }
    // 弹窗接管从加载那一刻就生效，不依赖设置面板有没有注入成功
    hookToastr();
    for (const t of items.values()) if (t.kind === 'wrap') wrap(t);
    hookAcu();
    hookEmit();
    retryWrap();
}

/**
 * 别家扩展可能比我们加载得晚（面板初始化时全局函数还没定义），
 * 先盯 15 秒，出现了就套上。
 */
function retryWrap(n = 0) {
    if (n > 30 || [...items.values()].every((t) => t.found)) return;
    setTimeout(() => {
        for (const t of items.values()) if (t.kind === 'wrap') wrap(t);
        hookAcu();
        hookEmit();
        retryWrap(n + 1);
    }, 500);
}

/** 数据库插件在不在（它可能比我们加载得晚，retryWrap 会再来一次） */
function hookAcu() {
    const A = acu();
    const db = items.get('db');
    if (!db) return;
    if (!A || typeof A.features?.set !== 'function') {
        db.found = false;
        state.acu = false;
        return;
    }
    db.found = true;
    state.acu = true;
    enforceSilent();
    if (acuHooked) return;
    acuHooked = true;
}

// ── 数据库的「召回」阶段：它卡在宿主事件里 ──────────────────────────────────

let emitDepth = 0;

/**
 * 把 eventSource.emit 包一层，量出数据库在那几个被它卡住的事件里花了多久，
 * 顺便在这里**提前启动 LoreCodex**，让两段重叠。
 *
 * 为什么能这么量：shujuku 的 installHostEventWaitGate_ACU 是**替换** emit 的，
 * 对这几个事件先 `await original()` 派发监听器、再 `await wait()` 做召回，
 * 整个 promise 要等召回做完才 resolve，宿主（ST）await 的正是这个 promise。
 *
 * 所以我们的壳必须套在**它的外面**才量得准 —— 它比我们加载得晚（loading_order 200），
 * 于是要反复检查：发现 emit 又被别人换掉了，就再套一层（里面那层靠 emitDepth 让路，
 * 不会重复计时）。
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
        recallBegin(event);
        const done = (failed) => {
            emitDepth -= 1;
            recallEnd(event, now() - t0, failed);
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

/** 数据库开始卡宿主了 —— 就在这一刻把 LoreCodex 也拉起来，两段并行 */
function recallBegin(event) {
    // 只有「用户消息渲染」这一发值得抢跑：它是发送流程里最早被数据库卡住的事件。
    // 后面那几个（世界书加载等）已经在提示词组装阶段了，再抢跑省不了多少。
    if (event === 'user_message_rendered') startLoreEarly();

    const db = items.get('db');
    if (!db || !db.found || db.state !== 'wait') return;
    db.state = 'run';
    db.stage = '召回';
    db.t0 = now();
    db.preEvent = event;
    show();
    render();
}

/** 卡完了：够久就记成「召回 X.Xs」，太短就当作没有这回事 */
function recallEnd(event, ms, failed) {
    const db = items.get('db');
    if (!db || db.preEvent !== event) return;
    db.preEvent = '';
    if (db.state !== 'run') return;
    db.ms = Math.round(ms);
    if (failed) {
        db.state = 'error';
        db.err = '召回出错';
    } else if (ms >= RECALL_MIN_MS) {
        db.state = 'ok';
        db.stage = '召回';
    } else {
        // 它就闪了一下，等于这一轮没参与，等收工时标成「未参与」
        db.state = 'wait';
        db.stage = '';
        db.t0 = 0;
    }
    render();
    checkIdle();
}

/**
 * 抢跑 LoreCodex。
 *
 * 安全的前提（都在 LoreCodex 自己的源码里）：
 *   1. `loreCodexGenerateInterceptor(chat, _contextSize, _abort, type)` —— 后两个参数它没用；
 *   2. 它读的是 `getContext().chat`，不是传进来的 chat（源码里写了原因：传进来那份
 *      已经套过正则、拼过附件）。所以提前调用和酒馆后来调用，输入完全一致。
 */
function startLoreEarly() {
    if (earlyLore) return;
    const lore = items.get('lore');
    if (!lore || !lore.found || typeof lore.orig !== 'function') return;
    const type = lastType || 'normal';
    if (type === 'quiet') return;
    const chat = ctxOf()?.chat;
    if (!Array.isArray(chat) || !chat.length) return;

    const slot = { consumed: false, err: null, promise: null };
    earlyLore = slot;
    lore.state = 'run';
    lore.t0 = now();
    lore.err = '';
    lore.toastErr = '';
    lore.stage = '';
    show();
    render();
    slot.promise = Promise.resolve()
        .then(() => lore.orig(chat, 0, () => {}, type))
        .then(() => true, (err) => { slot.err = err; return false; });
}

// ── 数据库静默模式（策略，不是镜像） ────────────────────────────────────────

/** SceneForge 自己的设置键（和 index.js 的 MODULE_KEY 保持一致） */
const SETTINGS_KEY = 'scene_forge';

function sceneSettings(create) {
    try {
        const all = ctxOf()?.extensionSettings;
        if (!all || typeof all !== 'object') return null;
        if (!all[SETTINGS_KEY] && create) all[SETTINGS_KEY] = {};
        const s = all[SETTINGS_KEY];
        return s && typeof s === 'object' ? s : null;
    } catch (_) { return null; }
}

/**
 * 静音策略。
 *
 * 勾选框不是「读一下数据库那边开没开」，而是「SceneForge 要不要管这件事」：
 *   开（默认）→ 生成前把它的静默模式打开，两家收工后再关掉（把提示还给填表）；
 *   关         → 完全不碰，气泡归数据库自己管。
 */
function silentPolicy() {
    const cfg = sceneSettings(false);
    const v = cfg?.acuSilent;
    return typeof v === 'boolean' ? v : true;
}
export { silentPolicy };

function saveSceneSettings() {
    try { ctxOf().saveSettingsDebounced?.(); } catch (_) { /* 忽略 */ }
}

/** 把策略落到数据库那边（不写策略本身） */
function applyAcuSilent(v) {
    const A = acu();
    if (!A?.features?.set) return false;
    try {
        A.features.set('silentModeEnabled', !!v);
        return true;
    } catch (err) {
        console.warn(LOG, '设置数据库静默模式失败', err);
        return false;
    }
}

/** 页面加载时：策略是「管」，而它是关的，就按住 */
function enforceSilent() {
    if (!silentPolicy()) return;
    if (acuSilent()) return;
    if (applyAcuSilent(true)) console.info(LOG, '已接管数据库的通知气泡（生成前静音，收工后还给它）');
}

/**
 * 面板上的勾选框：改的是策略，同时立刻落到数据库那边。
 * 返回 false 表示设置写不进去（让面板把勾去掉）。
 */
export function setAcuSilent(v) {
    const cfg = sceneSettings(true);
    if (!cfg) return false;
    cfg.acuSilent = !!v;
    saveSceneSettings();
    if (!acu()) return true; // 数据库还没加载，等它出现时 enforceSilent 会补上
    return applyAcuSilent(v);
}

/** 数据库那边现在到底静不静（给面板显示用） */
export function acuSilent() {
    try { return !!acu()?.features?.getAll?.()?.silentModeEnabled; } catch (_) { return false; }
}

// ── 一轮的生命周期 ──────────────────────────────────────────────────────────

function onStarted(type, _params, dryRun) {
    if (dryRun) return;
    // 同一轮可能在同一瞬间被触发两次（Generate() 自己会 emit 一次，外面再 emit 就重复），
    // 只忽略「刚刚才开过」的那种；隔了一会儿的必须当新的一轮，否则 HUD 会卡在上一轮。
    if (generating && now() - startedAt < 150) return;
    generating = true;
    startedAt = now();
    lastType = type || 'normal';
    earlyLore = null;
    phaseEnded = false;
    idleSince = 0;
    hookToastr();
    hookAcu();
    hookEmit();
    for (const t of items.values()) if (t.kind === 'wrap') wrap(t);
    for (const t of items.values()) {
        clearTimeout(t.timer);
        t.state = t.found ? 'wait' : 'off';
        t.ms = 0;
        t.err = '';
        t.toastErr = '';
        t.stage = '';
        t.preEvent = '';
    }
    state.stopping = false;
    stopGate = null;
    runSlots = new WeakMap();
    runAbort = null;
    // 生成前先把它自己的气泡按住，免得召回的气泡压住浮层
    if (silentPolicy()) applyAcuSilent(true);
    if ([...items.values()].some((t) => t.found)) show();
    render();
}

/**
 * 「两家都收工了」只做一次：把还没收尾的那一格标成未参与，
 * 并且**把通知还给数据库** —— 填表不接管，让它自己弹。
 */
function endPhase() {
    if (phaseEnded) return;
    phaseEnded = true;
    const db = items.get('db');
    if (db) {
        if (db.state === 'wait') db.state = 'off';
        db.preEvent = '';
    }
    const lore = items.get('lore');
    if (lore && lore.state === 'wait') lore.state = 'off';
    if (silentPolicy()) applyAcuSilent(false);
    render();
}

function onEnded() {
    generating = false;
    // 这一轮要是异常结束了（还有人在等用户选），别把生成挂死
    const fn = askPending;
    askPending = null;
    fn?.('skip');
    earlyLore = null;
    endPhase();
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
    endPhase();
    render();
}

/**
 * 每 200ms 由 ticker 调一次：没人在跑就数那 2 秒。
 * 数满 → 收工（把气泡还给数据库）→ 淡出。
 */
function checkIdle() {
    if (!el || !el.classList.contains('is-on')) return;
    const list = [...items.values()];
    // 有人在跑 / 还在等，就继续挂着
    if (list.some((t) => t.state === 'run' || t.state === 'wait')) { idleSince = 0; return; }
    // 有失败在等用户选，留着
    if (list.some((t) => t.state === 'error')) { idleSince = 0; return; }
    if (!idleSince) { idleSince = now(); return; }
    if (now() - idleSince < HIDE_MS) return;
    endPhase();
    hideNow();
}

// ── 弹窗接管（LoreCodex） ───────────────────────────────────────────────────

/**
 * 把 LoreCodex 的 toastr 接过来。
 *
 * 拦掉不是为了藏错：它弹出来的时候浮层上已经有红点了，再弹一次纯属噪音。
 * 更关键的是，它把自己的异常 catch 掉了（不会抛给我们），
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
                console.info(LOG, '拦下 LoreCodex 弹窗：', title || '', msg || '');
                if (kind !== 'success') noteFailure(msg, title);
                return undefined;
            }
            return orig.call(this, msg, title, opts);
        };
    }
    t.__sfProgress = true;
}

function noteFailure(msg, title) {
    const lore = items.get('lore');
    if (!lore || lore.state !== 'run') return;
    lore.toastErr = String(msg || title || '失败').replace(/<[^>]+>/g, '').trim().slice(0, 90);
}

// ── LoreCodex 执行 ──────────────────────────────────────────────────────────

function wrap(t) {
    const fn = window[t.key];
    if (typeof fn !== 'function') { t.found = false; return false; }
    t.found = true;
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

async function tracked(t, chat, contextSize, abort, type) {
    if (typeof t.orig !== 'function') return undefined;
    // 已经被停掉了：告诉酒馆「跳过剩下的」，别发消息
    if (state.stopping) { try { abort?.(true); } catch (_) { /* 忽略 */ } return undefined; }
    runAbort = abort;

    // 同一轮里同一个拦截器可能被调用两次 —— 最常见的原因是装了两个同名的
    // 扩展目录（比如 lorecodex 和 lorecodex.bak.xxx），两个 manifest 都声明了
    // 同一个 generate_interceptor，酒馆就会连着调两遍。
    // 这里按「这一轮的 chat 数组 + 拦截器」去重，第二遍直接复用第一遍的结果。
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
    // 抢跑过就直接等它 —— 计时从抢跑那一刻算，别重置
    const early = t.kind === 'wrap' && earlyLore && !earlyLore.consumed ? earlyLore : null;
    if (early) early.consumed = true;
    t.state = 'run';
    if (!early) t.t0 = now();
    t.err = '';
    t.toastErr = '';
    // 轮到 LoreCodex 了，说明数据库的召回阶段已经过去（它卡的事件全在拦截器之前）。
    // 数据库要是一直没动手，就标「未参与」，别让它挂着「准备中」。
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
        if (early) {
            early.promise.then((ok) => finish(ok === true, early.err));
        } else {
            Promise.resolve()
                .then(() => t.orig(args.chat, args.size, args.abort, args.type))
                .then(() => finish(true), (e) => finish(false, e));
        }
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
    // 重试/跳过/停止 那一行只在「真的在等用户选」时出现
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
        case 'error':
            if (t.kind === 'acu') {
                return `${t.err || '失败'}（数据库的通知气泡在生成前是静音的，详细原因看数据库面板的「性能/诊断」记录）`;
            }
            return t.err || '失败';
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
    if (!ticker) ticker = setInterval(() => { place(); render(); checkIdle(); }, 200);
}

function hideNow() {
    clearInterval(ticker);
    ticker = 0;
    idleSince = 0;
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
    for (const t of items.values()) out[t.id] = !!t.found && !t.off;
    return out;
}

export function uninstall() {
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
