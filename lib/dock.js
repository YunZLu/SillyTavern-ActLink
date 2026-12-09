/**
 * 浮板：吸在顶栏下面的那条状态条。
 *
 * 它只做三件事 —— 显示两项插件的进度、在有失败时停下来让用户选、把用户的选择
 * 转成一次函数调用。真正的执行不在这里（数据库在它自己里，LoreCodex 在
 * parallel.js 的壳里），所以这个文件可以整个删掉而不影响聊天。
 *
 * 时序（用户定的）：
 *   generation_started(normal) → 亮
 *   两项都跑完、没有失败     → 自动继续下一流程，3 秒后消失
 *   有失败                   → 停在原地等：重试 / 跳过 / 停止
 *   用户点跳过               → 放行，3 秒后消失
 *   用户点停止               → 整轮作废，立刻消失
 *   quiet 生成（别的插件做摘要）→ 完全不亮
 *
 * 位置：`#top-settings-holder` 的高度在不同主题 / compact 模式下不一样，
 * 所以每次显示都现量一次，并监听 resize，不写死 top。
 */

import { createDock, LABELS, ITEM_IDS } from './dock-state.js';

const LOG = '[ActLink/dock]';

const STATUS_TEXT = {
    idle: '等待中',
    running: '执行中',
    ok: '完成',
    failed: '失败',
    skipped: '已跳过',
    hidden: '',
};

let model = null;
let el = null;
let els = null;
let timer = null;
let hooks = {};
let lastTop = -1;

const q = (sel, root = document) => root.querySelector(sel);

function fmtSec(ms) {
    const s = Math.max(0, Number(ms) || 0) / 1000;
    if (s < 10) return `${s.toFixed(1)}s`;
    return `${Math.round(s)}s`;
}

/** 顶栏下沿。拿不到就退回 50px，总比贴在屏幕顶上强 */
function measureTop() {
    try {
        const bar = document.getElementById('top-settings-holder');
        if (bar) {
            const r = bar.getBoundingClientRect();
            if (r && r.height > 0) return Math.round(r.bottom);
        }
        const top = document.getElementById('top-bar');
        if (top) {
            const r = top.getBoundingClientRect();
            if (r && r.height > 0) return Math.round(r.bottom);
        }
    } catch (_) { /* 忽略 */ }
    return 50;
}

function buildDom() {
    const root = document.createElement('div');
    root.id = 'sf_dock';
    root.className = 'sf-dock';
    root.hidden = true;
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    const head = document.createElement('div');
    head.className = 'sf-dock-head';
    // 标题位平时写「并发执行」，等用户决定时改写成倒计时（见 render）——
    // 原来那行「12s 后自动跳过… [重试] [跳过]」整条删了：按钮已经常驻在上面，
    // 底下那组是重复的，白占一行高度。
    const title = document.createElement('span');
    title.className = 'sf-dock-title';
    title.textContent = '并发执行';
    head.appendChild(title);
    // 三个按钮常驻，放在标题右边：重试 / 跳过 / 停止。
    // 为什么要常驻：等「失败之后」才给按钮，用户就得盯着浮板等它变红才能操作；
    // 而真正需要「跳过」的时刻，往往正是它还没失败、只是慢得让人受不了的时候。
    const tools = document.createElement('div');
    tools.className = 'sf-dock-tools';
    const mkTool = (act, text, title, cls) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.dataset.act = act;
        b.textContent = text;
        b.title = title;
        tools.appendChild(b);
        return b;
    };
    const retryBtn = mkTool('retry', '重试', '把失败的那一项再跑一遍（没有失败的项就点不动）', 'sf-dock-act');
    const skipBtn = mkTool('skip', '跳过', '这一轮不要这几项的结果，直接往下走（任何时候都能点）', 'sf-dock-act');
    const stopBtn = mkTool('stop', '停止', '停止整轮生成（任何时候都能点）', 'sf-dock-stop');
    head.appendChild(tools);
    root.appendChild(head);

    const rows = {};
    for (const id of ITEM_IDS) {
        const row = document.createElement('div');
        row.className = 'sf-dock-row';
        row.dataset.id = id;
        row.dataset.status = 'idle';
        row.innerHTML = `
            <span class="sf-dock-name">${LABELS[id]}</span>
            <span class="sf-dock-state"></span>
            <span class="sf-dock-note"></span>
            <span class="sf-dock-time"></span>
            <button type="button" class="sf-dock-retry" data-act="retry">重试</button>`;
        root.appendChild(row);
        rows[id] = {
            row,
            state: q('.sf-dock-state', row),
            note: q('.sf-dock-note', row),
            time: q('.sf-dock-time', row),
            retry: q('.sf-dock-retry', row),
        };
    }

    root.addEventListener('click', onClick);
    document.body.appendChild(root);

    return {
        root,
        rows,
        title,
        stop: stopBtn,
        retry: retryBtn,
        skip: skipBtn,
    };
}

