/**
 * lib/bindings.js 测试台：绑定记录、对照结论、按钮数、命名规则。
 *
 * 这些是纯函数，出错的后果是「面板上的数字和按钮对不上」或者「导出文件名里多了个斜杠」，
 * 都不会崩，但很难在真机上一条条试 —— 所以全部在这里钉住。
 *
 * 用法：node test/bindings-harness.mjs
 * 退出码 0 = 全过，1 = 有失败。
 */

import { readFile } from 'node:fs/promises';

async function dataUrl(url) {
    let src = await readFile(url, 'utf8');
    const specs = [...new Set([...src.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]))];
    for (const spec of specs) {
        const dep = await dataUrl(new URL(spec, url));
        src = src.split(`'${spec}'`).join(`'${dep}'`);
    }
    return 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
}

const B = await import(await dataUrl(new URL('../lib/bindings.js', import.meta.url)));

const results = [];
class Fail extends Error {}
function ok(cond, message) { if (!cond) throw new Fail(message); }
function eq(actual, expected, what) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Fail(`${what}：期望 ${e}，实际 ${a}`);
}
function test(name, fn) { results.push({ name, fn }); }

const entry = (fileName, floors, extra = {}) => ({
    fileName, charName: '三体', avatar: 'st.png', floors, scenes: 96, boundAt: 1, ...extra,
});

test('B1 加绑定 / 切换 / 解绑 / active 顺延', () => {
    let all = {};
    all = B.upsert(all, 'k1', entry('A', 96));
    eq(B.activeOf(all, 'k1').fileName, 'A', '刚加的就是当前');
    all = B.upsert(all, 'k1', entry('B', 50));
    eq(B.listOf(all, 'k1').length, 2, '两份并存');
    eq(B.activeOf(all, 'k1').fileName, 'B', '新加的设成当前');
    all = B.setActive(all, 'k1', 'A');
    eq(B.activeOf(all, 'k1').fileName, 'A', '切换');
    all = B.removeFile(all, 'k1', 'A');
    eq(B.activeOf(all, 'k1').fileName, 'B', '解掉当前那份，active 顺到剩下那份');
    all = B.removeFile(all, 'k1', 'B');
    eq(B.bookOf(all, 'k1'), null, '全解完，这本书的记录也没了');
});

test('B2 同名再绑一次是覆盖，不是加一份', () => {
    let all = B.upsert({}, 'k1', entry('A', 96));
    all = B.upsert(all, 'k1', entry('A', 80));
    eq(B.listOf(all, 'k1').length, 1, '还是一份');
    eq(B.listOf(all, 'k1')[0].floors, 80, '楼层数被更新');
});

test('B3 楼层数 vs 幕数：四种结论', () => {
    eq(B.compareFloors(entry('A', 96), 96).verdict, 'equal', '相等');
    const short = B.compareFloors(entry('A', 88), 96);
    eq(short.verdict, 'short', '楼层少');
    eq(short.diff, -8, '差多少');
    ok(/少 8 层/.test(short.text), `文案要写清楚：${short.text}`);
    const long = B.compareFloors(entry('A', 101), 96);
    eq(long.verdict, 'long', '楼层多');
    ok(/多 5 层/.test(long.text), `文案要写清楚：${long.text}`);
    eq(B.compareFloors(entry('A', null), 96).verdict, 'unknown', '不知道楼层数');
});

test('B4 按钮数 = min(楼层数, 幕数)，边界都试一遍', () => {
    eq(B.branchLimit(entry('A', 101), 96), 96, '楼层比幕多：全给');
    eq(B.branchLimit(entry('A', 88), 96), 88, '楼层比幕少：只给前 88 幕');
    eq(B.branchLimit(entry('A', 0), 96), 0, '一层都没有：一个都不给');
    eq(B.branchLimit(entry('A', 1), 96), 1, '只有一层：只给第一幕');
    eq(B.branchLimit(entry('A', null), 96), 96, '不知道楼层数：全给');
    eq(B.branchLimit(null, 96), 96, '没绑定：全给（由调用方决定要不要显示）');
});

