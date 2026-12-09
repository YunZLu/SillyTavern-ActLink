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
import { flattenScenes, filterByChapter, listVolumes } from './lib/scenes.js';

const ctxOf = () => window.SillyTavern.getContext();

/** 版本号：改这里要同时改 manifest.json，test/meta-harness.mjs 会对不上就报错。 */
const VERSION = '2.0.0';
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
    floorMap: null,
    exportChat: null,
    exportChatOk: false,
    titleMode: 'none',
    theme: 'auto',
    customCss: '',
    exportFrom: '',
    exportTo: '',
    rules: [],
    importRaw: '',
    importName: '',
    importFileLabel: '',
    /** 数据库召回 ∥ LoreCodex 并发 */
    parallelLore: false,
    /** 有插件失败时自动重试（默认关：重试要花 API 钱） */
    autoRetry: false,
    autoRetryDelay: 3,
};

const TITLE_MODES = [
    { id: 'none', name: '不加标题（只正文）' },
    { id: 'full', name: '加完整标题（第28章 强化“吸掌”）' },
    { id: 'bare', name: '加标题但去掉编号（强化“吸掌”）' },
];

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
    verifyExportChat();
}

async function loadCurrentPack() {
    if (!state.corpusId) state.pack = null;
    else if (isForeignId(state.corpusId)) state.pack = await foreign.getCorpus(rawId(state.corpusId));
    else state.pack = await store.getCorpus(state.corpusId);
    state.sceneIndex = -1;
    renderPanelMeta();
}

/** 换书：下拉框、书库列表都走这里，保证两边状态一致。 */
async function selectBook(id) {
    if (id === state.corpusId) return;
    state.corpusId = id;
    state.sceneQuery = '';
    state.foldOpen = false;
    persistSettings();
    renderCorpusSelect();
    resetSelection();
    await loadCurrentPack();
    await verifyExportChat();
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
    const report = importer.inspectCorpusStructure(pack);
    reportCache = { pack, report };
    return report;
}

