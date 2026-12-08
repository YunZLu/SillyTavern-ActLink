/**
 * 数据库 / LoreCodex 的进度浮层 + 失败重试。
 *
 * 只盯两家，都靠「套壳」实现：
 *   - vectors_rearrangeChat          → 数据库（向量检索）
 *   - loreCodexGenerateInterceptor   → LoreCodex
 *
 * 状态：排队 → 正在执行（秒数实时跳）→ 成功 / 失败
 * 失败（真抛错，或超过 STUCK_MS 还没结束）时，酒馆那一步先别放行，
 * 浮层底部给「重试 / 跳过 / 停止」，选完才继续。
 *
 * 另带一个「并发」开关：generation_started 就把 LoreCodex 拉起来跑，不等向量召回。
 * 两家都不往 chat 数组里塞消息（Vector 是**移走**被检索到的消息再写成提示词槽位，
 * LoreCodex 完全不碰数组、只写自己的槽位），所以谁先算完都不冲突。
 *
 * 所有回调都包了 try/catch：这里出错最多是浮层不显示，绝不能让生成挂掉。
 */

const LOG = '[SceneForge/progress]';
const HUD_ID = 'sf_pg';
/** 超过这么久还没结束 = 卡住了，给用户重试的机会（放 state 里方便调/测） */
const STUCK_MS = 45000;
/** 失败后浮层留多久（成功就淡出，失败就留着等用户处理） */
const HIDE_OK_MS = 1200;

const TARGETS = [
    { id: 'db', key: 'vectors_rearrangeChat', label: '数据库' },
    { id: 'lore', key: 'loreCodexGenerateInterceptor', label: 'LoreCodex' },
];

export const state = {
    installed: false,
    /** 「并发」开关：LoreCodex 提前到 generation_started 起跑 */
    parallel: false,
    /** 上一轮 LoreCodex 提前了多久（毫秒） */
    headMs: 0,
    /** 多久没结束算卡住 */
    stuckMs: STUCK_MS,
};

const items = new Map();
let es = null;
let el = null;
let ticker = 0;
let hideTimer = 0;
let askPending = null;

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
            items.set(t.id, { ...t, state: 'idle', ms: 0, err: '', t0: 0, earlyAt: 0, timer: 0, early: null, orig: null, found: false });
        }
    }
    if (!state.installed) {
        es.on('generation_started', onStarted);
        es.on('generate_after_data', onEnded);
        es.on('generation_ended', onEnded);
        window.addEventListener('resize', place);
        state.installed = true;
    }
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
    for (const t of items.values()) out[t.id] = !!t.found;
    return out;
}

export function uninstall() {
    for (const t of items.values()) {
        if (t.orig && window[t.key]?.__sfProgress) window[t.key] = t.orig;
    }
}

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

// ── 一轮的生命周期 ──────────────────────────────────────────────────────────

function onStarted(type, _params, dryRun) {
    if (dryRun) return;
    // 别家扩展可能比我们加载得晚，每轮开头再套一次
    for (const t of items.values()) wrap(t);
    for (const t of items.values()) {
        clearTimeout(t.timer);
        t.state = t.found ? 'queued' : 'idle';
        t.ms = 0;
        t.err = '';
        t.early = null;
        t.earlyAt = 0;
    }
    state.headMs = 0;
    show();
    render();
    if (state.parallel) startEarly(items.get('lore'), type);
}

function onEnded() {
    const failed = [...items.values()].some((t) => t.state === 'error');
    if (failed) { show(); return; } // 失败就留在最下面
    hideSoon(HIDE_OK_MS);
}

/** 并发开关：把 LoreCodex 提前拉起来，和世界书 / 向量召回重叠 */
function startEarly(t, type) {
    if (!t || !t.found || typeof t.orig !== 'function') return;
    const chat = Array.isArray(ctxOf()?.chat) ? ctxOf().chat : [];
    if (!chat.length) return;
    t.earlyAt = now();
    t.early = attempt(t, { chat, size: 8192, abort: () => {}, type });
}

