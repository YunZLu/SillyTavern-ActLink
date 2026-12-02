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
import { flattenScenes, listVolumes } from './lib/scenes.js';

const ctxOf = () => window.SillyTavern.getContext();

const MODULE_KEY = 'scene_forge';

const state = {
    corpora: [],
    corpusId: '',
    pack: null,
    scope: '',
    sceneIndex: -1,
};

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
    const total = flattenScenes(state.pack).length;
    const chars = state.pack.indexData?.stats?.total_chars ?? 0;
    $meta.text(`共 ${total} 幕 · ${fmtChars(chars)} · 将生成 0–${Math.max(total - 1, 0)} 楼`);
    $btn.prop('disabled', total === 0).text('导出当前幕到聊天记录');
}

// ── 侧边栏面板 ──────────────────────────────────────────────────────────────

function injectDrawer() {
    if ($('#sf_drawer_root').length) return;
    const html = `
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>SceneForge 分幕工坊</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div id="sf_drawer_root" class="inline-drawer-content sf-drawer">
            <div class="sf-row">
                <select id="sf_corpus" class="text_pole" title="选择书库"></select>
            </div>
            <div id="sf_meta" class="sf-meta">加载中…</div>
            <button type="button" id="sf_open_manager" class="menu_button sf-btn">打开书库管理面板</button>
            <button type="button" id="sf_export" class="menu_button sf-btn sf-btn-primary">导出当前幕到聊天记录</button>
            <div id="sf_status" class="sf-status"></div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#sf_corpus').on('change', async function () {
        state.corpusId = String($(this).val() || '');
        persistSettings();
        await loadCurrentPack();
    });
    $('#sf_open_manager').on('click', () => openManager());
    $('#sf_export').on('click', () => runExport(''));
}

function loadSettings() {
    const settings = ctxOf().extensionSettings;
    if (!settings[MODULE_KEY]) settings[MODULE_KEY] = {};
    state.corpusId = String(settings[MODULE_KEY].corpusId || '');
}

function persistSettings() {
    const ctx = ctxOf();
    if (!ctx.extensionSettings[MODULE_KEY]) ctx.extensionSettings[MODULE_KEY] = {};
    ctx.extensionSettings[MODULE_KEY].corpusId = state.corpusId;
    ctx.saveSettingsDebounced();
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
        <div class="sf-modal-box">
            <div class="sf-modal-head">
                <b>书库管理</b>
                <div class="sf-modal-actions">
                    <label class="menu_button sf-btn-sm" title="导入 .txt / .md / .epub 小说，离线切分成幕">
                        导入新书库
                        <input id="sf_file" type="file" accept=".txt,.md,.text,.epub" hidden />
                    </label>
                    <button type="button" id="sf_refresh" class="menu_button sf-btn-sm">刷新</button>
                    <button type="button" id="sf_delete" class="menu_button sf-btn-sm sf-btn-danger">删除当前书库</button>
                    <button type="button" id="sf_close" class="menu_button sf-btn-sm">关闭</button>
                </div>
            </div>
            <div class="sf-modal-body">
                <div class="sf-list-pane"><div id="sf_list" class="sf-list"></div></div>
                <div class="sf-detail-pane"><div id="sf_detail" class="sf-detail"></div></div>
            </div>
            <div class="sf-modal-foot">
                <label class="sf-foot-label">导出范围
                    <select id="sf_scope" class="text_pole"></select>
                </label>
                <button type="button" id="sf_modal_export" class="menu_button sf-btn-primary">导出到聊天记录</button>
                <span id="sf_foot_hint" class="sf-foot-hint"></span>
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
        renderExportHint();
    });
    $('#sf_modal_export').on('click', () => runExport(state.scope));

    renderManager();
}

function renderManager() {
    if (!$('#sf_modal').length) return;
    const $list = $('#sf_list');
    if (!state.corpora.length) {
        $list.html('<div class="sf-empty">还没有书库。点右上角「导入新书库」把小说切成幕。</div>');
    } else {
        $list.html(state.corpora.map((c) => {
            const st = c.indexData?.stats || {};
            const active = c.id === state.corpusId ? ' active' : '';
            return `<div class="sf-item${active}" data-id="${esc(c.id)}">
                <div class="sf-item-name">${esc(c.config?.name || c.id)}</div>
                <div class="sf-item-sub">${st.scenes ?? 0} 幕 · ${st.arcs ?? 0} 篇 · ${fmtChars(st.total_chars)}</div>
            </div>`;
        }).join(''));
        $list.find('.sf-item').on('click', async function () {
            state.corpusId = String($(this).data('id'));
            persistSettings();
            renderCorpusSelect();
            await loadCurrentPack();
            renderManager();
        });
    }
    renderDetail();
    renderScopeSelect();
}

function renderScopeSelect() {
    const $scope = $('#sf_scope');
    if (!$scope.length) return;
    const vols = state.pack ? listVolumes(state.pack) : [];
    const opts = ['<option value="">全部（整本书库）</option>']
        .concat(vols.map((v) => `<option value="${esc(v)}"${v === state.scope ? ' selected' : ''}>${esc(v)}</option>`));
    $scope.html(opts.join(''));
    if (state.scope && !vols.includes(state.scope)) state.scope = '';
    renderExportHint();
}

function renderExportHint() {
    if (!state.pack) { $('#sf_foot_hint').text(''); return; }
    const n = flattenScenes(state.pack, state.scope).length;
    $('#sf_foot_hint').text(n ? `将写入 ${n} 层：0–${n - 1} 楼` : '该范围内没有幕');
}

function renderDetail() {
    const $d = $('#sf_detail');
    if (!state.pack) {
        $d.html('<div class="sf-empty">选择左侧书库查看结构预览。</div>');
        return;
    }
    const report = importer.inspectCorpusStructure(state.pack);
    const scenes = flattenScenes(state.pack);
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

    const sceneRows = scenes.map((s, i) => `
        <div class="sf-scene${i === state.sceneIndex ? ' active' : ''}" data-i="${i}">
            <span class="sf-scene-no">${i}</span>
            <span class="sf-scene-title">${esc(s.title)}</span>
            <span class="sf-scene-meta">${esc(s.series)} · ${fmtChars(s.chars)}</span>
        </div>`).join('');

    const cur = state.sceneIndex >= 0 ? scenes[state.sceneIndex] : null;

    $d.html(`
        <div class="sf-detail-head">
            <div class="sf-detail-name">${esc(cfgName)}</div>
            <div class="sf-chips">${chips}</div>
            ${warnHtml}
        </div>
        <div class="sf-section-title">分卷明细</div>
        <table class="sf-table">
            <thead><tr><th>卷</th><th>篇</th><th>幕</th><th>字数</th></tr></thead>
            <tbody>${volRows || '<tr><td colspan="4">未识别到分卷</td></tr>'}</tbody>
        </table>
        <div class="sf-section-title">幕列表（点一行看正文，序号即聊天楼层）</div>
        <div class="sf-scenes">${sceneRows || '<div class="sf-empty">没有幕</div>'}</div>
        <div class="sf-reader">
            <div class="sf-reader-head">${cur ? `第 ${state.sceneIndex} 楼 · ${esc(cur.title)}` : '正文预览'}</div>
            <div class="sf-reader-body">${cur ? esc(cur.text) : '点上方任意一幕查看正文。'}</div>
        </div>
    `);

    $d.find('.sf-scene').on('click', function () {
        state.sceneIndex = Number($(this).data('i'));
        renderDetail();
    });
}

// ── 导入 ────────────────────────────────────────────────────────────────────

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

        const corpusId = makeCorpusId(name);
        if (state.corpora.some((c) => c.id === corpusId) && !confirm(`已存在同名书库「${name}」，覆盖吗？`)) {
            return;
        }

        const pack = importer.buildNovelCorpusInBrowser({ rawText, corpusId, name });
        const report = importer.inspectCorpusStructure(pack);
        if (report.severity === 'error') {
            const first = report.warnings.find((w) => w.level === 'error');
            throw new Error(first?.message || '切分结果异常，已中止');
        }

        await store.saveCorpus(pack);
        state.corpusId = corpusId;
        persistSettings();
        await refreshCorpora();
        renderManager();
        toast('success', `已切分「${name}」：${report.arcCount} 篇 / ${report.sceneCount} 幕`);
    } catch (err) {
        toast('error', String(err?.message || err));
        $('#sf_status').text(`导入失败：${err?.message || err}`);
    }
}

async function deleteCurrent() {
    if (!state.corpusId) return;
    const meta = currentCorpusMeta();
    const label = meta?.config?.name || state.corpusId;
    if (!confirm(`删除书库「${label}」？此操作不可撤销。`)) return;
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
    const scenes = flattenScenes(pack, scope).filter((s) => s.text);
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
        mes: s.text,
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
