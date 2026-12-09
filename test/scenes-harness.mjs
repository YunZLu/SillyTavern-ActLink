/**
 * lib/scenes.js 测试台。
 *
 * 只盯一件事：`flattenScenes(pack, vol, { withText: false })` 这个「不拼正文」的快路径
 * 必须和原来那条带正文的路径给出同样的**计数**，否则面板上的「共几幕 / 多少字」会飘。
 * 这条路径存在的理由就是性能：整本书拼一遍正文是几十万到上百万字符的分配，
 * 章节范围那个输入框每敲一个数字都要走一遍。
 *
 * 用法：node test/scenes-harness.mjs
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

const { flattenScenes, filterByChapter, sceneLabel } = await import(await dataUrl(new URL('../lib/scenes.js', import.meta.url)));

const results = [];
class Fail extends Error {}
function ok(cond, message) { if (!cond) throw new Fail(message); }
function eq(actual, expected, what) {
    if (actual !== expected) throw new Fail(`${what}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function test(name, fn) { results.push({ name, fn }); }

/** 两卷各两幕，其中一幕由两个 node_id 拼成 */
function makePack({ withChars = true } = {}) {
    const scene = (nodeId, order, title, chars, sceneIds = null) => ({
        node_id: nodeId,
        title,
        order,
        ...(withChars ? { chars } : {}),
        ...(sceneIds ? { scene_ids: sceneIds } : {}),
    });
    return {
        id: 'pack-1',
        indexData: {
            arcs: [
                {
                    title: '第一卷 第1章 甲',
                    series: '第一卷',
                    order: 1,
                    scenes: [
                        scene('s1', 1, '第1章 甲', 5),
                        scene('s2', 2, '第2章 乙', 9, ['s2a', 's2b']),
                    ],
                },
                { title: '第二卷 第3章 丙', series: '第二卷', order: 2, scenes: [scene('s3', 3, '第3章 丙', 7)] },
            ],
        },
        textsData: {
            s1: { text: '一二三四五' },   // 5
            s2a: { text: '一二三四' },    // 4
            s2b: { text: '六七八' },      // 3 → 拼起来 4+2+3 = 9
            s3: { text: '一二三四五六七' }, // 7
        },
    };
}

test('S1 默认（不传 opts）仍然带正文，老行为不变', () => {
    const list = flattenScenes(makePack());
    eq(list.length, 3, '幕数');
    eq(list[0].text, '一二三四五', '第一幕正文');
    eq(list[1].text, '一二三四\n\n六七八', '多 node_id 用空行拼起来');
    eq(list[0].hasText, true, 'hasText');
});

test('S2 withText:false 不拼正文，但幕数、标题、楼层信息都在', () => {
    const list = flattenScenes(makePack(), '', { withText: false });
    eq(list.length, 3, '幕数');
    eq(list.map((s) => s.text).join(''), '', '一个字都不该拼出来');
    eq(list.map((s) => s.title).join('|'), '第1章 甲|第2章 乙|第3章 丙', '标题');
    eq(list.map((s) => s.nodeId).join('|'), 's1|s2|s3', 'nodeId');
});

test('S3 有预存 chars 时，两条路径的字数完全一致', () => {
    const a = flattenScenes(makePack());
    const b = flattenScenes(makePack(), '', { withText: false });
    eq(b.map((s) => s.chars).join(','), a.map((s) => s.chars).join(','), '每幕字数');
});

test('S4 没有预存 chars 时，两条路径的字数也基本一致（差值只来自分隔符/首尾空白）', () => {
    const a = flattenScenes(makePack({ withChars: false }));
    const b = flattenScenes(makePack({ withChars: false }), '', { withText: false });
    for (let i = 0; i < a.length; i += 1) {
        const diff = Math.abs(a[i].chars - b[i].chars);
        ok(diff <= 4, `第 ${i + 1} 幕字数差得太多：带正文 ${a[i].chars} vs 不拼 ${b[i].chars}`);
        ok(b[i].chars > 0, `第 ${i + 1} 幕在不拼正文时也该数出字数`);
    }
});

test('S5 hasText：空正文的幕两边都认成「没有正文」', () => {
    const pack = makePack();
    pack.textsData.s3 = { text: '' };
    const a = flattenScenes(pack);
    const b = flattenScenes(pack, '', { withText: false });
    eq(a[2].hasText, false, '带正文路径');
    eq(b[2].hasText, false, '不拼路径');
    eq(a[2].text, '', '带正文路径：空就是空');
});

