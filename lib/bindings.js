/**
 * 一本书 ↔ 多份聊天记录的绑定关系（纯逻辑，不碰 DOM、不发请求）。
 *
 * 全部只做一件事：把「第几幕」和「聊天第几层」按**序号**对上。
 * 导出时第 i 幕（只数有正文的）写成第 i 条消息，`/branch-create i` 用的就是 i。
 * 所以一份聊天有 floors 层，就只给前 floors 幕建分支按钮 —— 不比内容，只看数量。
 *
 * `offset` 是「这份聊天第 0 层对应整本书的第几幕」（0 基）。默认 0，也就是从第 1 幕开始；
 * 只有章节范围不从第 1 章起的导出才会有偏移。有了它，任何一段都能绑，不会错位。
 */

/** 一份绑定记录的字段白名单：读进来先过一遍，别把脏数据带进设置里 */
function cleanEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const fileName = String(raw.fileName || '').trim();
    if (!fileName) return null;
    // null / '' 表示「不知道」，别被 Number(null)=0 骗成「一层都没有」
    const hasFloors = raw.floors !== null && raw.floors !== undefined && raw.floors !== '';
    const floors = hasFloors ? Number(raw.floors) : NaN;
    const offset = Number(raw.offset);
    const floorStart = Number(raw.floorStart);
    const sceneCount = Number(raw.sceneCount);
    return {
        fileName,
        charName: String(raw.charName || ''),
        avatar: String(raw.avatar || ''),
        label: String(raw.label || ''),
        floors: Number.isFinite(floors) && floors >= 0 ? Math.floor(floors) : null,
        scenes: Number.isFinite(Number(raw.scenes)) ? Math.floor(Number(raw.scenes)) : null,
        // 映射起点（0 基）：第 floorStart 层 = 全书第 offset+1 幕
        offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0,
        floorStart: Number.isFinite(floorStart) && floorStart > 0 ? Math.floor(floorStart) : 0,
        // 映射了多少对；null / 0 表示「没单独设」，按楼层数推
        sceneCount: Number.isFinite(sceneCount) && sceneCount > 0 ? Math.floor(sceneCount) : null,
        boundAt: Number(raw.boundAt) || 0,
        gone: !!raw.gone,
    };
}

/** 把设置里读到的 bindings 洗成 { [corpusKey]: { active, files } } */
export function normalizeAll(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [key, book] of Object.entries(raw)) {
        if (!book || typeof book !== 'object') continue;
        const files = (Array.isArray(book.files) ? book.files : []).map(cleanEntry).filter(Boolean);
        if (!files.length) continue;
        // 同一份文件重复记了两条：留第一条
        const seen = new Set();
        const uniq = files.filter((f) => (seen.has(f.fileName) ? false : (seen.add(f.fileName), true)));
        const active = uniq.some((f) => f.fileName === book.active) ? String(book.active) : uniq[0].fileName;
        out[String(key)] = { active, files: uniq };
    }
    return out;
}

/** 旧版只有一个 exportChat，搬成这本书的一条绑定 */
export function migrateLegacy(all, exportChat) {
    const next = normalizeAll(all);
    if (!exportChat || typeof exportChat !== 'object') return { all: next, changed: false };
    const fileName = String(exportChat.fileName || '').trim();
    const corpusKey = String(exportChat.corpusId || '').trim();
    if (!fileName || !corpusKey) return { all: next, changed: false };
    const book = next[corpusKey] || { active: '', files: [] };
    if (book.files.some((f) => f.fileName === fileName)) return { all: next, changed: false };
    const entry = cleanEntry({
        fileName,
        charName: exportChat.charName,
        avatar: exportChat.avatar,
        label: exportChat.label || '',
        floors: exportChat.floors ?? null,
        scenes: exportChat.scenes ?? null,
        boundAt: exportChat.at || exportChat.boundAt || Date.now(),
    });
    if (!entry) return { all: next, changed: false };
    next[corpusKey] = { active: entry.fileName, files: [...book.files, entry] };
    return { all: next, changed: true };
}

