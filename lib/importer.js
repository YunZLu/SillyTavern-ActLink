/**
 * 文本切分引擎，移植自 LoreCodex。
 * Original: https://github.com/lena13144/lorecodex
 *           extension/st-tree-lore/engine/importer.js
 * Copyright (c) 2026 lena13144 — MIT License (see LICENSE at repo root).
 * 改动：import 路径指向本项目的 llm_flags.js，其余逻辑保持一致。
 */

import { normalizeCorpusConfig, escapeRegExp, formatCharCount } from './core_utils.js';
import { preserveExistingArcLlmFlags } from './llm_flags.js';

/**
 * Auto-detect UTF-8 / UTF-16LE / UTF-16BE / GB18030 (GBK) from raw Uint8Array / ArrayBuffer in browser.
 */
export function decodeTextBufferAuto(inputBuffer) {
    const bytes = inputBuffer instanceof Uint8Array ? inputBuffer : new Uint8Array(inputBuffer);
    if (!bytes.length) return '';
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_) {
        try {
            return new TextDecoder('gb18030').decode(bytes);
        } catch (_) {
            return new TextDecoder('utf-8').decode(bytes);
        }
    }
}

async function inflateRawBytes(compressedBytes) {
    if (typeof DecompressionStream !== 'undefined') {
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        writer.write(compressedBytes).catch(() => {});
        writer.close().catch(() => {});
        const ab = await new Response(ds.readable).arrayBuffer();
        return new Uint8Array(ab);
    }
    throw new Error('当前环境不支持 DecompressionStream 解压 EPUB');
}

function parseZipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocdOffset = -1;
    const minEocd = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minEocd; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) throw new Error('无效的 EPUB/ZIP 文件结构');
    const cdCount = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    const entries = new Map();
    let ptr = cdOffset;
    const utf8 = new TextDecoder('utf-8');

    for (let i = 0; i < cdCount && ptr + 46 <= bytes.length; i++) {
        if (view.getUint32(ptr, true) !== 0x02014b50) break;
        const method = view.getUint16(ptr + 10, true);
        const compSize = view.getUint32(ptr + 20, true);
        const uncompSize = view.getUint32(ptr + 24, true);
        const nameLen = view.getUint16(ptr + 28, true);
        const extraLen = view.getUint16(ptr + 30, true);
        const commentLen = view.getUint16(ptr + 32, true);
        const localHeaderOffset = view.getUint32(ptr + 42, true);
        const name = utf8.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen)).replace(/\\/g, '/');
        entries.set(name, { name, method, compSize, uncompSize, localHeaderOffset });
        ptr += 46 + nameLen + extraLen + commentLen;
    }

    const MAX_ENTRY_UNCOMP_BYTES = 20 * 1024 * 1024;
    const MAX_TOTAL_UNCOMP_BYTES = 200 * 1024 * 1024;
    let totalReadUncompBytes = 0;

    const readEntryBytes = async (entry) => {
        if (entry.uncompSize > MAX_ENTRY_UNCOMP_BYTES) {
            throw new Error(`EPUB 条目过大（>${Math.round(MAX_ENTRY_UNCOMP_BYTES / 1048576)}MB），已拒绝解压: ${entry.name}`);
        }
        const lh = entry.localHeaderOffset;
        if (view.getUint32(lh, true) !== 0x04034b50) throw new Error(`损坏的 ZIP 条目: ${entry.name}`);
        const lNameLen = view.getUint16(lh + 26, true);
        const lExtraLen = view.getUint16(lh + 28, true);
        const dataStart = lh + 30 + lNameLen + lExtraLen;
        const rawSlice = bytes.subarray(dataStart, dataStart + entry.compSize);
        let out;
        if (entry.method === 0) out = rawSlice;
        else if (entry.method === 8) out = await inflateRawBytes(rawSlice);
        else throw new Error(`不支持的 EPUB 压缩算法 method=${entry.method}`);
        if (out.byteLength > MAX_ENTRY_UNCOMP_BYTES) {
            throw new Error(`EPUB 条目解压后超出大小限制（>${Math.round(MAX_ENTRY_UNCOMP_BYTES / 1048576)}MB）: ${entry.name}`);
        }
        totalReadUncompBytes += out.byteLength;
        if (totalReadUncompBytes > MAX_TOTAL_UNCOMP_BYTES) {
            throw new Error(`EPUB 总解压体积超出安全上限（>${Math.round(MAX_TOTAL_UNCOMP_BYTES / 1048576)}MB）`);
        }
        return out;
    };

    return { entries, readEntryBytes };
}

function decodeHtmlEntities(str) {
    return String(str || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&amp;/gi, '&');
}

function htmlToPlainLines(xhtml) {
    let s = String(xhtml || '')
        .replace(/<head[\s\S]*?<\/head>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '');
    let headingTitle = '';
    const hm = s.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
    if (hm) {
        headingTitle = decodeHtmlEntities(hm[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    }
    s = decodeHtmlEntities(
        s
            .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|section|article)>/gi, '\n')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
    );
    const lines = s
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    return { headingTitle, lines };
}

/**
 * Pure-browser zero-dependency EPUB parser using native DecompressionStream('deflate-raw').
 * Extracts chapters in OPF spine order (or sorted XHTML fallback) and converts to novel text lines.
 */
export async function extractEpubTextInBrowser(inputBuffer) {
    const bytes = inputBuffer instanceof Uint8Array ? inputBuffer : new Uint8Array(inputBuffer);
    const { entries, readEntryBytes } = parseZipEntries(bytes);

    let opfPath = '';
    if (entries.has('META-INF/container.xml')) {
        const cTxt = decodeTextBufferAuto(await readEntryBytes(entries.get('META-INF/container.xml')));
        const m = cTxt.match(/full-path=["']([^"']+\.opf)["']/i);
        if (m) opfPath = m[1];
    }
    if (!opfPath) {
        for (const k of entries.keys()) {
            if (k.toLowerCase().endsWith('.opf')) {
                opfPath = k;
                break;
            }
        }
    }

    let orderedHtmlPaths = [];
    if (opfPath && entries.has(opfPath)) {
        const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
        const opfTxt = decodeTextBufferAuto(await readEntryBytes(entries.get(opfPath)));
        const manifest = new Map();
        const itemRe = /<item\b([^>]+?)\/?>/gi;
        let im;
        while ((im = itemRe.exec(opfTxt)) !== null) {
            const attrs = im[1];
            const idM = attrs.match(/\bid=["']([^"']+)["']/i);
            const hrefM = attrs.match(/\bhref=["']([^"']+)["']/i);
            const typeM = attrs.match(/\bmedia-type=["']([^"']+)["']/i);
            if (idM && hrefM) {
                const rawHref = hrefM[1].split('#')[0];
                let hrefClean = rawHref;
                try {
                    hrefClean = decodeURIComponent(rawHref);
                } catch (_) {
                    hrefClean = rawHref;
                }
                const mediaType = typeM ? typeM[1].toLowerCase() : '';
                if (mediaType.includes('html') || /\.(?:xhtml|html|htm)$/i.test(hrefClean)) {
                    const combined = hrefClean.startsWith('/') ? hrefClean : `${opfDir}${hrefClean}`;
                    const parts = [];
                    for (const seg of combined.replace(/\\/g, '/').split('/')) {
                        if (!seg || seg === '.') continue;
                        if (seg === '..') {
                            if (parts.length) parts.pop();
                        } else {
                            parts.push(seg);
                        }
                    }
                    const resolved = parts.join('/');
                    manifest.set(idM[1], resolved);
                }
            }
        }
        const itemrefRe = /<itemref\b[^>]*?\bidref=["']([^"']+)["']/gi;
        let rm;
        while ((rm = itemrefRe.exec(opfTxt)) !== null) {
            const p = manifest.get(rm[1]);
            if (p && entries.has(p)) orderedHtmlPaths.push(p);
        }
    }

    if (!orderedHtmlPaths.length) {
        orderedHtmlPaths = [...entries.keys()]
            .filter((k) => /\.(?:xhtml|html|htm)$/i.test(k) && !/(?:nav|toc|cover)\.(?:xhtml|html|htm)$/i.test(k))
            .sort();
    }

    const outLines = [];
    const isEpubChapHeading = (raw) => {
        const s = String(raw || '').trim();
        if (!s || s.length > 65 || /[“”]/.test(s) || s.endsWith('。')) return false;
        return /^(?:##+\s*)?(?:第[零〇一二三四五六七八九十百千万两0-9]+(?:章|节|回|幕|话)|(?:Chapter|Episode)\s+\d+|(?:序章|楔子|引子|尾声|终章|后记|番外|外传|间章|幕间)(?:[零〇一二三四五六七八九十两0-9]*)(?:$|[\s　：:·•、\-—]))/i.test(s);
    };
    let chapCounter = 1;
    for (const p of orderedHtmlPaths) {
        const ent = entries.get(p);
        if (!ent) continue;
        const rawHtml = decodeTextBufferAuto(await readEntryBytes(ent));
        const { headingTitle, lines } = htmlToPlainLines(rawHtml);
        if (!lines.length || lines.join('').length < 15) continue;
        const hasChapHeader = lines.slice(0, 5).some((l) => isEpubChapHeading(l));
        if (!hasChapHeader) {
            if (headingTitle && isEpubChapHeading(headingTitle)) {
                outLines.push(`## ${headingTitle}`);
            } else if (headingTitle) {
                outLines.push(`## 第${chapCounter}章 ${headingTitle}`);
            } else {
                outLines.push(`## 第${chapCounter}章`);
            }
        }
        chapCounter += 1;
        outLines.push(...lines);
    }
    return outLines.join('\n');
}

// Pure-JS Heuristic Novel Builder (.txt / .md) for In-Browser Serverless Mode
const CN_NUM_MAP = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100, 千: 1000 };
export function parseChineseOrArabicInt(raw) {
    const s = String(raw || '').trim();
    if (/^\d+$/.test(s)) return Number(s);
    let total = 0;
    let cur = 0;
    for (const ch of s) {
        const v = CN_NUM_MAP[ch];
        if (v === undefined) return null;
        if (v >= 10) {
            total += (cur || 1) * v;
            cur = 0;
        } else {
            cur = cur * 10 + v;
        }
    }
    return total + cur || null;
}