test('S6 分卷过滤对两条路径结果一致', () => {
    const a = flattenScenes(makePack(), '第二卷');
    const b = flattenScenes(makePack(), '第二卷', { withText: false });
    eq(b.length, 1, '第二卷只有一幕');
    eq(b[0].title, a[0].title, '标题一致');
    eq(b[0].chars, a[0].chars, '字数一致');
});

test('S7 filterByChapter 吃两种列表都一样（楼层号不能飘）', () => {
    const a = filterByChapter(flattenScenes(makePack()), '2', '3');
    const b = filterByChapter(flattenScenes(makePack(), '', { withText: false }), '2', '3');
    eq(b.length, a.length, '挑出来的幕数');
    eq(b.map((s) => s.nodeId).join('|'), a.map((s) => s.nodeId).join('|'), '挑出来的幕');
});

/** 标签：幕自己的 tone_tags 优先，没有就沿用章的；空白去掉、重复去掉 */
test('S8 标签从 LoreCodex 的 tone_tags 取', () => {
    const pack = {
        indexData: {
            arcs: [{
                title: '第1章 甲',
                series: '第一卷',
                order: 1,
                tone_tags: ['战斗/危机'],
                scenes: [
                    { node_id: 'a', order: 1, title: '第1章 甲' },
                    { node_id: 'b', order: 2, title: '第1章 乙', tone_tags: [' 温情/日常 ', '战斗/危机', ''] },
                ],
            }],
        },
        textsData: { a: { text: '一' }, b: { text: '二' } },
    };
    const list = flattenScenes(pack);
    eq(list[0].tags.join('|'), '战斗/危机', '幕没有自己的标签 → 沿用章的');
    eq(list[1].tags.join('|'), '温情/日常|战斗/危机', '幕自己的标签优先，去空白、去重');
    // 不拼正文那条路径也要带上标签（搜索走的是它）
    const fast = flattenScenes(pack, '', { withText: false });
    eq(fast[1].tags.join('|'), '温情/日常|战斗/危机', '不拼正文时标签也在');
});

/** 章内序号：没幕名时拼「章名 n」要用 */
test('S9 幕记住自己在章里是第几幕、这章一共几幕', () => {
    const pack = {
        indexData: {
            arcs: [{
                title: '第2章 章名2', series: '', order: 1,
                scenes: [
                    { node_id: 'a', order: 1, title: '第2章 章名2' },
                    { node_id: 'b', order: 2, title: '第2章 章名2' },
                    { node_id: 'c', order: 3, title: '第2章 章名2' },
                ],
            }],
        },
        textsData: { a: { text: '一' }, b: { text: '二' }, c: { text: '三' } },
    };
    const list = flattenScenes(pack);
    eq(list.map((s) => s.arcIndex).join(','), '1,2,3', '章内序号');
    eq(list.map((s) => s.arcSceneCount).join(','), '3,3,3', '本章幕数');
});

/** 命名：不再出现「正文」；没幕名 → 章名（多幕补序号，不加括号） */
test('S10 没幕名：一章一幕写章名，一章多幕写「章名 n」', () => {
    const one = flattenScenes({
        indexData: { arcs: [{ title: '第3章 孤峰', series: '', order: 1, scenes: [{ node_id: 'a', order: 1, title: '第3章 孤峰' }] }] },
        textsData: { a: { text: '一' } },
    });
    eq(sceneLabel(one[0]), '孤峰', '一章一幕 → 章名（去掉章号）');

    const many = flattenScenes({
        indexData: {
            arcs: [{
                title: '第4章 起局', series: '', order: 1,
                scenes: [
                    { node_id: 'a', order: 1, title: '第4章 起局' },
                    { node_id: 'b', order: 2, title: '第4章 起局' },
                ],
            }],
        },
        textsData: { a: { text: '一' }, b: { text: '二' } },
    });
    eq(sceneLabel(many[0]), '起局 1', '多幕第一幕');
    eq(sceneLabel(many[1]), '起局 2', '多幕第二幕，不带括号');
    ok(!sceneLabel(many[0]).includes('正文'), '不能再写「正文」');
});

test('S11 有幕名：去掉重复章号；full 保留完整标题', () => {
    const list = flattenScenes({
        indexData: {
            arcs: [{
                title: '第12章 台球', series: '', order: 1,
                scenes: [{ node_id: 'a', order: 1, title: '第12章 台球（上）' }],
            }],
        },
        textsData: { a: { text: '一' } },
    });
    eq(sceneLabel(list[0]), '台球（上）', '默认去掉章号');
    eq(sceneLabel(list[0], { full: true }), '第12章 台球（上）', 'full 保留原样');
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
