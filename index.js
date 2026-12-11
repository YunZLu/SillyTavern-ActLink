/**
 * 分幕联动 · ActLink（LoreCodex × 数据库）
 * 只做三件事：把小说切成幕（离线切分，不花 API）→ 预览书库与幕 → 把幕按楼层导入聊天记录。
 * 切分引擎移植自 LoreCodex（MIT）的 importer.js。
 * 书库是自己的（sceneforge_store_v1，老名字没改，改了就丢书），LoreCodex 的书只读借来看，不共用、不写入。
 *
 * 注意：不要 import '/script.js' 或 '/scripts/extensions.js'。
 * 这两个模块带顶层 await，从扩展里再 import 会和 ST 启动流程互相等待而永久挂起（面板就是不出现）。
 * 一律走 window.SillyTavern.getContext() 这个官方入口。
 */
import * as importer from './lib/importer.js';
import * as store from './lib/store.js';
import * as foreign from './lib/foreign.js';
import * as rulesLib from './lib/rules.js';
import * as parallel from './lib/parallel.js';
import * as dock from './lib/dock.js';
import { createSources } from './lib/dock-sources.js';
import { createDbRetry } from './lib/db-retry.js';
import { isSynthetic } from './lib/synthetic.js';
import * as bindingsLib from './lib/bindings.js';
import { flattenScenes, filterByChapter, listVolumes, sceneLabel, sceneText } from './lib/scenes.js';

const ctxOf = () => window.SillyTavern.getContext();

/** 版本号：改这里要同时改 manifest.json，test/meta-harness.mjs 会对不上就报错。 */
const VERSION = '2.3.15';
/** 面板上显示的品牌：主名 + 副名（副名只说明它联动谁，不写"剧情"两个字）。 */
const BRAND = '分幕联动';
const BRAND_SUB = 'LoreCodex × 数据库';

const MODULE_KEY = 'actlink';
/** 改名前的老 key（scene_forge）：只在迁移时读一次，之后不再写。 */
const LEGACY_MODULE_KEY = 'scene_forge';

// 只读的别人的书在 state.corpusId 里带前缀，避免和自己库里的同名 id 撞车
const FOREIGN_PREFIX = 'lc:';
const isForeignId = (id) => String(id || '').startsWith(FOREIGN_PREFIX);
const foreignKey = (id) => `${FOREIGN_PREFIX}${id}`;
const rawId = (id) => (isForeignId(id) ? String(id).slice(FOREIGN_PREFIX.length) : String(id || ''));

const state = {
    corpora: [],
    foreignCorpora: [],
    corpusId: '',
    pack: null,
    scope: '',
    sceneIndex: -1,
    sceneQuery: '',
    readerOpen: false,
    readerHeight: 0,
    foldOpen: false,
    exportSet: [],
    sceneIndexMap: null,
    /** 这本书能导出（有正文）的幕列表，renderDetail 顺手记下，别处不再 flatten 一遍 */
    exportables: null,
    /** { [corpusKey]: { active, files: [...] } } —— 一本书可以绑多份聊天记录 */
    bindings: {},
    /** 当前书当前绑定的那一份（运行时算出来，不单独存） */
    binding: null,
    titleMode: 'none',
    theme: 'auto',
    customCss: '',
    /* 导出设置：首页和管理面板共用这一套，真正改它们的地方是导出确认页 */
    exportFrom: '',
    exportTo: '',
    /** 只看某一章（管理面板里点章头切换），空 = 不筛 */
    chapterOnly: '',
    rules: [],
    importRaw: '',
    importName: '',
    importFileLabel: '',
    /** 数据库召回 ∥ LoreCodex 并发 */
    parallelLore: false,
    /** 有插件失败时自动重试（默认关：重试要花 API 钱） */
    autoRetry: false,
    autoRetryDelay: 3,
    /** lorecodex 连续失败几次就收手。手动重试和自动重试共用这个数 */
    retryMax: 2,
};

const TITLE_MODES = [
    { id: 'none', name: '不加标题（只正文）' },
    { id: 'full', name: '加完整标题（第28章 强化“吸掌”）' },
    { id: 'bare', name: '加标题但去掉编号（强化“吸掌”）' },
];

/**
 * 虚拟滚动列表状态：千幕/万幕书库只渲染可视区 + 上下缓冲区的 ~40 行 DOM，
 * 搜索与滚动都只操作轻量 JS 数组，彻底消除卡死。
 */
let virtualAllItems = [];
let virtualFiltered = [];
let virtualOffsets = [];
let virtualTotalHeight = 0;
let virtualWindow = { start: -1, end: -1 };
let virtualRaf = 0;
let sceneFilterTimer = 0;
const VIRTUAL_HEIGHTS = { vol: 32, arc: 30, scene: 38 };
const VIRTUAL_OVERSCAN_PX = 500;

// 皮肤：auto 完全跟随酒馆主题，其余是自带配色（只覆盖 --sf-* 变量），custom 用用户自己写的 CSS
const THEMES = [
    { id: 'auto', name: '跟随酒馆' },
    { id: 'ink', name: '墨夜' },
    { id: 'paper', name: '素笺' },
    { id: 'celadon', name: '青瓷' },
    { id: 'sakura', name: '夜樱' },
    { id: 'custom', name: '自定义 CSS' },
];

// ── 小工具 ──────────────────────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtChars(n) {
    const v = Number(n) || 0;
    if (v >= 10000) return `${(v / 10000).toFixed(1)} 万字`;
    return `${v} 字`;
}

function toast(kind, msg) {
    if (typeof toastr === 'undefined') return;
    const fn = toastr[kind] || toastr.info;
    fn.call(toastr, msg, BRAND);
}

/** ST 的聊天文件名时间戳格式：2026-11-28@23h15m11s773ms */
function humanizedDateTime(ts = Date.now()) {
    const d = new Date(ts);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}@${p(d.getHours())}h${p(d.getMinutes())}m${p(d.getSeconds())}s${p(d.getMilliseconds(), 3)}ms`;
}

function makeCorpusId(name) {
    const base = String(name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    return base || `sf-${Date.now().toString(36)}`;
}

function uuidv4() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

// ── 书库列表 ────────────────────────────────────────────────────────────────

/** 自己库里的 + LoreCodex 里能借来看的，一起列出来。 */
async function refreshCorpora() {
    state.corpora = await store.listCorpora();
    let foreignList = [];
    try {
        foreignList = await foreign.listCorpora();
    } catch (err) {
        console.warn('[ActLink] 读取 LoreCodex 书库失败', err);
    }
    // 已经复制进自己库的，就不再列成「只读」——那本现在是我的书了，能删能改
    const ownIds = new Set(state.corpora.map((c) => c.id));
    state.foreignCorpora = foreignList.filter((c) => !ownIds.has(c.id));

    const known = new Set([
        ...state.corpora.map((c) => c.id),
        ...state.foreignCorpora.map((c) => foreignKey(c.id)),
    ]);
    if (state.corpusId && !known.has(state.corpusId)) state.corpusId = '';
    if (!state.corpusId) {
        // 优先选自己的书；一本都没有时退而显示能借看的，总比空着强
        state.corpusId = state.corpora[0]?.id || (state.foreignCorpora[0] ? foreignKey(state.foreignCorpora[0].id) : '');
    }
    renderCorpusSelect();
    await loadCurrentPack();
    refreshBindings();
}

async function loadCurrentPack() {
    if (!state.corpusId) state.pack = null;
    else if (isForeignId(state.corpusId)) state.pack = await foreign.getCorpusMeta(rawId(state.corpusId));
    else state.pack = await store.getCorpusMeta(state.corpusId);
    if (state.pack) state.pack._isForeign = isForeignId(state.corpusId);
    state.sceneIndex = -1;
    state.exportables = null;
    // 分卷可能是上一本书留下来的，读进来先清掉对不上的，否则侧栏会算成「0 幕」
    normalizeScope();
    renderPanelMeta();
}

const textsLoadInflight = new WeakMap();
/** 按需加载书库正文（textsData）：首屏与千幕浏览不读正文，点开阅读或导出时再加载并缓存。 */
async function ensurePackTexts(pack) {
    if (!pack || pack._textsLoaded !== false) return pack;
    if (textsLoadInflight.has(pack)) return textsLoadInflight.get(pack);
    const p = (async () => {
        const texts = pack._isForeign
            ? await foreign.getCorpusTexts(pack.id)
            : await store.getCorpusTexts(pack.id);
        pack.textsData = texts || {};
        pack._textsLoaded = true;
        if (allScenesCache.pack === pack) allScenesCache.pack = null;
        if (scopedCache.pack === pack) scopedCache.pack = null;
        if (state.pack === pack) state.exportables = null;
        return pack;
    })().finally(() => {
        textsLoadInflight.delete(pack);
    });
    textsLoadInflight.set(pack, p);
    return p;
}

/** 换书：下拉框、书库列表都走这里，保证两边状态一致。 */
async function selectBook(id) {
    if (id === state.corpusId) return;
    state.corpusId = id;
    state.sceneQuery = '';
    state.foldOpen = false;
    // 换书了，「只看这一章」的章名在新书里多半不存在，留着只会显示空列表
    state.chapterOnly = '';
    persistSettings();
    renderCorpusSelect();
    resetSelection();
    await loadCurrentPack();
    await refreshBindings();
    renderManager();
}

function currentCorpusMeta() {
    if (isForeignId(state.corpusId)) return state.foreignCorpora.find((c) => c.id === rawId(state.corpusId)) || null;
    return state.corpora.find((c) => c.id === state.corpusId) || null;
}

/** 书库下拉的选项：自己的在前，只读的归到一个 optgroup 里。 */
function bookOptionsHtml() {
    const opt = (c, id, tag) => {
        const scenes = c.indexData?.stats?.scenes ?? 0;
        return `<option value="${esc(id)}"${id === state.corpusId ? ' selected' : ''}>${esc(c.config?.name || c.id)}（${scenes} 幕）${tag}</option>`;
    };
    let html = state.corpora.map((c) => opt(c, c.id, '')).join('');
    if (state.foreignCorpora.length) {
        html += `<optgroup label="来自 LoreCodex（只读）">${state.foreignCorpora.map((c) => opt(c, foreignKey(c.id), ' · 只读')).join('')}</optgroup>`;
    }
    return html;
}

function renderCorpusSelect() {
    const empty = !state.corpora.length && !state.foreignCorpora.length;
    const $sel = $('#sf_corpus');
    if ($sel.length) {
        $sel.html(empty ? '<option value="">（暂无书库，请先导入）</option>' : bookOptionsHtml());
    }
    renderBookSelect();
}

/** 管理面板顶部的书库下拉（手机上用它换书，比横着滑省事）。 */
function renderBookSelect() {
    const $sel = $('#sf_book_select');
    if (!$sel.length) return;
    const empty = !state.corpora.length && !state.foreignCorpora.length;
    $sel.html(empty ? '<option value="">（暂无书库，先导入一本）</option>' : bookOptionsHtml());
}

/**
 * 结构预检 + 幕列表都挺贵（要把整本书的正文过一遍），而它们只跟「哪本书 + 哪个分卷 +
 * 哪个章节范围」有关。章节范围那个输入框每敲一个数字、点一下分卷，都会重画整个详情区，
 * 不缓存的话就是一遍遍地重新扫全书。按 pack 对象身份缓存，换书自然失效。
 */
let reportCache = { pack: null, report: null };
function structureReport(pack) {
    if (reportCache.pack === pack && reportCache.report) return reportCache.report;
    const report = importer.inspectCorpusStructure(pack, { fast: true });
    reportCache = { pack, report };
    return report;
}

let allScenesCache = { pack: null, list: null };
/** 整书无正文拍平列表缓存：各处复用，避免反复扫全书。 */
function allScenesOf(pack) {
    if (!pack) return [];
    if (allScenesCache.pack === pack && allScenesCache.list) return allScenesCache.list;
    const list = flattenScenes(pack, '', { withText: false });
    allScenesCache = { pack, list };
    return list;
}

let scopedCache = { pack: null, scope: '', from: '', to: '', chapter: '', list: null };
/** 按 1-based 幕序号范围过滤 */
function filterBySceneRange(list, from, to) {
    const f = Number(from) || 0;
    const t = Number(to) || 0;
    if (!f && !t) return list;
    const start = f > 0 ? f - 1 : 0;
    const end = t > 0 ? t : list.length;
    return list.slice(start, end);
}

/**
 * 当前分卷 + 幕范围内的幕。
 * **不拼正文** —— 正文由 sceneTextOf 按需拼（右栏预览、真正写盘的那几幕）。
 * 同一组参数只拍一次。
 */
function scopedScenes(pack, scope, from, to, chapter = '') {
    const c = scopedCache;
    if (c.pack === pack && c.scope === scope && c.from === from && c.to === to && c.chapter === chapter && c.list) return c.list;
    const base = (!scope && !from && !to)
        ? allScenesOf(pack)
        : filterBySceneRange(flattenScenes(pack, scope, { withText: false }), from, to);
    const list = chapter ? base.filter((s) => String(s.arcTitle || '') === chapter) : base;
    scopedCache = { pack, scope, from, to, chapter, list };
    return list;
}

function renderPanelMeta() {
    const $meta = $('#sf_meta');
    const $btn = $('#sf_export');
    if (!state.pack) {
        $meta.text(state.corpusId ? '书库读取失败，试试刷新' : '未选择书库');
        $btn.prop('disabled', true).text('导出到聊天记录');
        return;
    }
    // 只要数字，别拼正文
    const all = exportableList(state.pack);
    const totalScenes = structureReport(state.pack).sceneCount;
    // 导出设置现在只有一套：分卷 + 章节范围都在导出确认页里改
    const picked = scopedScenes(state.pack, state.scope, state.exportFrom, state.exportTo, '')
        .filter((s) => s.hasText);
    const chars = picked.reduce((n, s) => n + (Number(s.chars) || 0), 0);
    const start = picked.length ? indexOfScene(all, picked[0]) : -1;
    const tail = picked.length && start >= 0
        ? `第 ${start + 1}–${start + picked.length} 幕`
        : (picked.length ? `${picked.length} 幕` : '没有可导出的幕');
    const ro = isForeignId(state.corpusId) ? '只读 · ' : '';
    const volText = state.scope ? ` · 卷「${state.scope}」` : '';
    $meta.text(`${ro}共 ${totalScenes} 幕${volText} · 导出 ${picked.length} 幕（${tail}）· ${fmtChars(chars)}`);
    // 范围是空的时候也别把按钮禁掉：改范围的地方就在按钮点开的确认页里，禁了就进不去了
    $btn.prop('disabled', false).text('导出到聊天记录');
}

// ── 侧边栏面板 ──────────────────────────────────────────────────────────────

function injectDrawer() {
    if ($('#sf_drawer_root').length) return;
    const html = `
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <span class="sf-brand-wrap">
                <b class="sf-brand">${BRAND}</b>
                <span class="sf-brand-sub">${BRAND_SUB}</span>
                <span class="sf-brand-ver">v${VERSION}</span>
            </span>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-up"></div>
        </div>
        <div id="sf_drawer_root" class="inline-drawer-content sf-drawer" style="display:none">
            <div class="sf-row">
                <select id="sf_corpus" class="text_pole" title="选择书库"></select>
            </div>
            <div id="sf_meta" class="sf-meta">加载中…</div>
            <div class="sf-bindcard">
                <div class="sf-bind-head">
                    <span class="sf-bind-title">聊天记录</span>
                    <span id="sf_bind_name" class="sf-bind-name">未绑定</span>
                </div>
                <div id="sf_bind_cmp" class="sf-bind-cmp"></div>
                <div class="sf-bind-acts">
                    <button type="button" id="sf_bind_do" class="menu_button sf-btn-sm">绑定当前聊天</button>
                    <button type="button" id="sf_unbind" class="menu_button sf-btn-sm sf-hidden">解绑</button>
                </div>
            </div>
            <button type="button" id="sf_open_manager" class="menu_button sf-btn">打开书库管理面板</button>
            <button type="button" id="sf_export" class="menu_button sf-btn sf-btn-primary">导出到聊天记录</button>
            <div class="sf-card">
                <div class="sf-card-head">执行</div>
                <label class="sf-swrow" title="数据库召回还在跑的时候就让 LoreCodex 开始检索，两段重叠。两家各写各的提示词槽位，不碰同一个消息数组，谁先算完都不影响。">
                    <span class="sf-swlabel">数据库 ∥ LoreCodex 并发</span>
                    <input type="checkbox" id="sf_par" class="sf-switch" />
                </label>
                <div id="sf_par_stat" class="sf-swhint"></div>
                <div id="sf_par_sub" class="sf-subgroup">
                    <label id="sf_auto_retry_row" class="sf-swrow" title="两个插件都跑完、且有失败时，倒计时到点自动重试失败的那一项（成功的结果保持不动）。重试会再花一次 API 费用，默认关。">
                        <span class="sf-swlabel">失败后自动重试</span>
                        <input type="checkbox" id="sf_auto_retry" class="sf-switch" />
                    </label>
                    <div id="sf_delay_row" class="sf-swrow sf-swrow-sub">
                        <span class="sf-swlabel">倒计时</span>
                        <input id="sf_auto_delay" class="text_pole sf-swdelay" type="number" min="1" max="30" step="1" />
                        <span class="sf-swunit">秒</span>
                    </div>
                    <div id="sf_retrymax_row" class="sf-swrow sf-swrow-sub" title="倒计时自动重试最多跑几次，跑完就不再自动重试（改成等 30 秒自动跳过）。手动点浮板上的「重试」不受这个数限制，想点几次点几次。">
                        <span class="sf-swlabel">自动重试次数</span>
                        <input id="sf_retry_max" class="text_pole sf-swdelay" type="number" min="1" max="10" step="1" />
                        <span class="sf-swunit">次</span>
                    </div>
                </div>
            </div>
            <div class="sf-themerow">
                <span class="sf-themelabel">皮肤</span>
                <div class="sf-themes">
                    ${THEMES.map((t) => `<button type="button" class="sf-theme-dot" data-theme="${esc(t.id)}" title="${esc(t.name)}" aria-label="${esc(t.name)}"></button>`).join('')}
                </div>
            </div>
            <div id="sf_status" class="sf-status"></div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    applyTheme(state.theme);
    $('.sf-theme-dot').on('click', function () {
        const id = String($(this).data('theme') || 'auto');
        if (id === 'custom') openCustomThemeDialog();
        else applyTheme(id);
        persistSettings();
    });
    $('#sf_corpus').on('change', async function () {
        await selectBook(String($(this).val() || ''));
    });
    // 弹窗挂在 body 上（在 .openDrawer 外面）：酒馆 $('html') 的全局 touchstart/mousedown
    // 监听会认为「点在了抽屉外面」而把插件侧栏收起，在弹窗层拦住冒泡即可。
    $(document.body).off('touchstart.sfModal mousedown.sfModal').on('touchstart.sfModal mousedown.sfModal', '.sf-modal', (e) => {
        e.stopPropagation();
    });
    $('#sf_open_manager').on('click', () => openManager());
    // 导出设置（分卷 / 章节范围 / 楼层标题）全在确认页里，这里只有一颗按钮
    $('#sf_export').on('click', () => runExport());
    $('#sf_bind_do').on('click', bindCurrentChat);
    $('#sf_unbind').on('click', unbindCurrentChat);
    $('#sf_par').prop('checked', state.parallelLore).on('change', async function () {
        state.parallelLore = $(this).prop('checked');
        syncDelayRow();
        persistSettings();
        applyParallel();
        applyDockAuto();
    });
    applyParallel();
    $('#sf_auto_retry').prop('checked', state.autoRetry).on('change', function () {
        state.autoRetry = $(this).prop('checked');
        syncDelayRow();
        persistSettings();
        applyDockAuto();
    });
    $('#sf_auto_delay').val(state.autoRetryDelay).on('change input', function () {
        const n = Number($(this).val());
        state.autoRetryDelay = Number.isFinite(n) ? Math.min(30, Math.max(1, Math.round(n))) : 3;
        persistSettings();
        applyDockAuto();
    });
    // 自动重试次数：只约束倒计时那条路，手动点「重试」不受限制
    $('#sf_retry_max').val(state.retryMax).on('change input', function () {
        const n = Number($(this).val());
        state.retryMax = Number.isFinite(n) ? Math.min(10, Math.max(1, Math.round(n))) : 2;
        $(this).val(state.retryMax);
        persistSettings();
        applyRetryMax();
    });
    syncDelayRow();
    applyDockAuto();
    applyRetryMax();
    // 跑完一轮把「提前了多少」写出来，否则用户看不出这个开关到底有没有生效
    ctxOf().eventSource?.on('generation_ended', () => {
        const last = parallel.state.last;
        if (!state.parallelLore || !last) return;
        if (last.skipped === 'loresense') {
            $('#sf_par_stat').text('本轮等消息进 chat 才起跑：LoreSense 开着，提前会拿上一句检索。');
            return;
        }
        const how = last.via === 'early' ? '消息入 chat 前' : '消息入 chat 后';
        $('#sf_par_stat').text(`上一轮在${how}提前 ${(last.headMs / 1000).toFixed(2)}s 开跑。`);
    });
}

