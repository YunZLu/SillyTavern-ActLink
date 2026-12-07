/**
 * SceneForge 分幕工坊
 * 只做三件事：把小说切成幕（离线切分，不花 API）→ 预览书库与幕 → 把幕按楼层导入聊天记录。
 * 切分引擎移植自 LoreCodex（MIT）的 importer.js，书库与 LoreCodex 共用同一个 IndexedDB。
 *
 * 注意：不要 import '/script.js' 或 '/scripts/extensions.js'。
 * 这两个模块带顶层 await，从扩展里再 import 会和 ST 启动流程互相等待而永久挂起（面板就是不出现）。
 * 一律走 window.SillyTavern.getContext() 这个官方入口。
 */
import * as importer from './lib/importer.js';
import * as store from './lib/store.js';
import * as rulesLib from './lib/rules.js';
import { flattenScenes, filterByChapter, listVolumes } from './lib/scenes.js';

const ctxOf = () => window.SillyTavern.getContext();

const MODULE_KEY = 'scene_forge';

const state = {
    corpora: [],
    corpusId: '',
    pack: null,
    scope: '',
    sceneIndex: -1,
    sceneQuery: '',
    readerOpen: false,
    exportSet: [],
    titleMode: 'none',
    theme: 'auto',
    customCss: '',
    exportFrom: '',
    exportTo: '',
    rules: [],
    importRaw: '',
    importName: '',
    importFileLabel: '',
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
    fn.call(toastr, msg, 'SceneForge');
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

async function refreshCorpora() {
    state.corpora = await store.listCorpora();
    if (state.corpusId && !state.corpora.some((c) => c.id === state.corpusId)) state.corpusId = '';
    if (!state.corpusId && state.corpora.length) state.corpusId = state.corpora[0].id;
    renderCorpusSelect();
    await loadCurrentPack();
}

async function loadCurrentPack() {
    state.pack = state.corpusId ? await store.getCorpus(state.corpusId) : null;
    state.sceneIndex = -1;
    renderPanelMeta();
}

function currentCorpusMeta() {
    return state.corpora.find((c) => c.id === state.corpusId) || null;
}

function renderCorpusSelect() {
    const $sel = $('#sf_corpus');
    if (!$sel.length) return;
    if (!state.corpora.length) {
        $sel.html('<option value="">（暂无书库，请先导入）</option>');
        return;
    }
    $sel.html(state.corpora.map((c) => {
        const scenes = c.indexData?.stats?.scenes ?? 0;
        return `<option value="${esc(c.id)}"${c.id === state.corpusId ? ' selected' : ''}>${esc(c.config?.name || c.id)}（${scenes} 幕）</option>`;
    }).join(''));
}

function renderPanelMeta() {
    const $meta = $('#sf_meta');
    const $btn = $('#sf_export');
    if (!state.pack) {
        $meta.text('未选择书库');
        $btn.prop('disabled', true).text('导出当前幕到聊天记录');
        return;
    }
    const all = flattenScenes(state.pack);
    const picked = filterByChapter(all, state.exportFrom, state.exportTo);
    const chars = state.pack.indexData?.stats?.total_chars ?? 0;
    const tail = picked.length ? `0–${Math.max(picked.length - 1, 0)} 楼` : '没有可导出的幕';
    $meta.text(`共 ${all.length} 幕 · 导出 ${picked.length} 幕（${tail}）· ${fmtChars(chars)}`);
    $btn.prop('disabled', picked.length === 0).text('导出当前幕到聊天记录');
}

// ── 侧边栏面板 ──────────────────────────────────────────────────────────────

function injectDrawer() {
    if ($('#sf_drawer_root').length) return;
    const html = `
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>SceneForge 分幕工坊</b>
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
            <button type="button" id="sf_export" class="menu_button sf-btn sf-btn-primary">导出当前幕到聊天记录</button>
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
        state.corpusId = String($(this).val() || '');
        persistSettings();
        await loadCurrentPack();
    });
    $('#sf_title_mode').on('change', function () {
        state.titleMode = String($(this).val() || 'none');
        persistSettings();
        renderTitleModes();
    });
    $('#sf_from, #sf_to').on('change input', function () {
        state.exportFrom = String($('#sf_from').val() || '');
        state.exportTo = String($('#sf_to').val() || '');
        persistSettings();
        renderRangeInputs();
        renderPanelMeta();
    });
    $('#sf_range_all').on('click', function () {
        state.exportFrom = '';
        state.exportTo = '';
        persistSettings();
        renderRangeInputs();
        renderPanelMeta();
    });
    $('#sf_open_manager').on('click', () => openManager());
    $('#sf_export').on('click', () => runExport(''));
}

function loadSettings() {
    const settings = ctxOf().extensionSettings;
    if (!settings[MODULE_KEY]) settings[MODULE_KEY] = {};
    const s = settings[MODULE_KEY];
    state.corpusId = String(s.corpusId || '');
    state.titleMode = TITLE_MODES.some((m) => m.id === s.titleMode) ? s.titleMode : 'none';
    state.theme = THEMES.some((t) => t.id === s.theme) ? s.theme : 'auto';
    state.customCss = String(s.customCss || '');
    state.exportFrom = String(s.exportFrom || '');
    state.exportTo = String(s.exportTo || '');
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
                    <button type="button" id="sf_close" class="menu_button sf-btn-sm sf-close-btn">关闭</button>
                </div>
            </div>
            <div class="sf-modal-body sf-mgr-body">
                <div class="sf-list-pane">
                    <div class="sf-pane-title">书库<span id="sf_list_count" class="sf-pane-count"></span></div>
                    <div id="sf_list" class="sf-list"></div>
                </div>
                <div id="sf_detail" class="sf-detail"></div>
                <aside id="sf_reader" class="sf-reader-pane">
                    <div class="sf-reader-head">
                        <button type="button" id="sf_reader_toggle" class="sf-reader-toggle" title="收起 / 展开正文" aria-expanded="false">
                            <i class="fa-solid fa-chevron-up"></i>
                        </button>
                        <div class="sf-reader-id">
                            <div class="sf-reader-no" id="sf_reader_no">正文预览</div>
                            <div class="sf-reader-name" id="sf_reader_name">点任意一幕看正文</div>
                        </div>
                        <div class="sf-reader-nav">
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
        renderReader();
    });
    $('#sf_prev').on('click', () => selectScene(state.sceneIndex - 1));
    $('#sf_next').on('click', () => selectScene(state.sceneIndex + 1));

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
}

let rangeTimer = 0;

function resetSelection() {
    state.sceneIndex = -1;
    state.readerOpen = false;
}

function renderManager() {
    if (!$('#sf_modal').length) return;
    renderBookList();
    renderScopeSelect();
    renderDetail();
}

/** 左侧书库列表（手机上横着排成一条，点一下换书）。 */
function renderBookList() {
    const $list = $('#sf_list');
    if (!$list.length) return;
    $('#sf_list_count').text(state.corpora.length ? String(state.corpora.length) : '');
    if (!state.corpora.length) {
        $list.html('<div class="sf-empty">还没有书库。点上面「导入新书库」把小说切成幕。</div>');
        return;
    }
    $list.html(state.corpora.map((c) => {
        const st = c.indexData?.stats || {};
        const active = c.id === state.corpusId ? ' active' : '';
        return `<div class="sf-item${active}" data-id="${esc(c.id)}">
            <div class="sf-item-name">${esc(c.config?.name || c.id)}</div>
            <div class="sf-item-sub">${st.scenes ?? 0} 幕 · ${fmtChars(st.total_chars)}</div>
        </div>`;
    }).join(''));
    $list.find('.sf-item').on('click', async function () {
        state.corpusId = String($(this).data('id'));
        state.sceneQuery = '';
        persistSettings();
        renderCorpusSelect();
        resetSelection();
        await loadCurrentPack();
        renderManager();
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
    const n = filterByChapter(flattenScenes(state.pack, state.scope), state.exportFrom, state.exportTo).length;
    $('#sf_foot_hint').text(n ? `将写入 ${n} 层：0–${n - 1} 楼` : '该范围内没有幕');
    $('#sf_modal_export').prop('disabled', !n);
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
    const report = importer.inspectCorpusStructure(state.pack);
    const all = flattenScenes(state.pack);
    const list = filterByChapter(flattenScenes(state.pack, state.scope), state.exportFrom, state.exportTo);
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

    const volRows = report.seriesBreakdown.map((s) => `<tr><td>${esc(s.name)}</td><td>${s.arcs}</td><td>${s.scenes}</td><td>${fmtChars(s.chars)}</td></tr>`).join('');

    const rangeHtml = (state.exportFrom || state.exportTo)
        ? `<div class="sf-scene-range">
               只显示第 ${esc(state.exportFrom || '1')}–${esc(state.exportTo || '末')} 章 · 全书 ${all.length} 幕
               <button type="button" id="sf_scene_showall" class="sf-range-clear">显示全部</button>
           </div>`
        : '';

    $d.html(`
        <div class="sf-detail-head">
            <div class="sf-detail-name">${esc(cfgName)}</div>
            <div class="sf-chips">${chips}</div>
            ${warnHtml}
            <details class="sf-fold">
                <summary>结构详情 · 分卷明细</summary>
                <table class="sf-table">
                    <thead><tr><th>卷</th><th>篇</th><th>幕</th><th>字数</th></tr></thead>
                    <tbody>${volRows || '<tr><td colspan="4">未识别到分卷</td></tr>'}</tbody>
                </table>
            </details>
        </div>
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
        if (q) {
            const hit = numeric
                ? String(i) === q || String(i).startsWith(q)
                : String(s.title || '').toLowerCase().includes(qLower) || String(s.series || '').toLowerCase().includes(qLower);
            if (!hit) return;
        }
        if (s.series && s.series !== lastSeries) {
            lastSeries = s.series;
            parts.push(`<div class="sf-scene-group">${esc(s.series)}</div>`);
        }
        shown += 1;
        const active = i === state.sceneIndex ? ' active' : '';
        parts.push(`<div class="sf-scene${active}" data-i="${i}" role="button" tabindex="0">
            <span class="sf-scene-no">${i}</span>
            <span class="sf-scene-title">${esc(s.title)}</span>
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
    $('#sf_reader_no').text(cur ? `第 ${state.sceneIndex} 楼` : '正文预览');
    $('#sf_reader_name').text(cur ? cur.title : '还没选幕');
    $('#sf_reader_meta').text(cur
        ? [cur.series, fmtChars(cur.chars), `${state.sceneIndex} / ${list.length - 1}`].filter(Boolean).join(' · ')
        : '').toggleClass('is-empty', !cur);
    $('#sf_reader_body').text(cur ? cur.text : '点任意一幕，正文显示在这里。').toggleClass('is-empty', !cur);
    $('#sf_prev').prop('disabled', !cur || state.sceneIndex <= 0);
    $('#sf_next').prop('disabled', !cur || state.sceneIndex >= list.length - 1);
    $('#sf_reader_toggle').attr('aria-expanded', open ? 'true' : 'false')
        .find('i').attr('class', open ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up');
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
                <div class="sf-modal-actions sf-actions-single">
                    <button type="button" id="sf_imp_cancel" class="menu_button sf-btn-sm">取消</button>
                </div>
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
                    <button type="button" id="sf_rules_export" class="menu_button sf-btn-sm">导出</button>
                    <button type="button" id="sf_rules_reset" class="menu_button sf-btn-sm">恢复内置</button>
                    <button type="button" id="sf_rules_close" class="menu_button sf-btn-sm">关闭</button>
                </div>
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
                <div class="sf-modal-actions">
                    <label class="menu_button sf-btn-sm" title="读一个 .css 文件进来">
                        导入 .css
                        <input id="sf_theme_file" type="file" accept=".css,.txt,.text" hidden />
                    </label>
                    <button type="button" id="sf_theme_tpl" class="menu_button sf-btn-sm">填模板</button>
                    <button type="button" id="sf_theme_close" class="menu_button sf-btn-sm">关闭</button>
                </div>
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

async function deleteCurrent() {
    if (!state.corpusId) return;
    const meta = currentCorpusMeta();
    const label = meta?.config?.name || state.corpusId;
    if (!confirm(`删除书库「${label}」？\n\n这本书和 LoreCodex 共用同一份书库数据，删掉之后两边都看不到，且不可撤销。`)) return;
    await store.deleteCorpus(state.corpusId);
    state.corpusId = '';
    state.pack = null;
    await refreshCorpora();
    renderManager();
    toast('success', `已删除「${label}」`);
}

// ── 导出到聊天记录 ──────────────────────────────────────────────────────────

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
    const pack = state.pack || await store.getCorpus(state.corpusId);
    const scenes = filterByChapter(flattenScenes(pack, scope), state.exportFrom, state.exportTo).filter((s) => s.text);
    if (!scenes.length) {
        toast('warning', '这个范围内没有可导出的幕。');
        return;
    }

    const char = ctx.characters[chid];
    const charName = String(char.name || ctx.name2 || 'Character');
    const now = Date.now();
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
        console.error('[SceneForge] 等待 #extensions_settings2 超时，面板未注入');
        return;
    }
    injectDrawer();
    await refreshCorpora();
}

init().catch((err) => {
    console.error('[SceneForge] 初始化失败', err);
    $('#sf_meta').text('书库读取失败，请刷新页面重试');
});
