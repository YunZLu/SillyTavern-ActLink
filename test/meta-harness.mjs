/**
 * 元信息测试台：manifest.json 和 index.js 里写死的那几个字得对得上。
 *
 * 这几条没有逻辑，纯粹是防手滑：版本号两边各写一份、品牌名散在标题和 toast 里，
 * 发版时最容易漏改一处，然后就出现「扩展列表写 v2.0.0、面板写 v1.11.1」这种事。
 *
 * 用法：node test/meta-harness.mjs
 * 退出码 0 = 全过，1 = 有失败。
 */

import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
const indexSrc = await readFile(new URL('index.js', root), 'utf8');
const cssSrc = await readFile(new URL('style.css', root), 'utf8');

const results = [];
class Fail extends Error {}
function ok(cond, message) { if (!cond) throw new Fail(message); }
function eq(actual, expected, what) {
    if (actual !== expected) throw new Fail(`${what}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function test(name, fn) { results.push({ name, fn }); }

/** 从 index.js 里抠一个 `const NAME = '...'` 的字面量 */
function constOf(name) {
    const m = indexSrc.match(new RegExp(`const\\s+${name}\\s*=\\s*'([^']*)'`));
    return m ? m[1] : null;
}

const VERSION = constOf('VERSION');
const BRAND = constOf('BRAND');
const BRAND_SUB = constOf('BRAND_SUB');

test('M1 两边版本号一致', () => {
    ok(VERSION, 'index.js 里没有 VERSION 常量');
    eq(VERSION, manifest.version, 'index.js VERSION 和 manifest.version');
    ok(/^\d+\.\d+\.\d+$/.test(VERSION), `VERSION 不像个版本号：${VERSION}`);
});

test('M2 display_name = 品牌 + 副名', () => {
    eq(manifest.display_name, `${BRAND} · ${BRAND_SUB}`, 'manifest.display_name');
});

test('M3 品牌里不再出现「剧情」两个字', () => {
    ok(!`${BRAND}${BRAND_SUB}`.includes('剧情'), `品牌还带着「剧情」：${BRAND} / ${BRAND_SUB}`);
    ok(!manifest.display_name.includes('剧情'), `display_name 还带着「剧情」：${manifest.display_name}`);
});

test('M4 旧名 SceneForge / 分幕工坊 已经清干净', () => {
    for (const [file, src] of [['manifest.json', JSON.stringify(manifest)], ['index.js', indexSrc], ['style.css', cssSrc]]) {
        ok(!/SceneForge|分幕工坊/.test(src), `${file} 里还留着旧名`);
    }
});

test('M5 homePage 指向改名后的仓库', () => {
    eq(manifest.homePage, 'https://github.com/YunZLu/SillyTavern-ActLink', 'manifest.homePage');
});

test('M6 抽屉标题真的用了 BRAND / BRAND_SUB / VERSION', () => {
    ok(indexSrc.includes('${BRAND}'), '标题里没用 ${BRAND}');
    ok(indexSrc.includes('${BRAND_SUB}'), '标题里没用 ${BRAND_SUB}');
    ok(indexSrc.includes('v${VERSION}'), '标题里没写版本号');
});

test('M7 设置 key 换了名，旧 key 只留着做迁移', () => {
    eq(constOf('MODULE_KEY'), 'actlink', 'MODULE_KEY');
    eq(constOf('LEGACY_MODULE_KEY'), 'scene_forge', 'LEGACY_MODULE_KEY');
    ok(/migrateLegacySettings\(settings\)/.test(indexSrc), 'loadSettings 里没调迁移');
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
