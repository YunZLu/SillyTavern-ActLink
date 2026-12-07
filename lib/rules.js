/**
 * 分章规则库：内置主流规则 + 规则包导入/导出。
 *
 * 对齐 Legado（阅读 App）的 TxtTocRule 思路：规则是一条条正则，多条可同时启用、取并集，
 * 而不是「只能选一条」。这样「第N章 + 番外 + Chapter N」能一起命中。
 *
 * 导入兼容三种写法：
 *   1. Legado TxtTocRule： [{"name":"章节","rule":"^第[0-9]+章","enable":true}]
 *   2. 纯数组：           ["^第[0-9]+章", "^番外"]
 *   3. 纯文本（每行一条正则，# 或 // 开头为注释）
 */

export const BUILTIN_RULES = [
    {
        id: 'auto',
        name: '自动检测（内置）',
        hint: '第N章/节/回/幕/话 + 序章/楔子/番外 + Chapter N',
        rule: '',
        example: '第1章 陨落的天才',
        enable: true,
    },
    {
        id: 'special',
        name: '特殊章节',
        hint: '序章 / 楔子 / 引子 / 尾声 / 终章 / 番外 / 后记',
        rule: '^(?:序章|序言|楔子|引子|前言|尾声|终章|后记|番外|外传|附录|间章|幕间)[零〇一二三四五六七八九十两0-9]*(?:$|[\\s　:：·•、\\-—]+\\S)',
        example: '番外一 药老往事',
        enable: true,
    },
    {
        id: 'digits',
        name: '第N章（阿拉伯数字）',
        hint: '最窄的一条，中文数字不会误命中',
        rule: '^第\\s*[0-9０-９]{1,6}\\s*[章节回话話幕]',
        example: '第12章 风起云涌',
        enable: false,
    },
    {
        id: 'cn',
        name: '第N章（中文数字）',
        hint: '第一章 / 第一百零八章',
        rule: '^第\\s*[零〇一二三四五六七八九十百千万两]{1,12}\\s*[章节回话話幕]',
        example: '第一百零八章 夜行',
        enable: false,
    },
    {
        id: 'bracket',
        name: '方括号章节',
        hint: '【第1章 标题】 / [第1章]',
        rule: '^[【\\[［]\\s*第?\\s*[0-9]{1,6}\\s*[章节回话]\\s*[】\\]］]',
        example: '【第1章 陨落的天才】',
        enable: false,
    },
    {
        id: 'plainnum',
        name: '纯数字行',
        hint: '1、标题 / 12. 标题（容易误伤正文，慎用）',
        rule: '^[0-9]{1,5}\\s*[、.．,，]\\s*\\S',
        example: '1、陨落的天才',
        enable: false,
    },
    {
        id: 'cnnumsign',
        name: '中文序号行',
        hint: '一、标题 / 十二、标题（容易误伤正文，慎用）',
        rule: '^[一二三四五六七八九十百千]{1,4}\\s*[、.．]\\s*\\S',
        example: '一、陨落的天才',
        enable: false,
    },
    {
        id: 'jp',
        name: '第N话 / 幕 / 夜',
        hint: '日式轻小说常见写法',
        rule: '^第\\s*[0-9０-９零〇一二三四五六七八九十百]{1,8}\\s*[話话幕夜]',
        example: '第3話 再会',
        enable: false,
    },
    {
        id: 'english',
        name: 'Chapter N（英文）',
        hint: 'Chapter 1 / CHAPTER XII / Ch. 5',
        rule: '^(?:Chapter|CHAPTER|Ch\\.)\\s*[0-9IVXLCDM]+',
        example: 'Chapter 5: The Fall',
        enable: false,
    },
    {
        id: 'part',
        name: 'Part / Book N（英文分卷）',
        hint: 'Part III / Book 2',
        rule: '^(?:Part|PART|Book|BOOK|Volume|Vol\\.)\\s+[0-9IVXLCDM]+',
        example: 'Part III',
        enable: false,
    },
    {
        id: 'zhengwen',
        name: '正文第N章',
        hint: '部分站点会带「正文」前缀',
        rule: '^正文\\s*第?\\s*[0-9]{1,6}\\s*[章节回话]',
        example: '正文 第1章 陨落的天才',
        enable: false,
    },
    {
        id: 'md',
        name: 'Markdown 标题',
        hint: '# / ## / ### 开头的行',
        rule: '^#{1,3}\\s+\\S',
        example: '## 陨落的天才',
        enable: false,
    },
];

