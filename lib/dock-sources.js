/**
 * 浮板的两只「眼睛」：不碰插件代码，只看它们自己画在页面上的那两样东西。
 *
 *   数据库     `.acu-notice-bubble`（龙血玄黄自己的通知气泡，标题就是任务名）
 *   LoreCodex  `.lorecodex-progress`（它自己的翻书进度条）
 *
 * 为什么用看 DOM 而不是订阅：两家的进度都是闭包里的私有函数
 * （shujuku 的 beginNoticeTask_ACU / LoreCodex 的 updateRetrievalProgress），
 * 外部拿不到，改它们就得维护私版分支。DOM 是它们唯一对外露出的东西。
 *
 * 气泡只负责两件事：**点亮**（数据库开始干活了）和**带上失败原因**。
 * 「跑完了」不用气泡消失来判断 —— 气泡是个 toast，任务结束之后还会挂几秒，
 * 拿它当结束信号会把「完成」显示成「还在跑」。结束信号改用酒馆自己的事件：
 * `GENERATION_AFTER_COMMANDS`（剧情推进在里面被 await）和
 * `USER_MESSAGE_RENDERED`（向量召回在里面被 await），把监听器挂到**最后**
 * 就等于是「数据库这一摊已经干完了」。酒馆是一个个 await 监听器的
 * （public/lib/eventemitter.js:144-152），排最后就是跑在最后。
 *
 * 代价必须写清楚：**这是靠文案和 class 认的**。它们哪天改了 class 或任务名，
 * 浮板就认不出来 —— 认不出来时我们什么都不做（不隐藏、不改状态），
 * 页面回到它们原来的样子，不会崩，也不会挡住用户。这是刻意选的降级方向。
 */

const LOG = '[ActLink/dock]';

/** 只有这些任务名算「数据库在干活」。桌宠的玩笑、配置保存之类的不算 */
const DB_FEATURES = [
    '剧情规划', '剧情推进', '交火召回', '交火索引',
    '自动填表', '正文优化', '向量索引', '纪要召回',
];

const DB_SEL = '.acu-notice-bubble';
const LORE_SEL = '.lorecodex-progress';

const HIDDEN_ATTR = 'data-sf-owned';

/** 认出来的节点先藏起来，交给浮板显示；浮板收起时还原 */
function takeover(node) {
    if (!node || node.getAttribute(HIDDEN_ATTR)) return;
    node.setAttribute(HIDDEN_ATTR, '1');
    node.dataset.sfPrevDisplay = node.style.display || '';
    node.style.setProperty('display', 'none', 'important');
}

function release(node) {
    if (!node || !node.getAttribute?.(HIDDEN_ATTR)) return;
    node.style.removeProperty('display');
    node.style.display = node.dataset.sfPrevDisplay || '';
    node.removeAttribute(HIDDEN_ATTR);
}

function textOf(node, sel) {
    const el = node.querySelector(sel);
    return el ? String(el.textContent || '').trim() : '';
}

function matchDbFeature(name) {
    const s = String(name || '');
    if (!s) return '';
    return DB_FEATURES.find((f) => s.includes(f)) || '';
}

function toneOf(node) {
    const cls = String(node.className || '');
    if (/\bacu-notice-bubble--error\b/.test(cls)) return 'error';
    if (/\bacu-notice-bubble--warning\b/.test(cls)) return 'warning';
    if (/\bacu-notice-bubble--success\b/.test(cls)) return 'success';
    return 'info';
}

