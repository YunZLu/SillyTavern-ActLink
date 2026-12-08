/**
 * 数据库召回 ∥ LoreCodex —— 一个开关，只干这一件事。
 *
 * 两家都不往 chat 数组里塞消息，各写各的 setExtensionPrompt 槽位，
 * 所以「谁先完成」不会打架。真正浪费时间的只有一件事：
 * LoreCodex 得等数据库跑完，酒馆才会调它。
 *
 * ── 真实顺序（都在 script.js:4231 的同一个 Generate 里） ─────────────────────
 *   4240  GENERATION_STARTED         这句话还在输入框，chat 里没有
 *   4262  GENERATION_AFTER_COMMANDS  数据库在这里干活（剧情推进 = LLM 规划，很慢）
 *   4394  sendMessageAsUser          chat.push → saveChat → MESSAGE_SENT → 渲染
 *   4505  runGenerationInterceptors  这时才轮到 LoreCodex
 *
 * 数据库有两种慢活，位置不一样：
 *   - 剧情推进（plot）：在 4262 里面被 await —— 比消息入 chat 还早；
 *   - 向量召回（vector）：4262 只挂待办就 return（shujuku init.ts:1155），
 *     真正 await 在 USER_MESSAGE_RENDERED 的等待门里（init.ts:1027-1039），
 *     比 MESSAGE_SENT 晚一步。
 *
 * ── 两条起跑路径，按 LoreSense 开关选 ───────────────────────────────────────
 * 为什么不能只用一条：LoreCodex 里两趟活读消息的时刻不一样。
 *   runLoreRetrieval       第一个 await 之前读 ctx.chat（index.js:1099）
 *   runLoreSenseWorldbook  两次 await 之后才读（index.js:1348 / 1357-1358）
 * 所以「临时消息」这种只活一个同步块的办法，第二趟永远看不到它。
 *
 * A. LoreSense 关着（默认）→ 在 GENERATION_STARTED 抢跑（最赚）
 *    这时输入框里还留着刚打的字，自己拼一条 { is_user, mes } push 进 ctx.chat，
 *    **同步**调 orig，**同步** splice 掉。三步之间没有 await，单线程下数据库
 *    和酒馆都看不到这条临时消息。这样连剧情推进那一段也能重叠。
 *    第二趟没开，所以「读得晚」这件事不存在。
 *
 * B. LoreSense 开着 → 等 MESSAGE_SENT（最准）
 *    那时消息已经进 chat、也已经存盘，两趟读到的都是真消息。
 *    代价是剧情推进那一段错开了（它比消息入 chat 还早，没法重叠），
 *    只能重叠向量召回那一段。
 *
 * 保底：
 *   - 输入框里没字 / 拿不到 → 回落到 MESSAGE_SENT 那条路，不会漏检索；
 *   - 重生成 / 滑动 / 继续不发 MESSAGE_SENT → 完全不起跑，交回酒馆正常调用；
 *   - 提前那次失败 → 酒馆真调它时老老实实再跑一遍，行为跟没开一样；
 *   - 按停止 → abort(true) 递进去，酒馆立刻收手，消息不会发出去。
 *
 * 完整说明（正常流程 / 异常分支 / 不变量）见 docs/parallel.md。
 */

const LOG = '[SceneForge/parallel]';
/** LoreCodex 的拦截器名，写死在它 manifest.json 的 generate_interceptor 里 */
const KEY = 'loreCodexGenerateInterceptor';

export const state = {
    on: false,
    installed: false,
    /** 上一轮：提前了多久、成没成、走的哪条路 */
    last: null,
};

let orig = null;
/** 这一轮提前跑的那一发：{ type, via, t0, ok, used, headMs, promise } */
let run = null;
let es = null;
/** 这一轮的生成类型，等 message_sent 的时候用来判断要不要起跑 */
let pendingType = '';
/** 用户按了停止 */
let stopped = false;
/** 酒馆传给拦截器的 abort(true)，按停止时用它把这一轮掐掉 */
let abortFn = null;
/** 停止闸门：让还在 await 的壳立刻醒过来，不用等 LoreCodex 跑完 */
let stopGate = null;
/** 上一次 generation_started 是 quiet：它结束时别把主线这一轮清掉 */
let lastWasQuiet = false;