let scopedCache = { pack: null, scope: '', from: '', to: '', list: null };
/** 当前分卷 + 章节范围内的幕（带正文）。同一组参数只拍一次。 */
function scopedScenes(pack, scope, from, to) {
    const c = scopedCache;
    if (c.pack === pack && c.scope === scope && c.from === from && c.to === to && c.list) return c.list;
    const list = filterByChapter(flattenScenes(pack, scope), from, to);
    scopedCache = { pack, scope, from, to, list };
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
    const all = flattenScenes(state.pack, '', { withText: false });
    // 导出多少就算多少：分卷 + 章节范围都算进去，字数按幕累加，不是全书的 total_chars
    const picked = filterByChapter(flattenScenes(state.pack, state.scope, { withText: false }), state.exportFrom, state.exportTo);
    const chars = picked.reduce((n, s) => n + (Number(s.chars) || 0), 0);
    const tail = picked.length ? `0–${picked.length - 1} 楼` : '没有可导出的幕';
    const ro = isForeignId(state.corpusId) ? '只读 · ' : '';
    $meta.text(`${ro}共 ${all.length} 幕 · 导出 ${picked.length} 幕（${tail}）· ${fmtChars(chars)}`);
    $btn.prop('disabled', picked.length === 0).text('导出到聊天记录');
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
            <div class="sf-range">
                <span class="sf-range-label">章节</span>
                第 <input id="sf_from" class="text_pole" type="number" min="0" placeholder="起" />
                至 <input id="sf_to" class="text_pole" type="number" min="0" placeholder="止" /> 章
                <button type="button" id="sf_range_all" class="menu_button sf-btn-sm">全部</button>
            </div>
            <div class="sf-row">
                <select id="sf_title_mode" class="text_pole" title="导出到聊天时，每层楼第一行写什么"></select>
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
                <div class="sf-subgroup">
                    <label class="sf-swrow" title="两个插件都跑完、且有失败时，倒计时到点自动重试失败的那一项（成功的结果保持不动）。重试会再花一次 API 费用，默认关。">
                        <span class="sf-swlabel">失败后自动重试</span>
                        <input type="checkbox" id="sf_auto_retry" class="sf-switch" />
                    </label>
                    <div id="sf_delay_row" class="sf-swrow sf-swrow-sub">
                        <span class="sf-swlabel">倒计时</span>
                        <input id="sf_auto_delay" class="text_pole sf-swdelay" type="number" min="1" max="30" step="1" />
                        <span class="sf-swunit">秒</span>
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

    renderTitleModes();
    renderRangeInputs();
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
    $('#sf_title_mode').on('change', function () {
        state.titleMode = String($(this).val() || 'none');
        persistSettings();
        renderTitleModes();
    });
    const applyPanelRange = () => {
        state.exportFrom = String($('#sf_from').val() || '');
        state.exportTo = String($('#sf_to').val() || '');
        persistSettings();
        renderRangeInputs();
        renderPanelMeta();
    };
    // 输入时防抖：连敲三位数就是三次重算，没必要
    let panelRangeTimer = 0;
    $('#sf_from, #sf_to').on('change', applyPanelRange);
    $('#sf_from, #sf_to').on('input', function () {
        clearTimeout(panelRangeTimer);
        panelRangeTimer = setTimeout(applyPanelRange, 250);
    });
    $('#sf_range_all').on('click', function () {
        state.exportFrom = '';
        state.exportTo = '';
        persistSettings();
        renderRangeInputs();
        renderPanelMeta();
    });
    $('#sf_open_manager').on('click', () => openManager());
    $('#sf_export').on('click', () => runExport(state.scope));
    $('#sf_par').prop('checked', state.parallelLore).on('change', async function () {
        state.parallelLore = $(this).prop('checked');
        persistSettings();
        applyParallel();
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
    syncDelayRow();
    applyDockAuto();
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

/** 倒计时只在自动重试开着的时候才有意义，关着就整行压暗、点不动 */
function syncDelayRow() {
    $('#sf_delay_row').toggleClass('is-off', !state.autoRetry);
}

/** 一个开关：LoreCodex 和向量召回并发。开不起来就当没开，不影响聊天。 */
function applyParallel() {
    if (!state.parallelLore) {
        try { parallel.setEnabled(false); } catch (_) { /* 没装成功过，无所谓 */ }
        $('#sf_par_stat').text('');
        return;
    }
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
    const timer = setInterval(() => {
        n += 1;
        renderParStat();
        if (parallel.available() || n > 20) clearInterval(timer);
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
    dock.setAuto(state.autoRetry, state.autoRetryDelay);
}

/** LoreCodex 的生命周期（壳里报的，只有它知道成没成） */
function onLoreLifecycle(ev) {
    if (!ev || !dock.isOpen()) return;
    switch (ev.kind) {
        case 'lore-early':
        case 'lore-enter':
            dock.run('lore', ev.via === 'early' ? '提前起跑' : '翻书中');
            break;
        case 'lore-first':
            // 壳里的第一趟出结果了 —— 这时浮板才知道要不要停下来问用户
            dock.done('lore', { ok: ev.ok, err: ev.err });
            break;
        case 'lore-retry':
            dock.run('lore', `第 ${ev.attempt + 1} 次尝试`);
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

function onDockStarted(type, _params, dryRun) {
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
    if (opened) dockSources?.start();
}

/**
 * 数据库这一摊干完了。两个事件各管一种模式：
 *   GENERATION_AFTER_COMMANDS → 剧情推进（llm / 交火）
 *   USER_MESSAGE_RENDERED     → 向量召回（向量表格）
 * 监听器排最后 = 跑在它之后（酒馆是逐个 await 监听器的）。
 *
 * 我们自己重试时派发的同名事件要放过：那时候的结论由 db-retry 自己读气泡，
 * 这里再收一次会把「重试中」提前盖成「失败」。
 */
function onDbGate(kind, type, dryRun) {
    if (isSynthetic()) return;
    if (!dockSources || !dock.isOpen() || dryRun || type === 'quiet') return;
    const st = dock.snapshot()?.items?.db?.status;
    // 已经有结论就不再动（两个事件会先后到）
    if (st && st !== 'idle' && st !== 'running') return;
    if (!dockSources.dbSeen) {
        // 剧情推进这一趟没见到气泡：可能是向量模式，等 USER_MESSAGE_RENDERED 再说
        if (kind === 'vector') dock.hide('db');
        return;
    }
    const r = dockSources.finishDb();
    dock.done('db', { ok: r.ok, err: r.err });
}

function onDockEnded() {
    // 别的插件的 quiet 生成结束了，主线这一轮还没完
    if (quietDepth > 0) { quietDepth -= 1; return; }
    if (!dock.isOpen()) {
        dockSources?.stop();
        return;
    }
    const snap = dock.snapshot();
    // 还没结论的项：这一轮根本没走到它（没发消息 / 被打断），别让它挂着转圈
    if (snap.items.db.status === 'idle' || snap.items.db.status === 'running') {
        const r = dockSources?.finishDb();
        if (r?.seen) dock.done('db', { ok: r.ok, err: r.err });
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
    dock.skip();
}

function runDockStop() {
    dock.stop();
    try {
        // 酒馆的停止：abort 掉请求 + 发 generation_stopped
        // → 数据库那边收到就取消向量等待门，我们这边收到就把拦截器壳放行
        ctxOf().stopGeneration?.();
    } catch (err) {
        console.warn('[ActLink] 停止生成失败', err);
    }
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
    try {
        // 只观察模式：并发开关关着也把壳套上，浮板才有 LoreCodex 那一行
        parallel.setObserve(true);
    } catch (err) {
        console.warn('[ActLink] 浮板没接上 LoreCodex', err);
    }

    const es = ctxOf().eventSource;
    const first = (ev, fn) => (typeof es.makeFirst === 'function' ? es.makeFirst(ev, fn) : es.on(ev, fn));
    const last = (ev, fn) => (typeof es.makeLast === 'function' ? es.makeLast(ev, fn) : es.on(ev, fn));
    first('generation_started', onDockStarted);
    last('GENERATION_AFTER_COMMANDS', (type, _p, dryRun) => onDbGate('plot', type, dryRun));
    last('USER_MESSAGE_RENDERED', () => onDbGate('vector'));
    es.on('generation_ended', onDockEnded);
    es.on('generation_stopped', () => {
        quietDepth = 0;
        dock.stop();
    });
    es.on('chat_id_changed', () => {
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
    state.titleMode = TITLE_MODES.some((m) => m.id === s.titleMode) ? s.titleMode : 'none';
    state.theme = THEMES.some((t) => t.id === s.theme) ? s.theme : 'auto';
    state.customCss = String(s.customCss || '');
    state.exportFrom = String(s.exportFrom || '');
    state.exportTo = String(s.exportTo || '');
    state.readerHeight = Number(s.readerHeight) || 0;
    state.exportChat = s.exportChat && typeof s.exportChat === 'object' ? s.exportChat : null;
    state.parallelLore = !!s.parallelLore;
    state.autoRetry = !!s.autoRetry;
    state.autoRetryDelay = Number.isFinite(Number(s.autoRetryDelay)) && Number(s.autoRetryDelay) >= 1
        ? Math.min(30, Math.round(Number(s.autoRetryDelay)))
        : 3;
    state.rules = rulesLib.mergeWithBuiltin(s.chapRules);
    applyCustomCss(state.customCss);
    applyTheme(state.theme);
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
    s.readerHeight = state.readerHeight;
    s.exportChat = state.exportChat || null;
    s.parallelLore = !!state.parallelLore;
    s.autoRetry = !!state.autoRetry;
    s.autoRetryDelay = state.autoRetryDelay;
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

function renderRangeInputs() {
    $('#sf_from, #sf_from_m').val(state.exportFrom);
    $('#sf_to, #sf_to_m').val(state.exportTo);
}

/** 当前启用的规则组（交给 importer 取并集）。 */
function currentChapRules() {
    return rulesLib.activeRules(state.rules);
}

/** 去掉「第28章 」这类编号前缀，只留标题本体。 */
function bareTitle(title) {
    const t = String(title || '');
    const stripped = t.replace(/^\s*第\s*[0-9０-９零〇一二三四五六七八九十百千万两]+\s*[章节回话幕話]\s*[、,，.。:：\-—·]?\s*/, '').trim();
    return stripped || t;
}

/** 按当前「楼层标题」设置拼一层楼的内容。 */
function floorText(scene) {
    if (state.titleMode === 'full') return `${scene.title}\n\n${scene.text}`;
    if (state.titleMode === 'bare') return `${bareTitle(scene.title)}\n\n${scene.text}`;
    return scene.text;
}

function renderTitleModes() {
    const opts = TITLE_MODES.map((m) => `<option value="${esc(m.id)}"${m.id === state.titleMode ? ' selected' : ''}>${esc(m.name)}</option>`).join('');
    $('#sf_title_mode, #sf_title_mode_m').html(opts);
}

// ── 书库管理面板 ────────────────────────────────────────────────────────────

/**
 * 弹窗右上角的关闭按钮：只画一个 ×。
 * 以前是颗写着「关闭 / 取消」的按钮，在导入弹窗里被撑成 76×38，比标题还抢眼。
 */
const X_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.3 4.3l7.4 7.4M11.7 4.3l-7.4 7.4"/></svg>';
const closeBtn = (id, label = '关闭') => `<button type="button" id="${id}" class="sf-x-btn" title="${label}" aria-label="${label}">${X_ICON}</button>`;

function closeManager() {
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
                            <button type="button" id="sf_prev" class="menu_button sf-btn-sm" title="上一幕">‹</button>
                            <button type="button" id="sf_next" class="menu_button sf-btn-sm" title="下一幕">›</button>
                        </div>
                    </div>
                    <div class="sf-reader-meta" id="sf_reader_meta"></div>
                    <div class="sf-reader-body" id="sf_reader_body"></div>
                </aside>
            </div>
            <div class="sf-modal-foot">
                <button type="button" id="sf_foot_toggle" class="sf-foot-toggle" aria-expanded="false">
                    <i class="fa-solid fa-sliders"></i><span>导出设置</span>
                </button>
                <div class="sf-foot-main">
                    <label class="sf-foot-label">分卷
                        <select id="sf_scope" class="text_pole"></select>
                    </label>
                    <div class="sf-foot-label sf-foot-range">
                        <span>章节</span>
                        第 <input id="sf_from_m" class="text_pole" type="number" min="0" placeholder="起" />
                        至 <input id="sf_to_m" class="text_pole" type="number" min="0" placeholder="止" /> 章
                        <button type="button" id="sf_range_all_m" class="menu_button sf-btn-sm">全部</button>
                    </div>
                    <label class="sf-foot-label">楼层标题
                        <select id="sf_title_mode_m" class="text_pole"></select>
                    </label>
                </div>
                <div class="sf-foot-act">
                    <span id="sf_foot_hint" class="sf-foot-hint"></span>
                </div>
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
    $('#sf_refresh').on('click', async () => { await refreshCorpora(); renderManager(); });
    $('#sf_delete').on('click', deleteCurrent);
    $('#sf_file').on('change', async function () {
        const file = this.files?.[0];
        this.value = '';
        if (file) await importFile(file);
    });
    $('#sf_scope').on('change', function () {
        state.scope = String($(this).val() || '');
        resetSelection();
        renderDetail();
        renderExportHint();
    });
    // 章节范围：输入时防抖，否则每敲一个数字都要重排几百行幕列表
    const applyRange = () => {
        state.exportFrom = String($('#sf_from_m').val() || '');
        state.exportTo = String($('#sf_to_m').val() || '');
        persistSettings();
        renderRangeInputs();
        resetSelection();
        renderDetail();
        renderPanelMeta();
    };
    $('#sf_from_m, #sf_to_m').on('change', applyRange);
    $('#sf_from_m, #sf_to_m').on('input', function () {
        clearTimeout(rangeTimer);
        rangeTimer = setTimeout(applyRange, 400);
    });
    $('#sf_range_all_m').on('click', function () {
        state.exportFrom = '';
        state.exportTo = '';
        persistSettings();
        renderRangeInputs();
        resetSelection();
        renderDetail();
        renderPanelMeta();
    });
    $('#sf_title_mode_m').on('change', function () {
        state.titleMode = String($(this).val() || 'none');
        persistSettings();
        renderTitleModes();
    });
    $('#sf_modal_export').on('click', () => runExport(state.scope));

    // 幕搜索 / 跳楼号（元素由 renderDetail 生成，绑定在那边）
    $('#sf_reader_toggle').on('click', function () {
        if (state.sceneIndex < 0) return;
        state.readerOpen = !state.readerOpen;
        if (!state.readerOpen) state.readerHeight = 0;
        renderReader();
    });
    $('#sf_prev').on('click', () => selectScene(state.sceneIndex - 1));
    $('#sf_next').on('click', () => selectScene(state.sceneIndex + 1));
    $('#sf_reader_branch').on('click', () => {
        const cur = state.exportSet[state.sceneIndex];
        if (cur) createBranchAt(floorOfScene(cur, state.sceneIndex));
    });

    bindReaderResize();

    // 手机上把「导出设置」折起来，省出正文的地方
    $('#sf_foot_toggle').on('click', function () {
        const $foot = $('#sf_modal .sf-modal-foot');
        const open = !$foot.hasClass('sf-foot-open');
        $foot.toggleClass('sf-foot-open', open);
        $(this).attr('aria-expanded', open ? 'true' : 'false');
        // 展开导出设置时把正文收回去，不然中间只剩一行幕
        if (open && state.readerOpen) {
            state.readerOpen = false;
            renderReader();
        }
    });

    renderTitleModes();
    renderRangeInputs();
    renderManager();
    // 每次打开都重新核一遍：那份聊天可能在别处被删了
    verifyExportChat();
}

let rangeTimer = 0;

function resetSelection() {
    state.sceneIndex = -1;
    state.readerOpen = false;
}

function renderManager() {
    if (!$('#sf_modal').length) return;
    // 面板是 openManager 现搭的，开之前 renderBookSelect 还没地方写，必须在这里补一次
    renderBookSelect();
    renderBookList();
    renderScopeSelect();
    renderDetail();
    // 只读的书不给删，删也删不到（那是 LoreCodex 的库）
    $('#sf_delete').prop('disabled', !state.corpusId || isForeignId(state.corpusId));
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

function renderScopeSelect() {
    const $scope = $('#sf_scope');
    if (!$scope.length) return;
    const vols = state.pack ? listVolumes(state.pack) : [];
    if (state.scope && !vols.includes(state.scope)) state.scope = '';
    const opts = ['<option value="">全部（整本书库）</option>']
        .concat(vols.map((v) => `<option value="${esc(v)}"${v === state.scope ? ' selected' : ''}>${esc(v)}</option>`));
    $scope.html(opts.join(''));
    renderExportHint();
}

function renderExportHint() {
    if (!state.pack) {
        $('#sf_foot_hint').text('');
        $('#sf_modal_export').prop('disabled', true);
        return;
    }
    const picked = filterByChapter(flattenScenes(state.pack, state.scope, { withText: false }), state.exportFrom, state.exportTo);
    const chars = picked.reduce((n, s) => n + (Number(s.chars) || 0), 0);
    $('#sf_foot_hint').text(picked.length ? `将写入 ${picked.length} 层 · ${fmtChars(chars)}` : '该范围内没有幕');
    $('#sf_modal_export').prop('disabled', !picked.length);
}

/**
 * 全书楼层表：幕 → 它在「整本导出」里占第几层。
 * 分卷 / 章节范围只决定「显示哪些」，不改变楼层号——楼层号永远按整本书数。
 */
function buildFloorMap(scenes) {
    const map = new Map();
    let floor = 0;
    for (const s of scenes) {
        if (!s.hasText) continue; // 没正文的幕不会被导出，不占楼层
        if (s.nodeId != null && !map.has(s.nodeId)) map.set(s.nodeId, floor);
        floor += 1;
    }
    return map;
}

/** 这一幕在整本导出里的楼层号；查不到才退回列表下标。 */
function floorOfScene(scene, fallback = 0) {
    const f = scene && state.floorMap ? state.floorMap.get(scene.nodeId) : undefined;
    return Number.isInteger(f) ? f : fallback;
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
        return;
    }
    const report = structureReport(state.pack);
    const all = flattenScenes(state.pack, '', { withText: false });
    // 楼层表按整本书算，跟当前分卷/章节范围无关；直接用上面那份，不再拍一遍
    state.floorMap = buildFloorMap(all);
    // 这份要正文：右栏正文面板和「建分支」按钮都靠它，所以只留这一份（带缓存）
    const list = scopedScenes(state.pack, state.scope, state.exportFrom, state.exportTo);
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

    const rangeHtml = (state.exportFrom || state.exportTo)
        ? `<div class="sf-scene-range">
               只显示第 ${esc(state.exportFrom || '1')}–${esc(state.exportTo || '末')} 章 · 全书 ${all.length} 幕
               <button type="button" id="sf_scene_showall" class="sf-range-clear">显示全部</button>
           </div>`
        : '';

    const readonlyHtml = isForeignId(state.corpusId)
        ? `<div class="sf-readonly">
               <div class="sf-readonly-text"><b>只读</b>这本书来自 LoreCodex 的书库。可以看、可以导出到聊天记录，但改不了也删不掉。</div>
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
            <table class="sf-table">
                <thead><tr><th>卷</th><th>篇</th><th>幕</th><th>字数</th></tr></thead>
                <tbody>${volRows || '<tr><td colspan="4">未识别到分卷</td></tr>'}</tbody>
            </table>
        </details>
        <div class="sf-scene-bar">
            <div class="sf-scene-search">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input id="sf_scene_q" class="text_pole" type="search" autocomplete="off" placeholder="搜标题 / 输楼层号跳转" value="${esc(state.sceneQuery)}" />
                <span class="sf-scene-count" id="sf_scene_count"></span>
            </div>
            ${rangeHtml}
        </div>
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
        persistSettings();
        renderScopeSelect();
        resetSelection();
        renderDetail();
    });

    $('#sf_adopt').on('click', adoptCurrent);

    $('#sf_scene_q').on('input', function () {
        state.sceneQuery = String($(this).val() || '');
        renderScenes();
    });
    $('#sf_scene_showall').on('click', function () {
        state.exportFrom = '';
        state.exportTo = '';
        persistSettings();
        renderRangeInputs();
        resetSelection();
        renderDetail();
        renderPanelMeta();
    });

    renderScenes();
    renderReader();
    renderExportHint();
}

/** 幕列表：按分卷插小标题，可按标题 / 楼层号过滤。 */
function renderScenes() {
    const $box = $('#sf_scenes');
    if (!$box.length) return;
    const list = state.exportSet || [];
    const q = String(state.sceneQuery || '').trim();
    const qLower = q.toLowerCase();
    const numeric = /^[0-9]+$/.test(q);
    const parts = [];
    let shown = 0;
    let lastSeries = '';

    list.forEach((s, i) => {
        // 显示的和建分支用的都是「整本里的楼层号」，不是筛选后的下标
        const floor = floorOfScene(s, i);
        if (q) {
            const hit = numeric
                ? String(floor) === q || String(floor).startsWith(q)
                : String(s.title || '').toLowerCase().includes(qLower) || String(s.series || '').toLowerCase().includes(qLower);
            if (!hit) return;
        }
        if (s.series && s.series !== lastSeries) {
            lastSeries = s.series;
            parts.push(`<div class="sf-scene-group">${esc(s.series)}</div>`);
        }
        shown += 1;
        const active = i === state.sceneIndex ? ' active' : '';
        const branch = state.exportChatOk && s.text
            ? `<button type="button" class="sf-scene-branch" data-floor="${floor}" title="在第 ${floor} 楼新建分支"><i class="fa-solid fa-code-branch"></i></button>`
            : '';
        parts.push(`<div class="sf-scene${active}" data-i="${i}" role="button" tabindex="0">
            <span class="sf-scene-no">${floor}</span>
            <span class="sf-scene-title">${esc(s.title)}</span>
            ${branch}
            <span class="sf-scene-meta">${fmtChars(s.chars)}</span>
        </div>`);
    });

    if (!parts.length) {
        $box.html(list.length
            ? '<div class="sf-empty">没有匹配的幕，换个关键词。</div>'
            : '<div class="sf-empty">当前范围内没有幕 —— 换个分卷，或点「全部」清掉章节范围。</div>');
    } else {
        $box.html(parts.join(''));
    }
    $('#sf_scene_count').text(q ? `${shown} / ${list.length} 幕` : `${list.length} 幕`);
    $box.find('.sf-scene').on('click', function () {
        selectScene(Number($(this).data('i')));
    });
    $box.find('.sf-scene-branch').on('click', function (e) {
        e.stopPropagation();
        createBranchAt(Number($(this).data('floor')));
    });
}

/** 选中一幕：只更新高亮和右侧正文，不重排列表（否则手机上一刷新就跳回顶部）。 */
function selectScene(i) {
    const list = state.exportSet || [];
    if (!Number.isInteger(i) || i < 0 || !list[i]) return;
    state.sceneIndex = i;
    state.readerOpen = true;
    $('#sf_scenes .sf-scene').removeClass('active').filter(`[data-i="${i}"]`).addClass('active');
    renderReader();
    const el = document.querySelector(`#sf_scenes .sf-scene[data-i="${i}"]`);
    if (el) keepRowVisible(el);
    const body = document.getElementById('sf_reader_body');
    if (body) body.scrollTop = 0;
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

function renderReader() {
    const $r = $('#sf_reader');
    if (!$r.length) return;
    const list = state.exportSet || [];
    const cur = state.sceneIndex >= 0 ? list[state.sceneIndex] : null;
    const open = !!cur && state.readerOpen;

    $r.toggleClass('is-open', open).toggleClass('has-scene', !!cur);
    // 手机端记住用户拖过的高度；桌面端是固定分栏，高度交给 flex
    const mobile = window.matchMedia('(max-width: 760px)').matches;
    $r[0].style.height = mobile && open && state.readerHeight ? `${state.readerHeight}px` : '';
    const curFloor = floorOfScene(cur, state.sceneIndex);
    $('#sf_reader_no').text(cur ? `第 ${curFloor} 楼` : '正文预览');
    $('#sf_reader_name').text(cur ? cur.title : '还没选幕');
    $('#sf_reader_meta').text(cur
        ? [cur.series, fmtChars(cur.chars), `${state.sceneIndex} / ${list.length - 1}`].filter(Boolean).join(' · ')
        : '').toggleClass('is-empty', !cur);
    $('#sf_reader_body').text(cur ? cur.text : '点任意一幕，正文显示在这里。').toggleClass('is-empty', !cur);
    $('#sf_prev').prop('disabled', !cur || state.sceneIndex <= 0);
    $('#sf_next').prop('disabled', !cur || state.sceneIndex >= list.length - 1);
    $('#sf_reader_branch')
        .toggleClass('sf-hidden', !(state.exportChatOk && !!cur && cur.text))
        .attr('title', cur ? `在第 ${curFloor} 楼新建分支` : '新建分支');
    $('#sf_reader_toggle').attr('aria-expanded', open ? 'true' : 'false')
        .find('i').attr('class', open ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up');
}

/** 手机上的正文抽屉：按住顶部横条上下拖，改高度。桌面端是固定分栏，用不上。 */
function bindReaderResize() {
    const grip = document.getElementById('sf_reader_grip');
    const pane = document.getElementById('sf_reader');
    if (!grip || !pane) return;
    let startY = 0;
    let startH = 0;
    let dragging = false;

    const clamp = (h) => {
        const max = Math.max(240, window.innerHeight - 150);
        return Math.round(Math.max(140, Math.min(max, h)));
    };

    grip.addEventListener('pointerdown', (e) => {
        if (!state.readerOpen) return;
        dragging = true;
        startY = e.clientY;
        startH = pane.getBoundingClientRect().height;
        pane.classList.add('is-resizing');
        try { grip.setPointerCapture(e.pointerId); } catch (_) { /* 老内核 */ }
        e.preventDefault();
    });
    grip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const h = clamp(startH - (e.clientY - startY));
        state.readerHeight = h;
        pane.style.height = `${h}px`;
    });
    const stop = (e) => {
        if (!dragging) return;
        dragging = false;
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
    --sf-bg: #0e1116;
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

// ── 导出到聊天记录 ──────────────────────────────────────────────────────────

/** 记下的那个导出聊天还在不在；不在了就把「新建分支」按钮收起来。 */
async function verifyExportChat() {
    const rec = state.exportChat;
    // 楼层号只对当初导出那本书成立，换了书就别拿这套楼层去建分支
    if (!rec?.fileName || !rec?.charName || rec.corpusId !== state.corpusId) {
        state.exportChatOk = false;
    } else {
        try {
            const resp = await fetch('/api/chats/get', {
                method: 'POST',
                headers: ctxOf().getRequestHeaders(),
                body: JSON.stringify({ ch_name: rec.charName, file_name: rec.fileName, avatar_url: rec.avatar || '' }),
            });
            const data = resp.ok ? await resp.json() : null;
            // 第一行是 header，至少两行才算这个聊天真的还在
            state.exportChatOk = Array.isArray(data) && data.length >= 2;
        } catch (_) {
            state.exportChatOk = false;
        }
    }
    if ($('#sf_modal').length) {
        renderScenes();
        renderReader();
    }
}

/**
 * 忙的那一层遮罩：把整页盖住，直到事情办完。
 *
 * 建分支要切角色卡、换聊天文件、再调 /branch-create —— 中间有几百毫秒到几秒是
 * 「半个状态」：角色卡已经换了但聊天还没打开。这时候用户去点别的书库、点删除、
 * 再点一次建分支，都会踩到半截的上下文。所以直接盖住，只留一句正在干什么。
 */
function showBusy(text) {
    hideBusy();
    $('body').addClass('sf-busy-open').append(
        `<div id="sf_busy" class="sf-busy" role="alertdialog" aria-busy="true" aria-live="polite">
            <div class="sf-busy-box">
                <span class="sf-spinner" aria-hidden="true"></span>
                <span class="sf-busy-text">${esc(text)}</span>
            </div>
        </div>`,
    );
}

function hideBusy() {
    $('#sf_busy').remove();
    $('body').removeClass('sf-busy-open');
}

/** 在「当初导出的那个聊天文件」的第 floor 楼新建分支，并跳过去。 */
async function createBranchAt(floor) {
    const rec = state.exportChat;
    if (!rec?.fileName) return;
    if (!state.exportChatOk) {
        toast('warning', '导出过的那份聊天已经不在了，没法在它的楼层上建分支。');
        return;
    }
    const ctx = ctxOf();
    const idx = Array.isArray(ctx.characters) ? ctx.characters.findIndex((c) => c && c.avatar === rec.avatar) : -1;
    const charName = idx >= 0 ? ctx.characters[idx].name : rec.charName;
    if (!confirm(
        `在第 ${floor} 楼新建分支？\n\n`
        + `聊天文件：${rec.fileName}\n`
        + `角色卡：${charName}\n\n`
        + '确认后会打开那份聊天、在这一层建分支，然后跳到分支聊天。',
    )) return;

    const $btn = $('#sf_reader_branch, .sf-scene-branch');
    $btn.prop('disabled', true);
    showBusy(`正在第 ${floor} 楼新建分支…`);
    try {
        if (idx < 0) throw new Error('找不到这张角色卡，可能已经被删了');
        // ctx 是快照，切角色卡之后要重新取一次才看得到新的 characterId / chat
        const currentChat = () => {
            const c = ctxOf();
            const i = c.characterId;
            return i === undefined || i === null || i === '' ? '' : String(c.characters?.[i]?.chat || '');
        };
        // 关键：认准当初导出的那个聊天文件，不能拿当前聊天凑数
        if (String(ctx.characterId) !== String(idx)) await ctx.selectCharacterById(idx);
        if (currentChat() !== rec.fileName) await ctx.openCharacterChat(rec.fileName);
        if (currentChat() !== rec.fileName) throw new Error(`打不开「${rec.fileName}」，可能已经被删了`);
        if (!ctxOf().chat?.length) throw new Error('这份聊天是空的，没法建分支');
        const name = await ctx.executeSlashCommandsWithOptions(`/branch-create ${floor}`, { showOutput: false });
        const branchName = String(name || '').trim();
        if (!branchName) throw new Error('建分支失败，可能这一层已经不在了');
        toast('success', `已新建分支：${branchName}`);
        closeManager();
    } catch (err) {
        toast('error', String(err?.message || err));
    } finally {
        hideBusy();
        $btn.prop('disabled', false);
    }
}

async function runExport(scope) {
    const ctx = ctxOf();
    const chid = ctx.characterId;
    if (chid === undefined || chid === null || chid === '' || !ctx.characters?.[chid]) {
        toast('warning', '请先打开一张角色卡，再导出幕到聊天记录。');
        return;
    }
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
    const scenes = filterByChapter(flattenScenes(pack, scope), state.exportFrom, state.exportTo).filter((s) => s.text);
    if (!scenes.length) {
        toast('warning', '这个范围内没有可导出的幕。');
        return;
    }
    // 只有「整本书、不限卷、不限章节」才算全部幕 —— 只有这种才记下来做分支
    const allWithText = flattenScenes(pack).filter((s) => s.text).length;
    const isFullBook = !scope && !state.exportFrom && !state.exportTo && scenes.length === allWithText;

    const char = ctx.characters[chid];
    const charName = String(char.name || ctx.name2 || 'Character');
    const now = Date.now();
    const chars = scenes.reduce((n, s) => n + (Number(s.chars) || String(s.text || '').length), 0);
    // 头部照 ST 自己的 saveChat 写：user_name/character_name 固定 'unused'，
    // chat_metadata.integrity 必须自带一个 uuid，否则 ST 载入后会生成新的并报完整性告警。
    const header = {
        chat_metadata: { integrity: uuidv4() },
        user_name: 'unused',
        character_name: 'unused',
    };
    const messages = scenes.map((s, i) => ({
        name: charName,
        is_user: false,
        is_system: false,
        send_date: new Date(now + i * 1000).toISOString(),
        mes: floorText(s),
        extra: {},
    }));
    const fileName = `${charName} - ${humanizedDateTime(now)}`;

    // 导出前先说清楚往谁家写、写多少 —— 用户明确要这个提示
    const bookName = currentCorpusMeta()?.config?.name || rawId(state.corpusId);
    const scopeText = [
        scope ? `卷：${scope}` : '',
        state.exportFrom || state.exportTo
            ? `章节：第 ${state.exportFrom || '1'}–${state.exportTo || '末'} 章`
            : '',
    ].filter(Boolean).join('\n');
    if (!confirm(
        '导出到聊天记录？\n\n'
        + `当前聊天角色卡：${charName}\n`
        + `书库：${bookName}\n`
        + (scopeText ? `${scopeText}\n` : '')
        + `将写入：${scenes.length} 幕 · ${fmtChars(chars)}\n`
        + `新聊天文件：${fileName}\n\n`
        + `会在「${charName}」名下新建这个聊天，写完自动切过去。${isFullBook ? '\n（整本导出，之后可以在幕和正文上直接新建分支）' : ''}`,
    )) return;

    $('#sf_status').text(`正在写入 ${scenes.length} 层…`);
    try {
        const resp = await fetch('/api/chats/save', {
            method: 'POST',
            headers: ctxOf().getRequestHeaders(),
            body: JSON.stringify({
                ch_name: charName,
                file_name: fileName,
                chat: [header, ...messages],
                avatar_url: char.avatar,
                force: true,
            }),
        });
        if (!resp.ok) throw new Error(`保存聊天失败（HTTP ${resp.status}）`);

        // 落盘后回读确认，避免带着一个读不到的聊天去切页
        const check = await fetch('/api/chats/get', {
            method: 'POST',
            headers: ctxOf().getRequestHeaders(),
            body: JSON.stringify({ ch_name: charName, file_name: fileName, avatar_url: char.avatar }),
        });
        const data = await check.json();
        if (!Array.isArray(data) || data.length !== messages.length + 1) {
            throw new Error(`聊天文件写入后回读异常（期望 ${messages.length + 1} 行，实际 ${Array.isArray(data) ? data.length : '无法读取'}）`);
        }

        await ctx.openCharacterChat(fileName);

        const loaded = ctxOf().chat?.length ?? 0;
        if (loaded !== messages.length) {
            throw new Error(`聊天已生成「${fileName}」，但自动切换后只载入 ${loaded}/${messages.length} 层，请在聊天列表里手动打开它`);
        }
        const done = `已导入 ${scenes.length} 幕到「${charName}」的新聊天（0–${scenes.length - 1} 楼）`;
        $('#sf_status').text(done);
        toast('success', done);

        // 整本导出才记：这份聊天就是「幕 ↔ 楼层」的对照表，之后靠它建分支
        if (isFullBook) {
            state.exportChat = {
                fileName,
                charName,
                avatar: char.avatar,
                corpusId: state.corpusId,
                floors: messages.length,
                at: now,
            };
            persistSettings();
            await verifyExportChat();
        }
    } catch (err) {
        $('#sf_status').text(`导出失败：${err?.message || err}`);
        toast('error', String(err?.message || err));
    }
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
    setupDock();
    await refreshCorpora();
}

init().catch((err) => {
    console.error('[ActLink] 初始化失败', err);
    $('#sf_meta').text('书库读取失败，请刷新页面重试');
});