/** 子菜单联动：并发关着时整个子菜单置灰禁用；并发开着但自动重试关着时，仅置灰禁用倒计时与次数 */
function syncDelayRow() {
    const parOff = !state.parallelLore;
    const subOff = parOff || !state.autoRetry;
    $('#sf_par_sub').toggleClass('is-off', parOff);
    $('#sf_auto_retry_row').toggleClass('is-off', parOff);
    $('#sf_auto_retry').prop('disabled', parOff);
    $('#sf_delay_row').toggleClass('is-off', subOff);
    $('#sf_retrymax_row').toggleClass('is-off', subOff);
    $('#sf_auto_delay').prop('disabled', subOff);
    $('#sf_retry_max').prop('disabled', subOff);
}

let parallelProbeTimer = 0;

/** 并发开关：开启时启用抢跑与浮板接管；关闭时彻底退回原生提示与串行执行 */
function applyParallel() {
    if (parallelProbeTimer) {
        clearInterval(parallelProbeTimer);
        parallelProbeTimer = 0;
    }
    if (!state.parallelLore) {
        try { parallel.setObserve(false); } catch (_) { /* 忽略 */ }
        try { parallel.setEnabled(false); } catch (_) { /* 没装成功过，无所谓 */ }
        dockSources?.stop();
        dock.stop();
        $('#sf_par_stat').text('');
        return;
    }
    setupDock();
    try { parallel.setObserve(true); } catch (err) { console.warn('[ActLink] 浮板没接上 LoreCodex', err); }
    try {
        // 不在这里拦「找不到拦截器」：LoreCodex 可能比我们加载得晚，
        // 模块会在每次 generation_started 重新套壳，等它出现就自动接上
        parallel.setEnabled(true);
    } catch (err) {
        $('#sf_par_stat').text(`开启失败：${err?.message || err}`);
        console.warn('[ActLink] 并发开关没开成', err);
        return;
    }
    renderParStat();
    // 面板刚打开时 LoreCodex 可能还没定义，盯一小会儿把状态行补对
    let n = 0;
    parallelProbeTimer = setInterval(() => {
        n += 1;
        renderParStat();
        if (parallel.available() || n > 20) {
            clearInterval(parallelProbeTimer);
            parallelProbeTimer = 0;
        }
    }, 500);
}

function renderParStat() {
    if (!state.parallelLore) return;
    $('#sf_par_stat').text(parallel.available()
        ? '从「生成开始」就起跑，不等数据库召回。'
        : '还没找到 LoreCodex 的拦截器（可能还在加载，或被停用了）。');
}

// ── 浮板：并发执行状态条 ────────────────────────────────────────────────────
//
// 位置：吸在顶栏下面（lib/dock.js 每次显示时现量高度）。
// 状态来源：
//   数据库   —— 看它自己的通知气泡（lib/dock-sources.js），结束信号用酒馆事件
//   LoreCodex —— 我们自己的拦截器壳报上来（lib/parallel.js 的 onEvent）
// 动作：重试 / 跳过 只在有失败时可点；停止任何时候都能点。
//
// 一条重要约束（决定了整个时序）：重试只有在「本轮提示词还没被读走」时才有用。
// 提示词在 script.js:5184 的 getCombinedPrompt 里被读走，而拦截器链是 4505 的
// await —— 所以壳**不返回**，5184 就还没开始。浮板的重试就停在这个缝里做。
//
// 数据库那一项的重试走的是另一条路（lib/db-retry.js）：它没有可调用的入口，
// 只能把它监听的两个事件重新派发一次。两条重试都必须在这个缝里完成 ——
// 数据库重跑会改写「最后一楼」的用户消息，放行早了正文就按旧文本生成了，
// 所以 dock-state 在重跑期间把壳挡住（retryInFlight）。

let dockSources = null;
let dockRetry = null;
let dockReady = false;
/** 正在进行中的 quiet 生成（别的插件做摘要）。它结束时的 generation_ended 不是主线这一轮 */
let quietDepth = 0;

function joinNote(a, b) {
    return [a, b].filter(Boolean).join(' · ');
}

function applyDockAuto() {
    if (!dockReady) return;
    dock.setAuto(state.parallelLore && state.autoRetry, state.autoRetryDelay);
}

/** 把「自动重试次数」推给浮板。手动重试不受它限制，所以壳那边不需要知道这个数 */
function applyRetryMax() {
    if (!dockReady) return;
    try { dock.setRetryMax(state.retryMax); } catch (_) { /* 忽略 */ }
}

/** LoreCodex 的生命周期（壳里报的，只有它知道成没成） */
function onLoreLifecycle(ev) {
    if (!ev || !dock.isOpen()) return;
    switch (ev.kind) {
        case 'lore-early':
        case 'lore-enter':
            dock.run('lore', ev.via === 'early' ? '提前起跑' : '翻书中');
            break;
        case 'lore-failed':
            // LoreCodex 自己弹了「检索失败」。它的拦截器是 allSettled，另一趟要是
            // 还挂着就永远不返回，所以不能等它 —— 当场把这一行标成失败。
            dock.done('lore', { ok: false, err: ev.err, force: true });
            break;
        case 'lore-settled':
            // 提前那一发自己结束了 —— 这时候酒馆可能还在等数据库，压根没来调拦截器。
            // 先把 lore 按真实耗时标成完成，别让浮板的秒表跟着数据库一起跑。
            dock.done('lore', { ok: ev.ok, err: ev.err, ms: ev.ms });
            break;
        case 'lore-first':
            // 壳里的第一趟出结果了 —— 这时浮板才知道要不要停下来问用户。
            // force：提前那发自己结束时看不出静默超时（它不抛错、不 toastr），
            // 只有这里能把它从「完成」改判成「失败」。
            // ms：用壳量到的真实耗时收尾，别让浮板的秒表接着数下去。
            dock.done('lore', { ok: ev.ok, err: ev.err, force: true, ms: ev.ms });
            break;
        case 'lore-retry':
            dock.run('lore', `第 ${ev.attempt + 1} 次尝试`);
            break;
        case 'lore-retry-ok':
        case 'lore-retry-fail':
            // 重跑这一趟的结论。**必须报**：浮板在「用户点了重试」之后一直把这一行
            // 当成执行中（retryInFlight），只有 done 才会放开那道闸门。以前这两个
            // 事件没人接，于是重试又失败时浮板那一行永远在计时、壳永远卡在
            // 「等重跑结束」上，酒馆也跟着转在那里。
            dock.done('lore', { ok: ev.kind === 'lore-retry-ok', err: ev.err, force: true, ms: ev.ms });
            break;
        case 'lore-exit':
            if (ev.stopped) dock.skipItem('lore');
            else dock.done('lore', { ok: ev.ok });
            // 壳已经退出来了，这时候再没有人在等「用户决定」：
            // 万一还有别的失败项把浮板推进了 deciding，直接放行收起，
            // 否则它会在那儿空转 30 秒等一个永远不会来的点击。
            dock.abandon();
            break;
        default:
            break;
    }
}

/**
 * 壳在拦截器里问「要不要停」。返回 'retry' / 'wait' / 'stop' / 'continue'。
 * 没有需要决定的事会立刻拿到 'continue'，不会拖慢任何一轮。
 *
 * 'retry' 只代表「lore 要再跑一遍」。用户点的是数据库那一行的时候，lore 被标成
 * 「已跳过」，这时回 'wait' —— 壳什么都不做，但也不许走（数据库还在重跑）。
 */
async function decideForDock() {
    const verdict = await dock.decide();
    if (verdict === 'stop') return 'stop';
    if (verdict !== 'retry') return 'continue';
    const lore = dock.snapshot()?.items?.lore;
    // retry() 会把要重跑的项置成 running；lore 是 ok / skipped 就说明这轮没它的份
    return lore && lore.status === 'running' ? 'retry' : 'wait';
}

function isShujukuHybridAlgo() {
    try {
        const ctx = ctxOf();
        const scoped = ctx?.chatMetadata?.TavernDB_ACU_ScopedConfig
            || ctx?.chat?.[0]?.TavernDB_ACU_ScopedConfig;
        if (!scoped || typeof scoped !== 'object') return false;
        const hm = scoped.hybridAlgoModeByIsolationKey;
        if (hm && typeof hm === 'object' && Object.values(hm).some((v) => v && v.enabled === true)) {
            return true;
        }
        const fm = scoped.fillModeByIsolationKey;
        if (fm && typeof fm === 'object' && Object.values(fm).some((v) => v && v.mode === 'hybrid_algo')) {
            return true;
        }
    } catch (_) { /* 忽略 */ }
    return false;
}

function onDockStarted(type, _params, dryRun) {
    if (!state.parallelLore) return;
    // quiet 生成（别的插件做摘要）不是主线这一轮：记一笔就走，等它自己的
    // generation_ended 到来时别去把主线浮板关掉
    if (type === 'quiet') { quietDepth += 1; return; }
    if (dryRun || (type && type !== 'normal')) return;
    quietDepth = 0;
    dockSources?.reset();
    const loreOk = parallel.available();
    const items = loreOk ? {} : { lore: 'hidden' };
    const opened = dock.begin('normal', {
        retryable: { db: !!dockRetry, lore: loreOk },
        items,
    });
    if (opened) {
        dockSources?.start();
        // 混合算法召回为本地 <5ms 算法且不弹 .acu-notice-bubble，提前标为执行中以免一直显示「等待中」
        if (isShujukuHybridAlgo()) dock.run('db', '混合算法召回');
    }
}

/**
 * 数据库这一摊干完了。三个事件各管一种路径：
 *   GENERATION_AFTER_COMMANDS → 剧情推进（llm / 交火）
 *   USER_MESSAGE_RENDERED     → 向量召回 / 混合算法召回（普通发送）
 *   WORLDINFO_ENTRIES_LOADED  → 向量召回 / 混合算法召回（重生成 / 滑动 / 继续）
 * 监听器排最后 = 跑在它之后（酒馆是逐个 await 监听器的）。
 *
 * 我们自己重试时派发的同名事件要放过：那时候的结论由 db-retry 自己读气泡，
 * 这里再收一次会把「重试中」提前盖成「失败」。
 */
function onDbGate(kind, type, dryRun) {
    if (!state.parallelLore || isSynthetic()) return;
    if (!dockSources || !dock.isOpen() || dryRun || type === 'quiet') return;
    const st = dock.snapshot()?.items?.db?.status;
    // 已经有结论就不再动（两个事件会先后到）
    if (st && st !== 'idle' && st !== 'running') return;
    if (!dockSources.dbSeen) {
        // 剧情推进这一趟没见到气泡：可能是向量模式或混合算法模式，等后续事件再说
        if (kind === 'plot') return;
        // 混合算法召回不弹气泡，在 USER_MESSAGE_RENDERED / WORLDINFO_ENTRIES_LOADED 门内已完成，直接记为完成而非隐藏
        if (isShujukuHybridAlgo()) {
            dock.done('db', { ok: true, note: '混合算法召回' });
            return;
        }
        if (kind === 'vector') dock.hide('db');
        return;
    }
    const r = dockSources.finishDb();
    dock.done('db', { ok: r.ok, err: r.err });
}

function onDockEnded() {
    if (!state.parallelLore) return;
    // 别的插件的 quiet 生成结束了，主线这一轮还没完
    if (quietDepth > 0) { quietDepth -= 1; return; }
    if (!dock.isOpen()) {
        dockSources?.stop();
        // 浮板早就收起来了 = 这一轮彻底结束。这时候 LoreCodex 那趟要是还在跑，
        // 它就是个没人要的孤儿（兜底放行 / 被跳过留下的），会一直占着主线程，
        // 用户看到的就是「并发跑完，页面卡一阵才缓过来」。掐掉它。
        if (parallel.cancelOrphan()) console.debug('[ActLink] 这一轮结束后仍有一趟 LoreCodex 在跑，已掐掉');
        return;
    }
    const snap = dock.snapshot();
    // 还没结论的项：这一轮根本没走到它（没发消息 / 被打断），别让它挂着转圈
    if (snap.items.db.status === 'idle' || snap.items.db.status === 'running') {
        const r = dockSources?.finishDb();
        if (r?.seen) dock.done('db', { ok: r.ok, err: r.err });
        else if (isShujukuHybridAlgo()) dock.done('db', { ok: true, note: '混合算法召回' });
        else dock.hide('db');
    }
    if (snap.items.lore.status === 'idle' || snap.items.lore.status === 'running') dock.hide('lore');
    dock.abandon();
    dockSources?.stop();
    // 主线都结束了，还挂着的 quiet 计数一定是漏记的，别留到下一轮
    quietDepth = 0;
}

function runDockRetry(id) {
    const ids = dock.retry(id);
    if (!ids.length) return;
    // 数据库那一项：重新派发它自己监听的两个事件，让它把这一轮再跑一遍。
    // 详见 lib/db-retry.js —— 不碰 LoreCodex，也不重新发消息。
    if (ids.includes('db') && dockRetry) {
        void retryDb();
    }
    // LoreCodex 的重试由壳自己在拦截器里做（decideForDock 拿到 'retry'），这里不用管
}

async function retryDb() {
    try {
        const r = await dockRetry.run();
        dock.done('db', { ok: r.ok, err: r.err, note: r.ok ? '重试成功' : '' });
        if (!r.ok) toast('error', `数据库重试没成功：${r.err}`);
    } catch (err) {
        console.warn('[ActLink] 数据库重试抛错', err);
        dock.done('db', { ok: false, err: String(err?.message || err) });
    }
}

function runDockSkip() {
    // 跳过 = 这一轮不要结果。壳要是还卡在 await lore 上（lore 还在跑），光收浮板没用，
    // 得把闸门放下让它立刻放行。
    parallel.skipNow();
    dock.skip();
}

function runDockStop() {
    // 先看一眼停之前谁还在跑 —— 停完就查不到了（浮板已经收了）
    const snap = dock.snapshot();
    const dbStillBusy = !!snap?.open
        && (snap.items.db.status === 'running' || snap.items.db.status === 'idle');
    dock.stop();
    // 浮板一收就把它藏起来的那张数据库任务气泡还回去。以前这一步要等
    // generation_ended 才做，于是「浮板没了 → 过一会儿气泡才冒出来」，
    // 看起来像是停止把气泡弄出来的，其实是它一直在跑、只是刚被放出来。
    dockSources?.stop();
    try {
        // 酒馆的停止：abort 掉它自己的请求 + 发 generation_stopped
        // → 数据库收到就去取消向量等待门，我们这边收到就把拦截器壳放行
        ctxOf().stopGeneration?.();
    } catch (err) {
        console.warn('[ActLink] 停止生成失败', err);
    }
    // 说清楚一句：正文一定不会发，但数据库那一趟我们停不掉（它没有取消入口，
    // 跑在自己的闭包里，用的也是自己的请求控制器）。不说的话，用户看到气泡还在转
    // 会以为停止没生效。
    if (dbStillBusy) toast('info', '已停止，正文不会发给 AI。数据库那一趟停不掉（它没有取消入口），还在收尾');
}

function setupDock() {
    if (dockReady) return;
    dockReady = true;

    dockSources = createSources({
        onDbRun: (feature, text) => dock.run('db', joinNote(feature, text)),
        onDbTick: (feature, text) => dock.run('db', joinNote(feature, text)),
        onLoreRun: (text) => dock.run('lore', text),
        onLoreTick: (text) => dock.run('lore', text),
    });

    dockRetry = createDbRetry({ sources: dockSources });

    dock.init({
        auto: { on: state.autoRetry, delay: state.autoRetryDelay },
        onRetry: (id) => runDockRetry(id),
        onSkip: () => runDockSkip(),
        onStop: () => runDockStop(),
        onAutoRetry: () => runDockRetry(''),
        onAutoSkip: () => runDockSkip(),
    });

    parallel.onEvent(onLoreLifecycle);
    parallel.setDecider(decideForDock);
    // 面板是先注入、浮板后建的，所以这里再推一次「重试次数」
    applyRetryMax();
    try {
        // 只观察模式：并发开关关着也把壳套上，浮板才有 LoreCodex 那一行
        parallel.setObserve(true);
    } catch (err) {
        console.warn('[ActLink] 浮板没接上 LoreCodex', err);
    }

    const ctx = ctxOf();
    const es = ctx.eventSource;
    const evTypes = ctx.eventTypes || {};
    const first = (ev, fn) => (typeof es.makeFirst === 'function' ? es.makeFirst(ev, fn) : es.on(ev, fn));
    const last = (ev, fn) => (typeof es.makeLast === 'function' ? es.makeLast(ev, fn) : es.on(ev, fn));
    first(evTypes.GENERATION_STARTED || 'generation_started', onDockStarted);
    last(evTypes.GENERATION_AFTER_COMMANDS || 'GENERATION_AFTER_COMMANDS', (type, _p, dryRun) => onDbGate('plot', type, dryRun));
    last(evTypes.USER_MESSAGE_RENDERED || 'user_message_rendered', () => onDbGate('vector'));
    last(evTypes.WORLDINFO_ENTRIES_LOADED || 'worldinfo_entries_loaded', () => onDbGate('worldinfo'));
    es.on(evTypes.GENERATION_ENDED || 'generation_ended', onDockEnded);
    es.on(evTypes.GENERATION_STOPPED || 'generation_stopped', () => {
        quietDepth = 0;
        // 酒馆的停止键（不是浮板那个）也要把它藏起来的气泡还回去
        dockSources?.stop();
        dock.stop();
    });
    es.on(evTypes.CHAT_CHANGED || 'chat_id_changed', () => {
        quietDepth = 0;
        dockSources?.stop();
        dock.stop();
    });
}

/**
 * 改名前叫 scene_forge。老用户的皮肤、自定义 CSS、选中的书库都挂在这个 key 下面，
 * 直接换 key 等于把设置清零，所以第一次进来先搬一次家。
 */
function migrateLegacySettings(settings) {
    if (settings[MODULE_KEY]) return;
    const old = settings[LEGACY_MODULE_KEY];
    if (!old || typeof old !== 'object') return;
    settings[MODULE_KEY] = JSON.parse(JSON.stringify(old));
    console.info('[ActLink] 已把旧设置（scene_forge）迁到 actlink');
}

function loadSettings() {
    const settings = ctxOf().extensionSettings;
    migrateLegacySettings(settings);
    if (!settings[MODULE_KEY]) settings[MODULE_KEY] = {};
    const s = settings[MODULE_KEY];
    state.corpusId = String(s.corpusId || '');
    state.theme = THEMES.some((t) => t.id === s.theme) ? s.theme : 'auto';
    state.customCss = String(s.customCss || '');
    // v2.2 之前首页和管理面板各存一套（exportFrom/To、mgrFrom/To）：现在合并成一套，
    // 管理面板那套是真正在用的，优先拿它；老用户升级上来不会看到「范围空了」。
    const pickStr = (...vals) => {
        for (const v of vals) if (v !== undefined && v !== null && String(v) !== '') return String(v);
        return '';
    };
    state.exportFrom = pickStr(s.mgrFrom, s.exportFrom);
    state.exportTo = pickStr(s.mgrTo, s.exportTo);
    // 分卷也是导出设置的一部分，跟着一起记；换书时 normalizeScope 会清掉对不上的
    state.scope = String(s.scope || '');
    state.titleMode = TITLE_MODES.some((m) => m.id === s.mgrTitleMode)
        ? s.mgrTitleMode
        : (TITLE_MODES.some((m) => m.id === s.titleMode) ? s.titleMode : 'none');
    state.readerHeight = Number(s.readerHeight) || 0;
    // 绑定关系：先读新的，再把老的 exportChat 搬进来（只搬一次）
    const migrated = bindingsLib.migrateLegacy(s.bindings, s.exportChat);
    state.bindings = migrated.all;
    state.parallelLore = !!s.parallelLore;
    state.autoRetry = !!s.autoRetry;
    state.autoRetryDelay = Number.isFinite(Number(s.autoRetryDelay)) && Number(s.autoRetryDelay) >= 1
        ? Math.min(30, Math.round(Number(s.autoRetryDelay)))
        : 3;
    state.retryMax = Number.isFinite(Number(s.retryMax)) && Number(s.retryMax) >= 1
        ? Math.min(10, Math.round(Number(s.retryMax)))
        : 2;
    state.rules = rulesLib.mergeWithBuiltin(s.chapRules);
    applyCustomCss(state.customCss);
    applyTheme(state.theme);
    if (migrated.changed) persistSettings();
}

function persistSettings() {
    const ctx = ctxOf();
    if (!ctx.extensionSettings[MODULE_KEY]) ctx.extensionSettings[MODULE_KEY] = {};
    const s = ctx.extensionSettings[MODULE_KEY];
    s.corpusId = state.corpusId;
    s.titleMode = state.titleMode;
    s.theme = state.theme;
    s.customCss = state.customCss;
    s.exportFrom = state.exportFrom;
    s.exportTo = state.exportTo;
    s.scope = state.scope;
    s.readerHeight = state.readerHeight;
    s.bindings = state.bindings;
    s.parallelLore = !!state.parallelLore;
    s.autoRetry = !!state.autoRetry;
    s.autoRetryDelay = state.autoRetryDelay;
    s.retryMax = state.retryMax;
    s.chapRules = state.rules.map((r) => ({ id: r.id, name: r.name, rule: r.rule, enable: !!r.enable, source: r.source }));
    ctx.saveSettingsDebounced();
}