export function createSources(hooks = {}) {
    /** 正在盯着的那个数据库气泡 */
    let dbCur = null;
    /** 这一轮到底见没见过数据库的气泡 */
    let dbSeen = false;
    /** 上一轮留下的气泡节点：重试之后只认新出现的，不然读到的是旧的结论 */
    let stale = new Set();
    /** 这一轮最后一次认出来的任务名，重试前用来判断「这支重跑接不接得上」 */
    let lastFeature = '';
    /** 上一次看到的 LoreCodex 进度条 */
    let loreCur = null;
    let timer = null;
    let observer = null;
    let running = false;

    function releaseAll() {
        try {
            for (const node of document.querySelectorAll(`[${HIDDEN_ATTR}]`)) release(node);
        } catch (_) { /* 忽略 */ }
    }

    /**
     * 认数据库的气泡。
     *
     * 把**所有**认出来的气泡都收编（它们都是数据库的进度，留在页面上就是重复信息），
     * 但只把**最后一个**当成「现在这一件」—— 通知列表是按创建顺序追加的，
     * 排在最后的就是最新开始的那个。只认第一个会出问题：上一件的 toast 还没散，
     * 新的已经开始，就会一直读着旧的那条，新的那条反而在页面上闪。
     */
    function scanDb() {
        let now = null;
        for (const node of document.querySelectorAll(DB_SEL)) {
            if (stale.has(node)) continue;
            const feature = matchDbFeature(textOf(node, '.acu-notice-bubble__heading'));
            if (!feature) continue;
            takeover(node);
            now = { el: node, feature, tone: toneOf(node), text: textOf(node, '.acu-notice-bubble__text') };
        }
        if (!now) return;
        if (!dbCur || dbCur.el !== now.el) {
            dbCur = { el: now.el, feature: now.feature, tone: now.tone, text: now.text, err: '' };
            dbSeen = true;
            try { hooks.onDbRun?.(dbCur.feature, dbCur.text); } catch (err) { console.warn(LOG, 'db run 回调失败', err); }
            return;
        }
        dbCur.feature = now.feature;
        dbCur.text = now.text;
        dbCur.tone = now.tone;
        if (now.tone === 'error') dbCur.err = now.text || dbCur.err;
        try { hooks.onDbTick?.(dbCur.feature, dbCur.text); } catch (_) { /* 忽略 */ }
    }

    function scanLore() {
        const node = document.querySelector(LORE_SEL);
        if (!node) return;
        takeover(node);
        const text = textOf(node, '.lorecodex-progress-text') || '翻书中';
        const secs = textOf(node, '.lorecodex-progress-time');
        const line = secs ? `${text} · ${secs}` : text;
        if (!loreCur || loreCur.el !== node) {
            loreCur = { el: node, text: line };
            try { hooks.onLoreRun?.(line); } catch (err) { console.warn(LOG, 'lore run 回调失败', err); }
            return;
        }
        if (line !== loreCur.text) {
            loreCur.text = line;
            try { hooks.onLoreTick?.(line); } catch (_) { /* 忽略 */ }
        }
    }

    function scan() {
        if (!running) return;
        try { scanDb(); } catch (err) { console.warn(LOG, '扫数据库气泡失败', err); }
        try { scanLore(); } catch (err) { console.warn(LOG, '扫 LoreCodex 进度失败', err); }
    }

    /**
     * 光靠 400ms 轮询会露馅：气泡插进 DOM 到我们收编之间最多差半秒，
     * 用户看到的是「它自己的提示闪一下，然后才变成浮板」。
     *
     * 所以盯着 body 的新增节点，一旦冒出来就**当场**收编 —— MutationObserver
     * 的回调排在本次任务结束、浏览器绘制之前，`display:none` 赶得上第一帧，
     * 那一闪就没了。轮询留着兜底（节点原地复用、class 后改的情况它接不住）。
     */
    function onMutations(records) {
        if (!running) return;
        for (const rec of records) {
            const added = rec.addedNodes;
            for (let i = 0; i < added.length; i += 1) {
                const node = added[i];
                if (!node || node.nodeType !== 1) continue;
                let hit = false;
                try {
                    hit = node.matches(DB_SEL) || node.matches(LORE_SEL)
                        || (node.childElementCount > 0 && !!node.querySelector(`${DB_SEL}, ${LORE_SEL}`));
                } catch (_) { /* 忽略 */ }
                if (hit) { scan(); return; }
            }
        }
    }

    function watch() {
        if (observer || typeof MutationObserver !== 'function') return;
        try {
            observer = new MutationObserver(onMutations);
            observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
        } catch (err) {
            observer = null;
            console.warn(LOG, '盯不住新气泡，只能退回轮询', err);
        }
    }

    function unwatch() {
        if (!observer) return;
        try { observer.disconnect(); } catch (_) { /* 忽略 */ }
        observer = null;
    }

    /**
     * 数据库这一摊干完了（由酒馆那两个事件触发）。
     * 返回 { seen, ok, err }：没见过气泡 = 这一轮数据库没干活。
     */
    function finishDb() {
        const seen = dbSeen || !!dbCur;
        const failed = !!dbCur?.err || dbCur?.tone === 'error';
        const err = failed ? (dbCur?.err || dbCur?.text || '数据库执行失败') : '';
        const feature = dbCur?.feature || lastFeature;
        if (dbCur?.feature) lastFeature = dbCur.feature;
        dbCur = null;
        dbSeen = false;
        return { seen, ok: !failed, err, feature };
    }

    /** 把现在页面上已有的气泡记成「旧的」，之后只认新出现的 */
    function markStale() {
        try { stale = new Set(document.querySelectorAll(DB_SEL)); } catch (_) { stale = new Set(); }
    }

    return {
        start() {
            if (running) return;
            running = true;
            dbCur = null;
            dbSeen = false;
            loreCur = null;
            stale = new Set();
            lastFeature = '';
            scan();
            watch();
            timer = setInterval(scan, 400);
        },
        stop() {
            running = false;
            unwatch();
            if (timer) { clearInterval(timer); timer = null; }
            dbCur = null;
            dbSeen = false;
            loreCur = null;
            stale = new Set();
            releaseAll();
        },
        /** 一轮开始前清干净，别把上一轮的残留当成这一轮 */
        reset() {
            dbCur = null;
            dbSeen = false;
            loreCur = null;
            stale = new Set();
            releaseAll();
        },
        /** 只清数据库那一半（重试用）：旧气泡留着，但不再认它 */
        resetDb() {
            dbCur = null;
            dbSeen = false;
            markStale();
        },
        releaseAll,
        scan,
        finishDb,
        get dbSeen() { return dbSeen; },
        get lastFeature() { return lastFeature; },
        get loreRunning() { return !!loreCur; },
    };
}