function onClick(ev) {
    const btn = ev.target?.closest?.('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    const itemId = btn.closest('.sf-dock-row')?.dataset.id || '';
    if (act === 'stop') return doStop();
    if (act === 'skip') return doSkip();
    if (act === 'retry') return doRetry(itemId);
    return undefined;
}

function doStop() {
    try { hooks.onStop?.(); } catch (err) { console.warn(LOG, '停止失败', err); }
}

function doSkip() {
    try { hooks.onSkip?.(); } catch (err) { console.warn(LOG, '跳过失败', err); }
}

function doRetry(itemId) {
    // 行内那个「重试」只重跑这一项；标题右边那个不带 itemId，重跑所有失败的项
    try { hooks.onRetry?.(itemId || ''); } catch (err) { console.warn(LOG, '重试失败', err); }
}

function place() {
    if (!els) return;
    // 只在「开一轮 / 窗口尺寸变了」时量一次（这两处都会把 lastTop 置 -1）。
    // 以前每次 render 都量：render 每 250ms 一拍，LoreCodex 的进度每秒又推一次，
    // 而 getBoundingClientRect 会强制整页重排 —— 长聊天里就是「打字发卡」的元凶。
    if (lastTop < 0) lastTop = measureTop();
    const top = `${lastTop}px`;
    if (els.root.style.top !== top) els.root.style.top = top;
}

function render() {
    if (!model || !els) return;
    const snap = model.snapshot();
    if (!snap.open) {
        els.root.hidden = true;
        return;
    }
    els.root.hidden = false;
    els.root.dataset.phase = snap.phase;
    place();

    for (const id of ITEM_IDS) {
        const it = snap.items[id];
        const r = els.rows[id];
        if (!r) continue;
        r.row.hidden = it.status === 'hidden';
        r.row.dataset.status = it.status;
        r.state.textContent = STATUS_TEXT[it.status] || '';
        r.time.textContent = it.status === 'idle' ? '' : fmtSec(it.elapsed);
        // 备注：数据库给的是它气泡里的那句话，LoreCodex 给的是「第几轮 / 翻书中」
        const note = it.status === 'failed' ? (it.err || it.note) : it.note;
        r.note.textContent = note || '';
        r.note.title = note || '';
        // 行内重试：一直在，只有「失败且这一项真的能重试」时才可点
        // （用户要的就是这个：其他状态置灰，而不是消失）
        // 不看次数 —— 手动重试想点几次点几次，「重试次数」只管自动重试。
        // 但要看阶段：这一轮别的东西还在跑的时候点它没人接（见 dock-state 的 retry）
        r.retry.disabled = !it.canRetry;
        r.retry.title = it.canRetry
            ? '只重跑这一项'
            : (it.retryWaiting
                ? '这一项已经失败了，但得等这一轮都跑完才能重试（重试要赶在提示词被读走之前）'
                : (it.status !== 'failed'
                    ? '失败后才能重试'
                    : '这一项没有可用的重试入口'));
    }

    const deciding = snap.phase === 'deciding';

    // 常驻那两个：重试只在「真有能重试的失败项」时可点（点了没反应比置灰更让人困惑）；
    // 跳过任何时候都能点 —— 它就是给「太慢了，我不要了」用的
    els.retry.disabled = !snap.canRetryAny;
    els.retry.title = snap.canRetryAny
        ? '重跑所有失败的项（不限次数）'
        : (snap.anyFailed ? '等这一轮都跑完才能重试' : '没有可重试的项');
    els.skip.disabled = false;

    // 标题位兼作倒计时：等用户决定的时候把「并发执行」换成「12s 后自动跳过」。
    // 不另起一行 —— 这一行本来就在，白捡的。
    const n = deciding ? snap.countdown : 0;
    const text = n > 0
        ? (snap.countdownKind === 'auto' ? `${n}s 后自动重试` : `${n}s 后自动跳过`)
        : '并发执行';
    if (els.title.textContent !== text) els.title.textContent = text;
    const quotaOut = snap.auto.on && snap.autoQuotaLeft === 0;
    els.title.title = deciding && n > 0
        ? (snap.countdownKind === 'auto'
            ? '勾了「失败后自动重试」，到点会自动重跑失败的那一项'
            : (quotaOut
                ? `自动重试次数已用完（${snap.retryMax} 次）。手动点「重试」不受限制，不点就自动跳过`
                : '没人管就自动跳过，免得酒馆一直卡在这一轮'))
        : '';
}

function pump() {
    if (!model) return;
    const ev = model.tick();
    if (ev === 'close') {
        stopTimer();
        render();
        return;
    }
    if (ev === 'auto-retry') {
        try { hooks.onAutoRetry?.(); } catch (err) { console.warn(LOG, '自动重试失败', err); }
    }
    if (ev === 'auto-skip') {
        try { hooks.onAutoSkip?.(); } catch (err) { console.warn(LOG, '自动跳过失败', err); }
    }
    render();
}

function startTimer() {
    if (timer) return;
    timer = setInterval(pump, 250);
}

function stopTimer() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
}

