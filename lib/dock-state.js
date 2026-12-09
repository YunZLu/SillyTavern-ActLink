/**
 * 浮板的状态机 —— 只管「现在该显示什么」，不碰 DOM，也不认识任何插件。
 *
 * 为什么单独拆出来：浮板的时序是本功能里最容易出错的部分（什么时候亮、
 * 什么时候该等用户、什么时候该自己消失）。把时序做成一个纯函数式的对象，
 * 就能在 node 里把每一种岔子跑一遍（见 test/dock-harness.mjs），
 * 而不用去猜浏览器里发生了什么。
 *
 * 每一行（item）的状态：
 *   idle     还没轮到它
 *   running  正在跑（有 t0，用来算秒数）
 *   ok       跑完了，成功
 *   failed   跑完了，失败 —— 只有这个状态能点「重试 / 跳过」
 *   skipped  用户选择跳过
 *   hidden   这一轮它根本不参与（没启用 / 没这件事），整行不显示
 *
 * 浮板本身的阶段：
 *   idle     没显示
 *   running  至少还有一项没结束
 *   deciding 全都结束了，但至少一项失败 → 停在这里等用户决定
 *   closing  已经放行（成功 / 跳过 / 停止），倒计时后收起
 */

export const ITEM_IDS = ['db', 'lore'];
export const LABELS = { db: '数据库', lore: 'lorecodex' };

const TERMINAL = new Set(['ok', 'failed', 'skipped', 'hidden']);

function blankItem() {
    return { status: 'idle', t0: 0, ms: 0, err: '', note: '', attempts: 0 };
}

