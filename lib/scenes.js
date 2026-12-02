/** 书库 → 有序幕列表的拍平逻辑（导出与预览共用）。 */

/** null / undefined / 空串表示「无章节序」（设定类条目），一律排到最后，避免 Number(null)=0 抢到 0 楼。 */
function toOrder(v) {
    if (v === null || v === undefined || v === '') return Number.MAX_SAFE_INTEGER;
    const n = Number(v);
    return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

export function sortByOrder(list) {
    return list.slice().sort((a, b) => toOrder(a?.order) - toOrder(b?.order));
}

/**
 * 把书库拍平成有序的幕列表。volume 为空表示全书。
 * 一幕的正文可能由多个 node_id 组成（scene_ids），按序拼回去。
 */
export function flattenScenes(pack, volume = '') {
    const arcs = sortByOrder(Array.isArray(pack?.indexData?.arcs) ? pack.indexData.arcs : []);
    const out = [];
    for (const arc of arcs) {
        if (volume && String(arc.series || '').trim() !== volume) continue;
        for (const sc of sortByOrder(Array.isArray(arc.scenes) ? arc.scenes : [])) {
            const ids = Array.isArray(sc.scene_ids) && sc.scene_ids.length ? sc.scene_ids : [sc.node_id];
            const text = ids.map((id) => String(pack.textsData?.[id]?.text || '')).filter(Boolean).join('\n\n').trim();
            out.push({
                nodeId: sc.node_id,
                title: String(sc.title || arc.title || ''),
                arcTitle: String(arc.title || ''),
                series: String(arc.series || '').trim(),
                chars: Number(sc.chars) || text.length,
                text,
            });
        }
    }
    return out;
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