test('B5 旧 exportChat 迁移成一条绑定', () => {
    const legacy = { fileName: '老聊天', charName: '三体', avatar: 'st.png', corpusId: 'k1', at: 1700000000000 };
    const { all, changed } = B.migrateLegacy({}, legacy);
    eq(changed, true, '应该迁了');
    const one = B.activeOf(all, 'k1');
    eq(one.fileName, '老聊天', '文件名');
    eq(one.floors, null, '老记录没有楼层数');
    eq(one.boundAt, 1700000000000, '时间戳搬过来');
    // 再迁一次不重复
    const again = B.migrateLegacy(all, legacy);
    eq(again.changed, false, '第二次不该再动');
    eq(B.listOf(again.all, 'k1').length, 1, '不会多出一份');
});

test('B6 脏数据洗掉，不炸也不带进设置', () => {
    const all = B.normalizeAll({
        k1: { active: 'B', files: [{ fileName: 'A', floors: 96 }, { fileName: '' }, null, { fileName: 'A', floors: 1 }] },
        k2: { active: 'x', files: [] },
        k3: 'nonsense',
    });
    eq(Object.keys(all), ['k1'], '空书 / 非对象整个丢掉');
    eq(B.listOf(all, 'k1').length, 1, '重复文件名只留一条');
    eq(B.activeOf(all, 'k1').fileName, 'A', 'active 指丢了就退回第一份');
});

test('B7 导出范围文案：全部 / 部分', () => {
    eq(B.rangeLabel(1, 96, 96, '台球'), '全部', '第一幕到最后一幕 = 全部');
    eq(B.rangeLabel(1, 96, 96, '台球'), '全部', '同上');
    eq(B.rangeLabel(1, 42, 96, '台球'), '1-42幕 台球', '部分');
    eq(B.rangeLabel(1, 42, 96, ''), '1-42幕', '没有幕名就只写范围');
    eq(B.rangeLabel(1, 1, 96, '甲'), '1-1幕 甲', '只有一幕');
});

test('B8 导出文件名', () => {
    eq(B.exportFileName('三体三部曲合集', '1-42幕 台球', '2026-12-09@11h05m'),
        '三体三部曲合集 1-42幕 台球 - 2026-12-09@11h05m', '部分导出');
    eq(B.exportFileName('三体三部曲合集', '全部', '2026-12-09@11h05m'),
        '三体三部曲合集 全部 - 2026-12-09@11h05m', '全部导出');
});

test('B9 分支文件名：有范围 / 没范围', () => {
    eq(B.branchName('三体三部曲合集', '1-42幕 台球', 42, '台球'),
        '三体三部曲合集 1-42幕 台球 - 42幕 台球 分支', '有范围');
    eq(B.branchName('三体三部曲合集', '全部', 42, '台球'),
        '三体三部曲合集 全部 - 42幕 台球 分支', '全部导出分出来的');
    eq(B.branchName('三体三部曲合集', '', 42, '台球'),
        '三体三部曲合集 - 42幕 台球 分支', '外部绑定的聊天没有范围');
});