const ctxOf = () => window.SillyTavern.getContext();

/** 酒馆有时把 type 传成 undefined，按 normal 算（script.js:4231 的默认值） */
const normType = (t) => (t ? String(t) : 'normal');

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
        // 排到最前：酒馆逐个 await 监听器，排在别人后面就白等。这两个回调
        // 都是「立刻返回」，插到最前面不会耽误别人。
        const first = (ev, fn) => (typeof es.makeFirst === 'function' ? es.makeFirst(ev, fn) : es.on(ev, fn));
        first('generation_started', onStarted);
        first('message_sent', onSent);
        es.on('generation_ended', onEnded);
        // 停止键：酒馆只 abort 掉 HTTP 请求，从来不会告诉拦截器「停」。
        // LoreCodex 的 `_abort` 参数是下划线开头、根本没用，所以光按停止键
        // 它会一直跑到天亮，跑完酒馆还会照发不误。
        es.on('generation_stopped', onStopped);
        state.installed = true;
    }
    if (!wrap()) console.warn(LOG, `没找到 ${KEY}，LoreCodex 是不是没启用？`);
}

function uninstall() {
    if (state.installed && es) {
        try { es.removeListener?.('generation_started', onStarted); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('message_sent', onSent); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('generation_ended', onEnded); } catch (_) { /* 忽略 */ }
        try { es.removeListener?.('generation_stopped', onStopped); } catch (_) { /* 忽略 */ }
    }
    state.installed = false;
    run = null;
    pendingType = '';
    unwrap();
}