const BUILTIN_BY_ID = new Map(BUILTIN_RULES.map((r) => [r.id, r]));

function makeId(prefix = 'rule') {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 一条规则能否编译；返回 RegExp 或 null。 */
export function compileRule(rule) {
    const src = String(rule || '').trim();
    if (!src) return null;
    try {
        return new RegExp(src, 'i');
    } catch (_) {
        return null;
    }
}

/**
 * 把用户保存的状态和内置规则合并：
 * 内置规则永远在列表里（按 id 覆盖 enable），用户导入的规则追加在后面。
 */
export function mergeWithBuiltin(saved) {
    const list = Array.isArray(saved) ? saved : [];
    const savedById = new Map(list.filter((r) => r && r.id).map((r) => [r.id, r]));
    const out = BUILTIN_RULES.map((b) => {
        const s = savedById.get(b.id);
        return {
            id: b.id,
            name: b.name,
            hint: b.hint,
            rule: b.rule,
            example: b.example,
            enable: s ? !!s.enable : b.enable,
            source: 'builtin',
        };
    });
    for (const r of list) {
        if (!r || !r.id || BUILTIN_BY_ID.has(r.id)) continue;
        if (compileRule(r.rule) === null) continue;
        out.push({
            id: r.id,
            name: String(r.name || '导入规则'),
            hint: '',
            rule: String(r.rule),
            example: '',
            enable: !!r.enable,
            source: 'imported',
        });
    }
    return out;
}

/** 当前启用的规则（含编译好的正则）。'auto' 交给 importer 用内置自动检测。 */
export function activeRules(rules) {
    return (Array.isArray(rules) ? rules : []).filter((r) => r.enable).map((r) => ({
        id: r.id,
        rule: r.rule,
        re: r.rule ? compileRule(r.rule) : null,
        source: r.source,
    })).filter((r) => r.rule === '' || r.re);
}

function ruleFromObject(obj, index) {
    const rule = String(obj?.rule ?? obj?.regex ?? obj?.pattern ?? '').trim();
    if (!rule) return null;
    return {
        id: makeId('imp'),
        name: String(obj?.name || obj?.title || `导入规则 ${index + 1}`),
        hint: '',
        rule,
        example: String(obj?.example || ''),
        enable: obj?.enable === undefined ? true : !!obj.enable,
        source: 'imported',
    };
}

/**
 * 解析规则包。返回 { rules, errors }；errors 是「第 N 条：原因」的字符串数组。
 * 非法正则会被跳过并记一条 error，不会整包失败。
 */
export function parseRulePack(text) {
    const raw = String(text || '').replace(/^\uFEFF/, '').trim();
    const errors = [];
    const rules = [];
    if (!raw) return { rules, errors: ['文件是空的'] };

    const push = (r, index) => {
        if (!r) return;
        if (compileRule(r.rule) === null) {
            errors.push(`第 ${index + 1} 条「${r.name}」正则无效，已跳过`);
            return;
        }
        rules.push(r);
    };

    if (raw.startsWith('[') || raw.startsWith('{')) {
        let data;
        try {
            data = JSON.parse(raw);
        } catch (err) {
            return { rules, errors: [`JSON 解析失败：${err.message}`] };
        }
        const arr = Array.isArray(data) ? data : (Array.isArray(data?.rules) ? data.rules : null);
        if (!arr) return { rules, errors: ['没找到规则数组（应为 [ ... ] 或 { "rules": [ ... ] }）'] };
        arr.forEach((item, i) => {
            if (typeof item === 'string') push({ ...ruleFromObject({ rule: item }, i) }, i);
            else push(ruleFromObject(item, i), i);
        });
        return { rules, errors };
    }

    // 纯文本：一行一条正则
    raw.split(/\r?\n/).forEach((line, i) => {
        const s = line.trim();
        if (!s || s.startsWith('#') || s.startsWith('//')) return;
        push({ id: makeId('imp'), name: `文本规则 ${rules.length + 1}`, hint: '', rule: s, example: '', enable: true, source: 'imported' }, i);
    });
    return { rules, errors };
}

/** 导出成 Legado TxtTocRule 兼容的 JSON，方便分享给别人或再导回来。 */
export function serializeRulePack(rules) {
    return JSON.stringify((Array.isArray(rules) ? rules : []).map((r, i) => ({
        name: r.name,
        rule: r.rule,
        example: r.example || '',
        serialNumber: i + 1,
        enable: !!r.enable,
    })), null, 2);
}

export { BUILTIN_BY_ID, makeId };
