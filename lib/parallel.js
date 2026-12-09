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

import { isSynthetic } from './synthetic.js';

const LOG = '[ActLink/parallel]';
/** LoreCodex 的拦截器名，写死在它 manifest.json 的 generate_interceptor 里 */
const KEY = 'loreCodexGenerateInterceptor';

export const state = {
    on: false,
    installed: false,
    /** 上一轮：提前了多久、成没成、走的哪条路 */
    last: null,
};

// ── 给浮板用的钩子 ──────────────────────────────────────────────────────────
//
// 浮板（lib/dock.js）要知道 LoreCodex 什么时候开始、什么时候结束、成没成。
// 这些事只有这个壳知道，所以从这里往外报，浮板不去猜。
//
// 另外浮板要在「壳里面」做重试 —— 这是唯一没有竞态的时机：
// 酒馆 await 拦截器链（script.js:4505）的时候提示词还没被读走（5184），
// 壳不返回，5184 就还没开始，重试写回槽位的结果一定赶得上。

/**
 * 重跑次数的保险丝 —— **不是功能上限，是防跑飞的**。
 *
 * 手动点「重试」想点几次就点几次（用户要的就是这个），所以壳里不做「用户可配的上限」。
 * 「重试次数」那个设置只约束**自动重试**，而自动重试是浮板起的头（见 dock-state 的
 * `autoRetries`），壳根本分不出这一次 'retry' 是人点的还是倒计时点的 —— 也不该去分。
 *
 * 这里只留一道极高的保险：万一浮板那边出了岔子一直回 'retry'，别把酒馆转死。
 * 正常用永远碰不到 20。
 */
const RETRY_HARD_CAP = 20;

const listeners = new Set();
/** 浮板给的「要不要停一下问用户」，返回 Promise<'continue'|'retry'|'skip'|'stop'> */
let decider = null;
/** 这一次 orig 调用期间冒出来的 LoreCodex 报错（从 toastr 里捡的） */
let lastErr = '';
/** 只观察不抢跑：浮板开着但并发开关关着时用 */
let observeOnly = false;

/** 订阅壳的生命周期。返回退订函数 */
export function onEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function emit(ev) {
    for (const fn of [...listeners]) {
        try { fn(ev); } catch (err) { console.warn(LOG, '浮板回调抛错', err); }
    }
}

/** 浮板注入「停不停」的裁决函数。传 null 恢复原行为（不等任何人） */
export function setDecider(fn) {
    decider = typeof fn === 'function' ? fn : null;
}

/**
 * 只观察模式：并发开关关着时也把壳套上，只为把开始/结束/失败报给浮板。
 * 套壳本身不改时序（壳里照样 await 原来那个函数），所以可以常开。
 */
export function setObserve(on) {
    observeOnly = !!on;
    if (observeOnly) {
        try { install(); } catch (err) { console.warn(LOG, '只观察模式没装上', err); }
    } else if (!state.on) {
        uninstall();
    }
}

/**
 * 从 toastr 里捡 LoreCodex 的失败原因。
 *
 * 为什么要捡：它失败时不往外抛，自己在 catch 里 clear() 然后 return
 * （index.js:1113-1136），外面只能看到槽位被清空 —— 而「没检索到东西」
 * 也会清空槽位，两者分不出来。它唯一说出口的地方就是那句 toastr.warning。
 *
 * 只旁听，不吞、不改、不延迟任何一条消息。
 */
function installToastTap() {
    const t = typeof toastr !== 'undefined' ? toastr : null;
    if (!t || t.__sfTapped || typeof t.warning !== 'function') return;
    const origWarn = t.warning.bind(t);
    t.warning = function (msg, ...rest) {
        const s = String(msg ?? '');
        if (/LoreCodex/i.test(s) && /失败|出错|异常|error/i.test(s)) {
            lastErr = s;
            // 它自己都喊失败了，就别再等它那个拦截器了 —— 见 noteLoreFailure
            noteLoreFailure(s);
        }
        return origWarn(msg, ...rest);
    };
    t.__sfTapped = true;
}

/**
 * LoreCodex 自己弹了「检索失败」。
 *
 * 为什么不能只记下来等拦截器返回：它的拦截器是
 *   `await Promise.allSettled([runLoreRetrieval, runLoreSenseWorldbook])`
 * 翻书那趟失败之后 `finally` 会摘掉进度条（浮板上的备注就停住不动了），但
 * **另一趟（LoreSense）要是还挂着，allSettled 就一直不 resolve** ——
 * `mine.promise` 永远不落地，浮板上那一行就一直「执行中」、秒表一直走，
 * 明明它已经报错了。所以这里听到失败就当场把闸门放下，让壳立刻收手。
 */
function noteLoreFailure(msg) {
    const err = String(msg || 'LoreCodex 检索失败');
    if (run && !run.settled) run.failed = err;
    emit({ kind: 'lore-failed', err });
    if (!failGate || failGate.fired) return;
    failGate.fired = true;
    failGate.err = err;
    failGate.res('failed');
}