export function init(options = {}) {
    hooks = { ...hooks, ...options };
    if (!model) model = createDock({
        closeDelay: options.closeDelay,
        decideTimeout: options.decideTimeout,
    });
    if (!els) {
        els = buildDom();
        window.addEventListener('resize', () => { lastTop = -1; place(); });
    }
    if (options.auto) model.setAuto(options.auto.on, options.auto.delay);
    return api;
}

/** 自动重试的勾选状态改了，不用整个重装 */
export function setAuto(on, delay) {
    if (!model) return;
    model.setAuto(on, delay);
}

export function isOpen() {
    return !!model?.state.open;
}

/** 开始一轮。非 normal（quiet）直接不亮 */
export function begin(type, opts) {
    if (!model) return false;
    if (!model.begin(type, opts)) return false;
    lastTop = -1;
    render();
    startTimer();
    return true;
}

export function run(id, note) {
    if (!model) return;
    model.run(id, note);
    render();
}

export function done(id, result) {
    if (!model) return;
    // done 会告诉我们「这是不是把已经出过的结论改写了」（只有 force 的 ok→failed 会）
    const flipped = model.done(id, result);
    model.settle(flipped);
    render();
}

export function skipItem(id) {
    if (!model) return;
    model.skipItem(id);
    model.settle();
    render();
}

export function hide(id) {
    if (!model) return;
    model.hide(id);
    model.settle();
    render();
}

/**
 * 停下来等用户。返回 Promise<'continue'|'retry'|'skip'|'stop'>。
 * 没有需要决定的事会立刻 resolve('continue')。
 */
export function decide() {
    if (!model) return Promise.resolve('continue');
    const p = model.decide();
    render();
    return p;
}

export function end() {
    if (!model) return;
    model.end();
    render();
}

export function stop() {
    if (!model) return;
    model.stop();
    // stop() 只是把 phase 设成 closing、closeAt 设成「现在」，真正收起发生在
    // tick() 里（dock-state.js 的 tick）。以前这里直接 stopTimer()，定时器一关
    // 就再没人调 tick() —— s.open 永远是 true，浮板永远挂在屏幕上，
    // 连被 takeover() 藏起来的数据库气泡也不会还原。
    model.tick();
    render();
    stopTimer();
}

/** 这一轮已经结束：把还挂着的「等用户决定」作废，照常收起 */
export function abandon() {
    if (!model) return;
    model.abandon();
    render();
}

export function retry(id) {
    if (!model) return [];
    const ids = model.retry();
    if (id && ids.length) {
        // 用户点的是某一行的重试：其余失败项按跳过处理，别让他以为也在跑
        for (const other of ids) {
            if (other !== id) model.skipItem(other);
        }
    }
    render();
    startTimer();
    return ids;
}

export function skip() {
    if (!model) return;
    model.skip();
    render();
    // 跳过之后还要靠 pump 把「3 秒后收起」走到，别让定时器早就停了
    startTimer();
}

export function snapshot() {
    return model ? model.snapshot() : null;
}

const api = {
    init, setAuto, begin, run, done, skipItem, hide, decide, end, stop, abandon,
    retry, skip, snapshot, isOpen,
};

export default api;