export function createDock(options = {}) {
    const now = options.now || (() => Date.now());
    /** 放行之后隔多久收起。用户要求：自动继续 / 跳过 → 3 秒后消失 */
    const closeDelay = Number.isFinite(options.closeDelay) ? options.closeDelay : 3000;
    /** 失败后没人点，最多等这么久就自动跳过，别把酒馆卡死 */
    const decideTimeout = Number.isFinite(options.decideTimeout) ? options.decideTimeout : 30;

    const s = {
        open: false,
        phase: 'idle',
        /** 本轮开始时刻，用来给「还没轮到」的那一行算总时长 */
        t0: 0,
        round: 0,
        items: { db: blankItem(), lore: blankItem() },
        auto: { on: false, delay: 3 },
        /** 倒计时截止时刻（毫秒时间戳）；0 = 没有倒计时 */
        countdownEnd: 0,
        /** 'auto'（到点重试）/ 'timeout'（到点跳过） */
        countdownKind: '',
        closeAt: 0,
        /** 哪几项支持重试；由 begin 时传进来，模型自己不去探测插件 */
        retryable: { db: false, lore: true },
        /**
         * **自动**重试最多几次（设置面板里的「自动重试次数」）。
         * 手动点「重试」不受它限制 —— 用户想点几次就点几次。
         */
        retryMax: 2,
        /** 本轮已经自动重试过几次。手动重试不计数 */
        autoRetries: 0,
        decision: null,
        /** 用户点了重试、重跑的那一项还没出结果 —— 壳这时候不能放行 */
        retryInFlight: false,
        /** 「等重跑结束」的闸门，见 decide() */
        wait: null,
    };

    function elapsedOf(item, at) {
        if (item.status === 'running' && item.t0) return at - item.t0;
        if (item.ms) return item.ms;
        if (item.status === 'idle' && s.t0) return at - s.t0;
        return 0;
    }

    function anyFailed() {
        return ITEM_IDS.some((id) => s.items[id].status === 'failed');
    }

    function failedIds() {
        return ITEM_IDS.filter((id) => s.items[id].status === 'failed');
    }

    function allSettled() {
        return ITEM_IDS.every((id) => TERMINAL.has(s.items[id].status));
    }

    /** 这一轮真正参与过的项（有东西可显示） */
    function visibleIds() {
        return ITEM_IDS.filter((id) => s.items[id].status !== 'hidden');
    }

    function armDecision() {
        let resolve = () => {};
        const promise = new Promise((r) => { resolve = r; });
        s.decision = { promise, resolve, done: false };
        return s.decision;
    }

    function resolveDecision(action) {
        if (!s.decision || s.decision.done) return false;
        s.decision.done = true;
        s.decision.resolve(action);
        return true;
    }

    /** 「等重跑结束」的闸门。重跑那一项落地时放开 */
    function armWait() {
        if (s.wait) return s.wait;
        let resolve = () => {};
        const promise = new Promise((r) => { resolve = r; });
        s.wait = { promise, resolve };
        return s.wait;
    }

    function resolveWait(action) {
        if (!s.wait) return;
        const w = s.wait;
        s.wait = null;
        w.resolve(action);
    }

    /**
     * 重跑的那一项落地了没有。落地了就把闸门放下，让壳重新问一次
     * （这次它会拿到 'continue' 或者再等一次用户）。
     */
    function settleWait() {
        if (!s.retryInFlight) return;
        if (!allSettled()) return;
        s.retryInFlight = false;
        resolveWait('settled');
    }

    const api = {
        get state() { return s; },

        /** 开始一轮。只有 normal 才亮浮板：quiet 是别的插件在做摘要 */
        begin(type, opts = {}) {
            if (type && type !== 'normal') return false;
            s.round += 1;
            s.open = true;
            s.phase = 'running';
            s.t0 = now();
            s.closeAt = 0;
            s.countdownEnd = 0;
            s.countdownKind = '';
            s.items = { db: blankItem(), lore: blankItem() };
            s.autoRetries = 0;
            if (opts.retryable) s.retryable = { ...s.retryable, ...opts.retryable };
            if (opts.items) {
                for (const id of ITEM_IDS) {
                    if (opts.items[id] === 'hidden') s.items[id].status = 'hidden';
                }
            }
            if (s.decision) { s.decision.done = true; s.decision.resolve('continue'); }
            s.decision = null;
            s.retryInFlight = false;
            resolveWait('continue');
            return true;
        },

        setAuto(on, delay) {
            s.auto.on = !!on;
            const d = Number(delay);
            s.auto.delay = Number.isFinite(d) ? Math.min(30, Math.max(1, Math.round(d))) : s.auto.delay;
        },

        /**
         * 「自动重试次数」上限。手动重试不受影响 —— 用户点多少次都行。
         * 自动重试是浮板自己起的头，所以这个数也只有浮板管得着（壳里只有一道保险丝）。
         */
        setRetryMax(n) {
            const v = Number(n);
            s.retryMax = Number.isFinite(v) ? Math.min(10, Math.max(1, Math.round(v))) : 2;
            return s.retryMax;
        },

        /** 这一项开始跑了。重复调用只更新备注，不重置起跑时间 */
        run(id, note) {
            const it = s.items[id];
            if (!it || !s.open) return;
            if (it.status === 'running') {
                if (note !== undefined) it.note = String(note || '');
                return;
            }
            // 已经有结论的项不再复活：晚到的气泡 / 进度条不该把「完成」翻回「执行中」
            if (TERMINAL.has(it.status)) return;
            it.status = 'running';
            it.t0 = now();
            it.ms = 0;
            it.err = '';
            if (note !== undefined) it.note = String(note || '');
        },

        /**
         * 这一项结束了。已经是终态就不重复记（气泡和事件会各报一次）。
         *
         * result.ms  这一趟自己真实跑了多久。传了就用它当总耗时 —— 外面量得
         *            比这里准（比如 LoreCodex 提前那一发从起跑到自己结束的时间，
         *            不含等数据库的那段）。
         * result.force  唯一允许改写已出结论的例外：先前判成功、后到的权威结论
         *            说失败。原因是静默超时在「提前那发自己结束」时看不出来
         *            （LoreCodex 不抛错也不 toastr），只有壳进拦截器时才认得出。
         */
        done(id, result = {}) {
            const it = s.items[id];
            if (!it || !s.open) return false;
            const wantFail = !result.ok;
            let flipped = false;
            if (TERMINAL.has(it.status)) {
                if (!(result.force && wantFail && it.status === 'ok')) return false;
                flipped = true;
            }
            const at = now();
            const running = it.status === 'running';
            if (Number.isFinite(result.ms)) it.ms = Math.max(0, Math.round(result.ms));
            else it.ms = running && it.t0 ? at - it.t0 : it.ms;
            it.status = result.ok ? 'ok' : 'failed';
            it.err = result.ok ? '' : String(result.err || '');
            if (result.note !== undefined) it.note = String(result.note || '');
            it.t0 = 0;
            settleWait();
            return flipped;
        },

        skipItem(id) {
            const it = s.items[id];
            if (!it || !s.open) return;
            it.status = 'skipped';
            it.t0 = 0;
            settleWait();
        },

        hide(id) {
            const it = s.items[id];
            if (!it || !s.open) return;
            it.status = 'hidden';
            it.t0 = 0;
            settleWait();
        },

        /**
         * 全都结束了吗？结束且有失败就进入「等用户决定」。
         * 返回：'deciding' | 'closing' | ''（还没到时候）
         *
         * reopen：已经进了 closing（准备 3 秒后收起）也要拉回来。只有一种情况会用到 ——
         * 提前那一发自己结束时先报了「成功」，浮板开始收起，紧接着壳进拦截器才认出
         * 那是一次静默超时，改判成失败。不拉回来，用户连重试按钮都看不到。
         */
        settle(reopen = false) {
            if (!s.open) return '';
            if (s.phase === 'closing') {
                if (!reopen || !anyFailed()) return '';
            } else if (s.phase !== 'running') {
                return '';
            }
            if (!allSettled()) return '';
            if (anyFailed()) {
                s.phase = 'deciding';
                s.closeAt = 0;
                // 自动重试配额还留着才倒计时「自动重试」，用完了就退回「自动跳过」——
                // 配额用完不等于不让人点，手动那颗「重试」照样一直是亮的
                if (s.auto.on && s.autoRetries < s.retryMax) {
                    s.countdownEnd = now() + s.auto.delay * 1000;
                    s.countdownKind = 'auto';
                } else {
                    s.countdownEnd = now() + decideTimeout * 1000;
                    s.countdownKind = 'timeout';
                }
                armDecision();
                return 'deciding';
            }
            api.requestClose(closeDelay);
            return 'closing';
        },

        /**
         * 要不要停下来等用户？
         * 返回 'continue' 立刻放行；否则返回一个 Promise，等到用户点了 / 倒计时到点。
         *
         * 只有「能重试的项失败了」才值得停：停住 = 酒馆卡在拦截器链里，
         * 提示词还没被读走，这时重试才来得及。不能重试的失败停下来也没有意义，
         * 只会白白卡住酒馆。
         *
         * 另一个必须停的时机：用户点了重试、那一项正在重跑。数据库的重跑是
         * 改写「最后一楼」的用户消息，放行早了正文就按旧文本生成了。
         */
        async decide() {
            if (!s.open) return 'continue';
            if (s.retryInFlight) {
                if (allSettled()) {
                    s.retryInFlight = false;
                } else {
                    const v = await armWait().promise;
                    if (v === 'stop') return 'stop';
                    return api.decide();
                }
            }
            const canDo = failedIds().some((id) => s.retryable[id]);
            if (!canDo) {
                if (anyFailed()) {
                    // 有失败但没法重试：停在这里没意义，直接放行，浮板留着显示失败原因
                    api.requestClose(closeDelay);
                }
                return 'continue';
            }
            if (s.phase === 'running') api.settle();
            if (s.phase !== 'deciding') return 'continue';
            return s.decision ? s.decision.promise : 'continue';
        },

        /**
         * 用户点了重试：只重跑失败的那几项，成功的保持不动。
         *
         * **只在 `deciding` 阶段有效**。这是「重试」的语义决定的：它是「要不要重试」这个
         * 问题的答案，而壳只在 `decide()` 里问、只在那一刻能接住 'retry'。别的时候点它
         * （典型：数据库还在跑，lore 已经撞了 90 秒）会把这一项标成 running、置上
         * retryInFlight，却没有任何人去跑它 —— 数据库跑完后壳挂在「等重跑结束」那道闸门上
         * 永远等下去，整轮就这么挂了。
         */
        retry() {
            if (s.phase !== 'deciding') return [];
            const ids = failedIds().filter((id) => s.retryable[id]);
            if (!ids.length) return [];
            for (const id of ids) {
                const it = s.items[id];
                it.status = 'running';
                it.t0 = now();
                it.ms = 0;
                it.attempts += 1;
            }
            s.phase = 'running';
            s.countdownEnd = 0;
            s.countdownKind = '';
            s.closeAt = 0;
            s.retryInFlight = true;
            resolveDecision('retry');
            s.decision = null;
            return ids;
        },

        /**
         * 用户点了跳过：这一轮不要这几项的结果，然后放行。
         *
         * 不只是「失败的」—— 还在跑的也一并跳过。因为「跳过」常驻在浮板上，
         * 用户按它的时候往往正是某项还在转圈（只是太慢）；只跳失败的等于点了没反应。
         */
        skip() {
            for (const id of ITEM_IDS) {
                const st = s.items[id].status;
                if (st === 'failed' || st === 'running' || st === 'idle') api.skipItem(id);
            }
            resolveDecision('skip');
            s.decision = null;
            s.retryInFlight = false;
            // 跳过就是「不等了」。壳可能正挂在「等重跑结束」那道闸门上（用户先点了重试、
            // 又改主意点了跳过），光清 retryInFlight 不够，那道闸门也得放下，
            // 否则这一轮会一直挂着，酒馆就转在那里了。
            resolveWait('continue');
            api.requestClose(closeDelay);
            return true;
        },

        /** 用户点了停止：整轮作废，立刻收起 */
        stop() {
            resolveDecision('stop');
            s.decision = null;
            s.retryInFlight = false;
            resolveWait('stop');
            s.countdownEnd = 0;
            s.countdownKind = '';
            s.phase = 'closing';
            s.closeAt = now();
            return true;
        },

        /** 这一轮被外部结束了（generation_ended） */
        end() {
            if (!s.open) return '';
            if (s.phase === 'running') {
                const r = api.settle();
                if (r === 'deciding') return r;
            }
            if (s.phase !== 'deciding') api.requestClose(closeDelay);
            return '';
        },

        /**
         * 这一轮已经结束，之前挂着的「等用户决定」作废：这时候重试也赶不上了
         * （提示词早被读走），放行并照常收起，别让浮板卡在 deciding。
         */
        abandon() {
            if (!s.open) return;
            resolveDecision('continue');
            s.decision = null;
            s.retryInFlight = false;
            resolveWait('continue');
            if (s.phase === 'running' || s.phase === 'deciding') api.requestClose(closeDelay);
        },

        /** 放行之后隔 delay 毫秒收起 */
        requestClose(delay) {
            s.phase = 'closing';
            s.countdownEnd = 0;
            s.countdownKind = '';
            s.closeAt = now() + Math.max(0, delay || 0);
        },

        close() {
            s.open = false;
            s.phase = 'idle';
            s.closeAt = 0;
            s.countdownEnd = 0;
            s.countdownKind = '';
            if (s.decision) { s.decision.done = true; s.decision.resolve('continue'); }
            s.decision = null;
            s.retryInFlight = false;
            resolveWait('continue');
        },

        /**
         * 每 250ms 推一次。返回这一拍发生的事，没有就返回 ''：
         *   'close'      → 该收起了
         *   'auto-retry' → 倒计时到点，自动重试
         *   'auto-skip'  → 倒计时到点，自动跳过
         */
        tick() {
            if (!s.open) return '';
            if (s.countdownEnd && now() >= s.countdownEnd) {
                const kind = s.countdownKind;
                s.countdownEnd = 0;
                s.countdownKind = '';
                if (kind === 'auto') {
                    // 只在这里计数：倒计时真的走到头、自动重试真的要发生的那一次。
                    // 手动点「重试」不走这条路，所以点多少次都不会吃掉配额
                    s.autoRetries += 1;
                    return 'auto-retry';
                }
                return 'auto-skip';
            }
            if (s.phase === 'closing' && s.closeAt && now() >= s.closeAt) {
                api.close();
                return 'close';
            }
            return '';
        },

        /** 给渲染用的一份快照，别让外面直接改内部对象 */
        snapshot() {
            const at = now();
            const items = {};
            for (const id of ITEM_IDS) {
                const it = s.items[id];
                items[id] = {
                    id,
                    label: LABELS[id],
                    status: it.status,
                    ms: it.ms,
                    elapsed: elapsedOf(it, at),
                    err: it.err,
                    note: it.note,
                    attempts: it.attempts,
                    retryable: !!s.retryable[id],
                    // 手动重试**不看次数**（「自动重试次数」只管倒计时那条路），
                    // 但**要看阶段**：只有停在「等用户决定」时点它才有人接（见 retry()）
                    canRetry: s.phase === 'deciding' && it.status === 'failed' && !!s.retryable[id],
                    /** 失败了、但现在还不能重试（这一轮别的东西还在跑） */
                    retryWaiting: s.phase !== 'deciding' && it.status === 'failed' && !!s.retryable[id],
                };
            }
            return {
                open: s.open,
                phase: s.phase,
                retrying: s.retryInFlight,
                retryMax: s.retryMax,
                autoRetries: s.autoRetries,
                /** 自动重试配额用完了没有（用完了倒计时会改成「自动跳过」） */
                autoQuotaLeft: Math.max(0, s.retryMax - s.autoRetries),
                canRetryAny: ITEM_IDS.some((id) => items[id].canRetry),
                countdown: s.countdownEnd ? Math.max(0, Math.ceil((s.countdownEnd - at) / 1000)) : 0,
                countdownKind: s.countdownKind,
                auto: { ...s.auto },
                visible: visibleIds(),
                anyFailed: anyFailed(),
                items,
            };
        },

        // 测试用：把内部时钟换掉之后不用重新建对象
        _now: now,
    };

    return api;
}