/** 等「它自己喊失败」的闸门。每次等之前重新架一个，别让上一轮的失败漏过来 */
function armFail() {
    let res = null;
    const promise = new Promise((r) => { res = r; });
    failGate = { promise, res, fired: false, err: '' };
    return failGate;
}

function disarmFail(gate) {
    if (failGate === gate) failGate = null;
}

/** 「跳过」的闸门。和 armFail 一样，每次等之前重新架 */
function armSkip() {
    let res = null;
    const promise = new Promise((r) => { res = r; });
    skipGate = { promise, res, fired: false };
    return skipGate;
}

function disarmSkip(gate) {
    if (skipGate === gate) skipGate = null;
}

/**
 * 给浮板用：用户点了「跳过」。
 * 光把浮板收起来不够 —— 壳这时候可能正卡在 `await mine.promise` 上（lore 还在跑），
 * 那样这一轮该等还是得等。这里把闸门放下，壳立刻放行、本轮不要这几项的结果。
 * 闸门还没架起来（壳还没开始等）也不要紧，`skipped` 会一直等着它。
 */
export function skipNow() {
    skipped = true;
    if (!skipGate || skipGate.fired) return false;
    skipGate.fired = true;
    skipGate.res('skip');
    return true;
}

/**
 * 仅供测试：把「读到了预算」和「读不到预算」两条路都跑一遍。
 * 传 0（或负数）表示未知。生产代码里没人调它。
 * 顺手把两条派生出来的阈值返回，省得为了验它们去真等 90 秒。
 */
export function __setLoreBudgetForTest(ms) {
    const n = Number(ms);
    loreBudgetMs = Number.isFinite(n) && n > 0 ? n : 0;
    budgetProbed = true;
    return { budget: loreBudgetMs, silent: silentAbortMs(), guard: settleGuardMs() };
}

/**
 * 仅供测试：直接问「跑了这么久、槽位现在是这个样子，算不算撞上限」。
 * 不然要验它就得真等 90 秒。
 * touched：面板这一趟有没有被写过 —— true 写过 / false 没写 / 不传 = 看不出来（按时间判）。
 */
export function __silentTimeoutForTest(ms, touched) {
    return silentTimeout(ms, '', touched === undefined ? null : { touched: () => touched });
}

let orig = null;
/** 这一轮提前跑的那一发：{ type, via, t0, ok, used, headMs, ms, err, settled, failed, promise } */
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
/** 等「LoreCodex 自己喊失败」的闸门（见 noteLoreFailure）。每次等之前重新架一个 */
let failGate = null;
/** 用户点了「跳过」的闸门：壳正卡在等 lore 的时候也要能立刻放行 */
let skipGate = null;
/**
 * 用户点了「跳过」—— 整轮都不要 lore 的结果。
 *
 * 为什么要有这个标记，光有闸门不够：浮板在「消息还没进 chat」的时候就亮了，
 * 而壳要等数据库跑完、酒馆来调拦截器才会开始等 lore。用户完全可能在那段空档里
 * 就按了跳过 —— 那会儿闸门还没架起来，一次性 resolve 会落空。标记是持久的，
 * 等壳真正开始等的时候看见它就直接放行。
 */