/** 用户自定义 CSS：整段塞进一个 <style>，切到 custom 皮肤时生效。 */
function applyCustomCss(css) {
    const text = String(css || '');
    let $el = $('#sf_custom_theme_css');
    if (!$el.length) {
        $el = $('<style id="sf_custom_theme_css"></style>').appendTo('head');
    }
    $el.text(text);
}

/** 切皮肤：只改 body 上的 data-sf-theme，CSS 变量跟着换。auto = 跟随酒馆。 */
function applyTheme(id) {
    const t = THEMES.some((x) => x.id === id) ? id : 'auto';
    state.theme = t;
    if (t === 'auto') delete document.body.dataset.sfTheme;
    else document.body.dataset.sfTheme = t;
    $('.sf-theme-dot').removeClass('active').filter(`[data-theme="${t}"]`).addClass('active');
}

/** 当前启用的规则组（交给 importer 取并集）。 */
function currentChapRules() {
    return rulesLib.activeRules(state.rules);
}

/**
 * 一幕的正文，**用到才拼**，拼完缓存在幕对象上。
 *
 * 以前 flattenScenes 一次把整本书的正文都拼出来（几十万到上百万字符），
 * 打开书库管理面板光这一步就要几百毫秒；而真正要正文的地方只有两个：
 * 右栏正文预览、写进聊天记录的那几幕。搜索、计数、列表全都只认 hasText。
 */
function sceneTextOf(scene) {
    if (!scene) return '';
    if (scene._text === undefined) scene._text = sceneText(state.pack, scene);
    return scene._text;
}

/** 按「楼层标题」设置拼一层楼的内容（mode 不传就用当前导出设置）。 */
function floorText(scene, mode = state.titleMode) {
    const body = sceneTextOf(scene);
    if (mode === 'full') return `${sceneLabel(scene, { full: true })}\n\n${body}`;
    if (mode === 'bare') return `${sceneLabel(scene)}\n\n${body}`;
    return body;
}

/**
 * 幕名：跟着「楼层标题」设置走 —— 去编号模式下就是「台球」而不是「第12章 台球」。
 * 没幕名的幕按章名走，一章多幕补序号，不再出现「正文」。
 */
function sceneDisplayName(scene, mode = state.titleMode) {
    if (!scene) return '';
    return sceneLabel(scene, { full: mode === 'full' });
}

// ── 书库管理面板 ────────────────────────────────────────────────────────────

/**
 * 弹窗右上角的关闭按钮：只画一个 ×。
 * 以前是颗写着「关闭 / 取消」的按钮，在导入弹窗里被撑成 76×38，比标题还抢眼。
 */
const X_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.3 4.3l7.4 7.4M11.7 4.3l-7.4 7.4"/></svg>';
const closeBtn = (id, label = '关闭') => `<button type="button" id="${id}" class="sf-x-btn" title="${label}" aria-label="${label}">${X_ICON}</button>`;

function closeManager() {
    if (virtualRaf) {
        cancelAnimationFrame(virtualRaf);
        virtualRaf = 0;
    }
    $(window).off('.sfvscroll');
    $('#sf_modal').remove();
    $('body').removeClass('sf-modal-open');
}

function openManager() {
    if ($('#sf_modal').length) return;
    const html = `
    <div id="sf_modal" class="sf-modal">
        <div class="sf-modal-box sf-mgr-box">
            <div class="sf-modal-head">
                <b>书库管理</b>
                <div class="sf-modal-actions">
                    <label class="menu_button sf-btn-sm" title="导入 .txt / .md / .epub 小说，离线切分成幕">
                        导入新书库
                        <input id="sf_file" type="file" accept=".txt,.md,.text,.epub" hidden />
                    </label>
                    <button type="button" id="sf_refresh" class="menu_button sf-btn-sm">刷新</button>
                    <button type="button" id="sf_delete" class="menu_button sf-btn-sm sf-btn-danger">删除当前书库</button>
                </div>
                ${closeBtn('sf_close')}
            </div>
            <div class="sf-book-bar">
                <select id="sf_book_select" class="text_pole" title="选择书库"></select>
            </div>
            <div class="sf-bind-bar">
                <span class="sf-bar-label">聊天记录</span>
                <select id="sf_bind_select" class="text_pole" title="这本书绑定的聊天记录；切换后按钮数量跟着楼层数变"></select>
                <span id="sf_bind_map" class="sf-bind-map" title="楼层 ↔ 幕的对应关系。要改就点「绑定当前」重新绑，弹窗里可以自定义范围。"></span>
                <div class="sf-bind-acts">
                    <button type="button" id="sf_bind_m" class="menu_button sf-btn-sm" title="把当前打开的聊天记录绑给这本书">绑定当前</button>
                    <button type="button" id="sf_unbind_m" class="menu_button sf-btn-sm" title="解绑当前选中的那份">解绑</button>
                </div>
            </div>
            <div class="sf-modal-body sf-mgr-body">
                <div class="sf-list-pane">
                    <div class="sf-pane-title">书库<span id="sf_list_count" class="sf-pane-count"></span></div>
                    <div id="sf_list" class="sf-list"></div>
                </div>
                <div id="sf_detail" class="sf-detail"></div>
                <aside id="sf_reader" class="sf-reader-pane">
                    <div class="sf-reader-grip" id="sf_reader_grip" title="拖动调整正文高度"><span></span></div>
                    <div class="sf-reader-head">
                        <button type="button" id="sf_reader_toggle" class="sf-reader-toggle" title="收起 / 展开正文" aria-expanded="false">
                            <i class="fa-solid fa-chevron-up"></i>
                        </button>
                        <div class="sf-reader-id">
                            <div class="sf-reader-no" id="sf_reader_no">正文预览</div>
                            <div class="sf-reader-name" id="sf_reader_name">点任意一幕看正文</div>
                        </div>
                        <div class="sf-reader-nav">
                            <button type="button" id="sf_reader_branch" class="menu_button sf-btn-sm sf-hidden" title="在导出的聊天里对应楼层新建分支">
                                <i class="fa-solid fa-code-branch"></i>
                            </button>
                            <button type="button" id="sf_reader_exp" class="menu_button sf-btn-sm sf-hidden" title="导出第 1 幕到这一幕">
                                <i class="fa-solid fa-file-export"></i>
                            </button>
                            <button type="button" id="sf_prev" class="menu_button sf-btn-sm" title="上一幕">‹</button>
                            <button type="button" id="sf_next" class="menu_button sf-btn-sm" title="下一幕">›</button>
                        </div>
                    </div>
                    <div class="sf-reader-meta" id="sf_reader_meta"></div>
                    <div class="sf-reader-tags sf-hidden" id="sf_reader_tags"></div>
                    <div class="sf-reader-body" id="sf_reader_body"></div>
                </aside>
            </div>
            <div class="sf-modal-foot">
                <button type="button" id="sf_modal_export" class="menu_button sf-btn-primary">导出到聊天记录</button>
            </div>
        </div>
    </div>`;
    $('body').append(html);
    $('body').addClass('sf-modal-open');

    $('#sf_close').on('click', closeManager);
    $('#sf_modal').on('click', (e) => { if (e.target.id === 'sf_modal') closeManager(); });
    $('#sf_book_select').on('change', async function () {
        await selectBook(String($(this).val() || ''));
    });
    $('#sf_refresh').on('click', async () => {
        await refreshCorpora();
        renderManager();
        // 顺带重核一遍绑定：聊天文件可能刚在酒馆里被删了，核不到就自动解绑
        await refreshBindings({ force: true });
    });
    $('#sf_delete').on('click', deleteCurrent);
    $('#sf_bind_select').on('change', function () {
        switchBinding(String($(this).val() || ''));
    });
    $('#sf_bind_m').on('click', bindCurrentChat);
    $('#sf_unbind_m').on('click', unbindCurrentChat);
    $('#sf_file').on('change', async function () {
        const file = this.files?.[0];
        this.value = '';
        if (file) await importFile(file);
    });
    $('#sf_modal_export').on('click', () => runExport());

    // 幕搜索 / 跳楼号（元素由 renderDetail 生成，绑定在那边）
    $('#sf_reader_toggle').on('click', function () {
        if (state.sceneIndex < 0) return;
        state.readerOpen = !state.readerOpen;
        if (!state.readerOpen) state.readerHeight = 0;
        renderReader();
    });
    $('#sf_prev').on('click', () => selectScene(state.sceneIndex - 1));
    $('#sf_next').on('click', () => selectScene(state.sceneIndex + 1));
    $('#sf_reader_exp').on('click', () => {
        const cur = state.exportSet[state.sceneIndex];
        if (cur) exportUpTo(cur);
    });
    $('#sf_reader_branch').on('click', () => {
        const cur = state.exportSet[state.sceneIndex];
        if (cur) createBranchAt(sceneIndexOf(cur, state.sceneIndex));
    });

    bindReaderResize();

    renderManager();
    // 每次打开都重新核一遍：那份聊天可能在别处被删了
    refreshBindings();
}

function resetSelection() {
    state.sceneIndex = -1;
    state.readerOpen = false;
}

function renderManager() {
    if (!$('#sf_modal').length) return;
    // 面板是 openManager 现搭的，开之前 renderBookSelect 还没地方写，必须在这里补一次
    renderBookSelect();
    renderBookList();
    normalizeScope();
    renderBindingSelect();
    renderDetail();
    // 只读的书不给删，删也删不到（那是 LoreCodex 的库）
    $('#sf_delete').prop('disabled', !state.corpusId || isForeignId(state.corpusId));
}

/** 管理器里那行「聊天记录」下拉：一本书可能绑了多份，切哪份就用哪份的楼层数 */
function renderBindingSelect() {
    const $sel = $('#sf_bind_select');
    if (!$sel.length) return;
    const files = state.corpusId ? bindingsLib.listOf(state.bindings, state.corpusId) : [];
    const b = state.binding;
    if (!files.length) {
        $sel.html('<option value="">未绑定</option>').prop('disabled', true);
    } else {
        $sel.prop('disabled', false).html(files.map((f) => {
            const floors = Number.isFinite(f.floors) ? `${f.floors} 层` : '层数未知';
            const label = f.label ? `${f.label} · ` : '';
            const from = bindingsLib.isCustomMap(f) ? '自定义映射 · ' : (f.offset ? `第 ${f.offset + 1} 幕起 · ` : '');
            const gone = f.gone ? '（文件不在了）' : '';
            return `<option value="${esc(f.fileName)}"${b && f.fileName === b.fileName ? ' selected' : ''}>${esc(`${label}${from}${f.fileName}（${floors}）${gone}`)}</option>`;
        }).join(''));
    }
    const canUnbind = !!b;
    $('#sf_unbind_m').prop('disabled', !canUnbind);
    $('#sf_bind_m').prop('disabled', !state.corpusId);
    // 映射关系只读展示；要改就点「绑定当前」在弹窗里自定义
    const $map = $('#sf_bind_map');
    if (!$map.length) return;
    if (!b) {
        $map.text('').removeClass('is-custom');
    } else {
        const cmp = bindingsLib.compareFloors(b, exportableScenes());
        $map.text(bindingsLib.isCustomMap(b) ? cmp.text : '').toggleClass('is-custom', bindingsLib.isCustomMap(b));
    }
}

/** 左侧书库列表（手机上横着排成一条，点一下换书）。 */
function renderBookList() {
    const $list = $('#sf_list');
    if (!$list.length) return;
    const total = state.corpora.length + state.foreignCorpora.length;
    $('#sf_list_count').text(total ? String(total) : '');
    if (!total) {
        $list.html('<div class="sf-empty">还没有书库。点上面「导入新书库」把小说切成幕。</div>');
        return;
    }
    const item = (c, id, isForeign) => {
        const st = c.indexData?.stats || {};
        const active = id === state.corpusId ? ' active' : '';
        const badge = isForeign ? '<span class="sf-badge">只读</span>' : '';
        return `<div class="sf-item${active}${isForeign ? ' is-foreign' : ''}" data-id="${esc(id)}">
            <div class="sf-item-name">${esc(c.config?.name || c.id)}</div>
            <div class="sf-item-sub">${badge}${st.scenes ?? 0} 幕 · ${fmtChars(st.total_chars)}</div>
        </div>`;
    };
    let html = state.corpora.map((c) => item(c, c.id, false)).join('');
    if (!state.corpora.length && state.foreignCorpora.length) {
        html += '<div class="sf-list-sep">我的书库还是空的 · 导入一本，或点开只读本「转为我的书库」</div>';
    }
    if (state.foreignCorpora.length) {
        html += '<div class="sf-list-sep">来自 LoreCodex · 只读</div>';
        html += state.foreignCorpora.map((c) => item(c, foreignKey(c.id), true)).join('');
    }
    $list.html(html);
    $list.find('.sf-item').on('click', function () {
        selectBook(String($(this).data('id')));
    });
}

/** 分卷可能来自上一本书（换了书就没了），渲染前先清掉对不上的那个。 */
function normalizeScope() {
    if (!state.pack) return;
    const vols = listVolumes(state.pack);
    if (state.scope && !vols.includes(state.scope)) state.scope = '';
}

/** 导出的两颗按钮（首页 / 管理面板）在没有书库时都点不动 */
function syncExportButton() {
    $('#sf_modal_export').prop('disabled', !state.pack);
}

/**
 * 全书幕序号表：nodeId → 它在整本书里的第几幕（0 基，只数有正文的幕）。
 * 分卷 / 章节范围只决定「显示哪些」，不改变这个号 —— 幕号永远按整本书数。
 * 「第几层」= 幕号 - 绑定记录的 offset，所以两者要分开算。
 */
function buildSceneIndexMap(scenes) {
    const map = new Map();
    let idx = 0;
    for (const s of scenes) {
        if (!s.hasText) continue; // 没正文的幕不会被导出，不占幕号
        if (s.nodeId != null && !map.has(s.nodeId)) map.set(s.nodeId, idx);
        idx += 1;
    }
    return map;
}

/** 这一幕是整本书的第几幕（0 基）；查不到才退回列表下标。 */
function sceneIndexOf(scene, fallback = 0) {
    const i = scene && state.sceneIndexMap ? state.sceneIndexMap.get(scene.nodeId) : undefined;
    return Number.isInteger(i) ? i : fallback;
}

/** 当前绑定下，第 si 幕对应的楼层号；不在覆盖范围内返回 null。 */
function floorOfSceneIndex(si) {
    return bindingsLib.floorAt(state.binding, si, exportableScenes());
}

/**
 * 幕列表上面那条提示：为什么后面几幕没有建分支按钮。
 * 楼层数和幕数对得上就不出声 —— 一切正常时不该占地方。
 */
function bindHintHtml() {
    const b = state.binding;
    if (!b) {
        return '<div class="sf-bind-hint">还没绑定聊天记录 —— 绑一份之后，每幕右边会出现建分支按钮。</div>';
    }
    if (b.gone) {
        return '<div class="sf-bind-hint is-warn">绑定的聊天文件不在了，先解绑再重新绑一份。</div>';
    }
    const scenes = exportableScenes();
    const cmp = bindingsLib.compareFloors(b, scenes);
    // custom 是用户自己填的范围，不用再提醒；equal / unknown 一切正常时也不占地方
    if (cmp.verdict === 'equal' || cmp.verdict === 'unknown' || cmp.verdict === 'custom') return '';
    const { start, end } = bindingsLib.sceneRange(b, scenes);
    const why = cmp.verdict === 'short'
        ? `这份聊天只覆盖第 ${start + 1}–${end} 幕，第 ${end + 1} 幕起不会有建分支按钮。`
        : `第 ${start + 1}–${end} 幕能建分支；多出来的 ${cmp.diff} 层不是这本书的内容。`;
    return `<div class="sf-bind-hint is-warn">${esc(`${b.floors} 层 · ${why}`)}</div>`;
}

/** 右栏：结构摘要 + 幕列表（列表就是导出范围，序号＝聊天楼层）。 */
function renderDetail() {
    const $d = $('#sf_detail');
    if (!$d.length) return;
    if (!state.pack) {
        state.exportSet = [];
        // 一本书都没有时，书库列表已经说了「还没有书库」，这里就别重复
        $d.html(state.corpora.length ? '<div class="sf-empty">选一本书，看结构和正文。</div>' : '');
        renderReader();
        syncExportButton();
        return;
    }
    const report = structureReport(state.pack);
    const all = allScenesOf(state.pack);
    // 楼层表按整本书算，跟当前分卷/章节范围无关；直接用上面那份，不再拍一遍
    state.sceneIndexMap = buildSceneIndexMap(all);
    // 顺手记下「能导出的是哪几幕」——侧栏对照行、导出起点、按钮上限都要用，别再 flatten 一遍
    state.exportables = all.filter((s) => s.hasText);
    // 这份要正文：右栏正文面板和「建分支」按钮都靠它，所以只留这一份（带缓存）
    const list = scopedScenes(state.pack, state.scope, state.exportFrom, state.exportTo, state.chapterOnly);
    state.exportSet = list;
    if (state.sceneIndex >= list.length) resetSelection();
    const cfgName = state.pack.config?.name || state.pack.id;

    const chips = [
        ['卷', report.seriesCount],
        ['篇', report.arcCount],
        ['幕', report.sceneCount],
        ['总字数', fmtChars(report.totalChars)],
        ['平均每篇', fmtChars(report.avgArcChars)],
        ['最多幕的一篇', `${report.maxScenesInArc} 幕`],
    ].map(([k, v]) => `<span class="sf-chip"><i>${esc(k)}</i>${esc(v)}</span>`).join('');

    const warnHtml = report.warnings.length
        ? `<div class="sf-warns">${report.warnings.map((w) => `<div class="sf-warn sf-warn-${esc(w.level)}">${esc(w.message)}</div>`).join('')}</div>`
        : '<div class="sf-ok">结构预检通过，未发现异常。</div>';

    // 分卷明细的每一行都能点：点一下只看这一卷，再点一下恢复全部
    const vols = listVolumes(state.pack);
    const volRows = report.seriesBreakdown.map((s) => {
        const canFilter = vols.includes(s.name);
        const active = canFilter && state.scope === s.name ? ' active' : '';
        const attrs = canFilter ? ` class="sf-vol-row${active}" data-vol="${esc(s.name)}" title="只看这一卷"` : '';
        return `<tr${attrs}><td>${esc(s.name)}</td><td>${s.arcs}</td><td>${s.scenes}</td><td>${fmtChars(s.chars)}</td></tr>`;
    }).join('');

    const rangeHtml = (state.exportFrom || state.exportTo || state.scope || state.chapterOnly)
        ? `<div class="sf-scene-range">
               ${[
                   state.scope ? `卷：${esc(state.scope)}` : '',
                   state.chapterOnly
                       ? `只看《${esc(state.chapterOnly)}》`
                       : (state.exportFrom || state.exportTo
                           ? `第 ${esc(state.exportFrom || '1')}–${esc(state.exportTo || '末')} 幕`
                           : ''),
               ].filter(Boolean).join(' · ')}
               · 全书 ${all.length} 幕
               <button type="button" id="sf_scene_showall" class="sf-range-clear">显示全部</button>
           </div>`
        : '';

    const readonlyHtml = isForeignId(state.corpusId)
        ? `<div class="sf-readonly">
               <div class="sf-readonly-text">这本书来自LoreCodex 的书库无法删除。</div>
               <button type="button" id="sf_adopt" class="menu_button sf-btn-sm sf-btn-primary">转为我的书库</button>
           </div>`
        : '';

    $d.html(`
        <div class="sf-detail-head">
            <div class="sf-detail-name">${esc(cfgName)}</div>
            ${readonlyHtml}
            <div class="sf-chips">${chips}</div>
            ${warnHtml}
        </div>
        <details class="sf-fold"${state.foldOpen ? ' open' : ''}>
            <summary>结构详情 · 分卷明细</summary>
            <div class="sf-fold-scroll">
                <table class="sf-table">
                    <thead><tr><th>卷</th><th>篇</th><th>幕</th><th>字数</th></tr></thead>
                    <tbody>${volRows || '<tr><td colspan="4">未识别到分卷</td></tr>'}</tbody>
                </table>
            </div>
        </details>
        <div class="sf-scene-bar">
            <div class="sf-scene-search">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input id="sf_scene_q" class="text_pole" type="search" autocomplete="off" placeholder="按卷 / 章 / 幕名 / 标签搜索" value="${esc(state.sceneQuery)}" />
            </div>
            ${rangeHtml}
        </div>
        ${bindHintHtml()}
        <div id="sf_scenes" class="sf-scenes"></div>
    `);

    $d.find('.sf-fold').on('toggle', function () {
        state.foldOpen = this.open;
    });
    $d.find('.sf-vol-row').on('click', function () {
        const vol = String($(this).data('vol') || '');
        if (!vol) return;
        state.scope = state.scope === vol ? '' : vol;
        state.foldOpen = true;
        resetSelection();
        renderDetail();
        renderPanelMeta();
    });

    $('#sf_adopt').on('click', adoptCurrent);

    // 搜索只切 display，不重建列表 —— 一本书两千幕时重建一次要 1 秒以上
    $('#sf_scene_q').on('input', function () {
        state.sceneQuery = String($(this).val() || '');
        scheduleSceneFilter();
    });
    $('#sf_scene_showall').on('click', function () {
        state.exportFrom = '';
        state.exportTo = '';
        state.scope = '';
        state.chapterOnly = '';
        persistSettings();
        resetSelection();
        renderDetail();
        renderPanelMeta();
    });

    renderScenes();
    renderReader();
    syncExportButton();
    $d.off('.sfvscroll').on('scroll.sfvscroll', scheduleVirtualWindow);
    $(window).off('.sfvscroll').on('resize.sfvscroll', scheduleVirtualWindow);
}