const ALLOWED_TONE_TAGS = ['战斗/危机', '温情/日常', '心理/独白', '权谋/悬疑', '设定/档案', '叙事/剧情'];
const TONE_TAG_KEYWORDS = [
    ['战斗/危机', ['战斗', '危机', '打斗', '交锋', '激战', '追杀', '遇袭', '生死', '斗法']],
    ['温情/日常', ['温情', '日常', '温馨', '休闲', '治愈', '相处', '轻松', '欢快']],
    ['心理/独白', ['心理', '独白', '内心', '回忆', '情感', '情绪', '纠葛', '纠结', '迷惘', '感伤', '暧昧']],
    ['权谋/悬疑', ['权谋', '悬疑', '阴谋', '暗流', '谜团', '揭秘', '推理', '秘密', '密谋', '侦查', '诡秘']],
    ['设定/档案', ['设定', '档案', '世界观', '背景', '资料', '科普', '说明', '介绍']],
    ['叙事/剧情', ['叙事', '剧情', '主线', '推进', '过渡', '转折', '发展']],
];

function normalizeToneTags(raw, fallback = null, limit = 2) {
    const rawItems = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    const items = [];
    for (const entry of rawItems) {
        const str = String(entry || '').trim();
        if (!str) continue;
        for (const part of str.split(/[,，、;；|]+/)) {
            const p = part.trim();
            if (p) items.push(p);
        }
    }
    const out = [];
    for (const s of items) {
        let matched = null;
        if (ALLOWED_TONE_TAGS.includes(s)) {
            matched = s;
        } else {
            for (const [canon, kws] of TONE_TAG_KEYWORDS) {
                if (kws.some((k) => s.includes(k))) {
                    matched = canon;
                    break;
                }
            }
        }
        if (matched && !out.includes(matched)) {
            out.push(matched);
            if (out.length >= limit) break;
        }
    }
    if (!out.length) {
        const fb = fallback ? normalizeToneTags(fallback, null, limit) : [];
        return fb.length ? fb : ['叙事/剧情'];
    }
    return out.slice(0, limit);
}

function inferToneTags(text) {
    const s = String(text || '');
    const tags = [];
    if (/(?:战斗|攻击|爆炸|剑|枪|火光|杀|血|死|危机|轰鸣|交锋|突袭)/.test(s)) tags.push('战斗/危机');
    if (/(?:微笑|温柔|茶|午后|阳光|日常|轻声|拥抱|晚安|散步|厨房)/.test(s)) tags.push('温情/日常');
    if (/(?:历史|纪元|档案|设定|法则|原理|组织|编年|体系|阶级)/.test(s)) tags.push('设定/档案');
    if (/(?:心想|沉默|回忆|孤独|梦境|怀疑|愧疚|秘密|凝视)/.test(s)) tags.push('心理/独白');
    if (!tags.length) tags.push('叙事/剧情');
    return tags.slice(0, 2);
}

function extractDialogueCast(text) {
    const counts = new Map();
    const stop = new Set(['自己', '他们', '她们', '我们', '你们', '大家', '众人', '有人', '男人', '女人', '少年', '少女', '声音', '系统']);
    const re = /([\u4e00-\u9fff]{2,4})(?:说道|问道|笑道|低声道|冷笑道|回答|开口|叹道|喊道|看着|转身)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const name = m[1];
        if (!stop.has(name)) counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map((x) => x[0]);
}

function makeHeuristicSummary(text) {
    const lines = String(text || '')
        .split(/\n+/)
        .map((l) => l.trim())
        .filter((l) => l.length > 6);
    if (!lines.length) return '';
    if (lines.length === 1) return lines[0].slice(0, 140);
    const first = lines[0].slice(0, 75);
    const last = lines[lines.length - 1].slice(0, 65);
    return first === last ? first : `${first} … ${last}`;
}

// ── 正文清洗（与 builders/build_novel.py 对齐） ─────────────────────────────
// 原则：只删高置信度的噪声（网页代码、站点广告、水印），宁可漏删也不误伤原文；
// 每一类删除都计数并抽样，供导入预检展示。

// 盗版站页脚/提示语：这类句子本身就是广告，整行删除。
const AD_FOOTER_RE = /网页版章节内容慢|请退出转码页面|为你提供最快的.{0,40}更新|更多电子书请访问|请记住本[书站].{0,4}域名|手机版网址|免费阅读[。.]?\s*https?:\/\/|^[-=]{3,}\s*章节内容开始\s*[-=]{3,}$|^『还在连载中/i;
// 站名：常被粘在正文句尾当水印。只有带网址的行、或不含对白也不成句的短行（≤40 字）才整行删除；其余先去掉句尾/行内水印再保留原句。
const AD_SITE_RE = /爱下电子书|ixdzs|笔趣阁|妙笔坊|爱阅小说|恋上你看书|起点中文网|晋江文学城|飞卢小说|全本小说网/i;
// 行内水印：「巘戅站名巘戅」「攫欝」、连续 HTML 实体、粘在句末的站名。
const INLINE_WATERMARK_RES = [
    /巘戅[^巘戅\n]{0,40}?(?:巘戅|戅)[。.]?/g,
    /攫欝/g,
    /^攫(?=[。.\s“「])[。.]?|攫$/g, // 「攫欝」被截断后残留的单字
    /(?:&#\d{2,5};?){3,}/g,
    /(?<=[。！？!?…”」』）)\]])\s*(?:新笔趣阁|笔趣阁|妙笔坊|爱下电子书|恋上你看书网?)$/,
];
const URL_RE = /https?:\/\/\S+|www\.[a-z0-9-]+\.[a-z]{2,}\S*/gi;

