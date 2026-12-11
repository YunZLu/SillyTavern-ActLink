/** 书库 → 有序幕列表的拍平逻辑（导出与预览共用）。 */
import { parseChineseOrArabicInt } from './importer.js';

/** null / undefined / 空串表示「无章节序」（设定类条目），一律排到最后，避免 Number(null)=0 抢到 0 楼。 */
function toOrder(v) {
    if (v === null || v === undefined || v === '') return Number.MAX_SAFE_INTEGER;
    const n = Number(v);
    return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

export function sortByOrder(list) {
    return list.slice().sort((a, b) => toOrder(a?.order) - toOrder(b?.order));
}

const CHAP_NUM_RE = /第\s*([0-9０-９]+|[零〇一二三四五六七八九十百千万两]+)\s*[章节回话話幕]/;

/** 从「第123章 xxx」里取章节号；取不到返回 null（序幕 / 番外 / 无编号）。 */
export function chapterNumberOf(text) {
    const m = CHAP_NUM_RE.exec(String(text || ''));
    if (!m) return null;
    const n = parseChineseOrArabicInt(m[1]);
    return n !== null && n > 0 ? n : null;
}

/** 标签统一成去空的字符串数组：LoreCodex 里叫 tone_tags，自家 importer 也是这个名字。 */
function normalizeTags(...lists) {
    const out = [];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const t of list) {
            const s = String(t || '').trim();
            if (s && !out.includes(s)) out.push(s);
        }
    }
    return out;
}

/**
 * 一幕的正文（多 node 拼接）。和 flattenScenes 里那段逻辑一致，
 * 单独拆出来是为了「先筛后拼」：只有真要写进聊天的幕才拼正文，
 * 整本书拼一遍是几十万到上百万字符的分配。
 */
export function sceneText(pack, scene) {
    const own = Array.isArray(scene?.ids) && scene.ids.length ? scene.ids : (scene?.nodeId ? [scene.nodeId] : []);
    if (!own.length) return '';
    return own.map((id) => String(pack?.textsData?.[id]?.text || '')).filter(Boolean).join('\n\n').trim();
}

/**
 * 把书库拍平成有序的幕列表。volume 为空表示全书。
 * 一幕的正文可能由多个 node_id 组成（scene_ids），按序拼回去。
 *
 * opts.withText = false 时不拼正文：只数一遍字数、记下有没有正文。
 * 面板上「共几幕 / 导出几幕 / 多少字」这类活只需要计数，可整本书拼一遍正文是几十万到
 * 上百万字符的字符串分配 —— 章节范围那个输入框每敲一个数字都会走一遍，白白卡手。
 */
export function flattenScenes(pack, volume = '', opts = {}) {
    const withText = opts.withText !== false;
    const arcs = sortByOrder(Array.isArray(pack?.indexData?.arcs) ? pack.indexData.arcs : []);
    const out = [];
    for (const arc of arcs) {
        if (volume && String(arc.series || '').trim() !== volume) continue;
        const arcChap = chapterNumberOf(arc.title);
        const arcTags = normalizeTags(arc?.tone_tags);
        const arcScenes = sortByOrder(Array.isArray(arc.scenes) ? arc.scenes : []);
        arcScenes.forEach((sc, arcIndex) => {
            const ids = Array.isArray(sc.scene_ids) && sc.scene_ids.length ? sc.scene_ids : [sc.node_id];
            const text = withText
                ? ids.map((id) => String(pack.textsData?.[id]?.text || '')).filter(Boolean).join('\n\n').trim()
                : '';
            let chars = Number(sc.chars) || 0;
            let hasText = false;
            if (withText) {
                chars = chars || text.length;
                hasText = !!text;
            } else {
                // 没有预存字数才去数：`.length` 不复制字符串，比拼一遍便宜得多
                // 仅在元信息模式下未加载正文时，优先依据预存 chars 判定是否有正文；已加载正文则以 textsData 为准
                if (pack?._textsLoaded === false) {
                    hasText = sc.chars !== undefined ? Number(sc.chars) > 0 : true;
                } else {
                    hasText = ids.some((id) => !!pack.textsData?.[id]?.text);
                }
                if (!chars) {
                    for (const id of ids) chars += String(pack.textsData?.[id]?.text || '').length;
                }
            }
            const title = String(sc.title || arc.title || '');
            out.push({
                nodeId: sc.node_id,
                /** 这一幕的正文由哪几个 node 组成（导出时按需拼，别整本拼） */
                ids,
                title,
                arcTitle: String(arc.title || ''),
                series: String(arc.series || '').trim(),
                chars,
                chapNum: arcChap ?? chapterNumberOf(title),
                /** 这一幕的标签（LoreCodex 的 tone_tags，没有就沿用章的） */
                tags: normalizeTags(sc?.tone_tags, arcTags),
                /** 本幕在所属章里是第几幕 / 这一章一共几幕：没幕名时用来拼「章名 2」 */
                arcIndex: arcIndex + 1,
                arcSceneCount: arcScenes.length,
                text,
                hasText,
            });
        });
    }
    return out;
}

/**
 * 一幕的显示名。
 *   · 有幕名 → 用幕名（幕名里重复了章号就去掉，章头已经写着「第 12 章」）
 *   · 没幕名（幕名和章名一样 / 空的）→ 用章名；一章切了好几幕就补序号「章名 2」
 * 以前没幕名时写「正文」，一章几幕全叫「正文」分不出谁是谁。
 * full = true 时保留「第 12 章 」这种编号（楼层标题的「加完整标题」那档用）。
 */
export function sceneLabel(scene, { full = false } = {}) {
    if (!scene) return '';
    const arc = String(scene.arcTitle || '').trim();
    const own = String(scene.title || '').trim();
    const count = Number(scene.arcSceneCount) || 1;
    const idx = Number(scene.arcIndex) || 1;
    const bare = (t) => {
        const s = String(t || '').replace(/^\s*第\s*[0-9０-９零〇一二三四五六七八九十百千万两]+\s*[章节回话幕話]\s*[、,，.。:：\-—·]?\s*/, '').trim();
        return s || String(t || '').trim();
    };
    if (!own || (arc && own === arc)) {
        const base = full ? (arc || own) : bare(arc || own);
        if (!base) return '';
        return count > 1 ? `${base} ${idx}` : base;
    }
    if (full) return own;
    const sameNo = scene.chapNum != null && chapterNumberOf(own) === scene.chapNum;
    return sameNo ? (bare(own) || own) : own;
}

/**
 * 按章节范围挑幕（导出用）。同一章拆成多幕时整章一起进。
 * 书库里一个章节号都取不到时退化成按顺序号，免得「填了范围导不出东西」。
 */
export function filterByChapter(scenes, from, to) {
    const f = Number(from) || 0;
    const t = Number(to) || 0;
    if (!f && !t) return scenes;
    const hasNumbers = scenes.some((s) => s.chapNum != null);
    return scenes.filter((s, i) => {
        const n = hasNumbers ? s.chapNum : i + 1;
        if (n == null) return !f;
        return n >= f && (!t || n <= t);
    });
}

export function listVolumes(pack) {
    const arcs = Array.isArray(pack?.indexData?.arcs) ? pack.indexData.arcs : [];
    const out = [];
    for (const a of arcs) {
        const s = String(a.series || '').trim();
        if (s && !out.includes(s)) out.push(s);
    }
    return out;
}