async function tracked(t, chat, contextSize, abort, type) {
    if (typeof t.orig !== 'function') return undefined;
    if (t.early) {
        state.headMs = Math.round(now() - t.earlyAt);
    }
    const args = { chat, size: contextSize, abort, type };
    if (!t.early) t.early = attempt(t, args);
    let ok = await t.early;
    t.early = null;

    // 失败 → 先不放行，等用户选
    while (!ok) {
        const act = await ask(t);
        if (act === 'retry') {
            try { abort?.(true); } catch (_) { /* 让卡住那次自己退 */ }
            await sleep(150);
            ok = await attempt(t, args);
            // LoreCodex 有「正在跑就中止旧的、立刻返回」的保护，重试要再补一次才真的重跑
            if (ok && t.ms < 250) {
                await sleep(400);
                ok = await attempt(t, args);
            }
            continue;
        }
        if (act === 'stop') {
            try { abort?.(true); } catch (_) { /* 忽略 */ }
        }
        t.state = 'skipped';
        render();
        return undefined;
    }
    return undefined;
}

function attempt(t, args) {
    t.state = 'running';
    t.t0 = now();
    t.err = '';
    show();
    render();
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok, err) => {
            if (settled) return;
            settled = true;
            clearTimeout(t.timer);
            t.ms = Math.round(now() - t.t0);
            t.state = ok ? 'ok' : 'error';
            t.err = ok ? '' : String(err?.message || err || '失败');
            render();
            resolve(ok);
        };
        t.timer = setTimeout(() => finish(false, new Error('卡住')), state.stuckMs || STUCK_MS);
        Promise.resolve()
            .then(() => t.orig(args.chat, args.size, args.abort, args.type))
            .then(() => finish(true), (e) => finish(false, e));
    });
}

/** 问用户：重试 / 跳过 / 停止。同一时刻只有一家在等。 */
function ask(t) {
    show();
    el?.classList.add('has-error');
    el?.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.toggle('is-current', n.dataset.id === t.id));
    place();
    return new Promise((resolve) => {
        const prev = askPending;
        askPending = resolve;
        if (prev) prev('skip');
    });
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
        const act = btn.dataset.act;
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
    for (const t of items.values()) {
        const node = el.querySelector(`.sf-pg-item[data-id="${t.id}"]`);
        if (!node) continue;
        node.dataset.state = t.state;
        const val = node.querySelector('.sf-pg-val');
        val.textContent = labelOf(t);
        val.title = t.state === 'error' ? t.err : '';
    }
}

function labelOf(t) {
    switch (t.state) {
        case 'queued': return '排队';
        case 'running': return secs(now() - t.t0);
        case 'ok': return secs(t.ms);
        case 'error': return t.err && t.err.length > 10 ? `${t.err.slice(0, 10)}…` : (t.err || '失败');
        case 'skipped': return '已跳过';
        default: return '—';
    }
}

/**
 * 贴着输入框上沿放，手机 / 桌面都不用猜偏移量。
 *
 * 用 top 不用 bottom：酒馆给 <html> 加了 transform（而且 html 高度是 0），
 * 于是 fixed 的包含块变成那个 0 高的盒子，`bottom: 0` 会跑到屏幕外面去。
 * top 相对那个盒子的顶边算，反而正好等于视口坐标。
 */
function place() {
    if (!el) return;
    const form = document.getElementById('send_form');
    const top = form?.getBoundingClientRect?.().top;
    const h = el.offsetHeight || 26;
    if (Number.isFinite(top) && top > h) {
        el.style.top = `${Math.round(top - h - 8)}px`;
    } else {
        el.style.top = `calc(100vh - ${h + 110}px)`;
    }
}

function show() {
    ensureEl();
    place();
    el.classList.add('is-on');
    clearTimeout(hideTimer);
    if (!ticker) ticker = setInterval(render, 200);
}

function hideSoon(ms) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        clearInterval(ticker);
        ticker = 0;
        el?.classList.remove('is-on', 'has-error');
        el?.querySelectorAll('.sf-pg-item').forEach((n) => n.classList.remove('is-current'));
    }, ms);
}
