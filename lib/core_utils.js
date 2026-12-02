const DEFAULT_STAGE_PATTERNS = [
    '(?:世界|城市|模拟器|舞台|总览|合集|世界书|沙盒|sandbox|world|city|simulator)',
];

export function stripMarkup(text) {
    return String(text || '')
        .replace(/<\/?(?:color|size|b|i|u|s|ruby|rt)(?:=[^>]*)?>/gi, '')
        .replace(/\r\n/g, '\n');
}

export function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function formatCharCount(n) {
    const num = Number(n) || 0;
    return num >= 10000 ? `${(num / 10000).toFixed(1)} 万字` : `${num.toLocaleString()} 字`;
}

export function normalizeOrder(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n);
}

export function isOrderAllowed(order, maxOrder) {
    const limit = normalizeOrder(maxOrder);
    if (limit === null) return true;
    // Null/undefined explicitly marks timeless worldbook/lore entries without a chapter order.
    if (order === null || order === undefined) return true;
    if (order === '') return false;
    const n = Number(order);
    if (!Number.isFinite(n) || n <= 0) return false;
    return n <= limit;
}

export function extractJsonObject(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : s;
    try {
        return JSON.parse(candidate);
    } catch (_) {}
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
        const slice = candidate.slice(first, last + 1);
        try {
            return JSON.parse(slice);
        } catch (_) {}
        // Repair unescaped raw newlines inside JSON string literals (common when LLMs write long multi-paragraph guides)
        try {
            let inStr = false;
            let esc = false;
            let fixed = '';
            for (let i = 0; i < slice.length; i++) {
                const ch = slice[i];
                if (esc) { fixed += ch; esc = false; continue; }
                if (ch === '\\') { fixed += ch; esc = true; continue; }
                if (ch === '"') { inStr = !inStr; fixed += ch; continue; }
                if (inStr && ch === '\n') { fixed += '\\n'; continue; }
                if (inStr && ch === '\r') { continue; }
                if (inStr && ch === '\t') { fixed += '\\t'; continue; }
                fixed += ch;
            }
            return JSON.parse(fixed);
        } catch (_) {}
    }
    return null;
}

export function normalizeCorpusConfig(raw, corpusId) {
    const cfg = raw && typeof raw === 'object' ? raw : {};
    const name = String(cfg.name || corpusId || 'LoreCodex').trim();
    const pf = cfg.prompt_framing && typeof cfg.prompt_framing === 'object' ? cfg.prompt_framing : {};
    const sg = cfg.spoiler_gate && typeof cfg.spoiler_gate === 'object' ? cfg.spoiler_gate : {};
    const ug = cfg.user_identity_guard && typeof cfg.user_identity_guard === 'object' ? cfg.user_identity_guard : {};
    const hier = cfg.hierarchy && typeof cfg.hierarchy === 'object' ? cfg.hierarchy : {};
    const grep = cfg.grep && typeof cfg.grep === 'object' ? cfg.grep : {};

    return {
        id: String(cfg.id || corpusId || 'default').trim(),
        name,
        description: String(cfg.description || '').trim(),
        language: String(cfg.language || 'zh-CN').trim(),
        world_premise:
            String(cfg.world_premise || '').trim() ||
            `当前语料库收录了《${name}》的完整故事章节与设定档案。你负责消解对话中的模糊指代，从目录树中定位并核实原始文本片段，供正文模型直接衔接。`,
        active_recall_triggers:
            String(cfg.active_recall_triggers || '').trim() ||
            '追忆往昔、今昔对比、角色心结暗涌、提及人物过往相处与旧事、或询问/涉及世界观设定、组织机构、器物装备与特定台词细节',
        skip_criteria:
            String(cfg.skip_criteria || '').trim() ||
            '完全属于与原著过往/世界观设定无关的纯日常琐事、普通闲聊且没有任何怀旧或设定查阅需求',
        aliases: Array.isArray(cfg.aliases) ? cfg.aliases : [],
        glossary: Array.isArray(cfg.glossary) ? cfg.glossary.map(String).filter(Boolean) : [],
        locked_aliases: Array.isArray(cfg.locked_aliases) ? cfg.locked_aliases.map(String).filter(Boolean) : [],
        locked_glossary: Array.isArray(cfg.locked_glossary) ? cfg.locked_glossary.map(String).filter(Boolean) : [],
        stage_card_patterns:
            Array.isArray(cfg.stage_card_patterns) && cfg.stage_card_patterns.length
                ? cfg.stage_card_patterns
                : DEFAULT_STAGE_PATTERNS,
        user_identity_guard: {
            enabled: ug.enabled !== false,
            note: String(ug.note || '用户身份（玩家本尊，严禁将其误判为同名或谐音角色去检索）').trim(),
        },
        oc_examples: Array.isArray(cfg.oc_examples) ? cfg.oc_examples.map(String).filter(Boolean) : [],
        tone_routing_hints: String(cfg.tone_routing_hints || '').trim(),
        spoiler_gate: {
            enabled: Boolean(sg.enabled),
            order_label: String(sg.order_label || '章节进度').trim(),
            default_max_order: normalizeOrder(sg.default_max_order),
        },
        hierarchy: {
            auto_series_threshold: Math.max(20, Number(hier.auto_series_threshold) || 250),
        },
        grep: {
            english_exclude_terms: Array.isArray(grep.english_exclude_terms)
                ? grep.english_exclude_terms.map(String).filter(Boolean)
                : [],
        },
        prompt_framing: {
            xml_tag: String(pf.xml_tag || 'lore_source_reference').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'lore_source_reference',
            header:
                String(pf.header || '').trim() ||
                `以下为《${name}》典籍中检索并核实的过往剧情原文与设定片段。请将其作为角色回忆、既有经历或背景常识自然融入扮演，不要机械复读旁白。`,
            priority_rule:
                String(pf.priority_rule || '').trim() ||
                '【事实优先级】若原作片段细节与当前世界书/角色卡设定或本局对话已确认的新发展存在冲突，一律以本局当前时间线为准。',
        },
    };
}

export function fnv1aHex(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}
