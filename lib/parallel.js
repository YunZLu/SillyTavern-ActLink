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
        state.installed = true;
    }
    if (!wrap()) console.warn(LOG, `没找到 ${KEY}，LoreCodex 是不是没启用？`);
}

function uninstall() {
    if (state.installed && es) {
        try { es.removeListener?.('generation_started', onStarted); } catch (_) { /* 忽略 */ }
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
        const r = run;
        // 没提前跑、或者类型对不上 → 原样交给它自己
        if (!r || r.type !== type) return orig(chat, contextSize, abort, type);
        const calledAt = performance.now();
        await r.promise;
        // 提前那次失败了 → 老老实实再跑一遍，别把这一轮搞坏
        if (!r.ok) return orig(chat, contextSize, abort, type);
        if (!r.used) {
            r.used = true;
            // 酒馆来调它的时候，它已经跑了多久
            r.headMs = Math.round(calledAt - r.t0);
            state.last = { at: Date.now(), type, headMs: r.headMs, ok: true };
        }
        return undefined;
    };
    wrapped.__sfParallel = true;
    window[KEY] = wrapped;
    return true;
}

function unwrap() {
    if (orig && window[KEY]?.__sfParallel) window[KEY] = orig;
    orig = null;
}

function onStarted(type, _params, dryRun) {
    run = null;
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
