/**
 * lib/db-retry.js 测试台。
 *
 * 这里验的不是「数据库能不能跑」——那在它自己那边；这里只验我们的三件事：
 *   1. 派发的是不是那两个事件、顺序对不对、参数对不对
 *   2. 派发期间 synthetic 标记立着（parallel.js 的抢跑靠它让路），派发完放下
 *   3. 各种岔子（最后一楼不是用户消息 / 它自己中止 / 它根本没响应 / 向量召回）
 *      都变成一句人话，不往外抛、不卡住浮板
 *
 * 用法：node test/db-retry-harness.mjs
 * 退出码 0 = 全过，1 = 有失败。
 */

import { readFile } from 'node:fs/promises';

const muted = [];
console.warn = (...a) => { muted.push(a.map(String).join(' ').slice(0, 200)); };
console.error = (...a) => { muted.push(a.map(String).join(' ').slice(0, 200)); };

async function dataUrl(url) {
    let src = await readFile(url, 'utf8');
    const specs = [...new Set([...src.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]))];
    for (const spec of specs) {
        const dep = await dataUrl(new URL(spec, url));
        src = src.split(`'${spec}'`).join(`'${dep}'`);
    }
    return 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
}

const { createDbRetry } = await import(await dataUrl(new URL('../lib/db-retry.js', import.meta.url)));
const { isSynthetic } = await import(await dataUrl(new URL('../lib/synthetic.js', import.meta.url)));

