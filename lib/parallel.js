/**
 * 数据库召回 ∥ LoreCodex —— 一个开关，只干这一件事。
 *
 * 两家都不往 chat 数组里塞消息，各写各的 setExtensionPrompt 槽位，
 * 所以「谁先完成」不会打架。真正浪费时间的只有一件事：
 * LoreCodex 得等数据库召回跑完，酒馆才会调它。
 *
 * ── 时间线（实测，真实发送） ────────────────────────────────────────────────
 *   4514ms  GENERATION_STARTED      chat=0   输入框里还有刚打的那句话
 *   4664ms  → 酒馆来调 lore 拦截器
 *   4670ms  chat.length → 1                  ← 消息比拦截器还晚 6ms 才进 chat
 *   4883ms  MESSAGE_SENT            chat=1
 *   4897ms  USER_MESSAGE_RENDERED   chat=1
 *
 * 两个结论：
 *   1. message_sent / user_message_rendered 都比拦截器晚 → 挂上去等于没提前，
 *      只有 generation_started 在拦截器之前；
 *   2. generation_started 那一刻，**本轮这句话还没进 chat**。而 LoreCodex 的
 *      `runLoreRetrieval` 读的是 `getContext().chat`（不是传进去的那个数组，
 *      见 lorecodex/extension/st-tree-lore/index.js:1094 / 1065），
 *      所以直接提前跑，它检索的是**上一句**。
 *
 * ── 做法：自己把这句话拼进去 ────────────────────────────────────────────────
 * generation_started 时输入框里还留着刚打的字（实测），于是：
 *   取文字 → 造一条 { is_user, mes } → **push 进 ctx.chat** → 同步调 orig →
 *   **同步 splice 掉**。
 * 三步之间没有任何 await，单线程下酒馆根本看不到这条临时消息；
 * 而 `buildRetrievalInput` 在第一次 await 之前就已经把 query 取走了，
 * 所以它拿到的就是本轮这句话。
 *
 * 保底：
 *   - 输入框里没字（正常发送但拿不到内容）→ 盯 chat，等真消息进来再跑；
 *   - 重生成 / 滑动 / 继续 → 完全不起跑（不会加新消息，数据库也不召回）；
 *   - 提前那次失败 → 酒馆真调它时老老实实再跑一遍，行为跟没开一样。
 *
 * 完整说明（正常流程 / 异常分支 / 不变量）见 docs/parallel.md。
 */

const LOG = '[SceneForge/parallel]';
/** LoreCodex 的拦截器名，写死在它 manifest.json 的 generate_interceptor 里 */
const KEY = 'loreCodexGenerateInterceptor';
/** 盯 chat 最多盯这么久（重生成这类不会加新消息的流程） */
const WATCH_MS = 5000;

export const state = {
    on: false,
    installed: false,
    /** 上一轮：提前了多久、成没成 */
    last: null,
};

let orig = null;
let run = null;
let es = null;
/** 这一轮的生成类型（normal / quiet …） */
let pendingType = '';
/** 本轮开始时 chat 有多长，用来判断新消息进来没有 */
let baseLen = 0;
/** 盯 chat 的定时器 */
let watchTimer = 0;
/** 用户按了停止 */
let stopped = false;
/** 酒馆传给拦截器的 abort(true)，按停止时用它把这一轮掐掉 */
let abortFn = null;
/** 停止闸门：让还在 await 的壳立刻醒过来，不用等 LoreCodex 跑完 */
let stopGate = null;
/** 上一次 generation_started 是 quiet：它结束时别把主线这一轮清掉 */
let lastWasQuiet = false;

const ctxOf = () => window.SillyTavern.getContext();

/**
 * LoreSense（世界书语义召回）开着没有。
 *
 * 它跟翻书不一样：`runLoreSenseWorldbook` 是两次 await 之后才读 `ctx.chat`
 * （lorecodex 1338 / 1347-1348），那时临时消息早就撤了 —— 提前起跑会让它
 * 拿上一句去检索。这种情况宁可不提前：酒馆正常调它的时候，消息已经在 chat 里。
 */