/**
 * 幕列表：按 卷 → 章 → 幕 三级拍平为轻量 JS 虚拟列表，按需只渲染可视区窗口。
 */
function renderScenes() {
    const $box = $('#sf_scenes');
    if (!$box.length) return;
    const list = state.exportSet || [];
    const b = state.binding;
    const canBranch = !!b && !b.gone;
    const totalScenes = exportableScenes();

    const arcStat = new Map();
    for (const s of list) {
        const k = String(s.arcTitle || '');
        const cur = arcStat.get(k) || { count: 0, chars: 0 };
        cur.count += 1;
        cur.chars += Number(s.chars) || 0;
        arcStat.set(k, cur);
    }

    const items = [];
    let lastSeries = null;
    let lastArc = null;
    let curVolIdx = -1;
    let curArcIdx = -1;

    list.forEach((s, i) => {
        const si = sceneIndexOf(s, i);
        const no = si + 1;
        const floor = canBranch ? bindingsLib.floorAt(b, si, totalScenes) : null;

        if ((s.series || '') !== lastSeries) {
            lastArc = null;
            curArcIdx = -1;
            lastSeries = s.series || '';
            if (lastSeries) {
                curVolIdx = items.length;
                items.push({ kind: 'vol', series: lastSeries });
            } else {
                curVolIdx = -1;
            }
        }
        const arcKey = String(s.arcTitle || '');
        if (arcKey !== lastArc) {
            lastArc = arcKey;
            if (arcKey) {
                const st = arcStat.get(arcKey) || { count: 1, chars: s.chars };
                curArcIdx = items.length;
                items.push({
                    kind: 'arc',
                    arcKey,
                    count: st.count,
                    chars: st.chars,
                    only: state.chapterOnly === arcKey,
                });
            } else {
                curArcIdx = -1;
            }
        }

        items.push({
            kind: 'scene',
            i,
            si,
            no,
            floor,
            scene: s,
            over: canBranch && !!s.hasText && floor === null,
            rowTitle: sceneLabel(s),
            tags: Array.isArray(s.tags) ? s.tags.slice(0, 2) : [],
            volIdx: curVolIdx,
            arcIdx: curArcIdx,
            hay: undefined,
        });
    });

    virtualAllItems = items;
    if (!items.length) {
        virtualFiltered = [];
        virtualOffsets = [];
        virtualTotalHeight = 0;
        virtualWindow = { start: -1, end: -1 };
        $box.html('<div class="sf-empty">当前范围内没有幕 —— 换个分卷，或点「全部」清掉章节范围。</div>');
        return;
    }
    applySceneFilter();
    bindSceneEvents($box);
}

function renderVirtualItemHtml(item) {
    if (item.kind === 'vol') {
        return `<div class="sf-vol-head">${esc(item.series)}</div>`;
    }
    if (item.kind === 'arc') {
        return `<div class="sf-arc-head${item.only ? ' is-only' : ''}" data-arc="${esc(item.arcKey)}" role="button" tabindex="0" title="${item.only ? '取消「只看这一章」' : '只看这一章'}">
            <span class="sf-arc-name">${esc(item.arcKey)}</span>
            <span class="sf-arc-meta">${item.count} 幕 · ${fmtChars(item.chars)}</span>
            <span class="sf-arc-only">${item.only ? '取消' : '只看'}</span>
        </div>`;
    }
    const active = item.i === state.sceneIndex ? ' active' : '';
    const branch = item.floor !== null
        ? `<button type="button" class="sf-scene-branch" data-si="${item.si}" title="在第 ${item.floor} 楼新建分支"><i class="fa-solid fa-code-branch"></i></button>`
        : '';
    const exp = item.scene.hasText
        ? `<button type="button" class="sf-scene-exp" data-i="${item.i}" title="导出第 1 幕到这一幕"><i class="fa-solid fa-file-export"></i></button>`
        : '';
    const tagsHtml = item.tags.length
        ? `<span class="sf-scene-tags">${item.tags.map((t) => `<span class="sf-scene-tag">${esc(t)}</span>`).join('')}</span>`
        : '';
    return `<div class="sf-scene${active}${item.over ? ' is-over' : ''}" data-i="${item.i}" data-no="${item.no}" data-floor="${item.floor === null ? '' : item.floor}" role="button" tabindex="0" title="${esc(item.rowTitle)}">
        <span class="sf-scene-no">${item.no}</span>
        <span class="sf-scene-title">${esc(item.rowTitle)}</span>
        ${tagsHtml}
        <span class="sf-scene-acts">${branch}${exp}</span>
        <span class="sf-scene-meta">${fmtChars(item.scene.chars)}</span>
    </div>`;
}

function findVirtualIndexByOffset(targetY) {
    const n = virtualFiltered.length;
    let lo = 0;
    let hi = n - 1;
    let ans = n;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const h = VIRTUAL_HEIGHTS[virtualFiltered[mid].kind] || 38;
        if (virtualOffsets[mid] + h >= targetY) {
            ans = mid;
            hi = mid - 1;
        } else {
            lo = mid + 1;
        }
    }
    return Math.min(ans, Math.max(0, n - 1));
}

function renderVirtualWindow(force = false) {
    const box = document.getElementById('sf_detail');
    const scenesEl = document.getElementById('sf_scenes');
    if (!box || !scenesEl) return;
    const n = virtualFiltered.length;
    if (!n) return;

    const scenesTop = scenesEl.offsetTop;
    const viewTop = box.scrollTop;
    const viewH = box.clientHeight || 600;
    const relTop = Math.max(0, viewTop - scenesTop - VIRTUAL_OVERSCAN_PX);
    const relBot = Math.max(0, viewTop + viewH - scenesTop + VIRTUAL_OVERSCAN_PX);

    const start = findVirtualIndexByOffset(relTop);
    let end = start;
    while (end + 1 < n && virtualOffsets[end + 1] <= relBot) {
        end += 1;
    }

    if (!force && start === virtualWindow.start && end === virtualWindow.end) return;
    virtualWindow = { start, end };

    const topPx = virtualOffsets[start] || 0;
    const lastH = VIRTUAL_HEIGHTS[virtualFiltered[end].kind] || 38;
    const botPx = Math.max(0, virtualTotalHeight - (virtualOffsets[end] + lastH));

    const parts = [];
    if (topPx > 0) parts.push(`<div class="sf-vspace" style="height:${topPx}px"></div>`);
    for (let k = start; k <= end; k += 1) {
        parts.push(renderVirtualItemHtml(virtualFiltered[k]));
    }
    if (botPx > 0) parts.push(`<div class="sf-vspace" style="height:${botPx}px"></div>`);
    scenesEl.innerHTML = parts.join('');
}

function scheduleVirtualWindow() {
    if (virtualRaf) return;
    virtualRaf = requestAnimationFrame(() => {
        virtualRaf = 0;
        renderVirtualWindow(false);
    });
}

/** 过滤轻量 JS 数组后重建偏移表并刷新可视窗口。 */
function applySceneFilter() {
    const $box = $('#sf_scenes');
    if (!$box.length || !virtualAllItems.length) return;
    const q = String(state.sceneQuery || '').trim();
    const qLower = q.toLowerCase();
    const chapQuery = chapterQueryNumber(q);
    const numeric = chapQuery === null && /^[0-9]+$/.test(q);

    let filtered;
    if (!q) {
        filtered = virtualAllItems;
    } else {
        const keepHeads = new Set();
        const matchedScenes = [];
        for (let k = 0; k < virtualAllItems.length; k += 1) {
            const item = virtualAllItems[k];
            if (item.kind !== 'scene') continue;
            if (sceneHit(item, q, qLower, chapQuery, numeric)) {
                matchedScenes.push(k);
                if (item.volIdx >= 0) keepHeads.add(item.volIdx);
                if (item.arcIdx >= 0) keepHeads.add(item.arcIdx);
            }
        }
        if (!matchedScenes.length) {
            virtualFiltered = [];
            virtualOffsets = [];
            virtualTotalHeight = 0;
            virtualWindow = { start: -1, end: -1 };
            $box.html('<div id="sf_scene_empty" class="sf-empty">没有匹配的幕，换个关键词。</div>');
            return;
        }
        const matchSet = new Set(matchedScenes);
        filtered = [];
        for (let k = 0; k < virtualAllItems.length; k += 1) {
            const item = virtualAllItems[k];
            if (item.kind === 'scene' ? matchSet.has(k) : keepHeads.has(k)) {
                filtered.push(item);
            }
        }
    }

    const offsets = new Array(filtered.length);
    let y = 0;
    for (let k = 0; k < filtered.length; k += 1) {
        offsets[k] = y;
        y += VIRTUAL_HEIGHTS[filtered[k].kind] || 38;
    }
    virtualFiltered = filtered;
    virtualOffsets = offsets;
    virtualTotalHeight = y;
    virtualWindow = { start: -1, end: -1 };
    renderVirtualWindow(true);
}

/** 搜索框防抖：连打几个字只筛一次 */
function scheduleSceneFilter() {
    clearTimeout(sceneFilterTimer);
    sceneFilterTimer = setTimeout(applySceneFilter, 80);
}

/** 事件用委托挂在容器上：2000 行不用一个个绑 */
function bindSceneEvents($box) {
    $box.off('.sfscene');
    $box.on('click.sfscene', '.sf-scene', function () {
        selectScene(Number($(this).data('i')));
    });
    $box.on('click.sfscene', '.sf-arc-head', function () {
        const arc = String($(this).data('arc') || '');
        if (!arc) return;
        state.chapterOnly = state.chapterOnly === arc ? '' : arc;
        resetSelection();
        renderDetail();
    });
    $box.on('click.sfscene', '.sf-scene-branch', function (e) {
        e.stopPropagation();
        createBranchAt(Number($(this).data('si')));
    });
    $box.on('click.sfscene', '.sf-scene-exp', function (e) {
        e.stopPropagation();
        const i = Number($(this).data('i'));
        const scene = (state.exportSet || [])[i];
        if (scene) exportUpTo(scene);
    });
}