const results = [];
class Fail extends Error {}
function ok(cond, message) { if (!cond) throw new Fail(message); }
function eq(actual, expected, what) {
    if (actual !== expected) throw new Fail(`${what}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function test(name, fn) { results.push({ name, fn }); }

/** 假酒馆：事件照实记，能让某一次派发抛 AbortError */
function makeHost(chat) {
    const calls = [];
    let boomOn = '';
    const host = {
        calls,
        boom(event) { boomOn = event; },
        eventSource: {
            async emit(event, ...args) {
                calls.push({ event, args, synthetic: isSynthetic() });
                if (event === boomOn) {
                    const err = new Error('发送前处理已接管本次生成。');
                    err.name = 'AbortError';
                    throw err;
                }
            },
        },
    };
    globalThis.window = { SillyTavern: { getContext: () => ({ eventSource: host.eventSource, chat }) } };
    return host;
}

/** 假的气泡观察器：scan 一次就等于「它挂出了气泡」 */
function makeSources({ seen = true, ok: good = true, err = '' } = {}) {
    const s = {
        lastFeature: '',
        dbSeen: false,
        marked: 0,
        scanned: 0,
        resetDb() { s.marked += 1; s.dbSeen = false; },
        scan() { s.scanned += 1; if (seen) s.dbSeen = true; },
        finishDb() { const r = { seen: s.dbSeen, ok: good, err: good ? '' : err }; s.dbSeen = false; return r; },
    };
    return s;
}

const userTurn = () => ([
    { name: 'User', is_user: true, is_system: false, mes: '第一句', extra: {} },
    { name: 'AI', is_user: false, is_system: false, mes: '回复一', extra: {} },
    { name: 'User', is_user: true, is_system: false, mes: '这一轮要推进的话', extra: {} },
]);

// =====================================================================

test('D1 正常重试：先补 message_sent，再派 GENERATION_AFTER_COMMANDS', async () => {
    const chat = userTurn();
    const host = makeHost(chat);
    const sources = makeSources({ ok: true });
    const r = await createDbRetry({ sources, bubbleWait: 50 }).run();

    eq(r.ok, true, '结果');
    eq(host.calls.length, 2, '派发了几个事件');
    eq(host.calls[0].event, 'message_sent', '第一个事件');
    eq(host.calls[0].args[0], 2, '补的是哪一楼');
    eq(host.calls[1].event, 'GENERATION_AFTER_COMMANDS', '第二个事件');
    eq(host.calls[1].args[0], 'normal', 'type');
    eq(host.calls[1].args[2], false, 'dryRun');
    eq(typeof host.calls[1].args[1], 'object', 'params 要给个对象，它会在上面挂标记');
    eq(sources.marked, 1, '重试前要把旧气泡记成旧的');
});

test('D2 派发期间 synthetic 立着，派发完放下', async () => {
    const chat = userTurn();
    const host = makeHost(chat);
    await createDbRetry({ sources: makeSources(), bubbleWait: 50 }).run();
    eq(host.calls.every((c) => c.synthetic), true, '两次派发都该带标记');
    eq(isSynthetic(), false, '结束后必须放下，不然以后真的发消息会被拦掉');
});

test('D3 最后一楼不是用户消息：一个事件都不派发', async () => {
    const chat = [{ name: 'User', is_user: true, mes: '问', extra: {} },
        { name: 'AI', is_user: false, mes: '答', extra: {} }];
    const host = makeHost(chat);
    const r = await createDbRetry({ sources: makeSources(), bubbleWait: 50 }).run();
    eq(r.ok, false, '结果');
    eq(host.calls.length, 0, '不该派发');
    ok(/最后一楼/.test(r.err), `错误要说清原因，实际：${r.err}`);
});

test('D4 空消息 / 空对话：直接拒绝', async () => {
    const host = makeHost([]);
    let r = await createDbRetry({ sources: makeSources(), bubbleWait: 50 }).run();
    eq(r.ok, false, '空对话');
    eq(host.calls.length, 0, '空对话不该派发');

    const chat = [{ name: 'User', is_user: true, mes: '   ', extra: {} }];
    makeHost(chat);
    r = await createDbRetry({ sources: makeSources(), bubbleWait: 50 }).run();
    eq(r.ok, false, '空消息');
});

test('D5 它自己中止（AbortError）：接住，报失败，不往外抛', async () => {
    const chat = userTurn();
    const host = makeHost(chat);
    host.boom('GENERATION_AFTER_COMMANDS');
    const sources = makeSources({ seen: false });
    const r = await createDbRetry({ sources, bubbleWait: 50 }).run();
    eq(r.ok, false, '结果');
    ok(/中止/.test(r.err), `要说清是它自己停的，实际：${r.err}`);
});

test('D6 它没响应（没挂气泡）：报「没响应」，不是「成功」', async () => {
    const chat = userTurn();
    makeHost(chat);
    const sources = makeSources({ seen: false });
    const r = await createDbRetry({ sources, bubbleWait: 120 }).run();
    eq(r.ok, false, '没气泡不能算成功');
    eq(r.seen, false, 'seen');
    ok(/没有响应/.test(r.err), `错误文案，实际：${r.err}`);
});

test('D7 气泡是 error：把它的原话带出来', async () => {
    const chat = userTurn();
    makeHost(chat);
    const sources = makeSources({ ok: false, err: '规划失败：上游 500' });
    const r = await createDbRetry({ sources, bubbleWait: 50 }).run();
    eq(r.ok, false, '结果');
    eq(r.err, '规划失败：上游 500', '错误原文');
});

test('D8 向量召回那一支：不派发（重跑的位置不在这，接了也没用）', async () => {
    const chat = userTurn();
    const host = makeHost(chat);
    const sources = makeSources();
    sources.lastFeature = '纪要召回';
    const r = await createDbRetry({ sources, bubbleWait: 50 }).run();
    eq(r.ok, false, '结果');
    eq(host.calls.length, 0, '不该派发');
    ok(/向量/.test(r.err), `要说清为什么，实际：${r.err}`);
});

test('D9 上一次还在跑：第二次直接拒绝，不叠着派发', async () => {
    const chat = userTurn();
    const host = makeHost(chat);
    const d = createDbRetry({ sources: makeSources(), bubbleWait: 50 });
    const first = d.run();
    const second = await d.run();
    eq(second.ok, false, '第二次结果');
    ok(/还没结束/.test(second.err), `文案，实际：${second.err}`);
    eq((await first).ok, true, '第一次照常');
    eq(host.calls.length, 2, '只该派发一轮');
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
if (muted.length) console.log(`（期间插件打了 ${muted.length} 条 warn，已静音）`);
process.exit(fails.length ? 1 : 0);