function loreSenseOn() {
    try {
        return !!ctxOf()?.extensionSettings?.st_tree_lore?.loreSenseEnabled;
    } catch (_) {
        return false;
    }
}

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
        // 尽量排到最前：酒馆是逐个 await 监听器的（lib/eventemitter.js:144-152），
        // 排在数据库后面的话，它那一段跑完我们才起跑，重叠直接变 0。
        const first = (ev, fn) => (typeof es.makeFirst === 'function' ? es.makeFirst(ev, fn) : es.on(ev, fn));
        first('generation_started', onStarted);
        es.on('generation_ended', onEnded);
        // 兜底：正常靠 generation_started 就起跑了，这两个到了还没跑就直接跑
        es.on('message_sent', onMsgEvent);
        es.on('user_message_rendered', onMsgEvent);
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
        try { es.removeListener?.('generation_ended', onEnded); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('message_sent', onMsgEvent); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('user_message_rendered', onMsgEvent); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('generation_stopped', onStopped); } catch (_) { /* 忽略 */ }
    }
    state.installed = false;
    run = null;
    pendingType = '';
    stopWatch();
    unwrap();
}

/** 把 LoreCodex 的拦截器换成我们的壳子。被它自己重新赋值过就再套一次。 */
function wrap() {
    const fn = window[KEY];
    if (typeof fn !== 'function') return false;
    if (fn.__sfParallel) return true;
    orig = fn;
    const wrapped = async function (chat, contextSize, abort, type) {
        // 酒馆亲自来调了 —— 这一轮归它。把待起跑标记和「盯 chat」都收掉，
        // 否则消息一进 chat（watch 或 message_sent）就会再起跑一次，
        // LoreCodex 的单飞守卫会把正在跑的那一发 abort 掉，整轮检索变空。
        // 只认自己这一轮：中途的 quiet 生成也会走到这里，别把主线的标记清掉。
        if (type === pendingType) {
            pendingType = '';
            stopWatch();
        }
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
    // 这一轮已经废了，别再让 watch 补一发
    pendingType = '';
    stopWatch();
    try { abortFn?.(true); } catch (_) { /* 忽略 */ }
    if (stopGate) stopGate.res('stop');
}

function onEnded() {
    // 这是中途那次 quiet 生成的结束，主线这一轮还没完，别清
    if (lastWasQuiet) { lastWasQuiet = false; return; }
    run = null;
    pendingType = '';
    stopWatch();
}

function onMsgEvent() {
    try { kick(false); } catch (_) { /* 忽略 */ }
}

function onStarted(type, _params, dryRun) {
    // quiet 生成（别的插件做摘要之类）不是主线这一轮：run / stopped / 闸门一律不碰，
    // 只记一笔，等它自己的 generation_ended 到来时别去清主线。
    if (type === 'quiet') { lastWasQuiet = true; return; }
    lastWasQuiet = false;
    if (!state.on || dryRun) return;
    run = null;
    stopped = false;
    stopGate = null;
    abortFn = null;
    stopWatch();
    pendingType = type || 'normal';

    // 世界书语义召回开着的话，这一轮不提前 —— 它读消息的时机比临时消息活得晚，
    // 提前跑只会拿上一句检索。交给酒馆正常调用，内容才是对的。
    if (loreSenseOn()) {
        pendingType = '';
        state.last = { at: Date.now(), type, headMs: 0, ok: false, skipped: 'loresense' };
        return;
    }

    const chat = ctxOf()?.chat;
    baseLen = Array.isArray(chat) ? chat.length : 0;
    if (kick(true)) return;
    // 重生成 / 滑动 / 继续都**不会往 chat 里加新消息**，数据库那边也不会召回，
    // 没有可以重叠的东西 —— 老老实实等酒馆来调，别白起跑一趟。
    if (pendingType !== 'normal') { pendingType = ''; return; }
    // 正常发消息但输入框里没字、消息也还没进来 —— 只能盯着
    watchTimer = setInterval(() => { try { kick(false); } catch (_) { /* 忽略 */ } }, 10);
    setTimeout(() => { if (!run) stopWatch(); }, WATCH_MS);
}

function stopWatch() {
    if (watchTimer) { clearInterval(watchTimer); watchTimer = 0; }
}

/**
 * 起跑。三种情况：
 *   1. 本轮的用户消息已经在 chat 里 → 直接跑；
 *   2. 还没进来，但输入框里有字 → 自己拼一条塞进去，同步跑、同步拿掉；
 *   3. 都不满足 → 返回 false，交给 watch 继续等。
 */
function kick(allowSynthetic) {
    if (!state.on || !pendingType || run) { stopWatch(); return false; }
    if (!wrap() || typeof orig !== 'function') return false;
    const ctx = ctxOf();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    if (!chat) return false;
    const type = pendingType;

    // 1) 已经在 chat 里了（有的流程先入栈再发事件）
    const last = chat[chat.length - 1];
    if (chat.length > baseLen && last?.is_user) {
        pendingType = '';
        stopWatch();
        run = fire(type, chat);
        return true;
    }

    const text = typedText();

    // 1b) 没变长，但末尾已经是同一句 —— 别的插件（比如数据库）先替我们建了楼。
    //     再拼一条会让「最近对话」出现重复楼层，检索缓存键也会漂一位。
    if (text && last?.is_user && String(last.mes || '').trim() === text) {
        pendingType = '';
        stopWatch();
        run = fire(type, chat);
        return true;
    }

    if (!allowSynthetic) return false;
    // 只有「正常发一条新消息」才能拼。重生成 / 滑动 / 继续时输入框里可能是
    // 你刚打的下一句、并不是这一轮要发的东西，拼进去就检索错了。
    if (type !== 'normal') return false;

    // 2) 还没进来 —— 自己拼。push / 调用 / splice 全在一个同步块里，
    //    中间没有任何 await，酒馆看不到这条临时消息。
    if (!text) return false;
    const fake = {
        name: ctx?.name1 || 'User',
        is_user: true,
        is_system: false,
        // 酒馆真正入楼时会过 substituteParams（script.js:5823），这里照做一遍，
        // 否则句子里带 {{user}} / {{char}} 时，LoreCodex 拿到的是没展开的原文。
        // （USER_INPUT 正则那一道拿不到，酒馆没暴露 getRegexedString。）
        mes: typeof ctx?.substituteParams === 'function' ? ctx.substituteParams(text) : text,
        send_date: Date.now(),
        extra: {},
    };
    pendingType = '';
    stopWatch();
    const before = chat.length;
    chat.push(fake);
    try {
        run = fire(type, chat);
    } finally {
        const i = chat.indexOf(fake);
        if (i >= 0) chat.splice(i, 1);
        if (chat.length !== before) console.warn(LOG, '临时消息没清干净：', chat.length, before);
    }
    return true;
}

/** 输入框里还留着的那句话。没有就不拼 —— 猜错比不拼更糟 */
function typedText() {
    try {
        return document.getElementById('send_textarea')?.value?.trim() || '';
    } catch (_) {
        return '';
    }
}

/** 同步调起来（合成消息只在这一次同步调用里存在，不能丢进 then 里） */
function fire(type, chat) {
    const r = { type, t0: performance.now(), ok: false, used: false, headMs: 0, promise: null };
    try {
        r.promise = Promise.resolve(orig(chat, 8192, () => {}, type))
            .then(() => { r.ok = true; }, (err) => {
                console.warn(LOG, '提前跑失败，这一轮改回酒馆正常调用', err);
            });
    } catch (err) {
        console.warn(LOG, '提前跑直接抛错，这一轮改回酒馆正常调用', err);
        r.promise = Promise.resolve();
    }
    return r;
}
