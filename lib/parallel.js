/**
 * 数据库召回 ∥ LoreCodex —— 一个按钮，只干这一件事。
 *
 * 为什么能这么简单：这两家**都不往 chat 数组里塞消息**。
 *   - 数据库：算完写自己的提示词槽位（setExtensionPrompt），不动 chat
 *   - LoreCodex：算完调 setExtensionPrompt('lorecodex_context', …)，也写自己的槽位
 *                而且它读的是 getContext().chat，不是酒馆传进来的那个数组
 *                见 lorecodex/extension/st-tree-lore/index.js:61 / 1097
 * 所以「谁先完成」不会打架——各写各的槽位，组装提示词时两个都读得到。
 * 真正浪费时间的只有一件事：LoreCodex 得等数据库召回跑完，酒馆才会调它。
 *
 * 做法：generation_started 一到就先把 LoreCodex 拉起来跑，和世界书 / 数据库召回重叠。
 * 酒馆待会儿真调它时，直接等这一次的结果，不再跑第二遍。
 *
 * ── 为什么必须是 generation_started（实测，别改） ───────────────────────────
 *   4514ms  GENERATION_STARTED        chat=0   ← 起跑点，这里最早
 *   4664ms  → 酒馆来调 lore 拦截器
 *   4670ms  chat.length → 1                    ← 新消息**比拦截器还晚 6ms** 才进 chat
 *   4883ms  MESSAGE_SENT              chat=1
 *   4897ms  USER_MESSAGE_RENDERED     chat=1
 *
 * 也就是说：message_sent / user_message_rendered 都比拦截器晚，挂在上面等于没提前
 * （拦截器已经被调过、并且老老实实跑完一遍了，我们才醒过来）。
 * 只有 generation_started 在拦截器之前。
 *
 * 至于「新消息还没进 chat」——不影响：LoreCodex 读的是 getContext().chat，
 * 等它真正开始检索时消息早就进去了；就算差这一句，它检索的也是召回前的同一份聊天记录，
 * 内容不受召回影响。
 *
 * 保底：提前那次失败（或还没跑完就换了 type）→ 老老实实调用原函数，行为跟没开一样。
 */

const LOG = '[SceneForge/parallel]';
/** LoreCodex 的拦截器名，写死在它 manifest.json 的 generate_interceptor 里 */
const KEY = 'loreCodexGenerateInterceptor';

export const state = {
    on: false,
    installed: false,
    /** 上一轮：提前了多久、成没成 */
    last: null,
};

let orig = null;
let run = null;
let es = null;
/** 用户按了停止 */
let stopped = false;
/** 酒馆传给拦截器的 abort(true)，按停止时用它把这一轮掐掉 */
let abortFn = null;
/** 停止闸门：让还在 await 的壳立刻醒过来，不用等 LoreCodex 跑完 */
let stopGate = null;

const ctxOf = () => window.SillyTavern.getContext();

export function isEnabled() {
    return state.on;
}

/** LoreCodex 的拦截器在不在（扩展被停用时它根本没加载） */
export function available() {
    return typeof (window[KEY] || orig) === 'function';
}

export function setEnabled(v) {
    const want = !!v;
    if (want === state.on && (want ? state.installed : !state.installed)) return;
    state.on = want;
    if (want) install();
    else uninstall();
}

function install() {
    const eventSource = ctxOf()?.eventSource;
    if (!eventSource?.on) throw new Error('拿不到 eventSource');
    es = eventSource;
    if (!state.installed) {
        es.on('generation_started', onStarted);
        es.on('generation_ended', () => { run = null; });
        // 停止键：酒馆只 abort 掉 HTTP 请求，从来不会告诉拦截器「停」。
        // LoreCodex 的 `_abort` 参数是下划线开头、根本没用（见它源码 1460 行），
        // 所以光按停止键它会一直跑到天亮，跑完酒馆还会照发不误。
        es.on('generation_stopped', onStopped);
        state.installed = true;
    }
    if (!wrap()) console.warn(LOG, `没找到 ${KEY}，LoreCodex 是不是没启用？`);
}