/** 把 LoreCodex 的拦截器换成我们的壳子。被它自己重新赋值过就再套一次。 */
function wrap() {
    const fn = window[KEY];
    if (typeof fn !== 'function') return false;
    if (fn.__sfParallel) return true;
    orig = fn;
    const wrapped = async function (chat, contextSize, abort, type) {
        // 酒馆亲自来调了。提前那一发如果还在飞，等它；它已经跑完了就什么都不做。
        abortFn = abort;
        if (stopped) { try { abort?.(true); } catch (_) { /* 忽略 */ } return undefined; }
        const gate = armStop();
        const mine = run && run.type === normType(type) ? run : null;
        const calledAt = performance.now();

        const work = (async () => {
            // 没提前跑（重生成 / 滑动 / 继续 / 起跑失败）→ 原样交给它自己
            if (!mine) { await orig(chat, contextSize, abort, type); return; }
            await mine.promise;
            if (stopped) return;
            // 提前那次失败了 → 老老实实再跑一遍，别把这一轮搞坏
            if (!mine.ok) { await orig(chat, contextSize, abort, type); return; }
            if (!mine.used) {
                mine.used = true;
                // 酒馆来调它的时候，它已经跑了多久
                mine.headMs = Math.round(calledAt - mine.t0);
                state.last = { at: Date.now(), type: normType(type), headMs: mine.headMs, ok: true, via: mine.via };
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
    // 这一轮已经废了，别让后面的 message_sent 再起跑
    pendingType = '';
    try { abortFn?.(true); } catch (_) { /* 忽略 */ }
    if (stopGate) stopGate.res('stop');
}

function onEnded() {
    // 这是中途那次 quiet 生成的结束，主线这一轮还没完，别清
    if (lastWasQuiet) { lastWasQuiet = false; return; }
    run = null;
    pendingType = '';
}

/**
 * LoreSense（世界书语义召回）开着没有。
 *
 * 它跟翻书不一样：`runLoreSenseWorldbook` 是两次 await 之后才读 `ctx.chat`
 * （lorecodex 1348 / 1357-1358）。临时消息只活一个同步块，它永远看不到，
 * 所以开着的时候不能在 generation_started 抢跑 —— 只能等真消息。
 */
function loreSenseOn() {
    try {
        return !!ctxOf()?.extensionSettings?.st_tree_lore?.loreSenseEnabled;
    } catch (_) {
        return false;
    }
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

    // 只有「正常发一条新消息」才有得提前。重生成 / 滑动 / 继续都不发新楼，
    // 也没有可重叠的东西，等酒馆按正常流程调我们就行。
    const t = normType(type);
    pendingType = t === 'normal' ? t : '';
    if (pendingType !== 'normal') return;

    // LoreSense 开着 → 只能等真消息（见 loreSenseOn 的注释）。
    // 注意 pendingType 要留着：onSent 靠它判断这一轮该不该接手。
    if (loreSenseOn()) {
        state.last = { at: Date.now(), type: t, headMs: 0, ok: false, skipped: 'loresense' };
        return;
    }

    // 否则立刻抢跑：数据库的剧情推进在 AFTER_COMMANDS 里被 await，比消息入 chat 还早，
    // 不在这里起跑就完全错开不了。
    kickEarly();
}

/**
 * 抢跑：自己拼一条用户消息塞进 ctx.chat，同步调 LoreCodex，同步撤掉。
 *
 * 为什么敢这么干：push / 调用 / splice 全在一个同步块里，中间没有任何 await。
 * JS 单线程，数据库、酒馆、渲染循环都没有机会插进来看到这条临时消息。
 *
 * 而 `buildRetrievalInput`（lorecodex index.js:1067）在第一次 await 之前就把
 * query 算完了，所以它拿到的正是本轮这句话。
 *
 * 所以 `fire` 里**不能**写成 `Promise.resolve().then(() => orig(...))` —— 那样会推到
 * 微任务，splice 已经先执行了，LoreCodex 看到的就是没有这句话的 chat。
 */
function kickEarly() {
    if (run || stopped) return;
    if (!wrap() || typeof orig !== 'function') return;
    const ctx = ctxOf();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    if (!chat) return;
    const text = typedText();
    // 拿不到「本轮要发什么」就不拼 —— 猜错比不提前更糟。
    // 这种情况留给 message_sent 那条路，消息总会进 chat。
    if (!text) return;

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
    const before = chat.length;
    chat.push(fake);
    try {
        run = fire('normal', chat, 'early');
    } finally {
        const i = chat.indexOf(fake);
        if (i >= 0) chat.splice(i, 1);
        if (chat.length !== before) console.warn(LOG, '临时消息没清干净：', chat.length, before);
    }
}

/** 输入框里还留着的那句话。没有就不拼 —— 猜错比不拼更糟 */
function typedText() {
    try {
        return document.getElementById('send_textarea')?.value?.trim() || '';
    } catch (_) {
        return '';
    }
}

/**
 * 酒馆把用户消息推进 chat 了（script.js:5858）。这条路只在两种情况下用：
 *   1. LoreSense 开着（上面主动让路）；
 *   2. 抢跑没拿到输入框内容。
 * 此刻消息已经进 chat、也已经 saveChatConditional 过，两趟读取都能看到它。
 *
 * 只认「追加到末尾」那一种：insertAt 分支（script.js:5851）会把消息插到中间，
 * 那时最后一条不是本轮这句，LoreCodex 取「最后一条 user」会取错。
 */
function onSent(chatId) {
    if (!state.on || pendingType !== 'normal' || run || stopped) return;
    const ctx = ctxOf();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    if (!chat || !chat.length) return;
    if (chatId !== chat.length - 1) return;
    const last = chat[chat.length - 1];
    // 只要真正的用户楼：system 消息（sendSystemMessage 走的也是 sendMessageAsUser）
    // 不该拿来当检索输入。
    if (!last?.is_user || last.is_system || last.extra?.isSmallSys) return;
    if (!wrap() || typeof orig !== 'function') return;

    pendingType = '';
    // 注意：这里**不能 await**。await 了酒馆就会先等我们跑完再去跑数据库召回，
    // 两件事又变回串行，加速全部消失。
    run = fire('normal', chat, 'sent');
}

/** 起跑。promise 存进 run，等酒馆来调拦截器时再 await 它 */
function fire(type, chat, via) {
    const r = { type, via, t0: performance.now(), ok: false, used: false, headMs: 0, promise: null };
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