/** 「第5章」「5章」「第五章」→ 5；不是「章」的说法就返回 null（幕号 / 楼层号另算）。 */
function chapterQueryNumber(q) {
    const m = /^第?\s*([0-9０-９]+|[零〇一二三四五六七八九十百千万两]+)\s*章$/.exec(String(q || '').trim());
    if (!m) return null;
    const n = importer.parseChineseOrArabicInt(m[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 一条幕行要不要留下。
 * 搜索口径（搜索框的 placeholder 说的就是这几样）：
 *   · 卷名（分卷）
 *   · 章名 / 「第5章」「5章」「第五章」（按章号）
 *   · 幕名（没幕名的幕用它的显示名，也就是「章名 2」这种）
 *   · 标签（LoreCodex 的 tone_tags）
 *   · 纯数字时再认幕号前缀和楼层号
 * 命中串第一次算完就缓存在行上：两千行每敲一个字都要比一遍，现场拼字符串太亏。
 */
function rowHay(row) {
    if (row.hay !== undefined) return row.hay;
    const s = row.scene;
    const bits = [
        s.title,
        s.arcTitle,
        s.series,
        sceneLabel(s),
        ...(Array.isArray(s.tags) ? s.tags : []),
        row.floor === null ? '' : String(row.floor),
    ];
    row.hay = bits.filter(Boolean).join('\n').toLowerCase();
    return row.hay;
}

function sceneHit(row, q, qLower, chapQuery, numeric) {
    // 「第5章」：按章号筛，只留这一章的幕
    if (chapQuery !== null) {
        return Number(row.scene.chapNum) === chapQuery || rowHay(row).includes(qLower);
    }
    if (numeric) {
        return String(row.no) === q
            || String(row.no).startsWith(q)
            || (row.floor !== null && String(row.floor) === q);
    }
    return rowHay(row).includes(qLower);
}

/** 选中一幕：更新高亮和右侧正文；若目标行在虚拟窗口外则先滚到附近再高亮。 */
function selectScene(i) {
    const list = state.exportSet || [];
    if (!Number.isInteger(i) || i < 0 || !list[i]) return;
    state.sceneIndex = i;
    state.readerOpen = true;
    $('#sf_scenes .sf-scene.active').removeClass('active');
    let el = document.querySelector(`#sf_scenes .sf-scene[data-i="${i}"]`);
    if (!el) {
        const idx = virtualFiltered.findIndex((it) => it.kind === 'scene' && it.i === i);
        const box = document.getElementById('sf_detail');
        const scenesEl = document.getElementById('sf_scenes');
        if (idx >= 0 && box && scenesEl) {
            box.scrollTop = Math.max(0, scenesEl.offsetTop + (virtualOffsets[idx] || 0) - 80);
            renderVirtualWindow(true);
            el = document.querySelector(`#sf_scenes .sf-scene[data-i="${i}"]`);
        }
    }
    if (el) {
        el.classList.add('active');
        keepRowVisible(el);
    }
    renderReader();
    const body = document.getElementById('sf_reader_body');
    if (body) body.scrollTop = 0;
    if (state.pack?._textsLoaded === false) {
        const pack = state.pack;
        void ensurePackTexts(pack).then(() => {
            if (state.pack === pack && state.sceneIndex >= 0) renderReader();
        });
    }
}

/** 让被点的那一行留在可视区里，别被展开的正文面板挤出去。 */
function keepRowVisible(el) {
    const box = document.getElementById('sf_detail');
    if (!box) return;
    const r = el.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    const pad = 52;
    if (r.top < br.top + pad) box.scrollTop -= (br.top + pad - r.top);
    else if (r.bottom > br.bottom - 8) box.scrollTop += (r.bottom - br.bottom + 8);
}

function isMobileReaderLayout() {
    return window.matchMedia('(max-width: 760px), (orientation: portrait) and (max-aspect-ratio: 3/4)').matches;
}

function defaultMobileReaderHeight() {
    const box = document.querySelector('#sf_modal .sf-mgr-box');
    const bindBar = document.querySelector('#sf_modal .sf-bind-bar');
    if (box && bindBar) {
        const diff = Math.round(box.getBoundingClientRect().bottom - bindBar.getBoundingClientRect().top);
        if (diff > 180) return diff;
    }
    return Math.round(window.innerHeight * 0.68);
}

function renderReader() {
    const $r = $('#sf_reader');
    if (!$r.length) return;
    const list = state.exportSet || [];
    const cur = state.sceneIndex >= 0 ? list[state.sceneIndex] : null;
    const open = !!cur && state.readerOpen;

    $r.toggleClass('is-open', open).toggleClass('has-scene', !!cur);
    // 手机端：默认高度顶到「聊天记录」栏上沿（并遮住底部导出按钮）；拖过后记住用户高度
    const mobile = isMobileReaderLayout();
    if (mobile && open) {
        const h = state.readerHeight || defaultMobileReaderHeight();
        $r[0].style.height = `${h}px`;
    } else {
        $r[0].style.height = '';
    }
    const curSi = sceneIndexOf(cur, state.sceneIndex);
    const curFloor = cur ? floorOfSceneIndex(curSi) : null;
    const curName = cur ? sceneLabel(cur, { full: true }) : '';
    $('#sf_reader_no').text(cur ? `第 ${curSi + 1} 幕` : '正文预览');
    $('#sf_reader_name').text(cur ? curName : '还没选幕');
    $('#sf_reader_meta').text(cur
        ? [cur.series, cur.arcTitle && cur.arcTitle !== cur.title ? cur.arcTitle : '', fmtChars(cur.chars),
            curFloor !== null ? `第 ${curFloor} 楼` : ''].filter(Boolean).join(' · ')
        : '').toggleClass('is-empty', !cur);
    $('#sf_reader_tags').html(cur && Array.isArray(cur.tags) && cur.tags.length
        ? cur.tags.map((t) => `<span class="sf-scene-tag">${esc(t)}</span>`).join('')
        : '').toggleClass('sf-hidden', !(cur && Array.isArray(cur.tags) && cur.tags.length));
    const bodyText = cur
        ? (state.pack?._textsLoaded === false ? '正在读取正文…' : sceneTextOf(cur))
        : '点任意一幕，正文显示在这里。';
    $('#sf_reader_body').text(bodyText).toggleClass('is-empty', !cur || state.pack?._textsLoaded === false);
    $('#sf_prev').prop('disabled', !cur || state.sceneIndex <= 0);
    $('#sf_next').prop('disabled', !cur || state.sceneIndex >= list.length - 1);
    const canBranch = !!state.binding && !state.binding.gone && !!cur && !!cur.hasText && curFloor !== null;
    $('#sf_reader_exp')
        .toggleClass('sf-hidden', !(cur && cur.hasText))
        .attr('title', cur ? `导出第 1 幕到「${curName}」` : '导出到这一幕');
    $('#sf_reader_branch')
        .toggleClass('sf-hidden', !canBranch)
        .attr('title', canBranch ? `在第 ${curFloor} 楼新建分支` : '新建分支');
    $('#sf_reader_toggle').attr('aria-expanded', open ? 'true' : 'false')
        .find('i').attr('class', open ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up');
}

/** 手机上的正文抽屉：按住顶部横条上下拖，实时改高度。桌面端是固定分栏，用不上。 */
function bindReaderResize() {
    const grip = document.getElementById('sf_reader_grip');
    const pane = document.getElementById('sf_reader');
    if (!grip || !pane) return;
    let startY = 0;
    let startH = 0;
    let dragging = false;
    let rafId = 0;
    let pendingH = 0;

    const clamp = (h) => {
        const max = Math.max(240, window.innerHeight - 60);
        return Math.round(Math.max(140, Math.min(max, h)));
    };

    const flushHeight = () => {
        rafId = 0;
        if (!dragging) return;
        pane.style.height = `${pendingH}px`;
    };

    grip.addEventListener('pointerdown', (e) => {
        if (!state.readerOpen) return;
        dragging = true;
        startY = e.clientY;
        startH = pane.getBoundingClientRect().height;
        pendingH = startH;
        pane.classList.add('is-resizing');
        try { grip.setPointerCapture(e.pointerId); } catch (_) { /* 老内核 */ }
        e.preventDefault();
    });
    grip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        pendingH = clamp(startH - (e.clientY - startY));
        state.readerHeight = pendingH;
        if (!rafId) rafId = requestAnimationFrame(flushHeight);
    });
    const stop = (e) => {
        if (!dragging) return;
        dragging = false;
        if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
        }
        pane.style.height = `${pendingH}px`;
        pane.classList.remove('is-resizing');
        try { grip.releasePointerCapture(e.pointerId); } catch (_) { /* 已经释放 */ }
        persistSettings();
    };
    grip.addEventListener('pointerup', stop);
    grip.addEventListener('pointercancel', stop);
    // 拖的时候别让浏览器顺手把整页滚了
    grip.addEventListener('touchmove', (e) => { if (dragging) e.preventDefault(); }, { passive: false });
}

// ── 导入 ────────────────────────────────────────────────────────────────────

/** 只负责读文件，读完交给导入设置弹窗（选规则 / 范围 / 楼层标题）。 */
async function importFile(file) {
    const lower = file.name.toLowerCase();
    const name = file.name.replace(/\.[^.]+$/, '');
    $('#sf_status').text('正在解析文件…');
    try {
        let rawText = '';
        if (lower.endsWith('.epub')) {
            rawText = await importer.extractEpubTextInBrowser(await file.arrayBuffer());
        } else if (lower.endsWith('.txt') || lower.endsWith('.md') || lower.endsWith('.text')) {
            rawText = importer.decodeTextBufferAuto(await file.arrayBuffer());
        } else {
            throw new Error('只支持 .txt / .md / .epub');
        }
        if (!rawText.trim()) throw new Error('文件里没读到正文，可能是编码或格式问题');

        state.importRaw = rawText;
        state.importName = name;
        const mb = file.size / 1024 / 1024;
        const sizeLabel = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`;
        state.importFileLabel = `${file.name} · ${sizeLabel} · ${fmtChars(rawText.length)}`;
        $('#sf_status').text('');
        openImportDialog();
    } catch (err) {
        toast('error', String(err?.message || err));
        $('#sf_status').text(`导入失败：${err?.message || err}`);
    }
}

let importPreviewTimer = 0;

function closeImportDialog() {
    clearTimeout(importPreviewTimer);
    $('#sf_import').remove();
}

function openImportDialog() {
    if ($('#sf_import').length) $('#sf_import').remove();
    const html = `
    <div id="sf_import" class="sf-modal">
        <div class="sf-modal-box sf-imp-box">
            <div class="sf-modal-head">
                <b>导入新书库</b>
                ${closeBtn('sf_imp_cancel', '取消导入')}
            </div>
            <div class="sf-imp-body">
                <div class="sf-imp-file">${esc(state.importFileLabel)}</div>
                <div class="sf-imp-field">
                    <span>分章规则</span>
                    <div class="sf-imp-rulebar">
                        <span id="sf_imp_rule_summary" class="sf-imp-rulesum"></span>
                        <button type="button" id="sf_imp_rules" class="menu_button sf-btn-sm">管理规则…</button>
                    </div>
                </div>
                <div id="sf_imp_preview" class="sf-imp-preview"></div>
                <div class="sf-imp-field">
                    <span>章节预览（确认切分对不对再导入）</span>
                    <div id="sf_imp_toc" class="sf-imp-toc"></div>
                </div>
                <div class="sf-imp-hint">章节范围、楼层标题都在「导出到聊天」那一步选，导入只负责把整本书切好放进书库。</div>
            </div>
            <div class="sf-modal-foot">
                <button type="button" id="sf_imp_ok" class="menu_button sf-btn-primary">开始导入</button>
                <span id="sf_imp_hint" class="sf-foot-hint"></span>
            </div>
        </div>
    </div>`;
    $('body').append(html);
    renderRuleSummary();

    $('#sf_imp_cancel').on('click', closeImportDialog);
    $('#sf_import').on('click', (e) => { if (e.target.id === 'sf_import') closeImportDialog(); });
    $('#sf_imp_rules').on('click', () => openRulesDialog());
    $('#sf_imp_ok').on('click', confirmImport);

    runImportPreview();
}

function renderRuleSummary() {
    const on = state.rules.filter((r) => r.enable);
    const names = on.map((r) => r.name);
    const text = names.length
        ? `${names.slice(0, 3).join(' + ')}${names.length > 3 ? ` 等 ${names.length} 条` : ''}`
        : '没有启用任何规则';
    $('#sf_imp_rule_summary').text(text).toggleClass('is-warn', !names.length);
}

// ── 分章规则管理 ────────────────────────────────────────────────────────────

function closeRulesDialog() {
    $('#sf_rules').remove();
}

function openRulesDialog() {
    if ($('#sf_rules').length) return;
    const html = `
    <div id="sf_rules" class="sf-modal">
        <div class="sf-modal-box sf-imp-box sf-rules-box">
            <div class="sf-modal-head">
                <b>分章规则</b>
                <div class="sf-modal-actions">
                    <label class="menu_button sf-btn-sm" title="导入 Legado TxtTocRule 的 .json，或一行一条正则的 .txt">
                        导入规则
                        <input id="sf_rules_file" type="file" accept=".json,.txt,.text" hidden />
                    </label>
                    <button type="button" id="sf_rules_export" class="menu_button sf-btn-sm" title="把当前分章规则导出成文件">导出规则</button>
                    <button type="button" id="sf_rules_reset" class="menu_button sf-btn-sm">恢复内置</button>
                </div>
                ${closeBtn('sf_rules_close')}
            </div>
            <div class="sf-imp-body sf-rules-body">
                <div id="sf_rules_list" class="sf-rules-list"></div>
                <div class="sf-rule-add">
                    <input id="sf_rule_name" class="text_pole" type="text" placeholder="规则名（可空）" />
                    <input id="sf_rule_re" class="text_pole sf-rule-re-input" type="text" spellcheck="false" placeholder="正则，例如 ^第[0-9]+话" />
                    <button type="button" id="sf_rule_add" class="menu_button sf-btn-sm">添加</button>
                </div>
                <div id="sf_rules_msg" class="sf-imp-hint">勾选的规则取并集：任意一条命中就算章节标题。导入的规则不再套用「引号/句号=散文」的保守拦截。</div>
            </div>
        </div>
    </div>`;
    $('body').append(html);
    renderRulesList();

    $('#sf_rules_close').on('click', closeRulesDialog);
    $('#sf_rules').on('click', (e) => { if (e.target.id === 'sf_rules') closeRulesDialog(); });
    $('#sf_rules_reset').on('click', function () {
        if (!confirm('恢复成内置规则（自定义与导入的规则会被清掉），继续吗？')) return;
        state.rules = rulesLib.mergeWithBuiltin(null);
        persistSettings();
        renderRulesList();
        afterRulesChanged();
    });
    $('#sf_rules_export').on('click', function () {
        const blob = new Blob([rulesLib.serializeRulePack(state.rules)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'sceneforge-chap-rules.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    $('#sf_rules_file').on('change', async function () {
        const file = this.files?.[0];
        this.value = '';
        if (!file) return;
        try {
            const res = rulesLib.parseRulePack(await file.text());
            if (!res.rules.length) {
                $('#sf_rules_msg').text(res.errors.join('；') || '没有解析出任何规则');
                return;
            }
            state.rules = state.rules.concat(res.rules);
            persistSettings();
            renderRulesList();
            afterRulesChanged();
            $('#sf_rules_msg').text(`已导入 ${res.rules.length} 条规则${res.errors.length ? `，${res.errors.length} 条被跳过：${res.errors.join('；')}` : ''}`);
        } catch (err) {
            $('#sf_rules_msg').text(`导入失败：${err?.message || err}`);
        }
    });
    $('#sf_rule_add').on('click', function () {
        const rule = String($('#sf_rule_re').val() || '').trim();
        if (!rule) { $('#sf_rules_msg').text('先填一条正则'); return; }
        if (rulesLib.compileRule(rule) === null) { $('#sf_rules_msg').text('正则无效，检查一下括号和转义'); return; }
        const name = String($('#sf_rule_name').val() || '').trim() || `自定义规则 ${state.rules.filter((r) => r.source === 'imported').length + 1}`;
        state.rules.push({ id: rulesLib.makeId('user'), name, hint: '', rule, example: '', enable: true, source: 'imported' });
        persistSettings();
        $('#sf_rule_name').val('');
        $('#sf_rule_re').val('');
        renderRulesList();
        afterRulesChanged();
        $('#sf_rules_msg').text(`已添加「${name}」`);
    });
}

function renderRulesList() {
    const rows = state.rules.map((r, i) => `
        <div class="sf-rule-row${r.enable ? ' on' : ''}" data-i="${i}">
            <input type="checkbox" class="sf-rule-chk" id="sf_rule_${i}" ${r.enable ? 'checked' : ''} />
            <label class="sf-rule-main" for="sf_rule_${i}">
                <span class="sf-rule-name">${esc(r.name)}${r.source === 'imported' ? '<i class="sf-rule-tag">导入</i>' : ''}</span>
                <span class="sf-rule-re">${esc(r.rule || '（内置自动检测）')}</span>
                ${r.hint ? `<span class="sf-rule-hint">${esc(r.hint)}</span>` : ''}
            </label>
            ${r.source === 'imported' ? '<button type="button" class="sf-rule-del menu_button sf-btn-sm" title="删除这条规则">删除</button>' : ''}
        </div>`).join('');
    $('#sf_rules_list').html(rows || '<div class="sf-empty">没有规则</div>');

    $('#sf_rules_list .sf-rule-chk').on('change', function () {
        const i = Number($(this).closest('.sf-rule-row').data('i'));
        if (!state.rules[i]) return;
        state.rules[i].enable = this.checked;
        persistSettings();
        $(this).closest('.sf-rule-row').toggleClass('on', this.checked);
        afterRulesChanged();
    });
    $('#sf_rules_list .sf-rule-del').on('click', function () {
        const i = Number($(this).closest('.sf-rule-row').data('i'));
        state.rules.splice(i, 1);
        persistSettings();
        renderRulesList();
        afterRulesChanged();
    });
}

/** 规则变了：刷新导入弹窗里的摘要与命中预览。 */
function afterRulesChanged() {
    renderRuleSummary();
    clearTimeout(importPreviewTimer);
    importPreviewTimer = setTimeout(runImportPreview, 120);
}

// ── 自定义皮肤 CSS ──────────────────────────────────────────────────────────

const CUSTOM_CSS_TEMPLATE = `/* 只写 CSS。选择器用 body[data-sf-theme="custom"] 限定，
   就不会影响酒馆本身。下面这些变量改完即时生效。 */
body[data-sf-theme="custom"] {
    /* 留一点透明度：面板底下有 backdrop-filter，写死不透明色等于把毛玻璃关掉 */
    --sf-bg: rgba(14, 17, 22, 0.74);
    --sf-fg: #e6edf3;
    --sf-line: rgba(255, 255, 255, 0.12);
    --sf-surface: rgba(255, 255, 255, 0.06);
    --sf-surface-hi: rgba(255, 255, 255, 0.12);
    --sf-surface-low: rgba(255, 255, 255, 0.03);
    --sf-accent: #6ee7ff;
    --sf-accent-fg: #04212b;
    --sf-danger: #ff6b6b;
    --sf-warn: #f0b429;
    --sf-ok: #4ade80;
    /* 浮板上那三个按钮（重试 / 跳过 / 停止） */
    --sf-btn-retry: #6ee7ff;
    --sf-btn-skip: #f0b429;
    --sf-btn-stop: #ff6b6b;
    --sf-radius: 12px;
}
`;

let themeDialogBackup = null;

function closeThemeDialog(revert = false) {
    clearTimeout(themePreviewTimer);
    if (revert && themeDialogBackup) {
        state.customCss = themeDialogBackup.css;
        applyCustomCss(state.customCss);
        applyTheme(themeDialogBackup.theme);
    }
    themeDialogBackup = null;
    $('#sf_theme').remove();
}

function openCustomThemeDialog() {
    if ($('#sf_theme').length) return;
    themeDialogBackup = { css: state.customCss, theme: state.theme };
    const html = `
    <div id="sf_theme" class="sf-modal">
        <div class="sf-modal-box sf-imp-box sf-theme-box">
            <div class="sf-modal-head">
                <b>自定义皮肤 CSS</b>
                <div class="sf-modal-actions sf-actions-two">
                    <label class="menu_button sf-btn-sm" title="读一个 .css 文件进来">
                        导入 .css
                        <input id="sf_theme_file" type="file" accept=".css,.txt,.text" hidden />
                    </label>
                    <button type="button" id="sf_theme_tpl" class="menu_button sf-btn-sm">填模板</button>
                </div>
                ${closeBtn('sf_theme_close')}
            </div>
            <div class="sf-imp-body">
                <textarea id="sf_theme_css" class="sf-theme-css" spellcheck="false" placeholder="在这里写 CSS…"></textarea>
                <div class="sf-imp-hint">
                    可覆盖的变量：<br>
                    <code>--sf-bg</code> <code>--sf-fg</code> <code>--sf-line</code>
                    <code>--sf-surface</code> <code>--sf-surface-hi</code> <code>--sf-surface-low</code><br>
                    <code>--sf-accent</code> <code>--sf-accent-soft</code> <code>--sf-accent-fg</code>
                    <code>--sf-danger</code> <code>--sf-warn</code> <code>--sf-ok</code><br>
                    <code>--sf-radius</code> <code>--sf-shadow</code> <code>--sf-overlay</code>
                </div>
            </div>
            <div class="sf-modal-foot">
                <button type="button" id="sf_theme_apply" class="menu_button sf-btn-primary">应用并启用</button>
                <span id="sf_theme_msg" class="sf-foot-hint">边写边预览</span>
            </div>
        </div>
    </div>`;
    $('body').append(html);

    const $ta = $('#sf_theme_css');
    $ta.val(state.customCss || CUSTOM_CSS_TEMPLATE);
    applyCustomCss($ta.val());
    applyTheme('custom');

    $ta.on('input', function () {
        clearTimeout(themePreviewTimer);
        const css = String($(this).val() || '');
        themePreviewTimer = setTimeout(() => {
            applyCustomCss(css);
            applyTheme('custom');
            $('#sf_theme_msg').text(css.trim() ? '预览中，点「应用并启用」保存' : 'CSS 是空的');
        }, 250);
    });
    $('#sf_theme_tpl').on('click', function () {
        $ta.val(CUSTOM_CSS_TEMPLATE).trigger('input');
    });
    $('#sf_theme_file').on('change', async function () {
        const file = this.files?.[0];
        this.value = '';
        if (!file) return;
        try {
            $ta.val(await file.text()).trigger('input');
            $('#sf_theme_msg').text(`已读入 ${file.name}`);
        } catch (err) {
            $('#sf_theme_msg').text(`读取失败：${err?.message || err}`);
        }
    });
    $('#sf_theme_apply').on('click', function () {
        state.customCss = String($ta.val() || '');
        applyCustomCss(state.customCss);
        applyTheme('custom');
        persistSettings();
        themeDialogBackup = null;
        closeThemeDialog();
        toast('success', '已启用自定义皮肤');
    });
    $('#sf_theme_close').on('click', () => closeThemeDialog(true));
    $('#sf_theme').on('click', (e) => { if (e.target.id === 'sf_theme') closeThemeDialog(true); });
}

let themePreviewTimer = 0;

/** 用 dryRun 只跑「切分 → 命中章节」，不动正文，用来在导入前预览目录。 */
async function runImportPreview() {
    const $box = $('#sf_imp_preview');
    const $toc = $('#sf_imp_toc');
    if (!$box.length) return;
    $box.removeClass('is-error is-warn').text('正在匹配章节…');
    $toc.empty();
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    if (!$('#sf_imp_preview').length) return;

    try {
        const res = importer.buildNovelCorpusInBrowser({
            rawText: state.importRaw,
            name: state.importName,
            dryRun: true,
            chapRules: currentChapRules(),
        });
        const p = res.preview;
        if (!p.chapters) {
            $box.addClass('is-error').html('没匹配到任何章节 —— 换一条规则，或检查自定义正则是否写错。');
            $('#sf_imp_hint').text('0 章，无法导入');
            $('#sf_imp_ok').prop('disabled', true);
            return;
        }
        const lines = [`命中 <b>${p.chapters}</b> 章 · ${fmtChars(p.chars)}`];
        if (p.chapters === 1) {
            $box.addClass('is-warn');
            lines.push('<span class="sf-imp-tip">只切出 1 章，规则可能太窄（整本会变成一章）。</span>');
        }
        $box.html(lines.join('<br>'));
        $toc.html(renderTocPreview(p.titles));
        $('#sf_imp_ok').prop('disabled', false);
        $('#sf_imp_hint').text(`将写入书库：${p.chapters} 章`);
    } catch (err) {
        $box.addClass('is-error').text(String(err?.message || err));
        $('#sf_imp_hint').text('规则不可用');
        $('#sf_imp_ok').prop('disabled', true);
    }
}

/** 目录预览：章数不多就全列，多了只列头 40 + 尾 15，中间折起来。 */
function renderTocPreview(titles) {
    const list = Array.isArray(titles) ? titles : [];
    if (!list.length) return '<div class="sf-toc-empty">没有章节</div>';
    const head = list.length <= 60 ? list : list.slice(0, 40);
    const tail = list.length <= 60 ? [] : list.slice(-15);
    const row = (t, i) => `<div class="sf-toc-row"><span class="sf-toc-no">${i}</span><span class="sf-toc-title">${esc(t)}</span></div>`;
    const parts = head.map((t, i) => row(t, i + 1));
    if (tail.length) {
        parts.push(`<div class="sf-toc-gap">… 中间省略 ${list.length - head.length - tail.length} 章 …</div>`);
        tail.forEach((t, i) => parts.push(row(t, list.length - tail.length + i + 1)));
    }
    return parts.join('');
}

async function confirmImport() {
    const name = state.importName;
    const corpusId = makeCorpusId(name);
    if (state.corpora.some((c) => c.id === corpusId) && !confirm(`已存在同名书库「${name}」，覆盖吗？`)) {
        return;
    }
    $('#sf_imp_hint').text('正在切分…');
    try {
        const pack = importer.buildNovelCorpusInBrowser({
            rawText: state.importRaw,
            corpusId,
            name,
            chapRules: currentChapRules(),
        });
        const report = importer.inspectCorpusStructure(pack);
        if (report.severity === 'error') {
            const first = report.warnings.find((w) => w.level === 'error');
            throw new Error(first?.message || '切分结果异常，已中止');
        }

        await store.saveCorpus(pack);
        state.corpusId = corpusId;
        persistSettings();
        await refreshCorpora();
        closeImportDialog();
        renderManager();
        toast('success', `已切分「${name}」：${report.arcCount} 篇 / ${report.sceneCount} 幕`);
    } catch (err) {
        toast('error', String(err?.message || err));
        $('#sf_imp_hint').text(`导入失败：${err?.message || err}`);
    }
}

/** 把只读的 LoreCodex 书复制一份到自己库；复制完就和导入的书没区别。 */
async function adoptCurrent() {
    if (!isForeignId(state.corpusId)) return;
    const srcId = rawId(state.corpusId);
    const meta = currentCorpusMeta();
    const name = meta?.config?.name || srcId;
    const targetId = /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(srcId) ? srcId : makeCorpusId(name);
    const $btn = $('#sf_adopt');
    $btn.prop('disabled', true).text('复制中…');
    try {
        const pack = await foreign.getCorpus(srcId);
        if (!pack) throw new Error('这本在 LoreCodex 里已经读不到了，刷新一下再看看');
        if (await store.hasCorpus(targetId) && !confirm(`我的书库里已经有「${name}」，用这份副本覆盖吗？`)) {
            $btn.prop('disabled', false).text('转为我的书库');
            return;
        }
        await store.saveCorpus({ ...pack, id: targetId, config: { ...(pack.config || {}), name } });
        state.corpusId = targetId;
        persistSettings();
        await refreshCorpora();
        renderManager();
        toast('success', `已复制到我的书库：${name}`);
    } catch (err) {
        toast('error', String(err?.message || err));
        $btn.prop('disabled', false).text('转为我的书库');
    }
}

async function deleteCurrent() {
    if (!state.corpusId) return;
    if (isForeignId(state.corpusId)) {
        toast('warning', '这本书在 LoreCodex 的书库里，这边只读。要删请去 LoreCodex 删，或者先「转为我的书库」再删副本。');
        return;
    }
    const meta = currentCorpusMeta();
    const label = meta?.config?.name || state.corpusId;
    if (!confirm(`删除书库「${label}」？\n\n只删分幕联动自己库里的这份，不影响 LoreCodex。删除后不可撤销。`)) return;
    await store.deleteCorpus(state.corpusId);
    state.corpusId = '';
    state.pack = null;
    await refreshCorpora();
    renderManager();
    toast('success', `已删除「${label}」`);
}

// ── 聊天记录绑定 ────────────────────────────────────────────────────────────
//
// 一本书可以绑多份聊天记录。楼层 ↔ 幕 只按序号对应：
//   楼层号 = 幕号 - offset（offset 默认 0，也就是「从第 1 幕开始」）
// 所以一份聊天有几层，就只给它覆盖的那几幕建分支按钮。全部逻辑在 lib/bindings.js。

/**
 * 聊天列表：/api/characters/chats 会把每个 .jsonl 都读一遍数条数，不能每次开面板都拉。
 * 缓存 30 秒，按角色卡（avatar）分；`chat_items` 顺手就是楼层数，绑定校验不用再发请求。
 */
const CHAT_LIST_TTL = 30000;
const chatListCache = new Map();

async function getChatList(charName, avatar, { force = false } = {}) {
    const key = String(avatar || charName || '');
    const hit = chatListCache.get(key);
    if (hit?.inflight) return hit.inflight;
    if (!force && hit && Date.now() - hit.at < CHAT_LIST_TTL) return hit.list;
    const ctx = ctxOf();
    const promise = fetch('/api/characters/chats', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ ch_name: charName, avatar_url: avatar || '' }),
    })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
            // 拿不到列表 ≠ 列表是空的：返回 null 让调用方知道「这次不算数」，
            // 否则一次网络抽风就会被当成「聊天文件全没了」而把绑定清光。
            if (!Array.isArray(data)) {
                chatListCache.delete(key);
                return null;
            }
            chatListCache.set(key, { at: Date.now(), list: data });
            return data;
        })
        .catch(() => {
            chatListCache.delete(key);
            return null;
        });
    chatListCache.set(key, { at: 0, list: [], inflight: promise });
    return promise;
}

/** 当前书当前绑定的那一份 */
function currentBinding() {
    return state.corpusId ? bindingsLib.activeOf(state.bindings, state.corpusId) : null;
}

/**
 * 整本书「能导出」的幕（有正文的），只要 node_id 和标题，不拼正文。
 * renderDetail 算过一次就记下来，别处（导出起点、按钮上限）直接复用。
 */
function exportableList(pack = state.pack) {
    if (!pack) return [];
    if (pack === state.pack && Array.isArray(state.exportables)) return state.exportables;
    const list = allScenesOf(pack).filter((s) => s.hasText);
    if (pack === state.pack) state.exportables = list;
    return list;
}

/** 这本书一共几幕「能导出」的（有正文的） */
function exportableScenes(pack = state.pack) {
    return exportableList(pack).length;
}

/**
 * 核对绑定：文件还在不在、楼层数变了没。
 * 不下载聊天，只用列表里的 chat_items —— 这也是原来最亏的一笔（为判断「在不在」整份下载）。
 *
 * 文件被删掉就直接**自动解绑**（用户明确要求）：留着一条「文件不在了」的绑定，
 * 幕列表上全是点不动的死按钮，还不如清掉。列表拉失败（null）不算数，一个字都不动。
 */
async function refreshBindings({ force = false } = {}) {
    const key = state.corpusId;
    const files = key ? bindingsLib.listOf(state.bindings, key) : [];
    let changed = false;
    let removed = [];
    if (files.length) {
        const lists = new Map();
        for (const f of files) {
            const av = f.avatar || '';
            if (!lists.has(av)) lists.set(av, await getChatList(f.charName, f.avatar, { force }));
        }
        const { keep, removed: goneFiles } = bindingsLib.reconcile(files, (f) => lists.get(f.avatar || ''));
        removed = goneFiles;
        if (removed.length) {
            let all = state.bindings;
            for (const name of removed) all = bindingsLib.removeFile(all, key, name);
            state.bindings = all;
            changed = true;
        } else if (keep.some((f, i) => f !== files[i])) {
            state.bindings = { ...state.bindings, [key]: { ...state.bindings[key], files: keep } };
            changed = true;
        }
    }
    state.binding = currentBinding();
    if (changed) persistSettings();
    renderBindingBlock();
    if (removed.length) {
        toast('warning', `聊天文件已删除，已自动解绑：${removed.join('、')}`);
        if ($('#sf_modal').length) renderManager();
    }
    return changed;
}

/** 侧栏那块「聊天记录」：名字 + 对照结论 + 绑定/解绑 */
function renderBindingBlock() {
    const $name = $('#sf_bind_name');
    renderBindingSelect();
    if (!$name.length) return;
    const b = state.binding;
    const scenes = exportableScenes();
    const $cmp = $('#sf_bind_cmp');
    const $unbind = $('#sf_unbind');
    const $bind = $('#sf_bind_do');
    if (!state.corpusId) {
        $name.text('先选一本书').removeClass('is-bad is-gone');
        $cmp.text('').removeClass('is-warn');
        $bind.prop('disabled', true);
        $unbind.prop('disabled', true).addClass('sf-hidden');
        return;
    }
    $bind.prop('disabled', false);
    if (!b) {
        $name.text('未绑定').removeClass('is-bad is-gone');
        $cmp.text('绑了才能在幕列表上建分支').removeClass('is-warn');
        $unbind.addClass('sf-hidden');
        return;
    }
    const count = bindingsLib.listOf(state.bindings, state.corpusId).length;
    const shown = count > 1 ? `${b.fileName}（已绑 ${count} 份）` : b.fileName;
    $name.text(shown).toggleClass('is-gone', !!b.gone);
    if (b.gone) {
        $cmp.text('文件不在了 —— 解绑后重新绑一份').addClass('is-warn');
    } else {
        const cmp = bindingsLib.compareFloors(b, scenes);
        $cmp.text(cmp.text).toggleClass('is-warn', cmp.verdict === 'short' || cmp.verdict === 'long');
    }
    $unbind.removeClass('sf-hidden').prop('disabled', false);
}

/**
 * 绑定确认弹窗。
 *
 * 两档：
 *   · 默认 —— 第 1 楼 = 第 N 幕，之后一层一幕（N 一般就是 1，从书中间导出的才不是）
 *   · 自定义 —— 自己指定「第几楼到第几楼」对应「第几幕到第几幕」。
 *     楼比幕多就按幕数截断（多出来的楼层丢掉）；幕比楼多就只覆盖前面那几幕。
 * 无论选哪档都**不拦**，只把结果写清楚。返回 { floorStart, offset, sceneCount } 或 null。
 */
function confirmBind({ bookName, fileName, charName, floors, scenes, others, prev }) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            $('#sf_bind_dlg').remove();
            $('body').removeClass('sf-dlg-open');
            resolve(val);
        };

        const totalFloors = Math.max(1, Number(floors) || 1);
        const totalScenes = Math.max(1, Number(scenes) || 1);
        // 默认起点沿用上一次的（重新绑同一份文件时别把用户调好的打回第 1 幕）
        const defSceneStart = prev && prev.offset ? Math.min(prev.offset + 1, totalScenes) : 1;
        const defPairs = Math.min(totalFloors, totalScenes - defSceneStart + 1);
        const defSceneEnd = defSceneStart + Math.max(0, defPairs - 1);

        $('#sf_bind_dlg').remove();
        $('body').addClass('sf-dlg-open').append(`
        <div id="sf_bind_dlg" class="sf-modal sf-dlg">
            <div class="sf-modal-box sf-dlg-box">
                <div class="sf-modal-head">
                    <b>绑定当前聊天记录？</b>
                    ${closeBtn('sf_bind_close', '取消')}
                </div>
                <div class="sf-dlg-body">
                    <div class="sf-kv"><span>书库</span><b class="sf-kv-wrap">${esc(bookName)}（${totalScenes} 幕）</b></div>
                    <div class="sf-kv"><span>聊天</span><b class="sf-kv-wrap">${esc(fileName)}（${totalFloors} 层）</b></div>
                    <div class="sf-kv"><span>角色卡</span><b>${esc(charName)}</b></div>
                    <div class="sf-dlg-sec">楼层 ↔ 幕</div>
                    <div class="sf-radios">
                        <label class="sf-radio"><input type="radio" name="sf_bind_mode" value="auto" checked /><span>默认：第 1 楼 = 第 ${defSceneStart} 幕，往后一层一幕</span></label>
                        <label class="sf-radio"><input type="radio" name="sf_bind_mode" value="custom" /><span>自定义范围</span></label>
                    </div>
                    <div id="sf_bind_custom" class="sf-bind-custom is-off">
                        <div class="sf-bind-line">
                            <span>楼层</span>
                            <span class="sf-range-txt">第</span>
                            <input id="sf_bind_f1" class="text_pole sf-range-num" type="number" min="1" max="${totalFloors}" step="1" inputmode="numeric" value="1" />
                            <span class="sf-range-txt">–</span>
                            <input id="sf_bind_f2" class="text_pole sf-range-num" type="number" min="1" max="${totalFloors}" step="1" inputmode="numeric" value="${totalFloors}" />
                            <span class="sf-range-txt">楼</span>
                        </div>
                        <div class="sf-bind-line">
                            <span>对应</span>
                            <span class="sf-range-txt">第</span>
                            <input id="sf_bind_s1" class="text_pole sf-range-num" type="number" min="1" max="${totalScenes}" step="1" inputmode="numeric" value="${defSceneStart}" />
                            <span class="sf-range-txt">–</span>
                            <input id="sf_bind_s2" class="text_pole sf-range-num" type="number" min="1" max="${totalScenes}" step="1" inputmode="numeric" value="${defSceneEnd}" />
                            <span class="sf-range-txt">幕</span>
                        </div>
                    </div>
                    <div id="sf_bind_cmp_live" class="sf-dlg-note"></div>
                    <div class="sf-dlg-hint">一般不用改。默认就是「第 1 楼对第 1 幕」；只有楼层和幕数对不齐、或者从书中间某一段开始，才用自定义。</div>
                    ${others.length ? `<div class="sf-dlg-note is-warn">这份聊天已经绑给《${esc(others.join('》《'))}》，楼层可能对不上。</div>` : ''}
                </div>
                <div class="sf-dlg-foot">
                    <button type="button" id="sf_bind_cancel" class="menu_button">取消</button>
                    <button type="button" id="sf_bind_ok" class="menu_button sf-btn-primary">仍然绑定</button>
                </div>
            </div>
        </div>`);

        const isCustom = () => $('#sf_bind_dlg input[name="sf_bind_mode"]:checked').val() === 'custom';
        const clampNum = (sel, max, fallback) => {
            const n = Number($(sel).val());
            if (!Number.isFinite(n)) return fallback;
            return Math.min(Math.max(1, Math.round(n)), Math.max(1, max));
        };
        /** 当前弹窗里的选择 → { floorStart, offset, sceneCount } */
        const readMap = () => {
            if (!isCustom()) {
                // 默认档不写 sceneCount：覆盖多少幕交给「楼层数」推（尾部自动夹到最后一幕），
                // 这样侧栏的对照文案还是老样子，不会显示成「自定义映射」。
                return { floorStart: 0, offset: defSceneStart - 1, sceneCount: null };
            }
            const f1 = clampNum('#sf_bind_f1', totalFloors, 1);
            const f2 = Math.max(f1, clampNum('#sf_bind_f2', totalFloors, totalFloors));
            const s1 = clampNum('#sf_bind_s1', totalScenes, 1);
            const s2 = Math.max(s1, clampNum('#sf_bind_s2', totalScenes, totalScenes));
            const floorCount = f2 - f1 + 1;
            const sceneWant = s2 - s1 + 1;
            const room = totalScenes - (s1 - 1);
            const pairs = Math.max(0, Math.min(floorCount, sceneWant, room));
            return { floorStart: f1 - 1, offset: s1 - 1, sceneCount: pairs || null, floorCount, sceneWant, room };
        };
        const paint = () => {
            const custom = isCustom();
            $('#sf_bind_custom').toggleClass('is-off', !custom);
            const m = readMap();
            // 默认档 sceneCount 是 null，实际覆盖几幕要问 sceneRange
            const pairs = custom
                ? (m.sceneCount || 0)
                : (() => {
                    const r = bindingsLib.sceneRange({ floors: totalFloors, offset: m.offset }, totalScenes);
                    return r.end - r.start;
                })();
            let text;
            if (!pairs) {
                text = '这个范围对不上，绑上也建不了分支。';
            } else if (!custom) {
                const cmp = bindingsLib.compareFloors({ floors: totalFloors, offset: m.offset, sceneCount: m.sceneCount }, totalScenes);
                text = cmp.text;
            } else {
                const firstFloor = m.floorStart + 1;
                const lastFloor = m.floorStart + pairs;
                const firstScene = m.offset + 1;
                const lastScene = m.offset + pairs;
                text = `第 ${firstFloor}–${lastFloor} 楼 ↔ 第 ${firstScene}–${lastScene} 幕（${pairs} 对）`;
                if (m.floorCount > pairs) text += ` · 多出的 ${m.floorCount - pairs} 层不用`;
                else if (m.sceneWant > pairs) text += ` · 只覆盖前 ${pairs} 幕`;
            }
            $('#sf_bind_cmp_live').text(text).toggleClass('is-warn', !pairs);
        };
        paint();
        /**
         * 四个数字框只收整数，超出范围就夹回来。
         * 放在 change / blur 上：输入中途（先敲个 0、或者正打到一半）不打断用户。
         */
        const clampInputs = () => {
            [
                ['#sf_bind_f1', totalFloors, 1],
                ['#sf_bind_f2', totalFloors, totalFloors],
                ['#sf_bind_s1', totalScenes, defSceneStart],
                ['#sf_bind_s2', totalScenes, defSceneEnd],
            ].forEach(([sel, max, fallback]) => {
                const $in = $(sel);
                const raw = String($in.val() || '').trim();
                if (!raw) {
                    if (String($in.val() || '') !== '') $in.val('');
                    else if (String(fallback) !== String($in.val())) $in.val(fallback);
                    return;
                }
                // 先按数字读：'-3' 去掉符号会变成 3，那就夹不回来了
                const n0 = Number(raw);
                const n = Math.min(
                    Math.max(1, Number.isFinite(n0) ? Math.round(n0) : (Number(raw.replace(/[^0-9]/g, '')) || 1)),
                    Math.max(1, max),
                );
                if (String(n) !== String($in.val())) $in.val(n);
            });
        };
        $('#sf_bind_dlg').on('input change', 'input', paint);
        $('#sf_bind_dlg').on('change blur', '.sf-range-num', () => {
            clampInputs();
            paint();
        });
        $('#sf_bind_dlg').on('change', 'input[name="sf_bind_mode"]', paint);

        $('#sf_bind_close, #sf_bind_cancel').on('click', () => finish(null));
        $('#sf_bind_dlg').on('click', function (e) { if (e.target.id === 'sf_bind_dlg') finish(null); });
        $('#sf_bind_ok').on('click', () => {
            clampInputs();
            const m = readMap();
            finish({ floorStart: m.floorStart, offset: m.offset, sceneCount: m.sceneCount });
        });
    });
}

/**
 * 绑定当前聊天。
 * 默认就是「第 1 楼 = 第 1 幕，往后一层一幕」—— 主流用法（整本导出）点一下就完。
 * 楼层和幕数对不齐、或者聊天开头有几层不是这本书的内容，才在弹窗里切「自定义范围」。
 */
async function bindCurrentChat() {
    if (!state.corpusId) {
        toast('warning', '请先选择书库。');
        return;
    }
    const ctx = ctxOf();
    const chid = ctx.characterId;
    if (chid === undefined || chid === null || chid === '' || !ctx.characters?.[chid]) {
        toast('warning', '请先打开一张角色卡，再绑定聊天记录。');
        return;
    }
    const fileName = String(ctx.chatId || '').replace(/\.jsonl$/i, '').trim();
    if (!fileName || !Array.isArray(ctx.chat) || !ctx.chat.length) {
        toast('warning', '当前没有打开的聊天记录。');
        return;
    }
    const char = ctx.characters[chid];
    const charName = String(char.name || ctx.name2 || 'Character');
    const floors = ctx.chat.length;
    const scenes = exportableScenes();
    const bookName = currentCorpusMeta()?.config?.name || rawId(state.corpusId);

    const others = [];
    for (const [key, book] of Object.entries(state.bindings)) {
        if (key === state.corpusId) continue;
        if (book.files.some((f) => f.fileName === fileName)) {
            const name = state.corpora.find((c) => c.id === key)?.config?.name
                || state.foreignCorpora.find((c) => foreignKey(c.id) === key)?.config?.name
                || key;
            others.push(name);
        }
    }
    // 同一份文件重绑：沿用原来的映射，别把用户调好的又打回默认
    const prev = bindingsLib.listOf(state.bindings, state.corpusId).find((f) => f.fileName === fileName);
    const picked = await confirmBind({
        bookName, fileName, charName, floors, scenes, others, prev,
    });
    if (!picked) return;

    state.bindings = bindingsLib.upsert(state.bindings, state.corpusId, {
        fileName,
        charName,
        avatar: String(char.avatar || ''),
        label: prev?.label || '',
        floors,
        scenes,
        offset: picked.offset,
        floorStart: picked.floorStart,
        sceneCount: picked.sceneCount,
        boundAt: Date.now(),
    });
    persistSettings();
    await refreshBindings();
    renderManager();
    toast('success', `已绑定「${fileName}」`);
}

/** 解绑当前那一份 */
async function unbindCurrentChat() {
    const b = state.binding;
    if (!b) return;
    if (!confirm(`解绑「${b.fileName}」？\n\n只删绑定关系，聊天文件不动。`)) return;
    state.bindings = bindingsLib.removeFile(state.bindings, state.corpusId, b.fileName);
    persistSettings();
    await refreshBindings();
    renderManager();
    toast('success', '已解绑');
}

/** 切换当前绑定的那一份（不自动跳转，省一次 open） */
async function switchBinding(fileName) {
    state.bindings = bindingsLib.setActive(state.bindings, state.corpusId, fileName);
    persistSettings();
    state.binding = currentBinding();
    renderBindingBlock();
    renderManager();
}

/**
 * 忙的那一层遮罩：把整页盖住（模糊 + 不可点），正中间一块板子写正在干什么。
 *
 * 导出 / 建分支中间有几百毫秒到几秒是「半个状态」：文件已经写进去了但页面还没切过去。
 * 这时候用户去点别的书库、点删除、再点一次导出，都会踩到半截的上下文。
 * 所以直接盖住 —— 位置固定在视口正中，不随页面滚动，鼠标/触摸全被它吃掉。
 */
function showBusy(text, title = '') {
    const $old = $('#sf_busy');
    // 同一次操作里会连着换几句提示，别每次都拆了重搭（会闪）
    if ($old.length) {
        $old.find('.sf-busy-text').text(text);
        if (title) $old.find('.sf-busy-title').text(title).toggleClass('sf-hidden', !title);
        return;
    }
    $('body').addClass('sf-busy-open').append(
        `<div id="sf_busy" class="sf-busy" role="alertdialog" aria-busy="true" aria-live="polite">
            <div class="sf-busy-box">
                <span class="sf-spinner" aria-hidden="true"></span>
                <span class="sf-busy-lines">
                    <b class="sf-busy-title${title ? '' : ' sf-hidden'}">${esc(title)}</b>
                    <span class="sf-busy-text">${esc(text)}</span>
                </span>
            </div>
        </div>`,
    );
}

function hideBusy() {
    $('#sf_busy').remove();
    $('body').removeClass('sf-busy-open');
}
// ── 导出 / 建分支 ───────────────────────────────────────────────────────────
//
// 三条入口共用同一套写盘逻辑：
//   侧栏「导出到聊天记录」/ 管理器底部的「导出到聊天记录」 → runExport()
//   幕列表每行的 ⤓、正文面板的 ⤓                        → exportUpTo(scene)
//
// 只有「从第 1 幕起的一段」才记成绑定 —— 只有这种「第 i 幕 = 第 i 层」才成立。
// 章节范围从第 5 章起导出的那份，楼层是 0..N，跟幕号对不上，绑了就是错位。

function bookNameNow() {
    return currentCorpusMeta()?.config?.name || rawId(state.corpusId) || '未命名书库';
}

/** 这份角色卡名下已经用掉的聊天文件名（重名会被 force 覆盖，先避开） */
async function takenChatNames(charName, avatar) {
    const list = await getChatList(charName, avatar);
    return new Set((Array.isArray(list) ? list : []).map((c) => String(c.file_id || '')));
}

/** 幕 → 聊天消息数组 */
function buildChatMessages(scenes, charName, now, titleMode) {
    return scenes.map((s, i) => ({
        name: charName,
        is_user: false,
        is_system: false,
        send_date: new Date(now + i * 1000).toISOString(),
        mes: floorText(s, titleMode),
        extra: {},
    }));
}

/**
 * 写一份聊天文件，写完回读确认。
 * 头部照 ST 自己的 saveChat 写：user_name / character_name 固定 'unused'，
 * chat_metadata.integrity 必须自带一个 uuid，否则 ST 载入后会重新生成并报完整性告警。
 * metadata 用来继承源聊天的设置（建分支时要带上，不然新分支会丢世界书 / 作者注释）。
 */
async function writeChat({ charName, avatar, fileName, messages, metadata = null }) {
    const header = {
        chat_metadata: { ...(metadata || {}), integrity: uuidv4() },
        user_name: 'unused',
        character_name: 'unused',
    };
    const resp = await fetch('/api/chats/save', {
        method: 'POST',
        headers: ctxOf().getRequestHeaders(),
        body: JSON.stringify({
            ch_name: charName,
            file_name: fileName,
            chat: [header, ...messages],
            avatar_url: avatar,
            force: true,
        }),
    });
    if (!resp.ok) throw new Error(`保存聊天失败（HTTP ${resp.status}）`);

    // 落盘后回读确认，避免带着一个读不到的聊天去切页
    const check = await fetch('/api/chats/get', {
        method: 'POST',
        headers: ctxOf().getRequestHeaders(),
        body: JSON.stringify({ ch_name: charName, file_name: fileName, avatar_url: avatar }),
    });
    const data = await check.json();
    if (!Array.isArray(data) || data.length !== messages.length + 1) {
        throw new Error(`聊天文件写入后回读异常（期望 ${messages.length + 1} 行，实际 ${Array.isArray(data) ? data.length : '无法读取'}）`);
    }

    // 新文件已经进列表了，把缓存也补上，别为了一次导出再整目录扫一遍
    const key = String(avatar || charName || '');
    const hit = chatListCache.get(key);
    if (hit && !hit.inflight) {
        hit.list = [{ file_id: fileName, chat_items: messages.length }, ...(hit.list || [])];
        hit.at = Date.now();
    }
    return true;
}

/** 在一串幕里找 scene 的下标：先认 node_id，老数据退化成「标题 + 字数」，最后只认标题 */
function indexOfScene(list, scene) {
    if (!scene) return -1;
    const same = (a) => (a.nodeId != null && scene.nodeId != null
        ? String(a.nodeId) === String(scene.nodeId)
        : a.title === scene.title && a.chars === scene.chars);
    let at = list.findIndex(same);
    if (at < 0) at = list.findIndex((a) => a.title === scene.title);
    return at;
}

/**
 * 导出核心：写盘 → 自动绑定 → 直接打开。
 * 绑定记的是「这份文件第 0 层 = 这本书第 offset 幕」，所以 offset 必须跟着一起存，
 * 不然章节范围不从第 1 章起的导出，楼层号和幕号就错开了。
 */
async function exportScenes({ scenes, titleMode, label, bind, offset = 0, openAfter }) {
    const ctx = ctxOf();
    const chid = ctx.characterId;
    if (chid === undefined || chid === null || chid === '' || !ctx.characters?.[chid]) {
        toast('warning', '请先打开一张角色卡，再导出幕到聊天记录。');
        return null;
    }
    if (!scenes.length) {
        toast('warning', '这个范围内没有可导出的幕。');
        return null;
    }
    const char = ctx.characters[chid];
    const charName = String(char.name || ctx.name2 || 'Character');
    const now = Date.now();
    const fileName = bindingsLib.uniqueName(
        bindingsLib.exportFileName(bookNameNow(), label, humanizedDateTime(now)),
        await takenChatNames(charName, char.avatar),
    );
    const messages = buildChatMessages(scenes, charName, now, titleMode);

    showBusy(`正在写入 ${messages.length} 层…`, '导出到聊天记录');
    try {
        await writeChat({ charName, avatar: char.avatar, fileName, messages });

        if (bind && state.corpusId) {
            state.bindings = bindingsLib.upsert(state.bindings, state.corpusId, {
                fileName,
                charName,
                avatar: String(char.avatar || ''),
                label,
                floors: messages.length,
                scenes: exportableScenes(),
                offset,
                boundAt: now,
            });
            persistSettings();
            state.binding = currentBinding();
        }

        if (openAfter) {
            // 先把管理面板收掉：不然聊天切过去了，用户眼里还是那块盖住半个屏幕的弹窗
            closeManager();
            showBusy('正在打开新聊天…', '导出到聊天记录');
            await ctx.openCharacterChat(fileName);
            const loaded = ctxOf().chat?.length ?? 0;
            if (loaded !== messages.length) {
                throw new Error(`聊天已生成「${fileName}」，但自动切换后只载入 ${loaded}/${messages.length} 层，请在聊天列表里手动打开它`);
            }
        }

        const done = `已导入 ${messages.length} 幕到「${fileName}」`;
        $('#sf_status').text(done);
        toast('success', done);
        return fileName;
    } catch (err) {
        $('#sf_status').text(`导出失败：${err?.message || err}`);
        toast('error', String(err?.message || err));
        return null;
    } finally {
        hideBusy();
        renderBindingBlock();
        if ($('#sf_modal').length) renderDetail();
    }
}

/**
 * 导出到聊天记录。
 * 首页和管理面板都只留这一颗按钮，范围 / 分卷 / 楼层标题全在确认页里选。
 */
async function runExport() {
    if (!state.corpusId) {
        toast('warning', '请先选择书库。');
        return;
    }
    const pack = state.pack
        || (isForeignId(state.corpusId) ? await foreign.getCorpus(rawId(state.corpusId)) : await store.getCorpus(state.corpusId));
    if (!pack) {
        toast('warning', '书库读取失败，刷新页面再试。');
        return;
    }
    // 兜底读出来的书也记到 state 上：导出后写绑定要拿它算「能导出几幕」
    state.pack = pack;
    const picked = await openExportDialog(pack);
    if (!picked) return;

    // 确认页里选的设置就是新的导出设置，两边（首页 / 管理面板）共用
    state.scope = picked.scope;
    state.exportFrom = picked.from;
    state.exportTo = picked.to;
    state.titleMode = picked.titleMode;
    persistSettings();

    if (picked.action === 'insert') {
        await runInsert(pack, picked);
        return;
    }

    // 确认页确认后再按需加载正文数据
    await ensurePackTexts(pack);
    // 先筛后拼：只有真要写进聊天的那几幕才拼正文（以前整卷拼一遍再筛）
    const scenes = filterBySceneRange(flattenScenes(pack, picked.scope, { withText: false }), picked.from, picked.to)
        .filter((s) => s.hasText);
    if (!scenes.length) {
        toast('warning', '这个范围内没有可导出的幕。');
        return;
    }
    // 这段幕从整本的第几幕起 —— 记进 offset，楼层号 = 幕号 - offset。
    // 从第 1 幕起导出时 offset 就是 0，和以前一模一样。
    const all = exportableList(pack);
    const start = indexOfScene(all, scenes[0]);
    const bind = start >= 0;
    const offset = bind ? start : 0;
    const label = bind
        ? bindingsLib.rangeLabel(offset + 1, offset + scenes.length, all.length, sceneDisplayName(scenes[scenes.length - 1], picked.titleMode))
        : '';

    // 确认页里选的设置已经写回 state：侧栏那行数字、管理面板的列表都跟着换
    renderPanelMeta();
    if ($('#sf_modal').length) renderDetail();
    await exportScenes({ scenes, titleMode: picked.titleMode, label, bind, offset, openAfter: true });
}

/**
 * 导出确认页：分卷 / 幕范围 / 楼层标题 / 预览，全在这一页里定。
 *
 * 返回 { action: 'export' | 'insert', scope, from, to, titleMode } 或 null（取消）。
 */
function openExportDialog(packArg = null) {
    return new Promise((resolve) => {
        const ctx = ctxOf();
        const chid = ctx.characterId;
        const char = chid === undefined || chid === null || chid === '' ? null : ctx.characters?.[chid];
        if (!char) {
            toast('warning', '请先打开一张角色卡，再导出幕到聊天记录。');
            resolve(null);
            return;
        }
        const pack = packArg || state.pack;
        if (!pack) {
            toast('warning', '书库还没读完，稍等一下再试。');
            resolve(null);
            return;
        }

        const charName = String(char.name || ctx.name2 || 'Character');
        const vols = listVolumes(pack);
        const all = exportableList(pack);
        const maxSceneCount = () => Math.max(1, flattenScenes(pack, draft.scope, { withText: false }).length);
        const draft = {
            scope: state.scope,
            from: state.exportFrom,
            to: state.exportTo,
            mode: state.titleMode,
        };
        const volOpts = ['<option value="">全部（整本书库）</option>']
            .concat(vols.map((v) => `<option value="${esc(v)}"${v === draft.scope ? ' selected' : ''}>${esc(v)}</option>`))
            .join('');
        const radios = TITLE_MODES
            .map((m) => `<label class="sf-radio"><input type="radio" name="sf_exp_title" value="${esc(m.id)}"${m.id === draft.mode ? ' checked' : ''} /><span>${esc(m.name)}</span></label>`)
            .join('');

        let done = false;
        let timer = 0;
        const finish = (val) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            $('#sf_export_dlg').remove();
            $('body').removeClass('sf-dlg-open');
            resolve(val);
        };

        $('#sf_export_dlg').remove();
        $('body').addClass('sf-dlg-open').append(`
        <div id="sf_export_dlg" class="sf-modal sf-dlg">
            <div class="sf-modal-box sf-dlg-box sf-exp-box">
                <div class="sf-modal-head">
                    <b>导出到聊天记录</b>
                    ${closeBtn('sf_exp_close', '取消')}
                </div>
                <div class="sf-dlg-body">
                    <div class="sf-kv"><span>书库</span><b class="sf-kv-wrap">${esc(bookNameNow())}</b></div>
                    <div class="sf-kv"><span>角色卡</span><b>${esc(charName)}</b></div>
                    <div class="sf-dlg-sec">导出范围</div>
                    <label class="sf-exp-field">分卷
                        <select id="sf_exp_scope" class="text_pole">${volOpts}</select>
                    </label>
                    <div class="sf-exp-field">
                        <span>幕范围</span>
                        <div class="sf-exp-range">
                            <span class="sf-range-txt">第</span>
                            <input id="sf_exp_from" class="text_pole sf-range-num" type="number" min="1" max="${all.length || 9999}" step="1" inputmode="numeric" placeholder="起" value="${esc(draft.from)}" />
                            <span class="sf-range-txt">–</span>
                            <input id="sf_exp_to" class="text_pole sf-range-num" type="number" min="1" max="${all.length || 9999}" step="1" inputmode="numeric" placeholder="末" value="${esc(draft.to)}" />
                            <span class="sf-range-txt">幕</span>
                            <button type="button" id="sf_exp_all" class="menu_button sf-btn-sm">全部</button>
                        </div>
                    </div>
                    <div class="sf-dlg-sec">楼层标题</div>
                    <div class="sf-radios">${radios}</div>
                    <div class="sf-dlg-sec">预览</div>
                    <div class="sf-kv"><span>范围</span><b class="sf-kv-wrap" id="sf_exp_span"></b></div>
                    <div class="sf-kv"><span>将写入</span><b id="sf_exp_count"></b></div>
                    <div class="sf-kv"><span>新文件</span><b class="sf-kv-wrap" id="sf_exp_file"></b></div>
                    <div id="sf_exp_note" class="sf-dlg-note"></div>
                </div>
                <div class="sf-dlg-foot">
                    <button type="button" id="sf_exp_cancel" class="menu_button">取消</button>
                    <button type="button" id="sf_exp_insert" class="menu_button">插入</button>
                    <button type="button" id="sf_exp_ok" class="menu_button sf-btn-primary">导出</button>
                </div>
            </div>
        </div>`);

        /** 把输入框里的值读回 draft（只留数字，空 = 不限） */
        const readDraft = () => {
            draft.scope = String($('#sf_exp_scope').val() || '');
            draft.from = String($('#sf_exp_from').val() || '').replace(/[^0-9]/g, '');
            draft.to = String($('#sf_exp_to').val() || '').replace(/[^0-9]/g, '');
            const m = $('#sf_export_dlg input[name="sf_exp_title"]:checked').val();
            if (TITLE_MODES.some((x) => x.id === m)) draft.mode = m;
        };

        /** 预览：范围、层数、字数、文件名、绑不绑定，全在这里算一遍 */
        const paint = () => {
            readDraft();
            const maxSc = maxSceneCount();
            $('#sf_exp_from, #sf_exp_to').attr('max', maxSc);
            let f = Number(draft.from) || 0;
            let t = Number(draft.to) || 0;
            if (f && t && f > t) [f, t] = [t, f];   // 起止写反了也不拦，按小的到大的算
            const picked = filterBySceneRange(flattenScenes(pack, draft.scope, { withText: false }), f, t)
                .filter((s) => s.hasText);
            const chars = picked.reduce((n, s) => n + (Number(s.chars) || 0), 0);
            const start = picked.length ? indexOfScene(all, picked[0]) : -1;
            const label = picked.length && start >= 0
                ? bindingsLib.rangeLabel(start + 1, start + picked.length, all.length, sceneDisplayName(picked[picked.length - 1], draft.mode))
                : '';

            const scopeText = [draft.scope || '全书', f || t ? `第 ${f || '1'}–${t || '末'} 幕` : '全部幕'].join(' · ');
            $('#sf_exp_span').text(picked.length
                ? `${scopeText} · 第 ${start + 1}–${start + picked.length} 幕 / 全书 ${all.length} 幕`
                : `${scopeText} · 没有可导出的幕`);
            $('#sf_exp_count').text(picked.length ? `${picked.length} 层 · ${fmtChars(chars)}` : '—');
            $('#sf_exp_file').text(picked.length ? bindingsLib.exportFileName(bookNameNow(), label, humanizedDateTime(Date.now())) : '—');
            $('#sf_exp_note')
                .text(picked.length
                    ? (start >= 0
                        ? `导出后自动绑给这本书（起始第 ${start + 1} 幕），并切到这份新聊天；点「插入」可插入到当前聊天指定楼层下方。`
                        : '找不到这一段在整本书里的位置，导完不会绑定成对照表。')
                    : '换个分卷或清掉幕范围再试。')
                .toggleClass('is-warn', !picked.length || start < 0);
            $('#sf_exp_ok, #sf_exp_insert').prop('disabled', !picked.length);
        };

        /**
         * 只留整数、夹在 1..maxSc 之间。
         * 放在 change / blur 上做：输入中途（先敲个 0、或者正打到一半）不打断用户。
         */
        const clampExp = () => {
            readDraft();
            const maxSc = maxSceneCount();
            for (const sel of ['#sf_exp_from', '#sf_exp_to']) {
                const $in = $(sel);
                const raw = String($in.val() || '').trim();
                if (!raw) {
                    if (String($in.val() || '') !== '') $in.val('');
                    continue;
                }
                const n0 = Number(raw);
                const n = Math.min(
                    Math.max(1, Number.isFinite(n0) ? Math.round(n0) : (Number(raw.replace(/[^0-9]/g, '')) || 1)),
                    maxSc,
                );
                if (String(n) !== String($in.val())) $in.val(n);
            }
        };

        paint();
        $('#sf_exp_scope').on('change', paint);
        $('#sf_exp_all').on('click', () => {
            $('#sf_exp_from').val('');
            $('#sf_exp_to').val('');
            paint();
        });
        // 敲数字时防抖：整本书拍一遍虽然快，也没必要每一下都算
        $('#sf_exp_from, #sf_exp_to').on('input', () => {
            clearTimeout(timer);
            timer = setTimeout(paint, 180);
        });
        $('#sf_exp_from, #sf_exp_to').on('change blur', () => {
            clearTimeout(timer);
            clampExp();
            paint();
        });
        $('#sf_export_dlg').on('change', 'input[name="sf_exp_title"]', paint);

        $('#sf_exp_close, #sf_exp_cancel').on('click', () => finish(null));
        $('#sf_export_dlg').on('click', function (e) { if (e.target.id === 'sf_export_dlg') finish(null); });
        const submit = (action) => {
            clampExp();
            readDraft();
            let f = Number(draft.from) || 0;
            let t = Number(draft.to) || 0;
            if (f && t && f > t) [f, t] = [t, f];
            finish({
                action,
                scope: draft.scope,
                from: f ? String(f) : '',
                to: t ? String(t) : '',
                titleMode: draft.mode,
            });
        };
        $('#sf_exp_ok').on('click', () => submit('export'));
        $('#sf_exp_insert').on('click', () => submit('insert'));
    });
}

/**
 * 插入确认弹窗：默认获取当前聊天最后一个楼层并提示在其下方插入，
 * 允许用户调整目标楼层、起始幕与末尾幕，不阻塞提交。
 */
function confirmInsert(pack, picked) {
    return new Promise((resolve) => {
        const ctx = ctxOf();
        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        const maxFloor = chat.length - 1;
        const chatName = String(ctx.chatId || (ctx.groupId ? '当前群聊' : '当前聊天')).replace(/\.jsonl$/i, '');
        const volList = flattenScenes(pack, picked.scope, { withText: false });
        const maxSc = Math.max(1, volList.length);
        const all = exportableList(pack);

        let floor = maxFloor;
        let fromVal = Number(picked.from) || 1;
        let toVal = Number(picked.to) || volList.length;
        if (fromVal > toVal) [fromVal, toVal] = [toVal, fromVal];

        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            $('#sf_insert_dlg').remove();
            $('body').removeClass('sf-dlg-open');
            resolve(val);
        };

        // 后台预加载正文，不阻塞用户直接点击确认插入；加载完若正在看起始/结束幕预览则自动刷新
        void ensurePackTexts(pack).then(() => {
            if (!done && $('#sf_ins_prev_mode').val() !== 'floor') readAndPaint();
        });

        $('#sf_insert_dlg').remove();
        $('body').addClass('sf-dlg-open').append(`
        <div id="sf_insert_dlg" class="sf-modal sf-dlg">
            <div class="sf-modal-box sf-dlg-box">
                <div class="sf-modal-head">
                    <b id="sf_ins_head">插入到当前聊天记录</b>
                    ${closeBtn('sf_ins_close', '取消')}
                </div>
                <div class="sf-dlg-body">
                    <div class="sf-kv"><span>当前聊天</span><b class="sf-kv-wrap">${esc(chatName)}（共 ${chat.length} 层）</b></div>
                    <div class="sf-exp-field">
                        <span>目标楼层</span>
                        <div class="sf-exp-range">
                            <span class="sf-range-txt">第</span>
                            <input id="sf_ins_floor" class="text_pole sf-range-num" type="number" min="-1" max="${maxFloor}" step="1" inputmode="numeric" value="${floor}" />
                            <span class="sf-range-txt">楼下方</span>
                            <button type="button" id="sf_ins_last" class="menu_button sf-btn-sm">末尾楼层</button>
                        </div>
                    </div>
                    <div class="sf-exp-field">
                        <span>幕范围</span>
                        <div class="sf-exp-range">
                            <span class="sf-range-txt">第</span>
                            <input id="sf_ins_from" class="text_pole sf-range-num" type="number" min="1" max="${maxSc}" step="1" inputmode="numeric" value="${fromVal}" />
                            <span class="sf-range-txt">–</span>
                            <input id="sf_ins_to" class="text_pole sf-range-num" type="number" min="1" max="${maxSc}" step="1" inputmode="numeric" value="${toVal}" />
                            <span class="sf-range-txt">幕</span>
                            <button type="button" id="sf_ins_all" class="menu_button sf-btn-sm">全部</button>
                        </div>
                    </div>
                    <div class="sf-dlg-sec">插入确认</div>
                    <div class="sf-kv"><span>插入位置</span><b id="sf_ins_pos"></b></div>
                    <div class="sf-kv"><span>起始与结束幕</span><b class="sf-kv-wrap" id="sf_ins_range"></b></div>
                    <div class="sf-dlg-sec sf-ins-prev-head">
                        <span id="sf_ins_prev_title">目标楼层的消息</span>
                        <select id="sf_ins_prev_mode" class="text_pole sf-ins-prev-sel" aria-label="切换预览内容">
                            <option value="floor">目标楼层消息</option>
                            <option value="start">起始幕原文</option>
                            <option value="end">结束幕原文</option>
                        </select>
                    </div>
                    <div id="sf_ins_prev" class="sf-br-prev is-empty"></div>
                </div>
                <div class="sf-dlg-foot">
                    <button type="button" id="sf_ins_cancel" class="menu_button">取消</button>
                    <button type="button" id="sf_ins_ok" class="menu_button sf-btn-primary">确认插入</button>
                </div>
            </div>
        </div>`);

        const renderPreviewBox = (text, emptyMsg) => {
            const $p = $('#sf_ins_prev');
            if (!$p.length) return;
            const body = String(text || '').trim();
            if (!body) {
                $p.addClass('is-empty').html(esc(emptyMsg));
                return;
            }
            const long = body.length > 400;
            $p.removeClass('is-empty').html(
                `<div class="sf-br-text${long ? ' is-clamped' : ''}">${esc(body)}</div>`
                + (long ? '<button type="button" class="sf-br-more">展开全部</button>' : ''),
            );
            $p.find('.sf-br-more').on('click', function () {
                $p.find('.sf-br-text').removeClass('is-clamped');
                $(this).remove();
            });
        };

        const paintPreview = (f, scenes, firstLabel, lastLabel) => {
            const mode = String($('#sf_ins_prev_mode').val() || 'floor');
            const $sel = $('#sf_ins_prev_mode');
            $sel.find('option[value="floor"]').text(f >= 0 ? `第 ${f} 楼消息` : '聊天开头位置');
            $sel.find('option[value="start"]').text(`起始幕原文 · ${firstLabel}`);
            $sel.find('option[value="end"]').text(`结束幕原文 · ${lastLabel}`);

            if (mode === 'floor') {
                if (f < 0 || !chat.length) {
                    $('#sf_ins_prev_title').text('插入位置说明');
                    renderPreviewBox('将在聊天最开头（第 0 楼上方）插入，不覆盖任何已有楼层。', '');
                    return;
                }
                $('#sf_ins_prev_title').text(`第 ${f} 楼的消息（将在其下方插入）`);
                renderPreviewBox(chat[f]?.mes, '这一楼是空的。');
                return;
            }

            const isStart = mode === 'start';
            const targetScene = scenes.length ? (isStart ? scenes[0] : scenes[scenes.length - 1]) : null;
            $('#sf_ins_prev_title').text(isStart ? `起始幕原文 · ${firstLabel}` : `结束幕原文 · ${lastLabel}`);
            if (!targetScene) {
                renderPreviewBox('', '当前范围内没有可预览的幕。');
                return;
            }
            if (pack._textsLoaded === false) {
                renderPreviewBox('', '⟳ 正在读取正文…');
                return;
            }
            renderPreviewBox(sceneTextOf(targetScene), '这一幕正文为空。');
        };

        const readAndPaint = () => {
            const rawF = Number($('#sf_ins_floor').val());
            floor = Number.isFinite(rawF) ? Math.min(Math.max(-1, Math.round(rawF)), maxFloor) : maxFloor;
            let f = Number($('#sf_ins_from').val()) || 1;
            let t = Number($('#sf_ins_to').val()) || maxSc;
            f = Math.min(Math.max(1, Math.round(f)), maxSc);
            t = Math.min(Math.max(1, Math.round(t)), maxSc);
            if (f > t) [f, t] = [t, f];

            const scenes = filterBySceneRange(volList, f, t).filter((s) => s.hasText);
            const chars = scenes.reduce((n, s) => n + (Number(s.chars) || 0), 0);
            const firstIdx = scenes.length ? indexOfScene(all, scenes[0]) : -1;
            const lastIdx = scenes.length ? indexOfScene(all, scenes[scenes.length - 1]) : -1;
            const firstLabel = scenes.length
                ? `第 ${firstIdx >= 0 ? firstIdx + 1 : f} 幕（${scenes[0].title}）`
                : `第 ${f} 幕`;
            const lastLabel = scenes.length
                ? `第 ${lastIdx >= 0 ? lastIdx + 1 : t} 幕（${scenes[scenes.length - 1].title}）`
                : `第 ${t} 幕`;

            $('#sf_ins_head').text(floor >= 0 ? `在第 ${floor} 楼下方插入？` : '在聊天开头插入？');
            $('#sf_ins_pos').text(scenes.length
                ? (floor >= 0
                    ? `第 ${floor} 楼下方 → 新增第 ${floor + 1}–${floor + scenes.length} 楼`
                    : `聊天开头 → 新增第 0–${scenes.length - 1} 楼`)
                : '无可插入的幕');
            $('#sf_ins_range').text(scenes.length
                ? `${firstLabel} → ${lastLabel}（共 ${scenes.length} 幕 · ${fmtChars(chars)}）`
                : '该范围内没有带正文的幕');
            $('#sf_ins_ok').prop('disabled', !scenes.length);
            paintPreview(floor, scenes, firstLabel, lastLabel);
            return { floor, from: f, to: t };
        };

        readAndPaint();
        $('#sf_ins_floor, #sf_ins_from, #sf_ins_to').on('input change', readAndPaint);
        $('#sf_ins_prev_mode').on('change', readAndPaint);
        $('#sf_ins_last').on('click', () => {
            $('#sf_ins_floor').val(maxFloor);
            readAndPaint();
        });
        $('#sf_ins_all').on('click', () => {
            $('#sf_ins_from').val(1);
            $('#sf_ins_to').val(maxSc);
            readAndPaint();
        });
        $('#sf_ins_close, #sf_ins_cancel').on('click', () => finish(null));
        $('#sf_insert_dlg').on('click', function (e) { if (e.target.id === 'sf_insert_dlg') finish(null); });
        $('#sf_ins_ok').on('click', () => {
            const res = readAndPaint();
            $('#sf_ins_floor').val(res.floor);
            $('#sf_ins_from').val(res.from);
            $('#sf_ins_to').val(res.to);
            finish(res);
        });
    });
}

async function runInsert(pack, picked) {
    const ctx = ctxOf();
    if (!ctx.chatId || !Array.isArray(ctx.chat)) {
        toast('warning', '请先打开一份聊天记录，再插入幕。');
        return;
    }
    const confirmed = await confirmInsert(pack, picked);
    if (!confirmed) return;

    showBusy('正在准备正文…', '插入到聊天记录');
    try {
        await ensurePackTexts(pack);
        const scenes = filterBySceneRange(flattenScenes(pack, picked.scope, { withText: false }), confirmed.from, confirmed.to)
            .filter((s) => s.hasText);
        if (!scenes.length) {
            toast('warning', '这个范围内没有可插入的幕。');
            return;
        }
        const chid = ctx.characterId;
        const char = chid === undefined || chid === null || chid === '' ? null : ctx.characters?.[chid];
        const charName = String(char?.name || ctx.name2 || 'Character');
        const messages = buildChatMessages(scenes, charName, Date.now(), picked.titleMode);

        const curCtx = ctxOf();
        const insertAt = Math.min(Math.max(0, confirmed.floor + 1), curCtx.chat.length);
        curCtx.chat.splice(insertAt, 0, ...messages);
        showBusy(`正在写入 ${messages.length} 层…`, '插入到聊天记录');
        await curCtx.saveChat();
        closeManager();
        await curCtx.reloadCurrentChat?.();

        const msg = confirmed.floor >= 0
            ? `已在第 ${confirmed.floor} 楼下方插入 ${messages.length} 幕`
            : `已在聊天开头插入 ${messages.length} 幕`;
        $('#sf_status').text(msg);
        toast('success', msg);
    } catch (err) {
        $('#sf_status').text(`插入失败：${err?.message || err}`);
        toast('error', `插入失败：${err?.message || err}`);
    } finally {
        hideBusy();
        renderBindingBlock();
        if ($('#sf_modal').length) renderDetail();
    }
}

/**
 * 每幕导出：第 1 幕 → 这一幕（含），跳过没正文的幕。
 * 忽略分卷 / 章节范围 —— 文件名里的「1-42幕」说的就是整本书的第 1 到第 42 幕。
 */
async function exportUpTo(scene) {
    if (!scene || !scene.hasText) {
        toast('warning', '这一幕没有正文，没法导出。');
        return;
    }
    if (!state.corpusId) {
        toast('warning', '请先选择书库。');
        return;
    }
    const pack = state.pack;
    if (!pack) {
        toast('warning', '书库还没读完，稍等一下再试。');
        return;
    }
    await ensurePackTexts(pack);
    // 按整本书数，跟当前筛选无关：从第 0 幕一直切到这一幕为止
    const all = exportableList(pack);
    const at = indexOfScene(all, scene);
    if (at < 0) {
        toast('warning', '书库结构变了，找不到这一幕，刷新页面再试。');
        return;
    }
    const scenes = flattenScenes(pack, '', { withText: false }).filter((s) => s.hasText).slice(0, at + 1);
    if (!scenes.length) {
        toast('warning', '这一幕之前没有可导出的幕。');
        return;
    }
    const label = bindingsLib.rangeLabel(1, scenes.length, all.length, sceneDisplayName(scenes[scenes.length - 1], state.titleMode));
    const rangeText = label === '全部'
        ? `导出全部 ${scenes.length} 幕？`
        : `导出第 1 – ${scenes.length} 幕？`;
    const picked = await confirmExport({ scenes, label, rangeText, bind: true, offset: 0, total: all.length, titleMode: state.titleMode });
    if (!picked) return;
    state.titleMode = picked.titleMode;
    persistSettings();
    await exportScenes({ scenes, titleMode: picked.titleMode, label, bind: true, offset: 0, openAfter: true });
}

/**
 * 导出确认弹窗。
 * 楼层标题三档默认取当前设置；在这里改了会写回设置，免得两处对不上。
 * 返回 { titleMode } 或 null（取消）。
 */
function confirmExport({ scenes, label, rangeText, bind, offset = 0, total = 0, titleMode = state.titleMode }) {
    return new Promise((resolve) => {
        const ctx = ctxOf();
        const chid = ctx.characterId;
        const char = chid === undefined || chid === null || chid === '' ? null : ctx.characters?.[chid];
        if (!char) {
            toast('warning', '请先打开一张角色卡，再导出幕到聊天记录。');
            resolve(null);
            return;
        }
        const charName = String(char.name || ctx.name2 || 'Character');
        const chars = scenes.reduce((n, s) => n + (Number(s.chars) || 0), 0);
        const fileName = bindingsLib.exportFileName(bookNameNow(), label, humanizedDateTime(Date.now()));
        const radios = TITLE_MODES.map((m) => `<label class="sf-radio"><input type="radio" name="sf_exp_title" value="${esc(m.id)}"${m.id === titleMode ? ' checked' : ''} /><span>${esc(m.name)}</span></label>`).join('');
        const span = total
            ? `第 ${offset + 1}–${offset + scenes.length} 幕 / 全书 ${total} 幕`
            : `${scenes.length} 幕`;
        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            $('#sf_export_dlg').remove();
            $('body').removeClass('sf-dlg-open');
            resolve(val);
        };

        $('#sf_export_dlg').remove();
        $('body').addClass('sf-dlg-open').append(`
        <div id="sf_export_dlg" class="sf-modal sf-dlg">
            <div class="sf-modal-box sf-dlg-box">
                <div class="sf-modal-head">
                    <b>${esc(rangeText)}</b>
                    ${closeBtn('sf_exp_close', '取消')}
                </div>
                <div class="sf-dlg-body">
                    <div class="sf-kv"><span>书库</span><b>${esc(bookNameNow())}</b></div>
                    <div class="sf-kv"><span>角色卡</span><b>${esc(charName)}</b></div>
                    <div class="sf-kv"><span>范围</span><b class="sf-kv-wrap">${esc(span)}</b></div>
                    <div class="sf-kv"><span>将写入</span><b>${scenes.length} 层 · ${fmtChars(chars)}</b></div>
                    <div class="sf-kv"><span>新文件</span><b class="sf-kv-wrap">${esc(fileName)}</b></div>
                    <div class="sf-dlg-sec">楼层标题</div>
                    <div class="sf-radios">${radios}</div>
                    ${bind
                        ? `<div class="sf-dlg-note">导出后自动绑给这本书（起始第 ${offset + 1} 幕），并切到这份新聊天。</div>`
                        : '<div class="sf-dlg-note is-warn">找不到这一段在整本书里的位置，导完不会绑定成对照表。</div>'}
                </div>
                <div class="sf-dlg-foot">
                    <button type="button" id="sf_exp_cancel" class="menu_button">取消</button>
                    <button type="button" id="sf_exp_ok" class="menu_button sf-btn-primary">导出</button>
                </div>
            </div>
        </div>`);

        $('#sf_exp_close, #sf_exp_cancel').on('click', () => finish(null));
        $('#sf_export_dlg').on('click', function (e) { if (e.target.id === 'sf_export_dlg') finish(null); });
        $('#sf_exp_ok').on('click', () => {
            const mode = String($('#sf_export_dlg input[name="sf_exp_title"]:checked').val() || titleMode);
            finish({ titleMode: TITLE_MODES.some((m) => m.id === mode) ? mode : 'none' });
        });
    });
}

/** 幕号（0 基，整本） → 那一幕（先在当前列表里找，找不到再从整本书里取） */
function sceneAtSceneIndex(si) {
    const hit = (state.exportSet || []).find((s) => sceneIndexOf(s, -1) === si);
    if (hit) return hit;
    const all = state.exportables || [];
    return all[si] || null;
}

/**
 * 建分支确认弹窗：一打开就去下载真实楼层，但**按钮不挡**。
 * 用户不想等就点「新建分支」，这时直接 abort 掉下载 —— 建分支本来也不用这份数据。
 * 返回 true（确认）/ false（取消）。
 */
function confirmBranch(sceneNo, floor, scene) {
    return new Promise((resolve) => {
        const b = state.binding;
        const ctx = ctxOf();
        const chid = ctx.characterId;
        const char = chid === undefined || chid === null || chid === '' ? null : ctx.characters?.[chid];
        const charName = b.charName || String(char?.name || '');
        const floorsText = Number.isFinite(b.floors) ? `${b.floors} 层` : '层数未知';
        const sceneText = scene ? `${scene.title} · ${fmtChars(scene.chars)}` : '（书里没有这一幕）';
        let done = false;
        let ac = null;

        const finish = (val) => {
            if (done) return;
            done = true;
            try { ac?.abort(); } catch (_) { /* 已经结束 */ }
            $('#sf_branch_dlg').remove();
            $('body').removeClass('sf-dlg-open');
            resolve(val);
        };

        const paint = (mes, note) => {
            const $p = $('#sf_br_prev');
            if (!$p.length) return;
            const text = String(mes || '').trim();
            if (!text) {
                $p.addClass('is-empty').html('这一楼是空的。');
                return;
            }
            const long = text.length > 400;
            $p.removeClass('is-empty').html(
                `${note ? `<div class="sf-br-note">${esc(note)}</div>` : ''}`
                + `<div class="sf-br-text${long ? ' is-clamped' : ''}">${esc(text)}</div>`
                + (long ? '<button type="button" class="sf-br-more">展开全部</button>' : ''),
            );
            $p.find('.sf-br-more').on('click', function () {
                $p.find('.sf-br-text').removeClass('is-clamped');
                $(this).remove();
            });
        };

        $('#sf_branch_dlg').remove();
        $('body').addClass('sf-dlg-open').append(`
        <div id="sf_branch_dlg" class="sf-modal sf-dlg">
            <div class="sf-modal-box sf-dlg-box">
                <div class="sf-modal-head">
                    <b>在第 ${floor} 楼新建分支？</b>
                    ${closeBtn('sf_br_close', '取消')}
                </div>
                <div class="sf-dlg-body">
                    <div class="sf-kv"><span>聊天记录</span><b class="sf-kv-wrap">${esc(b.fileName)}（${esc(floorsText)}）</b></div>
                    <div class="sf-kv"><span>角色卡</span><b>${esc(charName)}</b></div>
                    <div class="sf-kv"><span>对应幕</span><b class="sf-kv-wrap">第 ${sceneNo} 幕 · ${esc(sceneText)}</b></div>
                    <div class="sf-dlg-sec">这一楼的消息</div>
                    <div id="sf_br_prev" class="sf-br-prev is-empty">⟳ 正在读取第 ${floor} 楼…（不用等，直接点新建也行）</div>
                </div>
                <div class="sf-dlg-foot">
                    <button type="button" id="sf_br_cancel" class="menu_button">取消</button>
                    <button type="button" id="sf_br_ok" class="menu_button sf-btn-primary">新建分支</button>
                </div>
            </div>
        </div>`);

        $('#sf_br_close, #sf_br_cancel').on('click', () => finish(false));
        $('#sf_branch_dlg').on('click', function (e) { if (e.target.id === 'sf_branch_dlg') finish(false); });
        $('#sf_br_ok').on('click', () => finish(true));

        // 目标聊天正好开着 → 内存里就有，一次请求都不用发
        const curId = String(ctx.chatId || '').replace(/\.jsonl$/i, '');
        const alreadyOpen = curId === b.fileName
            && String(char?.avatar || '') === String(b.avatar || '')
            && Array.isArray(ctx.chat);
        if (alreadyOpen) {
            const mes = ctx.chat[floor]?.mes;
            paint(mes, mes && scene && !String(mes).includes(String(sceneTextOf(scene) || '').trim().slice(0, 40))
                ? '楼层内容和书里的幕不一致，以楼层为准。'
                : '');
            return;
        }

        ac = new AbortController();
        fetch('/api/chats/get', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify({ ch_name: charName, file_name: b.fileName, avatar_url: b.avatar }),
            signal: ac.signal,
        })
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
                if (ac.signal.aborted || done) return;
                // data[0] 是头部，第 0 楼是 data[1]
                const mes = Array.isArray(data) ? data[floor + 1]?.mes : '';
                if (!mes) {
                    paint(sceneTextOf(scene), '读不到这一楼，下面按书里的幕显示。');
                    return;
                }
                const bare = String(sceneTextOf(scene) || '').trim().slice(0, 40);
                paint(mes, bare && !String(mes).includes(bare) ? '楼层内容和书里的幕不一致，以楼层为准。' : '');
            })
            .catch(() => {
                if (ac.signal.aborted || done) return;
                paint(sceneTextOf(scene), '读不到这份聊天，下面按书里的幕显示。');
            });
    });
}

/**
 * 在第 si 幕对应的楼层新建分支。
 *
 * 以前是「切角色卡 → 打开源聊天 → /branch-create → renameChat」四段，每段都有往返：
 * 切卡要读角色/聊天列表/世界书，开聊天要整份下载再全量重渲染，/branch-create 会
 * 列目录逐个文件数条数，最后 rename 还要再 reload 一次。慢，而且 rename 要求
 * 「源文件在、目标文件不在」，中间任何一步岔了就只剩酒馆那句
 * 「An error has occurred. Chat was not renamed」—— 而且它只弹窗、不抛异常，
 * 于是我们还以为成功了。
 *
 * 现在：分支就是「源聊天截到第 floor 楼（含）」另存一份，名字一次到位。
 * 源聊天正好开着就用内存里那份，一次下载都不用发。
 */
async function createBranchAt(si) {
    const b = state.binding;
    if (!b) {
        toast('warning', '先绑定一份聊天记录，才能在幕上建分支。');
        return;
    }
    if (b.gone) {
        toast('warning', '绑定的聊天文件不在了，先解绑再重新绑一份。');
        return;
    }
    const total = exportableScenes();
    const floor = bindingsLib.floorAt(b, si, total);
    if (floor === null) {
        toast('warning', '这一幕不在绑定的聊天记录里，换个聊天记录或调整起始幕。');
        return;
    }
    const scene = sceneAtSceneIndex(si);
    const ok = await confirmBranch(si + 1, floor, scene);
    if (!ok) return;

    const ctx = ctxOf();
    showBusy(`正在第 ${floor} 楼新建分支…`, '新建分支');
    try {
        const list = Array.isArray(ctx.characters) ? ctx.characters : [];
        // 认角色卡比 avatar，不比数组下标（下标在角色增删后会错位）
        const idx = b.avatar ? list.findIndex((c) => c && String(c.avatar || '') === String(b.avatar)) : -1;
        if (idx < 0) throw new Error('找不到这张角色卡，可能已经被删了');
        const charName = String(list[idx].name || b.charName || 'Character');
        const avatar = String(list[idx].avatar || b.avatar || '');

        const curId = String(ctx.chatId || '').replace(/\.jsonl$/i, '');
        const curAvatar = String(ctx.characters?.[ctx.characterId]?.avatar || '');
        const sameChar = curAvatar === String(b.avatar || '');
        const alreadyOpen = sameChar && curId === b.fileName
            && Array.isArray(ctx.chat) && ctx.chat.length > 0;

        let rows;
        let meta;
        if (alreadyOpen) {
            rows = ctx.chat;
            meta = { ...(ctx.chatMetadata || {}) };
        } else {
            showBusy('正在读取源聊天…', '新建分支');
            const resp = await fetch('/api/chats/get', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify({ ch_name: charName, file_name: b.fileName, avatar_url: avatar }),
            });
            const data = resp.ok ? await resp.json() : null;
            if (!Array.isArray(data) || data.length < 2) {
                throw new Error(`读不到「${b.fileName}」，可能已经被删了`);
            }
            meta = { ...(data[0]?.chat_metadata || {}) };
            rows = data.slice(1);   // data[0] 是头部
        }
        if (!rows.length) throw new Error('这份聊天是空的，没法建分支');
        if (floor >= rows.length) throw new Error(`这份聊天只有 ${rows.length} 层，没有第 ${floor} 楼`);

        const want = bindingsLib.uniqueName(
            bindingsLib.branchName(bookNameNow(), b.label, si + 1, sceneDisplayName(scene)),
            await takenChatNames(charName, avatar),
        );
        // 只截到第 floor 楼（含），每层浅拷贝一份：后面 ST 载入时不会再改到这里
        const messages = rows.slice(0, floor + 1).map((m) => ({ ...m }));
        showBusy(`正在写入 ${messages.length} 层…`, '新建分支');
        await writeChat({
            charName,
            avatar,
            fileName: want,
            messages,
            metadata: { ...meta, main_chat: b.fileName },
        });

        chatListCache.delete(String(avatar || charName));
        // 绑定的是别的角色卡就先切过去 —— openCharacterChat 只认「当前角色卡」，
        // 不切的话会把分支挂到用户正在看的另一张卡上
        if (!sameChar) {
            showBusy('正在切换角色卡…', '新建分支');
            await ctx.selectCharacterById(idx);
        }
        showBusy('正在打开新分支…', '新建分支');
        await ctx.openCharacterChat(want);
        const loaded = ctxOf().chat?.length ?? 0;
        if (loaded !== messages.length) {
            toast('warning', `分支「${want}」已建好，但自动切换后只载入 ${loaded}/${messages.length} 层，请在聊天列表里手动打开它。`);
        } else {
            toast('success', `已新建分支：${want}`);
        }
        closeManager();
    } catch (err) {
        toast('error', String(err?.message || err));
    } finally {
        hideBusy();
    }
}

/**
 * 聊天被改名（不管是我们建分支后改的，还是用户在酒馆里手动改的），
 * 绑定记录里的 fileName 得跟着换，否则这份绑定立刻变成「文件不在了」。
 */
function watchChatRenames() {
    const es = ctxOf().eventSource;
    if (!es || typeof es.on !== 'function') return;
    es.on('chat_renamed', (data) => {
        const strip = (v) => String(v || '').replace(/\.jsonl$/i, '').trim();
        const from = strip(data?.oldFileName);
        const to = strip(data?.newFileName);
        const next = bindingsLib.renameFile(state.bindings, from, to);
        if (!next.changed) return;
        state.bindings = next.all;
        persistSettings();
        renderBindingBlock();
        if ($('#sf_modal').length) {
            refreshBindings({ force: true });
        }
    });
}

// ── 启动 ────────────────────────────────────────────────────────────────────

/** 扩展模块可能早于设置面板的 DOM 执行，此时 append 会静默失败，必须等容器出现。 */
async function waitForSettingsHost(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if ($('#extensions_settings2').length) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return false;
}

async function init() {
    loadSettings();
    const ready = await waitForSettingsHost();
    if (!ready) {
        console.error('[ActLink] 等待 #extensions_settings2 超时，面板未注入');
        return;
    }
    injectDrawer();
    if (state.parallelLore) setupDock();
    watchChatRenames();
    await refreshCorpora();
}

init().catch((err) => {
    console.error('[ActLink] 初始化失败', err);
    $('#sf_meta').text('书库读取失败，请刷新页面重试');
});
