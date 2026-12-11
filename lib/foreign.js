/**
 * 只读地看 LoreCodex 的书库（不共用，只是借来看）。
 *
 * 规矩：这里**只读不写**。永远不 put / delete / clear 对方的库，
 * 所以分幕联动不会影响 LoreCodex 的数据，删书也只删自己库里的副本。
 *
 * 打开时故意不传版本号：传版本号会触发对方的 onupgradeneeded，
 * 一旦我们传的版本比对方低就直接 VersionError，比对方高又会强行升级对方结构。
 */
const LEGACY_DB = 'lorecodex_browser_store_v2';
const META_STORE = 'corpora_meta';
const TEXTS_STORE = 'corpora_texts';

let dbPromise = null;

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
}

/** 库里到底有没有这个数据库：先问 databases()，问不到就当作有（真打开时再兜底）。 */
async function dbExists() {
    try {
        if (typeof indexedDB?.databases === 'function') {
            const list = await indexedDB.databases();
            return Array.isArray(list) && list.some((d) => d && d.name === LEGACY_DB);
        }
    } catch (_) { /* 某些内核会抛，忽略 */ }
    return true;
}

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            dbPromise = null;
            reject(new Error('当前环境不支持 IndexedDB'));
            return;
        }
        const req = indexedDB.open(LEGACY_DB); // 不传版本：用对方现有的版本，绝不触发升级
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
        req.onblocked = () => {
            dbPromise = null;
            reject(new Error('LoreCodex 书库正被占用，稍后再试'));
        };
    });
    return dbPromise;
}

export async function isAvailable() {
    return dbExists();
}

/** LoreCodex 里有哪些书（只读元信息）。没有这个库 / 没有对应的 store 就返回空数组。 */
export async function listCorpora() {
    if (!(await dbExists())) return [];
    const db = await openDb();
    if (!db.objectStoreNames.contains(META_STORE)) return [];
    const tx = db.transaction(META_STORE, 'readonly');
    const req = tx.objectStore(META_STORE).getAll();
    await txDone(tx);
    const rows = Array.isArray(req.result) ? req.result : [];
    return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

/** 仅读取 LoreCodex 书库元信息（不加载正文 store），用于秒开预览。 */
export async function getCorpusMeta(id) {
    const cid = String(id || '').trim();
    if (!cid) return null;
    const db = await openDb();
    if (!db.objectStoreNames.contains(META_STORE)) return null;
    const tx = db.transaction([META_STORE], 'readonly');
    const metaReq = tx.objectStore(META_STORE).get(cid);
    await txDone(tx);
    const meta = metaReq.result;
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

/** 按需读取 LoreCodex 书库正文数据（textsData）。 */
export async function getCorpusTexts(id) {
    const cid = String(id || '').trim();
    if (!cid) return {};
    const db = await openDb();
    if (!db.objectStoreNames.contains(TEXTS_STORE)) return {};
    const tx = db.transaction([TEXTS_STORE], 'readonly');
    const textsReq = tx.objectStore(TEXTS_STORE).get(cid);
    await txDone(tx);
    return textsReq.result?.textsData || {};
}

/** 读一本 LoreCodex 的书，结构转成和 importer 产出一样，方便直接预览 / 导出。 */
export async function getCorpus(id) {
    const cid = String(id || '').trim();
    if (!cid) return null;
    const db = await openDb();
    if (!db.objectStoreNames.contains(META_STORE)) return null;
    const hasTexts = db.objectStoreNames.contains(TEXTS_STORE);
    const tx = db.transaction(hasTexts ? [META_STORE, TEXTS_STORE] : [META_STORE], 'readonly');
    const metaReq = tx.objectStore(META_STORE).get(cid);
    const textsReq = hasTexts ? tx.objectStore(TEXTS_STORE).get(cid) : null;
    await txDone(tx);
    const meta = metaReq.result;
    if (!meta) return null;
    return {
        id: meta.id,
        config: meta.config,
        indexData: meta.indexData,
        graphData: Array.isArray(meta.graphData) ? meta.graphData : [],
        textsData: textsReq?.result?.textsData || {},
    };
}