const NOVEL_VOL_RE = /^\s*(?:#\s*)?(第[零〇一二三四五六七八九十百千0-9]+(?:卷|部|篇|集)|Volume\s+\d+|Book\s+\d+)(?:[\s：:·、，,-]+(.{0,36}))?\s*$/i;
const NOVEL_CHAP_RE = /^\s*(?:##+\s*)?(?:第([零〇一二三四五六七八九十百千万两0-9]+)(?:章|节|回|幕|话)(?:[\s　：:·•、，,-]*([^\n]{0,45}))?|(?:Chapter|Episode)\s+(\d+)(?:[\s：:·、，,-]+([^\n]{0,45}))?|(?:序章|楔子|引子|尾声|终章|后记|番外|外传|间章|幕间)[零〇一二三四五六七八九十两0-9]*(?:$|[\s　：:·•、\-—]+[^\n]{0,45}))\s*$/i;
const VOL_TEASER_RE = /敬请期待|求月票|求收藏|求订阅|求推荐|完结感言|新书/;

const WEB_TAG_START_RE = /^<(script|style)(?:\s[^>]*)?>/i;
const WEB_CODE_START_RE = /^(?:\(\s*window\.[A-Za-z_$][\w$]*\s*(?:\|\|=|\|\|)\s*\[\s*\]\s*\)\.push\s*\(|window\.[A-Za-z_$][\w$]*\s*=\s*window\.[A-Za-z_$][\w$]*|mw\.(?:hook|loader|config)\s*\(|RLQ\.push\s*\(|@(?:keyframes|media|supports|import|charset)\b|html\s*>\s*body\s*>|\.mw-[a-zA-Z0-9_-]+|\$\(\s*(?:function\b|document\b|\(\s*\)\s*=>)|document\.(?:addEventListener|querySelector|getElementById)\s*\()/;
const GENERIC_CODE_LINE_RE = /^\s*(?:const|let|var|function|async\s+function|return|import|export)\s+[A-Za-z_$]|^\s*(?:if|else\s+if|for|while|switch|catch)\s*\([^)]*\)\s*\{|^\s*[}\])]+;?\s*$|^\s*[.#][A-Za-z_-][\w-]*(?:[\s>+~.:#[\]=*"'\w-])*\{\s*$|^\s*[a-z-]{2,24}\s*:\s*[^:\n]{1,120};\s*$|=>\s*\{|\.\w+\([^)]*\);\s*$/;
const CJK_RE_G = /[一-鿿]/g;

function countCjk(s) {
    const m = String(s || '').match(CJK_RE_G);
    return m ? m.length : 0;
}

// 标题里带引号或句号不算散文：第28章 强化“吸掌”、第1645章 结束，也是开始。
// 只有「第三回合，他赢了！」这类中文数字/回话式标记才可能撞上散文，数字编号一律按标题处理。
const DIGIT_CHAP_RE = /^\s*(?:##+\s*)?第\s*[0-9０-９]+\s*[章节回幕话]/;

function isProseNotHeading(s) {
    if (DIGIT_CHAP_RE.test(s)) return false;
    return /[“”]/.test(s) || s.endsWith('。');
}

function isNovelHeadingLine(s) {
    if (!s) return false;
    if (/^#{1,6}\s+\S/.test(s)) return true;
    if (s.length <= 42 && NOVEL_VOL_RE.test(s) && !VOL_TEASER_RE.test(s)) return true;
    return !isProseNotHeading(s) && s.length <= 55 && NOVEL_CHAP_RE.test(s);
}

/** 从标题行里取章节号：优先「第N章」本身，再退回正则捕获组、纯数字开头。 */
function chapterNumFrom(line, m) {
    const pick = (v) => {
        const n = parseChineseOrArabicInt(v);
        return n !== null && n > 0 ? n : null;
    };
    const di = /第\s*([0-9０-９]+|[零〇一二三四五六七八九十百千万两]+)\s*[章节回话話幕]/.exec(line);
    if (di) {
        const n = pick(di[1]);
        if (n !== null) return n;
    }
    if (m) {
        for (let i = 1; i < m.length; i++) {
            if (!m[i]) continue;
            const n = pick(m[i]);
            if (n !== null) return n;
        }
    }
    const lead = /^\s*([0-9]{1,5})\s*[、.．,，]/.exec(line);
    return lead ? pick(lead[1]) : null;
}

/** 用户自选分章规则：空 = 内置自动检测；非法正则返回 { error }。 */
function compileChapRule(rule) {
    const src = String(rule || '').trim();
    if (!src) return { re: NOVEL_CHAP_RE, custom: false };
    try {
        return { re: new RegExp(src, 'i'), custom: true };
    } catch (err) {
        return { error: `正则无效：${err?.message || err}` };
    }
}

// 洗稿（清广告/水印/网页噪音）占了整次切分八成的耗时。导入弹窗换一条规则就要重跑一遍，
// 所以按「同一份原文 + 同一套清洗参数」缓存上一次结果；stats 每次给副本，避免计数器被叠加。
let _cleanCache = null;

function cleanNovelLinesCached(rawText, { bookName, cleanAds, stripBlocks }) {
    const key = `${String(rawText).length}|${cleanAds ? 1 : 0}|${(stripBlocks || []).length}`;
    if (_cleanCache && _cleanCache.src === rawText && _cleanCache.key === key) {
        return { lines: _cleanCache.lines, stats: structuredClone(_cleanCache.stats) };
    }
    const res = cleanNovelLinesInBrowser(String(rawText || '').replace(/\r\n?/g, '\n').split('\n'), { bookName, cleanAds, stripBlocks });
    _cleanCache = { src: rawText, key, lines: res.lines, stats: res.stats };
    return { lines: res.lines, stats: structuredClone(res.stats) };
}

function braceDelta(line) {
    let delta = 0;
    let quote = null;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) { escaped = false; continue; }
        if (quote) {
            if (ch === '\\') escaped = true;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '/' && line[i + 1] === '/' && (i === 0 || line[i - 1] !== ':')) break;
        if (ch === "'" || ch === '"' || ch === '`') quote = ch;
        else if ('{[('.includes(ch)) delta += 1;
        else if ('}])'.includes(ch)) delta -= 1;
    }
    return delta;
}

function looksLikeChineseProse(s) {
    if (!s || s.length < 15) return false;
    const cjk = countCjk(s);
    if (cjk < 12) return false;
    const nonWs = s.replace(/\s+/g, '').length;
    if (!nonWs || cjk / nonWs < 0.45) return false;
    return !/[{};]|=>|function\s*\(|const\s+\w+|var\s+\w+|let\s+\w+/.test(s);
}

/** 解析自定义剥离规则：每条为 `start=<正则>||end=<正则>`、`start=<正则>,end=<正则>` 或单个 `<正则>`；`#` 开头为注释。 */
export function parseStripBlockSpecs(specs) {
    const list = Array.isArray(specs) ? specs : String(specs || '').split('\n');
    const out = [];
    for (const raw of list) {
        const spec = String(raw || '').trim();
        if (!spec || spec.startsWith('#')) continue;
        let startPat = spec;
        let endPat = '';
        const sep = spec.indexOf('||end=');
        if (sep >= 0) {
            startPat = spec.slice(0, sep);
            endPat = spec.slice(sep + 6);
        } else {
            const m = spec.match(/[,，]\s*end=/);
            if (m) {
                startPat = spec.slice(0, m.index);
                endPat = spec.slice(m.index + m[0].length);
            }
        }
        if (startPat.startsWith('start=')) startPat = startPat.slice(6);
        startPat = startPat.trim();
        endPat = endPat.trim();
        if (!startPat) throw new Error(`自定义剥离规则缺少起始正则：${spec}`);
        try {
            out.push({ startRe: new RegExp(startPat), endRe: endPat ? new RegExp(endPat) : null });
        } catch (e) {
            throw new Error(`自定义剥离规则正则无效：${spec}（${e.message}）`);
        }
    }
    return out;
}

function isUrlOnlyLine(s) {
    if (!/https?:\/\/|www\./i.test(s)) return false;
    URL_RE.lastIndex = 0;
    const rest = s.replace(URL_RE, '').replace(/[\s:：,，。.、|·\-—_()（）【】[\]<>《》]/g, '');
    // 去掉网址后只剩“下载/阅读/地址”这类引导词，才算网址行；正文里提到网址的句子保留原样。
    return rest.length <= 12;
}

/**
 * 在切章之前清洗正文行。返回清洗后的行与统计（含抽样），不修改入参。
 * cleanAds=false 时只执行自定义剥离规则。
 */
export function cleanNovelLinesInBrowser(lines, { bookName = '', cleanAds = true, stripBlocks = [] } = {}) {
    const custom = parseStripBlockSpecs(stripBlocks);
    const stats = {
        web_blocks: 0, web_lines: 0,
        custom_blocks: 0, custom_lines: 0,
        ad_lines: 0, banner_lines: 0, book_name_lines: 0,
        inline_fixes: 0, front_matter_lines: 0, glued_prefixes: 0,
        samples: [],
    };
    const sample = (kind, text) => {
        if (stats.samples.length < 12) stats.samples.push({ kind, text: String(text || '').trim().slice(0, 80) });
    };
    if (!cleanAds && !custom.length) return { lines: lines.slice(), stats };

    // 1) 网页 script/style 块、带明确起始特征的 JS/CSS 块、自定义区块。遇到章节标题立刻停止，防止吞章。
    const pass1 = [];
    let mode = null;
    let endRe = null;
    let depth = 0;
    let opened = false;
    let codeLines = 0;
    let sawBlank = false;
    let customLines = 0;
    for (const raw of lines) {
        const s = String(raw || '').trim();
        if (mode) {
            if (isNovelHeadingLine(s)) {
                mode = null;
            } else if (mode === 'custom') {
                stats.custom_lines += 1;
                customLines += 1;
                if ((endRe && endRe.test(s)) || customLines >= 2000) mode = null;
                continue;
            } else if (mode === 'tag') {
                stats.web_lines += 1;
                if (endRe.test(s)) mode = null;
                continue;
            } else if (!s) {
                sawBlank = true;
                stats.web_lines += 1;
                codeLines += 1;
                if (codeLines >= 400) mode = null;
                continue;
            } else if (sawBlank && looksLikeChineseProse(s)) {
                mode = null;
            } else {
                stats.web_lines += 1;
                codeLines += 1;
                sawBlank = false;
                depth += braceDelta(s);
                if (depth > 0) opened = true;
                if ((opened && depth <= 0) || codeLines >= 400) mode = null;
                continue;
            }
        }

        const hit = custom.find((r) => r.startRe.test(s));
        if (hit) {
            stats.custom_blocks += 1;
            stats.custom_lines += 1;
            sample('自定义规则', s);
            if (!(hit.endRe && hit.endRe.test(s))) {
                mode = 'custom';
                endRe = hit.endRe;
                customLines = 1;
            }
            continue;
        }

        if (cleanAds && s) {
            const tm = s.match(WEB_TAG_START_RE);
            if (tm) {
                stats.web_blocks += 1;
                stats.web_lines += 1;
                sample('网页代码', s);
                const tagEnd = new RegExp(`</${tm[1]}\\s*>`, 'i');
                if (!tagEnd.test(s)) {
                    mode = 'tag';
                    endRe = tagEnd;
                }
                continue;
            }
            if (countCjk(s) <= 4 && WEB_CODE_START_RE.test(s)) {
                stats.web_blocks += 1;
                stats.web_lines += 1;
                sample('网页代码', s);
                const d = braceDelta(s);
                if (d > 0 || /(?:[{([,]|=>|\/\*)$/.test(s)) {
                    mode = 'code';
                    depth = Math.max(d, 0);
                    opened = d > 0;
                    codeLines = 1;
                    sawBlank = false;
                }
                continue;
            }
        }
        pass1.push(raw);
    }
    if (!cleanAds) return { lines: pass1, stats };

    // 2) 没有起始特征的连续 JS/CSS（≥3 行代码语法、中文占比 <25%）。
    const pass2 = [];
    let run = [];
    const flushRun = () => {
        if (!run.length) return;
        const nonEmpty = run.map((r) => String(r).trim()).filter(Boolean);
        const joined = nonEmpty.join('');
        const nonWs = joined.replace(/\s+/g, '').length;
        if (nonEmpty.length >= 3 && (nonWs ? countCjk(joined) / nonWs : 0) < 0.25) {
            stats.web_blocks += 1;
            stats.web_lines += run.length;
            sample('网页代码', nonEmpty[0]);
        } else {
            pass2.push(...run);
        }
        run = [];
    };
    for (const raw of pass1) {
        const s = String(raw || '').trim();
        if (s && !isNovelHeadingLine(s) && s.length <= 300 && GENERIC_CODE_LINE_RE.test(s)) {
            run.push(raw);
            continue;
        }
        flushRun();
        pass2.push(raw);
    }
    flushRun();

    // 3) 文件头横幅、广告/网址行、单独的书名行、行内水印乱码。
    const out = [];
    const book = String(bookName || '').trim();
    const bookRe = book.length >= 2
        ? new RegExp(`^[，,、\\s]*《?${escapeRegExp(book)}》?[，,。:：\\s]*$`)
        : null;
    let inBanner = false;
    let passedContent = false;
    for (const raw of pass2) {
        const s = String(raw || '').trim();
        if (!passedContent) {
            if (inBanner) {
                stats.banner_lines += 1;
                if (s.endsWith('』')) inBanner = false;
                continue;
            }
            if (s.startsWith('『') && !s.endsWith('』')) {
                inBanner = true;
                stats.banner_lines += 1;
                sample('文件头', s);
                continue;
            }
            if (s.startsWith('『') && s.endsWith('』') && /作者[:：]|状态[:：]|内容简介|连载中/.test(s)) {
                stats.banner_lines += 1;
                sample('文件头', s);
                continue;
            }
        }
        let cleaned = s;
        for (const re of INLINE_WATERMARK_RES) cleaned = cleaned.replace(re, '');
        cleaned = cleaned.trim();
        if (cleaned && (AD_FOOTER_RE.test(cleaned) || isUrlOnlyLine(cleaned) || (AD_SITE_RE.test(cleaned) && (/https?:\/\//i.test(cleaned) || (cleaned.length <= 40 && !/[“”「」。！？]/.test(cleaned)))))) {
            stats.ad_lines += 1;
            sample('广告/网址', s);
            continue;
        }
        if (cleaned && bookRe && bookRe.test(cleaned)) {
            stats.book_name_lines += 1;
            sample('书名行', s);
            continue;
        }
        if (cleaned !== s) {
            stats.inline_fixes += 1;
            sample('水印乱码', s);
        }
        if (cleaned) {
            passedContent = true;
            out.push(cleaned);
        } else if (!s) {
            out.push('');
        }
    }
    return { lines: out, stats };
}

/** 章标题被粘在正文首行（如「书名正文卷第1章启程清晨……」）时，切掉重复的前缀。 */
function stripGluedChapterPrefix(bodyLines, bookName, title) {
    if (!bodyLines.length) return false;
    const normTitle = String(title || '').replace(/\s+/g, '');
    if (!normTitle) return false;
    const first = bodyLines[0];
    const book = String(bookName || '').trim();
    const m = first.match(new RegExp(`^(?:${book ? escapeRegExp(book) : '(?!)'})?(?:正文卷|正文|VIP卷)?\\s*`));
    const rest = m ? first.slice(m[0].length) : first;
    if (!rest.slice(0, normTitle.length + 8).replace(/\s+/g, '').startsWith(normTitle)) return false;
    let idx = 0;
    let matched = 0;
    while (idx < rest.length && matched < normTitle.length) {
        if (!/\s/.test(rest[idx])) matched += 1;
        idx += 1;
    }
    const trimmed = rest.slice(idx).replace(/^[\s：:.\-—]+/, '');
    if (trimmed) bodyLines[0] = trimmed;
    else bodyLines.shift();
    return true;
}

export function buildNovelCorpusInBrowser({ rawText, corpusId, name, category = '正文', cleanAds = true, stripBlocks = [], existingPack = null, virtualSeriesSize = 80, chapRule = '', chapRules = null, chapRange = null, dryRun = false }) {
    // 规则可以是「一条」（chapRule，老接口）或「一组」（chapRules，取并集，对齐 Legado 的多规则做法）
    const ruleList = [];
    if (Array.isArray(chapRules) && chapRules.length) {
        for (const r of chapRules) {
            const re = r && r.rule ? compileChapRule(r.rule).re : NOVEL_CHAP_RE;
            if (re) ruleList.push({ re, custom: r?.source === 'imported' });
        }
    } else {
        const compiled = compileChapRule(chapRule);
        if (compiled.error) throw new Error(compiled.error);
        ruleList.push({ re: compiled.re, custom: compiled.custom });
    }
    if (!ruleList.length) ruleList.push({ re: NOVEL_CHAP_RE, custom: false });

    const cleanedRes = cleanNovelLinesCached(rawText, { bookName: name, cleanAds, stripBlocks });
    const cleanStats = cleanedRes.stats;
    const lines = cleanedRes.lines;
    const volRe = NOVEL_VOL_RE;
    // 用户自己导入的规则就按规则来，不再用「引号/句号=散文」的保守拦截
    const trustRule = ruleList.some((r) => r.custom);

    let currentSeries = '';
    let autoVolIdx = 1;
    let lastChapNum = 0;
    const rawChapters = [];
    let curChap = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const vm = line.match(volRe);
        if (vm && line.length <= 42 && !VOL_TEASER_RE.test(line)) {
            currentSeries = `${vm[1]}${vm[2] ? ' ' + vm[2].trim() : ''}`.trim();
            continue;
        }

        let cm = null;
        if ((trustRule || !isProseNotHeading(line)) && line.length <= 55) {
            for (const r of ruleList) {
                const m = line.match(r.re);
                if (m) { cm = m; break; }
            }
        }
        if (cm) {
            const chapNum = chapterNumFrom(line, cm);
            if (chapNum === 1 && lastChapNum >= 5 && !vm) {
                if (!currentSeries) {
                    for (const prev of rawChapters) {
                        if (!prev.series) prev.series = `第${autoVolIdx}卷`;
                    }
                }
                autoVolIdx += 1;
                currentSeries = `第${autoVolIdx}卷`;
            }
            if (chapNum !== null) lastChapNum = chapNum;
            const title = line.replace(/^##+\s*/, '').trim();
            curChap = {
                title,
                series: currentSeries,
                lines: [],
                num: chapNum,
            };
            rawChapters.push(curChap);
            continue;
        }

        if (!curChap) {
            curChap = { title: '序幕', series: currentSeries, lines: [], num: null };
            rawChapters.push(curChap);
        }
        curChap.lines.push(line);
    }

    // 第一个章标题之前的「作者/简介」页或极短文本属于书籍信息，不当作序幕入库。比 build_novel.py（<400 字）保守，避免误删无标题的短开篇。
    if (cleanAds && rawChapters.length > 1 && rawChapters[0].title === '序幕') {
        const head = rawChapters[0].lines.join('\n');
        if (head.length < 80 || /推荐一本书|作者[:：]|状态[:：]|内容简介/.test(head.slice(0, 300))) {
            cleanStats.front_matter_lines += rawChapters[0].lines.length;
            if (head.trim() && cleanStats.samples.length < 12) cleanStats.samples.push({ kind: '书前信息', text: head.replace(/\s+/g, ' ').trim().slice(0, 80) });
            rawChapters.shift();
        }
    }
    if (cleanAds) {
        for (const c of rawChapters) {
            if (c.title !== '序幕' && stripGluedChapterPrefix(c.lines, name, c.title)) cleanStats.glued_prefixes += 1;
        }
    }
    const validChaps = rawChapters.filter((c) => c.lines.join('\n').trim().length > 0);

    // 自定义规则没捕获编号时退化成顺序号，保证「章节范围」依旧可用
    if (validChaps.length && validChaps.every((c) => c.num === null || c.num === undefined)) {
        validChaps.forEach((c, i) => { c.num = i + 1; });
    }
    const fromNum = chapRange ? Number(chapRange.from) || 0 : 0;
    const toNum = chapRange ? Number(chapRange.to) || 0 : 0;
    const rangedChaps = (fromNum || toNum)
        ? validChaps.filter((c) => {
            if (c.num === null || c.num === undefined) return !fromNum;
            return c.num >= fromNum && (!toNum || c.num <= toNum);
        })
        : validChaps;

    if (dryRun) {
        const titles = rangedChaps.map((c) => c.title);
        return {
            preview: {
                chapters: rangedChaps.length,
                chars: rangedChaps.reduce((n, c) => n + c.lines.join('\n').length, 0),
                firstTitle: titles[0] || '',
                lastTitle: titles[titles.length - 1] || '',
                titles,
                cleanStats,
            },
        };
    }
    const existingArcs = existingPack ? preserveExistingArcLlmFlags(existingPack) : [];
    const existingTexts = existingPack?.textsData && typeof existingPack.textsData === 'object' ? existingPack.textsData : {};
    const maxExistingOrder = existingArcs.reduce((m, a) => Math.max(m, Number(a?.order) || 0), 0);
    const maxExistingArcNum = existingArcs.reduce((m, a) => {
        const n = parseInt(String(a?.arc_id || ''), 10);
        return Number.isFinite(n) ? Math.max(m, n) : m;
    }, 0);
    let maxExistingNodeNum = 0;
    for (const k of Object.keys(existingTexts)) {
        const n = parseInt(String(k), 10);
        if (Number.isFinite(n)) maxExistingNodeNum = Math.max(maxExistingNodeNum, n);
    }
    for (const a of existingArcs) {
        for (const s of a?.scenes || []) {
            const n = parseInt(String(s?.node_id || ''), 10);
            if (Number.isFinite(n)) maxExistingNodeNum = Math.max(maxExistingNodeNum, n);
        }
    }

    const newArcs = [];
    const newTextsData = {};
    let arcSeq = maxExistingArcNum + 1;
    let orderSeq = maxExistingOrder + 1;
    let nodeSeq = maxExistingNodeNum + 1;
    let newChars = 0;

    for (const ch of rangedChaps) {
        const arcId = String(arcSeq).padStart(4, '0');
        const fullText = ch.lines.join('\n');
        const singleChapterCap = 6500;
        const minSize = 1800;
        const targetSize = 3600;
        const maxSize = 4800;
        const chunks = [];
        let buf = [];
        let bufLen = 0;

        if (fullText.length <= singleChapterCap) {
            chunks.push(fullText);
        } else {
            for (const p of ch.lines) {
                if (p.length > maxSize) {
                    if (buf.length > 0) {
                        chunks.push(buf.join('\n'));
                        buf = [];
                        bufLen = 0;
                    }
                    const sentences = p.split(/(?<=[。！？!?\.])\s*/).filter(Boolean);
                    if (sentences.length <= 1) {
                        for (let k = 0; k < p.length; k += targetSize) {
                            chunks.push(p.slice(k, k + targetSize));
                        }
                    } else {
                        let sbuf = [];
                        let slen = 0;
                        for (const sent of sentences) {
                            if (slen > 0 && slen + sent.length > maxSize) {
                                chunks.push(sbuf.join(''));
                                sbuf = [sent];
                                slen = sent.length;
                            } else {
                                sbuf.push(sent);
                                slen += sent.length;
                                if (slen >= targetSize) {
                                    chunks.push(sbuf.join(''));
                                    sbuf = [];
                                    slen = 0;
                                }
                            }
                        }
                        if (sbuf.length > 0) chunks.push(sbuf.join(''));
                    }
                    continue;
                }
                if (buf.length > 0 && (bufLen + p.length + 1 > maxSize || bufLen >= targetSize)) {
                    chunks.push(buf.join('\n'));
                    buf = [p];
                    bufLen = p.length;
                } else {
                    buf.push(p);
                    bufLen += p.length + (buf.length > 1 ? 1 : 0);
                    if (bufLen >= targetSize) {
                        chunks.push(buf.join('\n'));
                        buf = [];
                        bufLen = 0;
                    }
                }
            }
            if (buf.length > 0) {
                const tailTxt = buf.join('\n');
                if (
                    chunks.length > 0 &&
                    tailTxt.length < Math.max(900, Math.floor(minSize / 2)) &&
                    chunks[chunks.length - 1].length + tailTxt.length + 1 <= maxSize + 1200
                ) {
                    chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n${tailTxt}`;
                } else {
                    chunks.push(tailTxt);
                }
            }
        }

        const scenes = [];
        for (let i = 0; i < chunks.length; i++) {
            const scText = chunks[i];
            const nodeId = String(nodeSeq++).padStart(4, '0');
            const scTitle = chunks.length === 1 ? ch.title : `${ch.title}（${i + 1}）`;
            const scSummary = makeHeuristicSummary(scText);
            const scTones = inferToneTags(scText);
            scenes.push({
                node_id: nodeId,
                group: `${arcId}-${i + 1}`,
                group_title: scTitle,
                title: scTitle,
                order: orderSeq,
                chars: scText.length,
                tone_tags: scTones,
                summary: scSummary,
                _llm_done: false,
            });
            newTextsData[nodeId] = {
                arc_id: arcId,
                arc_title: ch.title,
                group: `${arcId}-${i + 1}`,
                group_title: scTitle,
                text: scText,
            };
        }

        const cast = extractDialogueCast(fullText);
        const arcChars = fullText.length;
        newChars += arcChars;
        newArcs.push({
            arc_id: arcId,
            arc_key: `${corpusId}-${arcId}`,
            title: ch.title,
            series: ch.series || '',
            category: category || '正文',
            order: orderSeq,
            total_chars: arcChars,
            description: scenes[0]?.summary || ch.title,
            characters: cast,
            key_items: [],
            tone_tags: scenes[0]?.tone_tags || ['叙事/剧情'],
            _llm_done: false,
            scenes,
        });
        arcSeq += 1;
        orderSeq += 1;
    }

    const bucketThreshold = Math.max(10, Number(virtualSeriesSize) || 80);
    const seriesBuckets = new Map();
    for (const a of newArcs) {
        const key = String(a.series || '');
        if (!seriesBuckets.has(key)) seriesBuckets.set(key, []);
        seriesBuckets.get(key).push(a);
    }
    for (const [serKey, list] of seriesBuckets.entries()) {
        const baseName = serKey || '正文卷';
        let offset = 0;
        let plainCount = 0;
        let hasExistingBuckets = false;
        for (const ea of existingArcs) {
            const eaSer = String(ea?.series || '').trim() || '正文卷';
            if (eaSer === baseName) {
                plainCount += 1;
            } else if (eaSer.startsWith(`${baseName} (`) && eaSer.endsWith(')')) {
                const rangeStr = eaSer.slice(baseName.length + 2, -1);
                const m = /^\d+-(\d+)$/.exec(rangeStr);
                if (m) {
                    hasExistingBuckets = true;
                    offset = Math.max(offset, parseInt(m[1], 10));
                }
            }
        }
        if (!hasExistingBuckets && list.length <= bucketThreshold) continue;
        offset = Math.max(offset, plainCount);
        for (let i = 0; i < list.length; i += bucketThreshold) {
            const chunkEnd = Math.min(i + bucketThreshold, list.length);
            const start = offset + i + 1;
            const end = offset + chunkEnd;
            const label = `${baseName} (${start}-${end})`;
            for (let j = i; j < chunkEnd; j++) {
                list[j].series = label;
            }
        }
    }

    const arcs = [...existingArcs, ...newArcs];
    const textsData = { ...existingTexts, ...newTextsData };
    const existingStats = existingPack?.indexData?.stats || {};
    const totalChars = (Number(existingStats.total_chars) || 0) + newChars;

    const existingLlmScenes = typeof existingStats.llm_scenes === 'number'
        ? existingStats.llm_scenes
        : existingArcs.reduce((sum, a) => sum + (a.scenes || []).filter((s) => s._llm_done === true).length, 0);
    const existingLlmArcs = typeof existingStats.llm_arcs === 'number'
        ? existingStats.llm_arcs
        : existingArcs.filter((a) => a._llm_done === true).length;

    const indexData = {
        version: 2,
        corpus_id: corpusId,
        corpus_name: existingPack?.indexData?.corpus_name || name || corpusId,
        built_at: new Date().toISOString(),
        stats: {
            arcs: arcs.length,
            scenes: Object.keys(textsData).length,
            total_chars: totalChars,
            max_order: arcs.reduce((m, a) => Math.max(m, Number(a?.order) || 0), 0),
            llm_scenes: existingLlmScenes,
            llm_arcs: existingLlmArcs,
        },
        series_summaries: { ...(existingPack?.indexData?.series_summaries || {}) },
        arcs,
    };

    const config = existingPack?.config
        ? normalizeCorpusConfig(existingPack.config, corpusId)
        : normalizeCorpusConfig({ id: corpusId, name: name || corpusId }, corpusId);
    const graphData = Array.isArray(existingPack?.graphData) ? existingPack.graphData : [];
    return { id: corpusId, config, indexData, textsData, graphData, cleanStats };
}

// ── 世界书条目解析 ───────────────────────────────────────────────────────────
// LoreCodex 不替作者决定哪些设定该常驻：导入时列出全部条目及其在酒馆里的状态，
// 由用户勾选要交给按需检索的部分（例如把大块参考设定从常驻改为检索后，在酒馆里关掉）。

const GAME_STAT_NOISE_RE = /伤害提高|暴击率|稳态伤害|导染指数|不可叠加|回合最多触发|造成.{0,12}伤害|防御提高|攻击力提高|生命上限|暴击伤害|技能冷却|精准伤害|范围伤害|掩体|格挡|破稳|活动期间|累计登录|活动奖励|充值|礼包|掉落率|穿甲等级|穿透等级|抽奖券|每周一重置|是否确认选择序列|是否确认重置序列|敬请期待|版本更新|维护|可获赠|用于.{0,16}兑换/g;
const MARKUP_MACRO_RE = /<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]+>|\{\{[^}]*\}\}/gi;

/** 与 builders/build_lore.py 的 is_noise_entry 一致：极短、几乎全是样式/变量宏、或游戏数值/运营文案。 */
function loreNoiseReason(text) {
    const clean = String(text || '').trim();
    if (clean.length < 20) return '内容过短';
    const stripped = clean.replace(MARKUP_MACRO_RE, ' ').replace(/\s+/g, ' ').trim();
    if (/<style\b|\{\{\s*(?:setvar|getvar|addvar)/i.test(clean) && stripped.length < 40) return '样式/变量脚本';
    const hits = (clean.match(GAME_STAT_NOISE_RE) || []).length;
    if (hits >= 2 || (hits >= 1 && clean.length < 160)) return '游戏数值/运营文案';
    return '';
}

function extractWorldbookRawEntries(parsed) {
    const pick = (e) => (Array.isArray(e) ? e : Object.values(e || {}));
    if (parsed?.data?.character_book?.entries) return pick(parsed.data.character_book.entries);
    if (parsed?.character_book?.entries) return pick(parsed.character_book.entries);
    if (parsed?.entries) return pick(parsed.entries);
    if (Array.isArray(parsed)) return parsed;
    return [];
}

function worldbookEntryState(ent) {
    if (ent.disable === true || ent.disabled === true || ent.enabled === false) return 'disabled';
    if (ent.constant === true || ent.extensions?.constant === true) return 'constant';
    return 'keyword';
}

/**
 * 列出世界书 / V2 角色卡里的全部条目及状态，供导入前勾选。
 * state: constant（常驻/绿灯）| keyword（关键词触发/蓝灯）| disabled（未启用）。
 * noise 非空表示疑似脚本或数值文案，默认不勾选。
 */
export function listWorldbookEntriesInBrowser(rawJson) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    if (parsed && parsed.indexData && parsed.textsData) return [];
    const out = [];
    extractWorldbookRawEntries(parsed).forEach((ent, idx) => {
        if (!ent || typeof ent !== 'object') return;
        const content = String(ent.content || ent.text || '').trim();
        if (!content) return;
        const keys = [
            ...(Array.isArray(ent.key) ? ent.key : []),
            ...(Array.isArray(ent.keys) ? ent.keys : []),
            ...(Array.isArray(ent.keysecondary) ? ent.keysecondary : []),
        ]
            .map((k) => String(k || '').trim())
            .filter(Boolean);
        out.push({
            uid: String(ent.uid ?? ent.id ?? idx),
            title: String(ent.comment || ent.title || ent.name || keys[0] || `条目 ${idx + 1}`).trim(),
            state: worldbookEntryState(ent),
            chars: content.length,
            keys: keys.slice(0, 6),
            noise: loreNoiseReason(content),
        });
    });
    return out;
}

// Pure-JS Worldbook / Character Card V2 Builder (.json) for In-Browser Mode
// selectedUids：只导入这些条目（来自 listWorldbookEntriesInBrowser）；省略时沿用旧行为——导入已启用条目。
export function buildLoreCorpusInBrowser({ rawJson, corpusId, name, category = '档案设定', existingPack = null, selectedUids = null, filterGameStats = false }) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;

    // Also support full .lorepack.json export bundle
    if (parsed && parsed.indexData && parsed.textsData) {
        if (existingPack) {
            throw new Error('不能将完整 .lorepack.json 书库包直接追加到现有书库，请作为新书库导入');
        }
        const packId = String(corpusId || parsed.id || parsed.indexData.corpus_id || 'imported-pack').trim();
        // Validate order fields on imported lorepacks so malformed non-numeric values cannot bypass spoiler gating.
        for (const a of parsed.indexData.arcs || []) {
            if (a && a.order !== null && a.order !== undefined) {
                const n = Number(a.order);
                if (a.order === '' || !Number.isFinite(n) || n <= 0) {
                    throw new Error(`导入失败：篇章「${a.title || a.arc_id || '?'}」包含非法章节序 order=${JSON.stringify(a.order)}`);
                }
            }
            for (const s of a?.scenes || []) {
                if (s && s.order !== null && s.order !== undefined) {
                    const n = Number(s.order);
                    if (s.order === '' || !Number.isFinite(n) || n <= 0) {
                        throw new Error(`导入失败：场景「${s.title || s.node_id || '?'}」包含非法章节序 order=${JSON.stringify(s.order)}`);
                    }
                }
            }
        }
        return {
            id: packId,
            config: normalizeCorpusConfig(parsed.config || { id: packId, name: name || parsed.indexData.corpus_name || packId }, packId),
            indexData: { ...parsed.indexData, corpus_id: packId },
            textsData: parsed.textsData,
            graphData: Array.isArray(parsed.graphData) ? parsed.graphData : [],
        };
    }

    const entriesRaw = extractWorldbookRawEntries(parsed);
    const selected = Array.isArray(selectedUids) ? new Set(selectedUids.map(String)) : null;

    const targetId = existingPack ? existingPack.id : corpusId;
    const targetName = existingPack ? existingPack.config.name : name || corpusId;

    const baseArcs = existingPack ? preserveExistingArcLlmFlags(existingPack) : [];
    const textsData = existingPack ? { ...(existingPack.textsData || {}) } : {};

    const existingArcIds = new Set();
    let maxLoreArcNum = 0;
    for (const a of baseArcs) {
        const aid = String(a?.arc_id || '');
        if (aid) existingArcIds.add(aid);
        const m = /^L(\d+)$/.exec(aid);
        if (m) maxLoreArcNum = Math.max(maxLoreArcNum, parseInt(m[1], 10));
    }

    const existingNodeIds = new Set(Object.keys(textsData));
    let maxLoreNodeNum = 0;
    for (const k of existingNodeIds) {
        const m = /^L(\d+)$/.exec(k);
        if (m) maxLoreNodeNum = Math.max(maxLoreNodeNum, parseInt(m[1], 10));
    }
    for (const a of baseArcs) {
        for (const s of a?.scenes || []) {
            const nid = String(s?.node_id || '');
            if (nid) {
                existingNodeIds.add(nid);
                const m = /^L(\d+)$/.exec(nid);
                if (m) maxLoreNodeNum = Math.max(maxLoreNodeNum, parseInt(m[1], 10));
            }
        }
    }

    let arcSeq = maxLoreArcNum + 1;
    let nodeSeq = maxLoreNodeNum + 1;

    const cleanEntries = [];
    entriesRaw.forEach((ent, idx) => {
        if (!ent || typeof ent !== 'object') return;
        if (selected) {
            if (!selected.has(String(ent.uid ?? ent.id ?? idx))) return;
        } else if (worldbookEntryState(ent) === 'disabled') {
            return;
        }
        const content = String(ent.content || ent.text || '').trim();
        if (!content || content.length < 10) return;
        // 用户逐条勾选时以勾选为准；未传勾选时才按开关过滤疑似脚本/数值条目。
        if (!selected && filterGameStats && loreNoiseReason(content)) return;
        if (/<style[\s>]|{{setvar::|{{getvar::/i.test(content) && content.replace(/<style[\s\S]*?<\/style>/gi, '').trim().length < 20) {
            return;
        }
        const title = String(ent.comment || ent.title || ent.name || (Array.isArray(ent.key) ? ent.key[0] : '') || `设定条目 ${cleanEntries.length + 1}`).trim();
        const keys = [
            ...(Array.isArray(ent.key) ? ent.key : []),
            ...(Array.isArray(ent.keys) ? ent.keys : []),
            ...(Array.isArray(ent.keysecondary) ? ent.keysecondary : []),
        ]
            .map((k) => String(k || '').trim())
            .filter(Boolean);
        cleanEntries.push({ title, content, keys });
    });

    let arcId = 'L' + String(arcSeq).padStart(3, '0');
    while (existingArcIds.has(arcId)) {
        arcSeq += 1;
        arcId = 'L' + String(arcSeq).padStart(3, '0');
    }
    existingArcIds.add(arcId);
    const scenes = [];
    const allKeys = new Set();
    let arcChars = 0;

    for (let i = 0; i < cleanEntries.length; i++) {
        const item = cleanEntries[i];
        let nodeId = 'L' + String(nodeSeq++).padStart(4, '0');
        while (existingNodeIds.has(nodeId)) {
            nodeId = 'L' + String(nodeSeq++).padStart(4, '0');
        }
        existingNodeIds.add(nodeId);
        item.keys.forEach((k) => allKeys.add(k));
        arcChars += item.content.length;
        scenes.push({
            node_id: nodeId,
            group: `${arcId}-${i + 1}`,
            group_title: item.title,
            title: item.title,
            order: null,
            chars: item.content.length,
            tone_tags: ['设定/档案'],
            summary: makeHeuristicSummary(item.content),
            _llm_done: false,
        });
        textsData[nodeId] = {
            arc_id: arcId,
            arc_title: name || '世界书设定集',
            group: `${arcId}-${i + 1}`,
            group_title: item.title,
            text: item.content,
        };
    }

    if (scenes.length) {
        baseArcs.push({
            arc_id: arcId,
            arc_key: `${targetId}-${arcId}`,
            title: name || '世界书设定档案',
            series: category || '档案设定',
            category: category || '档案设定',
            order: null,
            total_chars: arcChars,
            description: `收录 ${scenes.length} 条世界书与角色设定档案`,
            characters: [...allKeys].slice(0, 20),
            key_items: [...allKeys].slice(0, 20),
            tone_tags: ['设定/档案'],
            _llm_done: false,
            scenes,
        });
    }

    const totalScenes = baseArcs.reduce((a, x) => a + (x.scenes || []).length, 0);
    const totalChars = baseArcs.reduce((a, x) => a + (Number(x.total_chars) || 0), 0);
    const maxOrder = baseArcs.reduce((m, x) => (x.order != null && x.order > m ? x.order : m), 0);

    const existingLoreStats = existingPack?.indexData?.stats || {};
    const existingLoreLlmScenes = !existingPack
        ? 0
        : (typeof existingLoreStats.llm_scenes === 'number'
            ? existingLoreStats.llm_scenes
            : baseArcs.reduce((sum, a) => sum + (a.scenes || []).filter((s) => s._llm_done === true).length, 0));
    const existingLoreLlmArcs = !existingPack
        ? 0
        : (typeof existingLoreStats.llm_arcs === 'number'
            ? existingLoreStats.llm_arcs
            : baseArcs.filter((a) => a._llm_done === true).length);

    const indexData = {
        version: 2,
        corpus_id: targetId,
        corpus_name: targetName,
        built_at: new Date().toISOString(),
        stats: {
            arcs: baseArcs.length,
            scenes: totalScenes,
            total_chars: totalChars,
            max_order: maxOrder,
            llm_scenes: existingLoreLlmScenes,
            llm_arcs: existingLoreLlmArcs,
        },
        series_summaries: existingPack?.indexData?.series_summaries || {},
        arcs: baseArcs,
    };
    const config = existingPack ? existingPack.config : normalizeCorpusConfig({ id: targetId, name: targetName }, targetId);
    const graphData = Array.isArray(existingPack?.graphData) ? existingPack.graphData : [];
    return { id: targetId, config, indexData, textsData, graphData };
}

/**
 * Inspect corpus split structure, extract series/chapter samples, and flag anomalies.
 */
/** 把清洗统计整理成预检用的条目列表（只列非零项）与抽样。 */
export function summarizeCleanStats(stats) {
    if (!stats) return null;
    const items = [];
    if (stats.web_lines) items.push({ label: '网页代码', count: stats.web_lines, unit: '行' });
    if (stats.custom_lines) items.push({ label: '自定义规则', count: stats.custom_lines, unit: '行' });
    if (stats.ad_lines) items.push({ label: '广告/网址', count: stats.ad_lines, unit: '行' });
    if (stats.banner_lines) items.push({ label: '文件头', count: stats.banner_lines, unit: '行' });
    if (stats.front_matter_lines) items.push({ label: '书前信息', count: stats.front_matter_lines, unit: '行' });
    if (stats.book_name_lines) items.push({ label: '书名行', count: stats.book_name_lines, unit: '行' });
    if (stats.inline_fixes) items.push({ label: '水印乱码', count: stats.inline_fixes, unit: '处' });
    if (stats.glued_prefixes) items.push({ label: '粘连标题', count: stats.glued_prefixes, unit: '处' });
    const totalLines = (stats.web_lines || 0) + (stats.custom_lines || 0) + (stats.ad_lines || 0) + (stats.banner_lines || 0) + (stats.front_matter_lines || 0) + (stats.book_name_lines || 0);
    return { items, totalLines, samples: Array.isArray(stats.samples) ? stats.samples.slice(0, 12) : [] };
}

export function inspectCorpusStructure(pack, opts = {}) {
    const fast = opts?.fast === true;
    const arcs = Array.isArray(pack?.indexData?.arcs) ? pack.indexData.arcs : [];
    const textsData = pack?.textsData || {};
    const arcCount = arcs.length;
    const isLorePack = arcCount > 0 && arcs.every((a) => a?.order === null || a?.order === undefined);

    let sceneCount = 0;
    let totalChars = 0;
    let minArcChars = arcCount > 0 ? Infinity : 0;
    let maxArcChars = 0;
    let maxArcTitle = '';
    let maxScenesInArc = 0;
    let maxScenesArcTitle = '';
    let over25SceneArcs = 0;
    let tinyArcCount = 0;
    let replacementCharCount = 0;
    // 残留噪声：中文语料里中文占比 <20% 的幕、纯 ASCII 行占比（与 build_novel.py 预检一致）。
    let corpusNonWs = 0;
    let corpusCjk = 0;
    let asciiLines = 0;
    let totalLines = 0;
    const sceneCjkRatios = [];
    let hasNamedSeries = false;

    const seriesMap = new Map();

    const getArcTextSample = (arc) => {
        const firstSc = (arc?.scenes || [])[0];
        if (!firstSc) return '';
        const raw = String(textsData[firstSc.node_id]?.text || '');
        return raw.replace(/\s+/g, ' ').trim().slice(0, 60);
    };

    for (const a of arcs) {
        const scList = Array.isArray(a.scenes) ? a.scenes : [];
        const scLen = scList.length;
        sceneCount += scLen;
        let chChars = Number(a.total_chars);
        if (!Number.isFinite(chChars) || chChars <= 0) {
            chChars = scList.reduce((acc, s) => acc + (Number(s.chars) || String(textsData[s.node_id]?.text || '').length), 0);
        }
        totalChars += chChars;
        if (chChars < minArcChars) minArcChars = chChars;
        if (chChars >= maxArcChars) {
            maxArcChars = chChars;
            maxArcTitle = String(a.title || a.arc_id || '');
        }
        if (scLen > maxScenesInArc) {
            maxScenesInArc = scLen;
            maxScenesArcTitle = String(a.title || a.arc_id || '');
        }
        if (scLen > 25) over25SceneArcs += 1;
        if (chChars < 150) tinyArcCount += 1;

        if (!fast) {
            for (const sc of scList) {
                const rawTxt = String(textsData[sc.node_id]?.text || '');
                for (let i = 0; i < rawTxt.length; i++) {
                    if (rawTxt.charCodeAt(i) === 0xfffd) replacementCharCount += 1;
                }
                if (!isLorePack) {
                    const nonWs = rawTxt.replace(/\s+/g, '').length;
                    const cjk = countCjk(rawTxt);
                    corpusNonWs += nonWs;
                    corpusCjk += cjk;
                    if (nonWs > 0) sceneCjkRatios.push(cjk / nonWs);
                    for (const ln of rawTxt.split('\n')) {
                        const t = ln.trim();
                        if (!t) continue;
                        totalLines += 1;
                        if (/^[\x00-\x7f]+$/.test(t)) asciiLines += 1;
                    }
                }
            }
        }

        const rawSeries = String(a.series || '').trim();
        if (rawSeries) hasNamedSeries = true;
        const serKey = rawSeries || (isLorePack ? String(a.category || '设定档案').trim() : '未分卷正文');
        if (!seriesMap.has(serKey)) {
            seriesMap.set(serKey, { name: serKey, arcs: 0, scenes: 0, chars: 0 });
        }
        const sr = seriesMap.get(serKey);
        sr.arcs += 1;
        sr.scenes += scLen;
        sr.chars += chChars;
    }

    if (arcCount === 0) minArcChars = 0;
    const avgArcChars = arcCount > 0 ? Math.round(totalChars / arcCount) : 0;
    const seriesBreakdown = [...seriesMap.values()];
    const seriesCount = seriesBreakdown.length;

    const toSample = (a) => {
        const scList = Array.isArray(a.scenes) ? a.scenes : [];
        let chChars = Number(a.total_chars);
        if (!Number.isFinite(chChars) || chChars <= 0) {
            chChars = scList.reduce((acc, s) => acc + (Number(s.chars) || 0), 0);
        }
        return {
            separator: false,
            arc_id: a.arc_id || '',
            order: a.order ?? null,
            series: String(a.series || '').trim(),
            title: String(a.title || a.arc_id || ''),
            sceneCount: scList.length,
            chars: chChars,
            snippet: getArcTextSample(a),
        };
    };

    const sampleArcs = [];
    if (arcCount <= 7) {
        for (const a of arcs) sampleArcs.push(toSample(a));
    } else {
        for (let i = 0; i < 5; i++) sampleArcs.push(toSample(arcs[i]));
        sampleArcs.push({ separator: true, omittedCount: arcCount - 7 });
        sampleArcs.push(toSample(arcs[arcCount - 2]));
        sampleArcs.push(toSample(arcs[arcCount - 1]));
    }

    const warnings = [];
    if (isLorePack) {
        if (arcCount === 0 || sceneCount === 0) {
            warnings.push({
                level: 'error',
                code: 'empty_text',
                message: '未提取到有效的设定条目（0 章 / 0 幕），请检查文件格式或启用状态。',
            });
        }
    } else {
        if (arcCount === 0 || sceneCount === 0 || totalChars === 0) {
            warnings.push({
                level: 'error',
                code: 'empty_text',
                message: '未提取到任何正文内容（0 章 / 0 幕），请检查文件编码、文件格式或 EPUB 目录结构。',
            });
        } else {
            if (arcCount <= 2 && totalChars >= 30000) {
                warnings.push({
                    level: 'error',
                    code: 'collapsed_chapters',
                    message: `全文共 ${formatCharCount(totalChars)} 却只切出 ${arcCount} 章（疑似未识别“第X章 / Chapter X”章节标题导致整书塌缩，单章 ${sceneCount} 幕），建议先整理章标题再跑 LLM 构建。`,
                });
            }
            if (replacementCharCount >= 15) {
                warnings.push({
                    level: 'error',
                    code: 'garbled_encoding',
                    message: `检测到 ${replacementCharCount} 个乱码替换符（\uFFFD），疑似文件编码识别异常，请先转存为 UTF-8 后再构建。`,
                });
            }
            if (arcCount >= 20 && tinyArcCount / arcCount >= 0.4) {
                warnings.push({
                    level: 'error',
                    code: 'severe_fragmentation',
                    message: `共 ${arcCount} 章中有 ${tinyArcCount} 章不足 150 字（占比 ${Math.round((tinyArcCount / arcCount) * 100)}%），疑似误把目录页或正文片段当成章节标题切碎。`,
                });
            }
            if (over25SceneArcs > 0) {
                warnings.push({
                    level: 'warn',
                    code: 'oversized_arc_scenes',
                    message: `有 ${over25SceneArcs} 章超过 25 幕（最多「${maxScenesArcTitle}」含 ${maxScenesInArc} 幕），单章体积较大，建议确认是否存在未识别的章节分隔。`,
                });
            }
            if (!hasNamedSeries && arcCount >= 150) {
                warnings.push({
                    level: 'warn',
                    code: 'missing_volumes',
                    message: `共 ${arcCount} 章未识别到“第X卷/部/篇”分卷结构，所有章节均归入同一卷，大规模检索时命中粒度会偏粗。`,
                });
            }
            if (arcCount >= 6 && tinyArcCount >= 3 && !(arcCount >= 20 && tinyArcCount / arcCount >= 0.4)) {
                warnings.push({
                    level: 'warn',
                    code: 'some_tiny_arcs',
                    message: `存在 ${tinyArcCount} 个不足 150 字的极短章节，建议抽查是否为误切的目录页或过短过渡段。`,
                });
            }
            if (arcCount > 2 && maxArcChars >= 45000) {
                warnings.push({
                    level: 'warn',
                    code: 'single_huge_arc',
                    message: `单章「${maxArcTitle}」多达 ${formatCharCount(maxArcChars)}，疑似其中包含未识别的章节分隔。`,
                });
            }
        }
    }

    const isCjkCorpus = !isLorePack && ((corpusNonWs ? corpusCjk / corpusNonWs : 0) >= 0.3 || sceneCjkRatios.some((r) => r >= 0.3));
    const lowCjkScenes = isCjkCorpus ? sceneCjkRatios.filter((r) => r < 0.2).length : 0;
    const asciiLinePct = totalLines ? Math.round((asciiLines * 1000) / totalLines) / 10 : 0;
    if (isCjkCorpus && (lowCjkScenes > 0 || asciiLinePct >= 15)) {
        warnings.push({
            level: lowCjkScenes > 0 || asciiLinePct >= 20 ? 'error' : 'warn',
            code: 'residual_noise',
            message: `清洗后仍疑似残留网页代码或非正文内容（${lowCjkScenes} 幕中文占比低于 20%，纯英文/符号行占 ${asciiLinePct}%），建议在「自定义剥离规则」里补充起止正则后重新预检。`,
        });
    }
    const cleanStats = pack?.cleanStats || null;
    const cleanedSummary = cleanStats ? summarizeCleanStats(cleanStats) : null;

    const hasError = warnings.some((w) => w.level === 'error');
    const hasWarn = warnings.some((w) => w.level === 'warn');
    const severity = hasError ? 'error' : hasWarn ? 'warn' : 'ok';

    return {
        isLorePack,
        seriesCount,
        hasNamedSeries,
        arcCount,
        sceneCount,
        totalChars,
        avgArcChars,
        minArcChars,
        maxArcChars,
        maxArcTitle,
        maxScenesInArc,
        maxScenesArcTitle,
        over25SceneArcs,
        tinyArcCount,
        replacementCharCount,
        lowCjkScenes,
        asciiLinePct,
        cleanedSummary,
        seriesBreakdown,
        sampleArcs,
        warnings,
        severity,
        shouldBlockAutoLlm: severity === 'error',
    };
}