export function bookOf(all, corpusKey) {
    const b = all?.[corpusKey];
    return b && Array.isArray(b.files) && b.files.length ? b : null;
}

export function listOf(all, corpusKey) {
    return bookOf(all, corpusKey)?.files || [];
}

export function activeOf(all, corpusKey) {
    const b = bookOf(all, corpusKey);
    if (!b) return null;
    return b.files.find((f) => f.fileName === b.active) || b.files[0] || null;
}

/** 加一条绑定（同名的覆盖），并设为当前 */
export function upsert(all, corpusKey, entry) {
    const next = { ...(all || {}) };
    const clean = cleanEntry(entry);
    if (!clean || !corpusKey) return next;
    const book = next[corpusKey] || { active: '', files: [] };
    const files = book.files.filter((f) => f.fileName !== clean.fileName);
    next[corpusKey] = { active: clean.fileName, files: [...files, clean] };
    return next;
}

/** 解绑一份；解的是当前那份就把 active 顺到剩下的第一份 */
export function removeFile(all, corpusKey, fileName) {
    const next = { ...(all || {}) };
    const book = next[corpusKey];
    if (!book) return next;
    const files = book.files.filter((f) => f.fileName !== fileName);
    if (!files.length) {
        delete next[corpusKey];
        return next;
    }
    const active = book.active === fileName ? files[0].fileName : book.active;
    next[corpusKey] = { active, files };
    return next;
}

/** 切换当前那份；不存在的文件名当没点 */
export function setActive(all, corpusKey, fileName) {
    const next = { ...(all || {}) };
    const book = next[corpusKey];
    if (!book || !book.files.some((f) => f.fileName === fileName)) return next;
    next[corpusKey] = { ...book, active: fileName };
    return next;
}

/**
 * 拿聊天列表核对绑定：文件没了 → 丢（调用方据此自动解绑），楼层数变了 → 更新。
 * `listFor(f)` 返回 null 表示「这次没拿到列表」，那一份原样留着 —— 一次网络抽风
 * 不该把所有绑定清光。
 */
export function reconcile(files, listFor) {
    const keep = [];
    const removed = [];
    for (const f of files || []) {
        const list = listFor(f);
        if (!Array.isArray(list)) {
            keep.push(f);
            continue;
        }
        const info = list.find((c) => String(c.file_id || '') === f.fileName);
        if (!info) {
            removed.push(f.fileName);
            continue;
        }
        const n = Number(info.chat_items);
        const floors = Number.isFinite(n) ? n : f.floors;
        keep.push(floors === f.floors && !f.gone ? f : { ...f, floors, gone: false });
    }
    return { keep, removed };
}

/** 聊天在酒馆里被改名（含我们自己建分支后改名）：把绑定记录里的文件名跟着换。
 * 不换的话，用户手动改一次名，这份绑定就变成「文件不在了」。
 */
export function renameFile(all, oldName, newName) {
    const from = String(oldName || '').trim();
    const to = String(newName || '').trim();
    if (!from || !to || from === to) return { all: all || {}, changed: false };
    let changed = false;
    const next = {};
    for (const [key, book] of Object.entries(all || {})) {
        if (!book || !Array.isArray(book.files)) {
            next[key] = book;
            continue;
        }
        const files = book.files.map((f) => {
            if (f.fileName !== from) return f;
            changed = true;
            return { ...f, fileName: to };
        });
        const active = book.active === from ? to : book.active;
        next[key] = changed ? { ...book, active, files } : book;
    }
    return { all: next, changed };
}

/** 标 / 清「文件不在了」 */export function markGone(all, corpusKey, goneSet) {
    const next = { ...(all || {}) };
    const book = next[corpusKey];
    if (!book) return next;
    let touched = false;
    const files = book.files.map((f) => {
        const gone = goneSet.has(f.fileName);
        if (gone === f.gone) return f;
        touched = true;
        return { ...f, gone };
    });
    if (!touched) return next;
    next[corpusKey] = { ...book, files };
    return next;
}