test('B10 文件名里的非法字符被剥掉（否则服务端直接 400）', () => {
    const n = B.exportFileName('三体/黑暗:森林', '1-42幕 台球', '2026-12-09@11h05m');
    ok(!/[\\/:*?"<>|]/.test(n), `还有非法字符：${n}`);
    eq(n, '三体黑暗森林 1-42幕 台球 - 2026-12-09@11h05m', '剥完长这样');
    const b = B.branchName('a*b', 'c?d', 3, 'e/f');
    ok(!/[\\/:*?"<>|]/.test(b), `分支名还有非法字符：${b}`);
});

test('B11 重名加 #2，再重加 #3', () => {
    eq(B.uniqueName('分支', []), '分支', '不重就用原名');
    eq(B.uniqueName('分支', ['分支']), '分支 #2', '重一次');
    eq(B.uniqueName('分支', ['分支', '分支 #2']), '分支 #3', '重两次');
    eq(B.uniqueName('分支', new Set(['分支'])), '分支 #2', 'Set 也认');
    eq(B.uniqueName('', []), '未命名', '空名兜底');
});

test('B12 标 gone：不删记录，只改标记', () => {
    let all = B.upsert({}, 'k1', entry('A', 96));
    all = B.upsert(all, 'k1', entry('B', 88));
    const next = B.markGone(all, 'k1', new Set(['A']));
    eq(B.listOf(next, 'k1').length, 2, '记录还在');
    eq(B.listOf(next, 'k1').find((f) => f.fileName === 'A').gone, true, 'A 标成不在了');
    eq(B.listOf(next, 'k1').find((f) => f.fileName === 'B').gone, false, 'B 不受影响');
});

test('B13 整条链路：label → 文件名 → 绑定 → 按钮数 → 分支名', () => {
    const total = 96;
    const upTo = 42;
    // 每幕导出到第 42 幕
    const label = B.rangeLabel(1, upTo, total, '台球');
    eq(label, '1-42幕 台球', 'rangeLabel');
    const file = B.exportFileName('三体三部曲合集', label, 'S');
    eq(file, '三体三部曲合集 1-42幕 台球 - S', '文件名带范围');
    let all = B.upsert({}, 'k1', { fileName: file, label, floors: upTo, scenes: total });
    const cur = B.activeOf(all, 'k1');
    eq(cur.label, label, 'label 进了绑定记录');
    eq(B.branchLimit(cur, total), 42, '这份聊天只有 42 层，就只给 42 幕按钮');
    eq(B.branchName('三体三部曲合集', cur.label, 42, '台球'),
        '三体三部曲合集 1-42幕 台球 - 42幕 台球 分支', '分支名沿用导出的范围');

    // 整本导出
    const full = B.rangeLabel(1, total, total, '台球');
    eq(full, '全部', '第一幕到最后一幕 = 全部');
    const allFull = B.upsert({}, 'k1', { fileName: 'x', label: full, floors: total, scenes: total });
    eq(B.branchLimit(B.activeOf(allFull, 'k1'), total), 96, '整本导出给满');
});

test('B14 起始幕（offset）：从第 5 幕起的那份聊天', () => {
    const e = { ...entry('A', 6), offset: 4 };  // 第 0 层 = 第 5 幕
    eq(B.sceneRange(e, 96), { start: 4, end: 10 }, '覆盖第 5–10 幕');
    eq(B.branchLimit(e, 96), 6, '六幕有按钮');
    eq(B.canBranchAt(e, 3, 96), false, '第 4 幕在前面，没有');
    eq(B.canBranchAt(e, 4, 96), true, '第 5 幕是第一层');
    eq(B.canBranchAt(e, 9, 96), true, '第 10 幕是最后一层');
    eq(B.canBranchAt(e, 10, 96), false, '第 11 幕超出去了');
    eq(B.floorAt(e, 4, 96), 0, '第 5 幕 → 第 0 层');
    eq(B.floorAt(e, 9, 96), 5, '第 10 幕 → 第 5 层');
    eq(B.floorAt(e, 3, 96), null, '范围外没有楼层号');
    // 从第 5 幕到第 96 幕还剩 92 幕，6 层当然对不上
    eq(B.compareFloors(e, 96).verdict, 'short', '只导到第 10 幕');
    ok(/第 5 幕起/.test(B.compareFloors(e, 96).text), '文案要写明从第几幕起');
    // 真·从第 5 幕一直导到最后一幕
    const tail = { ...entry('A', 92), offset: 4 };
    eq(B.compareFloors(tail, 96).verdict, 'equal', '92 层 = 第 5–96 幕，对得上');
});

test('B15 offset 脏数据 / 越界都被夹回合法范围', () => {
    eq(B.sceneRange({ floors: 6, offset: -3 }, 96).start, 0, '负数当 0');
    eq(B.sceneRange({ floors: 6, offset: 999 }, 96), { start: 96, end: 96 }, '越过最后一幕：一个都不给');
    eq(B.branchLimit({ floors: 6, offset: 999 }, 96), 0, '同上');
    eq(B.branchLimit({ floors: 100, offset: 90 }, 96), 6, '尾部不足就截到最后一幕');
});

test('B16 自定义映射：第 20–30 楼 ↔ 第 30–40 幕', () => {
    // floorStart 19 = 从第 20 层开始；offset 29 = 第 30 幕；11 对
    const e = { ...entry('A', 42), floorStart: 19, offset: 29, sceneCount: 11 };
    eq(B.isCustomMap(e), true, '认得出是自定义');
    eq(B.sceneRange(e, 96), { start: 29, end: 40 }, '覆盖第 30–40 幕');
    eq(B.branchLimit(e, 96), 11, '十一幕有按钮');
    eq(B.floorAt(e, 29, 96), 19, '第 30 幕 → 第 19 层（界面上的第 20 楼）');
    eq(B.floorAt(e, 39, 96), 29, '第 40 幕 → 第 29 层（第 30 楼）');
    eq(B.floorAt(e, 28, 96), null, '第 29 幕在范围前');
    eq(B.floorAt(e, 40, 96), null, '第 41 幕在范围后');
    ok(/第 20–30 楼 ↔ 第 30–40 幕/.test(B.compareFloors(e, 96).text), '文案写清两头');
});

test('B17 自定义映射：楼比幕多，多余的楼层丢掉', () => {
    // 第 1–20 楼 ↔ 第 1–10 幕：只有 10 对，后 10 层不用
    const e = { ...entry('A', 20), floorStart: 0, offset: 0, sceneCount: 10 };
    eq(B.sceneRange(e, 96), { start: 0, end: 10 }, '只覆盖前 10 幕');
    eq(B.floorAt(e, 9, 96), 9, '第 10 幕 → 第 9 层');
    eq(B.floorAt(e, 10, 96), null, '第 11 幕没有楼层');
    ok(/多出的 10 层不用/.test(B.compareFloors(e, 96).text), '文案要说明丢了几层');
});

test('B18 自定义映射：幕比楼多，只覆盖前面那几幕', () => {
    // 第 1–5 楼 ↔ 第 1–20 幕：只能对上 5 对
    const e = { ...entry('A', 5), floorStart: 0, offset: 0, sceneCount: 5 };
    eq(B.sceneRange(e, 96), { start: 0, end: 5 }, '只覆盖前 5 幕');
    eq(B.branchLimit(e, 96), 5, '按钮只给 5 幕');
});

test('B19 老数据（只有 offset + floors）仍按老规矩走', () => {
    const e = { ...entry('A', 6), offset: 4 };
    eq(B.isCustomMap(e), false, '不是自定义');
    eq(B.sceneRange(e, 96), { start: 4, end: 10 }, '和 v2.1.0 一样');
    eq(B.floorAt(e, 4, 96), 0, '第 5 幕 → 第 0 层');
    // floorStart / sceneCount 的脏数据一律回落
    const dirty = { ...entry('A', 6), floorStart: -5, sceneCount: -1 };
    eq(B.isCustomMap(dirty), false, '负数不算自定义');
    eq(B.floorAt(dirty, 0, 96), 0, '退回默认映射');
});

test('B20 核对绑定：文件被删就丢，拿不到列表不算数', () => {
    const files = [
        { ...entry('活着', 6) },
        { ...entry('被删了', 6) },
        { ...entry('别人的卡', 6), avatar: 'other.png' },
    ];
    const lists = new Map([
        ['st.png', [{ file_id: '活着', chat_items: 7 }]],
        ['other.png', null],   // 这张卡没拿到列表 → 原样留着
    ]);
    const out = B.reconcile(files, (f) => lists.get(f.avatar || ''));
    eq(out.removed, ['被删了'], '只丢掉真的不在了的那份');
    eq(out.keep.length, 2, '另外两份留着');
    eq(out.keep[0].floors, 7, '楼层数跟着列表更新');
    eq(out.keep[1].fileName, '别人的卡', '拿不到列表的不动');
});

test('B21 改名的聊天：绑定里的 fileName 跟着换', () => {
    const all = {
        book: { active: '旧名', files: [{ ...entry('旧名', 6) }, { ...entry('另一份', 6) }] },
    };
    const out = B.renameFile(all, '旧名', '新名');
    eq(out.changed, true, '要报「变了」');
    eq(out.all.book.active, '新名', 'active 跟着走');
    eq(out.all.book.files[0].fileName, '新名', '文件名换了');
    eq(B.renameFile(all, '不存在', '新名').changed, false, '没命中就不算变');
});

// =====================================================================

let pass = 0;
const fails = [];
for (const t of results) {
    try {
        await t.fn();
        pass += 1;
        console.log(`  PASS  ${t.name}`);
    } catch (err) {
        fails.push({ name: t.name, err });
        console.log(`  FAIL  ${t.name}\n        ${err.message}`);
    }
}

console.log(`\n共 ${results.length} 条，通过 ${pass}，失败 ${fails.length}`);
process.exit(fails.length ? 1 : 0);
