/**
 * 书库存储层。
 * 刻意与 LoreCodex 共用同一个 IndexedDB（库名、版本、store、记录结构完全一致），
 * 这样两边建的书库可以互相看见，不必重复切割。
 * shortcut: 只做 idb 模式，不支持 LoreCodex 的 st-files 跨设备存储；要跨设备时回 LoreCodex 切换存储模式。
 */
const DB_NAME = 'lorecodex_browser_store_v2';
const DB_VERSION = 4;
const META_STORE = 'corpora_meta';
const TEXTS_STORE = 'corpora_texts';
const RUNTIME_STORE = 'runtime_meta';
const ST_CACHE_STORE = 'st_files_cache';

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
            // 与 LoreCodex 完全一致，避免抢先建库时把对方的 store 漏掉
            if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(TEXTS_STORE)) db.createObjectStore(TEXTS_STORE, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(RUNTIME_STORE)) db.createObjectStore(RUNTIME_STORE, { keyPath: 'key' });
            if (!db.objectStoreNames.contains(ST_CACHE_STORE)) {
                const st = db.createObjectStore(ST_CACHE_STORE, { keyPath: 'id' });
                st.createIndex('lastAccessAt', 'lastAccessAt', { unique: false });
            }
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

/**
 * 删一本书。
 * 注意：这份数据是 LoreCodex 和分幕工坊共用的，删掉两边都会消失。
 * 连带把 LoreCodex 存在 runtime_meta 里的附属数据（馆员记忆 / 目录向量）一起清掉，
 * 否则那本书在 LoreCodex 里删过之后还会留下孤儿记录。
 */
export async function deleteCorpus(id) {
    const db = await openDb();
    const stores = [META_STORE, TEXTS_STORE];
    const hasRuntime = db.objectStoreNames.contains(RUNTIME_STORE);
    if (hasRuntime) stores.push(RUNTIME_STORE);
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore(META_STORE).delete(id);
    tx.objectStore(TEXTS_STORE).delete(id);
    if (hasRuntime) {
        tx.objectStore(RUNTIME_STORE).delete(`librarian_memory:${id}`);
        tx.objectStore(RUNTIME_STORE).delete(`toc_vectors:${id}`);
    }
    await txDone(tx);
}