/**
 * 这份聊天覆盖的幕区间（0 基，左闭右开）。
 *
 * 默认（floorStart = 0、没设 sceneCount）就是老规矩：第 1 层 = 第 1 幕，
 * 楼层数决定覆盖多少幕。自定义映射时 floorStart 是「从第几层开始对」，
 * sceneCount 是「对多少对」—— 楼比幕多就按幕数截断（多出来的楼层丢掉）。
 */
export function sceneRange(entry, scenes) {
    const total = Math.max(0, Math.floor(Number(scenes) || 0));
    const offset = entry && Number.isFinite(entry.offset) ? Math.max(0, entry.offset) : 0;
    const floorStart = entry && Number.isFinite(entry.floorStart) ? Math.max(0, entry.floorStart) : 0;
    const floors = entry && Number.isFinite(entry.floors) ? entry.floors : null;
    const fixed = entry && Number.isFinite(entry.sceneCount) && entry.sceneCount > 0 ? entry.sceneCount : null;
    const start = Math.min(offset, total);
    let span;
    if (fixed !== null) span = fixed;
    else if (floors === null) span = total - start;
    else span = Math.max(0, floors - floorStart);
    const end = Math.min(total, start + Math.max(0, span));
    return { start, end };
}

/** 第 sceneIndex 幕（0 基）在这份聊天里有没有楼层 */
export function canBranchAt(entry, sceneIndex, scenes) {
    const i = Math.floor(Number(sceneIndex));
    if (!Number.isFinite(i)) return false;
    const { start, end } = sceneRange(entry, scenes);
    return i >= start && i < end;
}

/**
 * 幕（0 基）→ 楼层号（0 基，直接喂给 /branch-create）。
 * 不在覆盖范围内返回 null。
 */
export function floorAt(entry, sceneIndex, scenes) {
    const i = Math.floor(Number(sceneIndex));
    if (!Number.isFinite(i) || !canBranchAt(entry, i, scenes)) return null;
    const { start } = sceneRange(entry, scenes);
    const floorStart = entry && Number.isFinite(entry.floorStart) ? Math.max(0, entry.floorStart) : 0;
    return floorStart + (i - start);
}

/** 这份聊天能建分支的幕数（就是它覆盖的区间长度） */
export function branchLimit(entry, scenes) {
    const { start, end } = sceneRange(entry, scenes);
    return end - start;
}

/** 这份绑定是不是「自定义楼层↔幕映射」（不是默认的第 1 层对第 1 幕） */
export function isCustomMap(entry) {
    if (!entry) return false;
    const floorStart = Number(entry.floorStart) || 0;
    return floorStart > 0 || (Number.isFinite(entry.sceneCount) && entry.sceneCount > 0);
}

/**
 * 楼层数 vs 幕数：只用来写文案，永远不拦操作。
 * 自定义映射直接说清楚「第几楼到第几楼 ↔ 第几幕到第几幕」。
 */
