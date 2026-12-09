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
        for (const sc of sortByOrder(Array.isArray(arc.scenes) ? arc.scenes : [])) {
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
                hasText = ids.some((id) => !!pack.textsData?.[id]?.text);
                if (!chars) {
                    for (const id of ids) chars += String(pack.textsData?.[id]?.text || '').length;
                }
            }
            const title = String(sc.title || arc.title || '');
            out.push({
                nodeId: sc.node_id,
                title,
                arcTitle: String(arc.title || ''),
                series: String(arc.series || '').trim(),
                chars,
                chapNum: arcChap ?? chapterNumberOf(title),
                text,
                hasText,
            });
        }
    }
    return out;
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