function uninstall() {
    if (state.installed && es) {
        try { es.removeListener?.('generation_started', onStarted); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('generation_stopped', onStopped); } catch (_) { /* 忽略 */ }
    }
    state.installed = false;
    run = null;
    unwrap();
}

/** 把 LoreCodex 的拦截器换成我们的壳子。被它自己重新赋值过就再套一次。 */
function wrap() {
    const fn = window[KEY];
    if (typeof fn !== 'function') return false;
    if (fn.__sfParallel) return true;
    orig = fn;
    const wrapped = async function (chat, contextSize, abort, type) {
        // 酒馆给的这个 abort(true) 会让 runGenerationInterceptors 立刻 break、
        // Generate() 直接 return，消息不会发出去。按停止时全靠它。
        abortFn = abort;
        if (stopped) { try { abort?.(true); } catch (_) { /* 忽略 */ } return undefined; }
        const gate = armStop();
        const r = run && run.type === type ? run : null;
        const calledAt = performance.now();

        const work = (async () => {
            // 没提前跑、或者类型对不上 → 原样交给它自己
            if (!r) { await orig(chat, contextSize, abort, type); return; }
            await r.promise;
            if (stopped) return;
            // 提前那次失败了 → 老老实实再跑一遍，别把这一轮搞坏
            if (!r.ok) { await orig(chat, contextSize, abort, type); return; }
            if (!r.used) {
                r.used = true;
                // 酒馆来调它的时候，它已经跑了多久
                r.headMs = Math.round(calledAt - r.t0);
                state.last = { at: Date.now(), type, headMs: r.headMs, ok: true };
            }
        })();
        // 抢输的那一边可能后面才抛错，先挂个空 catch，别变成 unhandled rejection
        work.catch(() => { /* 交给 race 那边处理 */ });

        // 等它跑完，但**用户一按停止就立刻醒**，不用陪着 LoreCodex 跑到天亮
        await Promise.race([work, gate.promise]);
        if (stopped) {
            try { abort?.(true); } catch (_) { /* 忽略 */ }
        }
    };
    wrapped.__sfParallel = true;
    window[KEY] = wrapped;
    return true;
}

function unwrap() {
    if (orig && window[KEY]?.__sfParallel) window[KEY] = orig;
    orig = null;
}

function armStop() {
    if (!stopGate) {
        let res = null;
        const promise = new Promise((r) => { res = r; });
        stopGate = { promise, res };
    }
    return stopGate;
}

/**
 * 用户按了停止键。酒馆自己只会 abort 掉 HTTP 请求 + 发这个事件，
 * **它从来不会告诉拦截器「别跑了」**，所以：
 *   1. 先把 abort(true) 递进去 —— runGenerationInterceptors 看到它会立刻 break，
 *      Generate() 随即 return，消息不会发出去；
 *   2. 再把闸门放下 —— 我们的壳不用等 LoreCodex 跑完就能返回，界面立刻恢复。
 * LoreCodex 内部那一趟检索还是停不掉（它没暴露取消接口），但至少它不会再拖住这一轮。
 */
function onStopped() {
    stopped = true;
    try { abortFn?.(true); } catch (_) { /* 忽略 */ }
    if (stopGate) stopGate.res('stop');
}

function onStarted(type, _params, dryRun) {
    run = null;
    stopped = false;
    stopGate = null;
    abortFn = null;
    if (!state.on || dryRun) return;
    if (type === 'quiet') return; // 静默生成，LoreCodex 自己也直接 return
    if (!wrap() || typeof orig !== 'function') return;
    const ctx = ctxOf();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chat.length) return;

    const r = { type, t0: performance.now(), ok: false, used: false, headMs: 0, promise: null };
    r.promise = Promise.resolve()
        // contextSize 只影响按 token 预算裁剪的拦截器，LoreCodex 不看这个参数
        .then(() => orig(chat, 8192, () => {}, type))
        .then(() => { r.ok = true; }, (err) => {
            console.warn(LOG, '提前跑失败，这一轮改回酒馆正常调用', err);
        });
    run = r;
}