export function compareFloors(entry, scenes) {
    const total = Math.max(0, Math.floor(Number(scenes) || 0));
    const floors = entry && Number.isFinite(entry.floors) ? entry.floors : null;
    const offset = entry && Number.isFinite(entry.offset) ? Math.max(0, entry.offset) : 0;
    const floorStart = entry && Number.isFinite(entry.floorStart) ? Math.max(0, entry.floorStart) : 0;
    const { start, end } = sceneRange(entry, scenes);

    if (isCustomMap(entry)) {
        const pairs = Math.max(0, end - start);
        const firstFloor = floorStart + 1;
        const lastFloor = floorStart + pairs;
        const head = `第 ${firstFloor}–${lastFloor} 楼 ↔ 第 ${start + 1}–${end} 幕`;
        const tail = floors !== null && floors - floorStart > pairs
            ? ` · 多出的 ${floors - floorStart - pairs} 层不用`
            : '';
        return { verdict: 'custom', floors, scenes: total, offset, floorStart, pairs, diff: 0, text: head + tail };
    }

    // 从起始幕数到最后一幕还剩几幕 —— 这份聊天「应该」有多少层
    const covered = Math.max(0, total - offset);
    const from = offset > 0 ? `第 ${offset + 1} 幕起 · ` : '';
    if (floors === null) {
        return { verdict: 'unknown', floors: null, scenes: total, offset, floorStart, diff: 0, text: from ? `${from}层数未知` : '' };
    }
    const diff = floors - covered;
    if (diff === 0) {
        return { verdict: 'equal', floors, scenes: total, offset, floorStart, diff, text: `${from}${floors} 层 / ${covered} 幕 · 对得上` };
    }
    if (diff < 0) {
        return {
            verdict: 'short', floors, scenes: total, offset, floorStart, diff,
            text: `${from}${floors} 层 / ${covered} 幕 · 少 ${-diff} 层，第 ${offset + floors + 1} 幕起没有分支按钮`,
        };
    }
    return {
        verdict: 'long', floors, scenes: total, offset, floorStart, diff,
        text: `${from}${floors} 层 / ${covered} 幕 · 多 ${diff} 层，后面不是这本书的内容`,
    };
}

/** 文件名里不能出现的字符（跟服务端 sanitize 对齐，主要是 Windows 那批） */
const BAD_NAME = /[\\/:*?"<>|\u0000-\u001f]/g;

export function sanitizeName(name) {
    return String(name || '')
        .replace(BAD_NAME, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
}

/**
 * 导出范围的人话，同时进文件名和绑定记录：
 *   全部        → "全部"
 *   第 1–42 幕  → "1-42幕 台球"（幕名取终点那一幕）
 */
export function rangeLabel(from, to, total, endSceneName) {
    const f = Math.max(1, Math.floor(Number(from) || 1));
    const t = Math.max(f, Math.floor(Number(to) || f));
    const all = Math.floor(Number(total) || 0);
    if (f === 1 && all > 0 && t >= all) return '全部';
    const name = String(endSceneName || '').trim();
    return name ? `${f}-${t}幕 ${name}` : `${f}-${t}幕`;
}

/** 导出文件名：<书名> <范围> - <时间戳> */
export function exportFileName(bookName, label, stamp) {
    const head = [String(bookName || '未命名书库').trim(), String(label || '').trim()].filter(Boolean).join(' ');
    const tail = String(stamp || '').trim();
    return sanitizeName(tail ? `${head} - ${tail}` : head);
}

/**
 * 分支文件名：<书名> <范围> - <N>幕 <幕名> 分支
 * 没有范围（外部绑定的聊天）就退化成 <书名> - <N>幕 <幕名> 分支
 * N 是 1 起的幕号（楼层 41 = 第 42 幕）。
 */
export function branchName(bookName, label, sceneNo, sceneName) {
    const head = [String(bookName || '未命名书库').trim(), String(label || '').trim()].filter(Boolean).join(' ');
    const name = String(sceneName || '').trim();
    const tail = `${Math.max(1, Math.floor(Number(sceneNo) || 1))}幕${name ? ` ${name}` : ''} 分支`;
    return sanitizeName(`${head} - ${tail}`);
}

/** 重名加 #2 / #3（服务端目标文件已存在会直接 400） */
export function uniqueName(base, taken) {
    const name = String(base || '').trim() || '未命名';
    const has = (n) => (taken instanceof Set ? taken.has(n) : Array.isArray(taken) ? taken.includes(n) : false);
    if (!has(name)) return name;
    for (let i = 2; i < 1000; i += 1) {
        const next = `${name} #${i}`;
        if (!has(next)) return next;
    }
    return `${name} #${Date.now()}`;
}
