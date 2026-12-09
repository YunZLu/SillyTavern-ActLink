/**
 * 数据库那一行的「重试」—— 把它这一轮重新跑一遍。
 *
 * 它没有官方入口：剧情推进、剧情规划全在 shujuku 自己的 bundle 闭包里，
 * 对外只挂了 ACU_get/setCrossfireRollingDelta 两个全局。所以这里不调它的函数，
 * 而是照酒馆自己的做法，把它挂在两个事件上的那一摊重新派发一次：
 *
 *   message_sent              它靠这个事件记「用户刚发过这条」（12 秒时间窗）
 *   GENERATION_AFTER_COMMANDS 剧情推进就挂在这里，被酒馆 await
 *
 * 两个都不能省：
 *   - 只派 GENERATION_AFTER_COMMANDS，用户读完失败原因再点按钮早就超过 12 秒，
 *     它的门控会判成 stale_user_message，什么都不会发生（还会弹一句「已超过触发时间窗」）；
 *   - 只派 message_sent 就只是刷新了时间窗，活还是没干。
 *
 * ── 边界 ────────────────────────────────────────────────────────────────────
 * 1. **不会触发 LoreCodex。** 它只监听 CHAT_CHANGED，这两个事件它一个都不听；
 *    我们自己的抢跑（parallel.js 的 onSent）会被 synthetic 标记挡掉。
 *    这是这个功能唯一的硬约束 —— 用户明确要求「只要不触发 lore 就行」。
 * 2. 别的插件会跟着跑一遍：鱼忆、story-oracle、yuzi-phone 这些也监听
 *    GENERATION_AFTER_COMMANDS。用户已知并接受（它们本来就和数据库抢这一拍）。
 * 3. 只在「最后一楼是用户消息」时可用。这时它走的是「改写已有楼层」那条路
 *    （shujuku 的 strategy1），不会重新发送、不会多盖一层楼。
 * 4. 它自己失败时会从 emit 里扔 AbortError（redirectPlotSendEvent 那一套），
 *    在这里接住当成「失败」报给浮板，不往外传。
 */

import { beginSynthetic, endSynthetic } from './synthetic.js';

const LOG = '[SceneForge/dbRetry]';

const EV_FRESH = 'message_sent';
const EV_PLOT = 'GENERATION_AFTER_COMMANDS';

/** 这几个任务是「向量召回」那一支，重跑的位置不在 AFTER_COMMANDS，接不上 */
const VECTOR_ONLY = /纪要召回|向量索引/;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const ctxOf = () => window.SillyTavern.getContext();

export function createDbRetry(options = {}) {
    const { sources, onStart, onDone } = options;
    /** 等气泡出现的上限，测试台会调小 */
    const bubbleWait = Number.isFinite(options.bubbleWait) ? options.bubbleWait : 1500;
    let busy = false;
    let last = null;

    /**
     * 等它自己的气泡出现。它一开始干活就会挂一个任务气泡，所以「有气泡」
     * 就等于「它认了这一轮」。最多等 bubbleWait，没等到就按「没响应」报。
     */
    async function waitBubble() {
        const t0 = Date.now();
        for (;;) {
            try { sources?.scan?.(); } catch (_) { /* 忽略 */ }
            if (sources?.dbSeen) return true;
            if (Date.now() - t0 >= bubbleWait) return false;
            await delay(100);
        }
    }

    async function run() {
        if (busy) return { ok: false, err: '上一次重试还没结束', seen: false };

        const ctx = ctxOf();
        const es = ctx?.eventSource;
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
        if (!es?.emit) return { ok: false, err: '拿不到 eventSource', seen: false };
        if (!chat?.length) return { ok: false, err: '当前对话是空的', seen: false };

        const index = chat.length - 1;
        const msg = chat[index];
        if (!msg?.is_user || msg.is_system) {
            return { ok: false, err: '最后一楼不是用户消息，这时候重跑会错位', seen: false };
        }
        if (!String(msg.mes || '').trim()) {
            return { ok: false, err: '这一楼是空的，没东西可推进', seen: false };
        }
        if (VECTOR_ONLY.test(String(sources?.lastFeature || ''))) {
            return {
                ok: false,
                seen: false,
                err: '向量召回要挂在消息渲染那一拍上重跑，浮板这个位置接不上；请直接重新发送',
            };
        }

        busy = true;
        last = { at: Date.now(), index, ok: false, err: '', seen: false };
        try { onStart?.(); } catch (err) { console.warn(LOG, 'onStart 回调失败', err); }

        // 旧气泡留在原地会干扰判断：先把它记成「上一轮的」，只认之后新出现的
        try { sources?.resetDb?.(); } catch (_) { /* 忽略 */ }

        let aborted = false;
        beginSynthetic();
        try {
            // 1) 刷新「刚发过」的时间窗。这一步失败不影响后面，最多是它判 stale
            try {
                await es.emit(EV_FRESH, index);
            } catch (err) {
                console.warn(LOG, '补发 message_sent 失败，继续试剧情推进', err);
            }
            // 2) 重跑它自己那一摊。它中止时会从这里扔 AbortError
            await es.emit(EV_PLOT, 'normal', {}, false);
        } catch (err) {
            aborted = err?.name === 'AbortError';
            last.err = String(err?.message || err);
            if (!aborted) console.warn(LOG, '重跑剧情推进抛错', err);
        } finally {
            endSynthetic();
        }

        // 3) 判成败：它认了这次重试就会挂气泡，气泡的 tone 就是结论
        const seen = await waitBubble();
        let r = { seen: false, ok: false, err: '' };
        try { r = sources?.finishDb?.() || r; } catch (err) { console.warn(LOG, '读气泡结果失败', err); }

        busy = false;
        let out;
        if (r.seen) {
            out = { ok: r.ok, err: r.ok ? '' : (r.err || '数据库重跑失败'), seen: true };
        } else if (aborted) {
            out = { ok: false, err: '数据库中止了这次重试', seen: false };
        } else {
            out = {
                ok: false,
                seen: false,
                err: '数据库没有响应这次重试（剧情推进可能已关闭，或这一轮不在它的触发窗口里）',
            };
        }
        last = { ...last, ok: out.ok, err: out.err, seen: out.seen };
        try { onDone?.(out); } catch (err) { console.warn(LOG, 'onDone 回调失败', err); }
        return out;
    }

    return {
        run,
        get busy() { return busy; },
        get last() { return last; },
    };
}
