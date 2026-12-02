/**
 * 从 LoreCodex 的 llm_upgrader.js 中抽出的两个纯函数，用于「追加导入」时保留已完成的 LLM 标记。
 * 本插件不做 LLM 建目录，但 importer.js 在 existingPack 分支会调用它，故保留同名实现。
 */
export function isArcLlmDone(arc, indexData) {
    if (!arc) return false;
    if (arc._llm_done === true) return true;
    if (arc._llm_done === false) return false;
    const stats = indexData?.stats || {};
    if (stats.llm_arcs === 0 && stats.llm_scenes === 0) return false;
    if (typeof stats.llm_arcs === 'number' && stats.llm_arcs < (indexData?.arcs?.length || 0)) {
        return false;
    }
    return Boolean(String(arc.description || '').trim());
}

export function preserveExistingArcLlmFlags(existingPack) {
    const oldIndex = existingPack?.indexData;
    const oldArcs = Array.isArray(oldIndex?.arcs) ? oldIndex.arcs : [];
    if (!oldArcs.length) return [];
    return oldArcs.map((arc) => {
        if (!arc || typeof arc !== 'object') return arc;
        if (!isArcLlmDone(arc, oldIndex)) return arc;
        const scenes = Array.isArray(arc.scenes)
            ? arc.scenes.map((sc) => (sc && typeof sc === 'object' && sc._llm_done === undefined ? { ...sc, _llm_done: true } : sc))
            : arc.scenes;
        return { ...arc, _llm_done: true, scenes };
    });
}
