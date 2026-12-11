/**
 * 分幕联动自己的书库存储。
 *
 * v1.6.0 起不再和 LoreCodex 共用 IndexedDB。以前共用一个库有两个问题：
 *   1. 在任意一边删书，另一边也跟着没了，而且没有回收站；
 *   2. 两边的 objectStore 版本绑在一起，谁改结构都可能踩到对方的升级逻辑。
 * 现在各存各的：本文件只管 `sceneforge_store_v1`（可读可写）。
 * 想看 LoreCodex 的书走 lib/foreign.js —— 那边是只读的，永远不写对方的库。
 */
const DB_NAME = 'sceneforge_store_v1';
const DB_VERSION = 1;
const META_STORE = 'corpora_meta';
const TEXTS_STORE = 'corpora_texts';

let dbPromise = null;

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            dbPromise = null;
            reject(new Error('当前环境不支持 IndexedDB'));
            return;
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(TEXTS_STORE)) db.createObjectStore(TEXTS_STORE, { keyPath: 'id' });
        };
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => { dbPromise = null; try { db.close(); } catch (_) {} };
            db.onclose = () => { dbPromise = null; };
            resolve(db);
        };
        req.onerror = () => {
            dbPromise = null;
            reject(req.error || new Error('IndexedDB 打开失败'));
        };
    });
    return dbPromise;
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
}

/** 列出所有书库的元信息（不含正文），按更新时间倒序。 */
export async function listCorpora() {
    const db = await openDb();
    const tx = db.transaction(META_STORE, 'readonly');
    const req = tx.objectStore(META_STORE).getAll();
    await txDone(tx);
    const rows = Array.isArray(req.result) ? req.result : [];
    return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

/** 仅读取书库元信息（不读取体积较大的正文 store），用于首屏列表与幕目录秒开。 */
export async function getCorpusMeta(id) {
    const cid = String(id || '').trim();
    if (!cid) return null;
    const db = await openDb();
    const tx = db.transaction([META_STORE], 'readonly');
    const req = tx.objectStore(META_STORE).get(cid);
    await txDone(tx);
    const meta = req.result;
    if (!meta) return null;
    return {
        id: meta.id,
        config: meta.config,
        indexData: meta.indexData,
        graphData: Array.isArray(meta.graphData) ? meta.graphData : [],
        textsData: {},
        _textsLoaded: false,
    };
}

/** 按需读取书库正文数据（textsData）。 */
export async function getCorpusTexts(id) {
    const cid = String(id || '').trim();
    if (!cid) return {};
    const db = await openDb();
    const tx = db.transaction([TEXTS_STORE], 'readonly');
    const req = tx.objectStore(TEXTS_STORE).get(cid);
    await txDone(tx);
    return req.result?.textsData || {};
}

/** 读取整本书库（元信息 + 正文），返回与 importer 产出一致的 pack 结构。 */
export async function getCorpus(id) {
    const cid = String(id || '').trim();
    if (!cid) return null;
    const db = await openDb();
    const tx = db.transaction([META_STORE, TEXTS_STORE], 'readonly');
    const metaReq = tx.objectStore(META_STORE).get(cid);
    const textsReq = tx.objectStore(TEXTS_STORE).get(cid);
    await txDone(tx);
    const meta = metaReq.result;
    if (!meta) return null;
    return {
        id: meta.id,
        config: meta.config,
        indexData: meta.indexData,
        graphData: Array.isArray(meta.graphData) ? meta.graphData : [],
        textsData: textsReq.result?.textsData || {},
    };
}

export async function hasCorpus(id) {
    const cid = String(id || '').trim();
    if (!cid) return false;
    const db = await openDb();
    const tx = db.transaction(META_STORE, 'readonly');
    const req = tx.objectStore(META_STORE).getKey(cid);
    await txDone(tx);
    return req.result !== undefined;
}

export async function saveCorpus(pack) {
    const db = await openDb();
    const tx = db.transaction([META_STORE, TEXTS_STORE], 'readwrite');
    tx.objectStore(META_STORE).put({
        id: pack.id,
        config: pack.config,
        indexData: pack.indexData,
        graphData: Array.isArray(pack.graphData) ? pack.graphData : [],
        updatedAt: new Date().toISOString(),
    });
    tx.objectStore(TEXTS_STORE).put({ id: pack.id, textsData: pack.textsData || {} });
    await txDone(tx);
}

/** 只删自己库里的这本，碰不到 LoreCodex。 */
export async function deleteCorpus(id) {
    const db = await openDb();
    const tx = db.transaction([META_STORE, TEXTS_STORE], 'readwrite');
    tx.objectStore(META_STORE).delete(id);
    tx.objectStore(TEXTS_STORE).delete(id);
    await txDone(tx);
}