let skipped = false;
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
    // 浮板还在看着的时候壳不能摘：摘了浮板就既看不到进度，也没有可以停下来
    // 重试的地方（见文件头「浮板钩子」那段）。
    else if (!observeOnly) uninstall();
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
    installToastTap();
    if (!wrap()) console.warn(LOG, `没找到 ${KEY}，LoreCodex 是不是没启用？`);
    // 读一次它的检索预算（异步，不挡任何事）。真跑检索是几秒之后，那时早就读完了。
    void probeLoreBudget();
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
        const kind = normType(type);

        const work = (async () => {
            let ok = false;
            try {
                emit({ kind: 'lore-enter', type: kind, via: mine?.via || 'inline' });
                const first = await firstPass(mine, chat, contextSize, abort, type, calledAt);
                ok = first.ok;
                if (stopped) return;
                // 用户按了跳过 → 整轮都不要结果了，别再去问浮板「要不要重试」，
                // 那一步会让酒馆多等一个来回
                if (skipped) return;
                emit({ kind: 'lore-first', ok, err: first.err, ms: first.ms });

                // 没人接管（浮板关着）→ 到此为止，行为跟以前一模一样
                if (!decider) return;

                // 有失败 → 停在这里等用户（酒馆卡在 4505，5184 还没开始，重试来得及）
                // 没失败 → 也问一句：数据库那边可能失败了，同样要在这里停
                //
                // 三个回话要分清：
                //   'retry'（lore 失败）→ 重跑 lore。手动重试不限次数，只留一道保险丝
                //   'wait'              → 用户只重试了数据库，那一项还在跑。什么都不做，
                //                         但**不能放行**：放行了正文就按旧的用户消息生成了
                //   'retry' 但 lore 本来是好的 → 同 'wait'（保险，浮板那边理论上不会这么回）
                let attempt = 0;
                // 兜底：正常一轮最多被问几次「数据库还在重跑，再等等」。真到了这个数
                // 说明浮板那边出了岔子，放行总比把酒馆转死强。
                let dbWaits = 0;
                for (;;) {
                    const verdict = await decider({ loreOk: ok, type: kind });
                    if (verdict === 'stop') { stopped = true; return; }
                    if (verdict === 'wait' || (verdict === 'retry' && ok)) {
                        dbWaits += 1;
                        if (dbWaits > 100) break;
                        continue;
                    }
                    if (verdict !== 'retry') break;
                    if (attempt >= RETRY_HARD_CAP) {
                        console.warn(LOG, `重跑次数超过保险丝（${RETRY_HARD_CAP}），这一轮先放行`);
                        break;
                    }
                    attempt += 1;
                    emit({ kind: 'lore-retry', attempt });
                    const again = await runOnce(chat, contextSize, abort, type);
                    if (again.ok) {
                        ok = true;
                        emit({ kind: 'lore-retry-ok', attempt, ms: again.ms });
                        break;
                    }
                    emit({ kind: 'lore-retry-fail', attempt, err: again.err, ms: again.ms });
                }
            } finally {
                emit({ kind: 'lore-exit', ok, stopped });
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

/**
 * LoreCodex 的检索总预算，写死在它自己的 `index.js` 里：
 *
 *     const RETRIEVAL_TIMEOUT_MS = 90000;
 *
 * 到点它 abort 掉自己那一趟，然后在 catch 里 `if (signal.aborted) { clear(); return; }`
 * —— **不抛错、不 toastr**，只把提示位清空。所以「跑够久 + 槽位是空的」是外面唯一
 * 能认出这次静默超时的办法。
 *
 * 这个数不归我们管，它哪天改了（或者做成可配置）我们得跟着变，所以**不写死**：
 * 启动后去拉一次它自己的源码，正则抠出那个常量。拉不到（路径变了 / 改名了 / 离线）
 * 就退回默认 90 秒 —— 今天的 90 秒照样能用。
 *
 * 另外两个阈值都从它推出来，别各写各的：
 *   静默超时判据 = 预算 - 2 秒（我们量的起点比它早一点点）
 *   兜底放行     = 预算 + 10 秒（别抢在它前面）
 */
/**
 * 读不到它预算的时候怎么判？
 *
 * 先说清楚这是两害相权：这个数我们只有两个用法 ——
 *   1. 静默超时判据（跑够这么久 + 槽位空 = 撞上限）
 *   2. 兜底放行（别抢在它前面）
 *
 * v2.3.5 把 (1) 在未知时设成了无穷大（永不判超时），理由是「猜小了会误杀」。
 * 结果反过来更糟：**它 90 秒静默放弃，我们却报成功** —— 用户看到浮板绿了，
 * 实际上这一轮根本没有典籍，还以为检索跑通了。宁可偶尔多报一次失败，也不能假成功。
 *
 * v2.3.9 退回 88 秒（默认上限的 98%）。但那还是短：万一它把上限调大了（120 秒），
 * 一个 110 秒才正常跑完的检索会被误杀。
 *
 * 现在（v2.3.13）不再靠这个数认死理：**首选看它自己的结果面板**
 * （`#lorecodex_last_preview`，abort 那条路不写它，见 silentTimeout），
 * 这个数只是「面板看不到时」的兜底，所以可以放宽到 **3 分钟** ——
 * 它得比任何一次正常检索都长，才配叫兜底。
 *
 * 剩下的风险只剩「读不到预算 + 面板也看不到 + 它把上限调小了」这一格：
 * 那时一个 60 秒的静默 abort 会被当成没命中。`probeLoreBudget` 的多次重试
 * 会尽快把数读回来，读回来就一切照旧。
 */
const UNKNOWN_BUDGET_GUARD_MS = 300000;
/** 面板看不到时的时间兜底：3 分钟。比 88 秒宽松，因为真正的判据已经换成面板了 */
const UNKNOWN_SUSPECT_MS = 180000;
const LORE_INDEX_URL = '/scripts/extensions/third-party/lorecodex/extension/st-tree-lore/index.js';
/** 它往酒馆提示位里写的那个 tag */
const LORE_TAG = 'lorecodex_context';

/** 0 = 还没读到它的预算 */
let loreBudgetMs = 0;
/** 只有**真读到了**才置 true。读失败要留着下次再试 —— 一次失败就永久放弃是个坑 */
let budgetProbed = false;
let probeTries = 0;
const MAX_PROBE_TRIES = 6;

/** 静默超时判据：跑够这么久 + 槽位空 = 撞了它自己的上限。未知则用嫌疑阈值 */
const silentAbortMs = () => (loreBudgetMs ? Math.max(5000, loreBudgetMs - 2000) : UNKNOWN_SUSPECT_MS);
/** 兜底放行：已知就跟它走（+10 秒），未知用 5 分钟 */
const settleGuardMs = () => (loreBudgetMs ? loreBudgetMs + 10000 : UNKNOWN_BUDGET_GUARD_MS);
const guardMessage = () => `LoreCodex 超过 ${Math.round(settleGuardMs() / 1000)} 秒没结束（多半卡在 LoreSense 那一趟），本轮先放行`;

/**
 * 从 LoreCodex 自己的源码里读出它的检索预算。
 *
 * **读失败不算「探测过」**：以前只要调过一次就把 budgetProbed 置 true，于是页面刚起来
 * 那一下要是 404 / 超时 / 被 CSP 拦掉，这辈子都不会再试 —— 静默超时就永远认不出来，
 * 撞了 90 秒还报成功。现在失败会在下一轮 generation_started 再试，最多 6 次。
 * 不 await 它 —— 真跑检索是几秒之后的事，那会儿早就读完了。
 */
async function probeLoreBudget() {
    if (budgetProbed || probeTries >= MAX_PROBE_TRIES) return loreBudgetMs;
    // 只在真正的页面里探：Node 测试台没有 location，别在那儿发请求搅乱时序
    if (typeof location === 'undefined' || typeof fetch !== 'function') {
        budgetProbed = true;
        return loreBudgetMs;
    }
    probeTries += 1;
    let why = '';
    try {
        const resp = await fetch(LORE_INDEX_URL, { cache: 'no-cache' });
        if (!resp?.ok) {
            why = `HTTP ${resp?.status ?? '?'}`;
        } else {
            const src = await resp.text();
            const m = /RETRIEVAL_TIMEOUT_MS\s*=\s*(\d{3,7})/.exec(String(src || ''));
            const n = m ? Number(m[1]) : NaN;
            // 只认 10 秒到 10 分钟之间的数，别被别处的数字骗了
            if (Number.isFinite(n) && n >= 10000 && n <= 600000) {
                loreBudgetMs = n;
                budgetProbed = true;
                console.info(`[ActLink/parallel] LoreCodex 检索预算 = ${n}ms（从它源码里读到的）`);
                return loreBudgetMs;
            }
            why = '源码里没找到 RETRIEVAL_TIMEOUT_MS';
        }
    } catch (err) {
        why = String(err?.message || err);
    }
    console.info(`[ActLink/parallel] 第 ${probeTries}/${MAX_PROBE_TRIES} 次读 LoreCodex 检索预算失败（${why}），`
        + `先按 ${UNKNOWN_SUSPECT_MS / 1000} 秒的嫌疑阈值判超时`);
    return loreBudgetMs;
}

/** 等 promise，最多等 ms。超时返回 false —— 原来那个 promise 还在跑，不管它了 */
/** withGuard 超时返回它，用来跟「真的落地了」区分开 */
const GUARD_TIMEOUT = Symbol('guard-timeout');

/** 等 promise，最多等 ms。超时返回 GUARD_TIMEOUT —— 原来那个 promise 还在跑，不管它了 */
function withGuard(promise, ms) {
    let id = null;
    const guard = new Promise((resolve) => { id = setTimeout(() => resolve(GUARD_TIMEOUT), ms); });
    const settled = promise.then((v) => v ?? true, () => true);
    return Promise.race([settled, guard]).finally(() => { if (id) clearTimeout(id); });
}

/**
 * 等 LoreCodex 落地。三条出路，先到先算：
 *
 *   a. 它的 promise 落地了（正常情况）
 *   b. **它自己的进度条被摘掉** —— 「翻书那一趟结束了」的直接信号。
 *      这在「LoreSense 那一趟挂着、promise 永远不落地」时是唯一能用的：
 *      进度条照样会被 `finally` 摘掉，摘掉就该去看结果，不用傻等定时器
 *   c. 定时器到点
 *
 * 拿到 (b) 或 (c) 之后先判一次静默超时：认定了就当场收手。
 * 没认定（注入位有东西 = 真检索到了，只是没收尾）才继续等到兜底。
 *
 * 两段的起点都是**这一趟起跑的时刻**，不是「现在」：数据库比 lore 慢的时候，
 * 壳进拦截器时 lore 已经跑了 100 秒，再从「现在」起算就要多等一整轮 ——
 * 浮板那一行就一直数（用户看到的就是「秒数停在 90，浮板还在数」）。
 *
 * 返回 { arrived, silent, spent }：silent 非空 = 认定了静默超时。
 */
async function awaitLore(promise, startedAt, probe) {
    const spent = () => Math.round(performance.now() - startedAt);
    const settled = promise.then(() => 'settled', () => 'settled');
    const watcher = watchProgressPass();
    // 第一段：等到它自己的上限刚过一点（预算 + 1 秒）；进度条先消失也算这一段落了
    const firstStage = silentAbortMs() + 3000;
    try {
        const why = await withGuard(
            Promise.race([settled, watcher.promise]),
            Math.max(0, firstStage - spent()),
        );
        if (why === 'settled') return { arrived: true, silent: '', spent: spent() };
        // 进度条没了 / 定时器到点 → 该看结果了
        const silent = silentTimeout(spent(), '', probe);
        if (silent) return { arrived: false, silent, spent: spent() };
        // 第二段：注入位有东西（真检索到了，只是没收尾）→ 等到兜底
        const again = await withGuard(
            Promise.race([settled, watcher.promise]),
            Math.max(0, settleGuardMs() - spent()),
        );
        return { arrived: again === 'settled', silent: '', spent: spent() };
    } finally {
        watcher.stop();
    }
}

/**
 * LoreCodex 自己的「上次检索结果」面板。它在 `renderLastPreview` 里被更新
 * （lorecodex `index.js:819`，`$('#lorecodex_last_preview')`；元素在它 init 时
 * 一次性 append 进设置区，`index.js:1967` —— 面板收起来也在 DOM 里）。
 *
 * 为什么盯这个：它正常收尾的**每一条**路都会写 `lastInjectionSnapshot` 再调
 * `renderLastPreview` —— 命中、没命中（`skip:true, reason:'no hit'`）、连请求异常
 * （`reason:'检索请求异常'`）都写。**只有 abort 那条路在写之前就 return 了**
 * （`if (signal?.aborted) { clear(); return; }`）。
 *
 * 所以「跑完了 + 注入位空 + 这个面板没被写过」= 它是被自己掐掉的，**不用猜时间**。
 * 这比「跑够多少秒」硬得多：它把上限改成多少都照样认得出。
 */
const LORE_PREVIEW_SEL = '#lorecodex_last_preview';

function previewEl() {
    try {
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
        return document.querySelector(LORE_PREVIEW_SEL) || null;
    } catch (_) {
        return null;
    }
}

/**
 * 盯住结果面板：这一趟里它有没有被**写过**。
 *
 * 用 MutationObserver 而不是「比 innerHTML 前后差」：`box.html(...)` 每次都重建子节点，
 * 所以哪怕两次「跳过注入」渲染出一模一样的 HTML 也会触发一次 childList 变更。
 * 比字符串就不行了 —— 它摘要里那行是 `${took_ms}ms · ${turns}轮`，服务端万一没给这两个数，
 * 两次连续跳过就一模一样，会被误判成「没写过」→ 假失败。
 *
 * 返回 { touched, stop }：
 *   touched() → true 写过 / false 没写过 / null 看不出来（没元素、没有 MutationObserver、
 *               或者面板节点已经被换掉了）—— null 就交回时间判据。
 * stop() 只断开观察，**不清计数**，所以 stop 之后 touched() 照样能用。
 */
function watchPreview() {
    const none = { touched: () => null, stop: () => {} };
    const el = previewEl();
    if (!el) return none;
    if (typeof MutationObserver !== 'function') return none;
    let n = 0;
    let mo = null;
    try {
        mo = new MutationObserver((recs) => { n += recs.length; });
        mo.observe(el, { childList: true, subtree: true, characterData: true });
    } catch (_) {
        try { mo?.disconnect(); } catch (__) { /* 忽略 */ }
        return none;
    }
    return {
        touched: () => {
            // 节点被整个换掉了（面板重建过）→ 这一拍看不出来，别硬判
            if (el.isConnected === false) return null;
            return n > 0;
        },
        stop: () => { try { mo.disconnect(); } catch (_) { /* 忽略 */ } },
    };
}

/** 它自己那个翻书进度条。它在 = 翻书那一趟还在跑（见 cancelInFlight） */
const LORE_PROGRESS_SEL = '.lorecodex-progress';

/**
 * 等它自己的进度条**消失** —— 「翻书那一趟结束了」的直接信号，不用猜时间。
 *
 * 用户提的办法就是这一条：它跑的时候进度条一直在计时，那不计时了（摘掉了）
 * 就该去看结果，而不是傻等一个定时器。这在「LoreSense 那一趟挂着、拦截器的
 * promise 永远不落地」时尤其有用 —— 进度条照样会被 `finally` 摘掉。
 *
 * 从没见过进度条（没命中 / 被停用 / 拿不到 DOM）就永远不 fire，交回时间兜底。
 * 用轮询而不是 MutationObserver：这里的判据是「元素还在不在」，500ms 足够，
 * 也不用管谁把节点搬来搬去。
 */
function watchProgressPass() {
    const none = { promise: new Promise(() => {}), stop: () => {} };
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return none;
    let seen = false;
    let fired = false;
    let resolveGone = null;
    const promise = new Promise((r) => { resolveGone = r; });
    const id = setInterval(() => {
        if (fired) return;
        let el = null;
        try { el = document.querySelector(LORE_PROGRESS_SEL); } catch (_) { el = null; }
        if (el) { seen = true; return; }
        if (!seen) return;
        fired = true;
        resolveGone('pass-ended');
    }, 500);
    return { promise, stop: () => { clearInterval(id); } };
}

/**
 * 让 LoreCodex 自己把还在飞的那一趟掐掉。
 *
 * 它没暴露取消接口，但 `runLoreRetrieval` 开头有个「已有在飞 → abort 旧的」守卫
 * （lorecodex index.js:1082-1089）：再调一次拦截器，它会 abort 掉
 * `activeRetrievalAbort`、清空注入位、立刻返回。这正是它自己处理
 * 「上一轮还没跑完又来新消息」的方式，我们只是借来当取消键用。
 *
 * 只在 `.lorecodex-progress` 还在的时候调：那个元素由 startRetrievalProgress 挂上、
 * `finally` 里的 stopRetrievalProgress 摘掉 —— 它在就说明翻书那一趟真的还在跑。
 * 否则这一下会白起一趟新的检索，比不掐还糟。
 */
function cancelInFlight(chat) {
    try {
        if (typeof orig !== 'function') return false;
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
        if (!document.querySelector(LORE_PROGRESS_SEL)) return false;
        Promise.resolve(orig(Array.isArray(chat) ? chat : [], 8192, () => {}, 'normal')).catch(() => {});
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * 给外面用：这一轮已经彻底结束了（浮板都收起来了），如果 LoreCodex 那趟还在跑，
 * 它就是个孤儿 —— 没人要它的结果，它却一直占着主线程，表现就是「发完这条卡一阵」。
 */
export function cancelOrphan() {
    return cancelInFlight(ctxOf()?.chat);
}

/**
 * 静默超时的判据。返回 '' 表示没这回事。
 *
 * 注意「没检索到东西」也会把槽位清空 —— 所以光看槽位不够，分两层：
 *
 *   1. **首选：看它自己的结果面板**。它正常收尾都会往 `#lorecodex_last_preview`
 *      写一条（命中 / 没命中 / 请求异常都写），abort 那条路不写。所以
 *      「面板没被写过 + 槽位空」就是被掐掉了，**跟时间无关**。
 *   2. **兜底：面板看不到时**（面板没渲染、拿不到 DOM）才退回时间判据 ——
 *      跑够它自己的上限（预算 - 2 秒）。
 *
 * probe：这一趟起跑时挂上的「面板有没有被写过」观察器（见 watchPreview）。
 *        不传 / 传 null 就只走时间判据。
 */
const SILENT_FLOOR_MS = 5000;

function silentTimeout(ms, err, probe) {
    if (err) return '';
    // 几秒就返回、槽位空 —— 多半是「没输入 / 被停用 / 没命中」，它压根没跑起来
    if (!(ms >= SILENT_FLOOR_MS)) return '';
    let slot = '';
    try {
        slot = String(window.SillyTavern?.getContext?.()?.extensionPrompts?.[LORE_TAG]?.value ?? '');
    } catch (_) {
        return ''; // 读不到就别乱判，宁可当成功
    }
    if (slot.trim()) return '';
    const sec = Math.round(ms / 1000);
    // ── 首选：结果面板有没有被写过 ──
    const touched = probe ? probe.touched() : null;
    if (touched === true) return '';  // 写过 = 正常收尾（命中/跳过注入/请求异常都算）→ 不是超时
    if (touched === false) {
        return loreBudgetMs
            ? `撞上 LoreCodex 自己的 ${Math.round(loreBudgetMs / 1000)} 秒上限（它静默清空注入、不报错），这一轮没有典籍`
            : `跑了 ${sec} 秒后注入位和它的结果面板都是空的 —— 这一趟被它自己掐掉了（它静默清空注入、不报错），这一轮没有典籍`;
    }
    // ── 兜底：看不到面板，只能按时间 ──
    if (!(ms >= silentAbortMs())) return '';
    return loreBudgetMs
        ? `撞上 LoreCodex 自己的 ${Math.round(loreBudgetMs / 1000)} 秒上限（它静默清空注入、不报错），这一轮没有典籍`
        : `跑了 ${sec} 秒，注入位还是空的 —— 多半撞了它的超时上限（它静默清空注入、不报错），这一轮没有典籍`;
}

/**
 * 壳里的第一趟：提前那一发如果已经跑完就直接收，没跑过 / 跑挂了就老老实实跑一遍。
 * 返回 { ok, err, ms } —— 注意 LoreCodex 失败时**不抛错**，它自己 catch 掉了，
 * 所以「成功」只能靠「它有没有喊过失败」来判断（见 installToastTap）。
 */
async function firstPass(mine, chat, contextSize, abort, type, calledAt) {
    // 用户已经按过跳过了（可能是在等数据库那会儿按的）→ 一趟都别等
    if (skipped) {
        cancelInFlight(chat);
        return { ok: false, err: '', ms: mine ? Math.round(performance.now() - mine.t0) : 0 };
    }
    if (mine) {
        // 它自己已经喊过失败了（toastr）→ 别等那个可能永远不 resolve 的拦截器
        if (mine.failed) return { ok: false, err: mine.failed, ms: Math.round(performance.now() - mine.t0) };
        // 提前那一发落地时就已经认出是静默超时了（见 fire 的 settle）。
        // 这种失败**不要再跑一遍** —— 重跑只会再等一个 90 秒。
        if (mine.silent) {
            state.last = { at: Date.now(), type: normType(type), headMs: Math.round(calledAt - mine.t0), ok: false, via: mine.via };
            return { ok: false, err: mine.err, ms: mine.ms };
        }
        const gate = armFail();
        const sgate = armSkip();
        let res = { arrived: false, silent: '', spent: 0 };
        try {
            // 四条出路：它跑完了 / 它自己喊了失败 / 用户点了跳过 / 到点（见 awaitLore）
            res = await awaitLore(Promise.race([mine.promise, gate.promise, sgate.promise]), mine.t0, mine.probe);
        } finally {
            disarmFail(gate);
            disarmSkip(sgate);
        }
        if (sgate.fired) {
            // 跳过 = 这一轮不要它的结果。它还在飞就是孤儿了，留着只会继续占主线程
            // （和 onStopped 同一个道理），顺手掐掉。
            cancelInFlight(chat);
            return { ok: false, err: '', ms: Math.round(performance.now() - mine.t0) };
        }
        if (gate.fired) {
            return { ok: false, err: gate.err || mine.failed || 'LoreCodex 检索失败', ms: Math.round(performance.now() - mine.t0) };
        }
        if (res.silent) {
            // 到它自己的上限了、注入位还是空的 → 静默超时。这就是「lore 停在 90 秒」那一次
            state.last = { at: Date.now(), type: normType(type), headMs: Math.round(calledAt - mine.t0), ok: false, via: mine.via };
            return { ok: false, err: res.silent, ms: res.spent };
        }
        if (!res.arrived) {
            // 已经不等它了，但别把它留在后台烧主线程 —— 用户会觉得「发完了页面还很卡」
            cancelInFlight(chat);
            return { ok: false, err: guardMessage(), ms: res.spent };
        }
        if (stopped) return { ok: false, err: '', ms: 0 };
        // 关键：**等它落地的过程中**才认出来的静默超时，也必须在这里拦下。
        // 上面那个 `if (mine.silent)` 只挡得住「壳进拦截器之前它就已经落地了」
        // —— 数据库快的时候就是那样。数据库慢的时候壳进来时它还在飞，等到它
        // 静默返回、mine.silent 才被置上，以前会从这里直接掉下去重跑一遍，
        // 于是又白等一个 90 秒（用户看到的就是「第二次尝试一直计时」）。
        if (mine.silent) {
            state.last = { at: Date.now(), type: normType(type), headMs: Math.round(calledAt - mine.t0), ok: false, via: mine.via };
            return { ok: false, err: mine.err, ms: mine.ms };
        }
        if (mine.ok) {
            // 提前那一发「没抛错」不等于「成功了」：LoreCodex 失败时自己 catch 掉了，
            // 只留一句 toastr。所以这里还得看它有没有喊过。
            const earlyErr = lastErr;
            lastErr = '';
            if (!mine.used) {
                mine.used = true;
                // 酒馆来调它的时候，它已经跑了多久（含等数据库的时间，给浮板看）
                mine.headMs = Math.round(calledAt - mine.t0);
                // 但判静默超时必须用「这一趟自己跑了多久」，不能用 headMs：
                // headMs 是「起跑 → 酒馆来调拦截器」的墙钟，中间夹着数据库的耗时。
                // 数据库慢的时候 headMs 早就过 88 秒了，会把一次 60 秒就正常跑完的
                // 检索误判成「撞了 90 秒上限」。
                const realMs = mine.ms || mine.headMs;
                const silent = silentTimeout(realMs, earlyErr, mine.probe);
                state.last = { at: Date.now(), type: normType(type), headMs: mine.headMs, ok: !earlyErr && !silent, via: mine.via };
                if (silent) return { ok: false, err: silent, ms: realMs };
            }
            return { ok: !earlyErr, err: earlyErr, ms: mine.ms || mine.headMs };
        }
        // 提前那次失败了 → 老老实实再跑一遍，别把这一轮搞坏
    }
    return runOnce(chat, contextSize, abort, type);
}

/** 直接调一次 LoreCodex，把它喊出来的失败捡回来 */
async function runOnce(chat, contextSize, abort, type) {
    // 同上：跳过是持久的，别让重试这一趟又把整轮拖住
    if (skipped) return { ok: false, err: '', ms: 0 };
    lastErr = '';
    const t0 = performance.now();
    // 这一趟起跑前先盯上它那张「上次检索结果」面板（见 watchPreview / silentTimeout）
    const probe = watchPreview();
    let thrown = null;
    let res = { arrived: true, silent: '', spent: 0 };
    const gate = armFail();
    const sgate = armSkip();
    try {
        res = await awaitLore(
            Promise.race([Promise.resolve(orig(chat, contextSize, abort, type)), gate.promise, sgate.promise]),
            t0,
            probe,
        );
    } catch (err) {
        thrown = err;
    } finally {
        disarmFail(gate);
        disarmSkip(sgate);
        // 只断开观察，计数留着 —— 下面判静默超时还要问它
        probe.stop();
    }
    const ms = res.spent || Math.round(performance.now() - t0);
    if (thrown) return { ok: false, err: String(thrown?.message || thrown), ms };
    // 用户点了跳过 → 本轮不要结果，也不用问要不要重试。它还在飞就掐掉
    if (sgate.fired) {
        cancelInFlight(chat);
        return { ok: false, err: '', ms };
    }
    // 它自己弹了「检索失败」→ 立刻收手，不用等那个可能永远不 resolve 的拦截器
    if (gate.fired) return { ok: false, err: gate.err || lastErr || 'LoreCodex 检索失败', ms };
    // 重试这一趟同样认静默超时 —— 这就是用户看到的那一次：
    // 第二次尝试时 lore 自己的提示停在 90 秒，它静默清空注入、正常返回
    if (res.silent) return { ok: false, err: res.silent, ms };
    // 重试这一趟也可能卡住（同上），超了就放行，别让酒馆一直卡在拦截器里
    if (!res.arrived) {
        cancelInFlight(chat);
        return { ok: false, err: guardMessage(), ms };
    }
    if (lastErr) {
        const e = lastErr;
        lastErr = '';
        return { ok: false, err: e, ms };
    }
    // 落地了也要判一次：正常返回 + 注入位空 + 它的结果面板没被写过 = 静默超时
    const silent = silentTimeout(ms, '', probe);
    if (silent) return { ok: false, err: silent, ms };
    return { ok: true, err: '', ms };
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
    // 酒馆的 abort 只掐它自己的请求，LoreCodex 那一趟照样跑到 90 秒。于是按了停止
    // 之后它的进度条又冒出来接着数、主线程也一直被占着 —— 用户看到的就是
    // 「浮板没了，但 lore 还在跑」。这里让它自己收手。
    if (cancelInFlight(ctxOf()?.chat)) console.debug(LOG, '停止：已让 LoreCodex 掐掉还在飞的那一趟');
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
    // 还没读到它的检索预算就再试一次（上次可能 404 / 超时 / 被拦）。
    // 已经读到或已经试满就立刻返回，不花任何代价。
    void probeLoreBudget();
    // 浮板开着的时候即使并发开关关着壳也还在，所以复位要照做，否则上一轮的
    // stopped / 闸门会被这一轮继承。
    if (!state.on && !observeOnly) return;
    run = null;
    stopped = false;
    skipped = false;
    stopGate = null;
    failGate = null;
    skipGate = null;
    abortFn = null;
    lastErr = '';
    if (dryRun) return;

    // 只有「正常发一条新消息」才有得提前。重生成 / 滑动 / 继续都不发新楼，
    // 也没有可重叠的东西，等酒馆按正常流程调我们就行。
    const t = normType(type);
    pendingType = t === 'normal' ? t : '';
    if (!state.on || pendingType !== 'normal') return;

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
    // 数据库那一行重试时，会替它补发一次 message_sent 刷新它自己的时间窗。
    // 那不是真的发了消息，绝不能借这一下抢跑 LoreCodex —— 用户的要求就是
    // 「重试可以，别把 lore 也重跑一遍」。
    if (isSynthetic()) return;
    if (!state.on || pendingType !== 'normal' || run || stopped || skipped) return;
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
    const r = {
        type, via, t0: performance.now(), ok: false, used: false,
        headMs: 0, ms: 0, err: '', silent: false, settled: false, failed: '', promise: null,
        // 起跑前先盯上它那张结果面板 —— 判静默超时要问它「这一趟写过没有」（见 silentTimeout）
        probe: watchPreview(),
    };
    lastErr = '';
    // 浮板要在「消息还没进 chat」的时候就把 LoreCodex 那一行点亮
    emit({ kind: 'lore-early', type, via });
    /**
     * 提前这一发**自己**结束了就报一次。
     * 为什么要在这里报：酒馆要等数据库跑完才会来调拦截器（interceptor 在
     * sendMessageAsUser 之后），所以 lore 60 秒就跑完了，浮板上的秒表还得跟着
     * 数据库一路数到一百多秒才变「完成」。这一报让浮板按真实耗时收尾。
     *
     * 这里还要顺手认出**静默超时**：LoreCodex 撞到自己的 90 秒上限时不抛错、
     * 不 toastr，只把注入位清空然后正常返回 —— 在我们看来就是「成功」。以前
     * 这一发落地时报的是绿的，等壳进拦截器才改判，中间那段时间浮板一直是成功，
     * 用户看到的就是「明明没检索记录，浮板说成功」。现在落地时就判一次。
     */
    const settle = (ok, err) => {
        r.settled = true;
        r.ms = Math.round(performance.now() - r.t0);
        r.err = String(err || '');
        r.ok = !!ok && !r.err;
        if (r.ok) {
            const silent = silentTimeout(r.ms, '', r.probe);
            if (silent) {
                r.ok = false;
                r.silent = true;
                r.err = silent;
            }
        }
        // 只断开观察，计数留着 —— 壳进拦截器时可能还要再问一次（见 firstPass）
        r.probe.stop();
        emit({ kind: 'lore-settled', type, ok: r.ok, err: r.err, ms: r.ms });
    };
    try {
        r.promise = Promise.resolve(orig(chat, 8192, () => {}, type))
            .then(() => {
                // 静默超时只能从 toastr 里捡（见 installToastTap）
                settle(true, lastErr);
            }, (err) => {
                console.warn(LOG, '提前跑失败，这一轮改回酒馆正常调用', err);
                settle(false, err?.message || err);
            });
    } catch (err) {
        console.warn(LOG, '提前跑直接抛错，这一轮改回酒馆正常调用', err);
        r.promise = Promise.resolve();
        settle(false, err?.message || err);
    }
    return r;
}
