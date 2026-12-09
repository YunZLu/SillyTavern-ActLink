/**
 * 浮板的测试台。
 *
 * 分两段：
 *   A. lib/dock-state.js —— 纯状态机，用假时钟把时序一条条跑一遍（不碰 DOM）
 *   B. lib/parallel.js  —— 壳里的重试循环，用假酒馆 + 假 LoreCodex 验证
 *                          「停下来等用户 → 重试 → 结果赶在提示词被读走之前写回」
 *
 * 用法：
 *   node test/dock-harness.mjs          跑全部
 *   node test/dock-harness.mjs A        只跑状态机
 *   node test/dock-harness.mjs A3       只跑一条
 * 退出码 0 = 全过，1 = 有失败。
 */

import { readFile } from 'node:fs/promises';

const muted = [];
console.warn = (...a) => { muted.push(a.map(String).join(' ').slice(0, 200)); };
console.error = (...a) => { muted.push(a.map(String).join(' ').slice(0, 200)); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 按 data: URL 加载，保证测的就是仓库里那个文件本身。
 * data: URL 里解析不了相对路径，所以把 `from './x.js'` 递归换成它自己的 data URL
 * ——只动这一处，其余字节一个不改。
 */
async function dataUrl(url) {
    let src = await readFile(url, 'utf8');
    const specs = [...new Set([...src.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]))];
    for (const spec of specs) {
        const dep = await dataUrl(new URL(spec, url));
        src = src.split(`'${spec}'`).join(`'${dep}'`);
    }
    return 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
}

const load = async (rel) => import(await dataUrl(new URL(rel, import.meta.url)));

const results = [];
class Fail extends Error {}
function ok(cond, message) { if (!cond) throw new Fail(message); }
function eq(actual, expected, what) {
    if (actual !== expected) throw new Fail(`${what}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function test(group, name, fn) { results.push({ group, name, fn }); }

// =====================================================================
// A. 状态机：亮灭时机、按钮语义、倒计时
// =====================================================================

const { createDock } = await load('../lib/dock-state.js');

/** 假时钟：t 毫秒，手动推进 */
function makeClock() {
    const c = { t: 1_000_000 };
    c.now = () => c.t;
    c.advance = (ms) => { c.t += ms; };
    return c;
}

/** 走一次「两项都跑起来」的常规开局 */
function openBoth(d, clock) {
    d.begin('normal', { retryable: { db: false, lore: true } });
    d.run('db', '剧情规划');
    d.run('lore', '翻书中');
    return d;
}

test('A 状态机', 'A1 quiet 生成不亮浮板', async () => {
    const d = createDock();
    eq(d.begin('quiet'), false, 'quiet 应被拒绝');
    eq(d.state.open, false, '浮板是否打开');
    eq(d.begin('normal'), true, 'normal 应该打开');
});

test('A 状态机', 'A2 两项都成功 → 放行，3 秒后收起', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000 });
    openBoth(d, clock);
    clock.advance(800);
    d.done('db', { ok: true });
    d.done('lore', { ok: true });
    eq(d.settle(), 'closing', '两项成功后应该放行');
    eq(d.state.phase, 'closing', '阶段');
    eq(await d.decide(), 'continue', '没有失败，不该停下来');
    clock.advance(2900);
    eq(d.tick(), '', '3 秒还没到，不该关');
    clock.advance(200);
    eq(d.tick(), 'close', '3 秒后应该收起');
    eq(d.state.open, false, '收起后 open');
});

test('A 状态机', 'A3 一项失败 → 停下来等用户，不自动放行', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'LoreCodex 检索失败: timeout' });
    eq(d.settle(), 'deciding', '有失败应该进入等用户');
    const p = d.decide();
    let settled = false;
    p.then(() => { settled = true; });
    await sleep(10);
    eq(settled, false, '没人点之前不该自己放行');
    eq(d.state.phase, 'deciding', '阶段');
});

test('A 状态机', 'A4 重试只重跑失败的那一项，成功的不动', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    clock.advance(500);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'boom' });
    d.settle();
    const p = d.decide();          // 壳在这里等
    const ids = d.retry();         // 用户点重试
    eq(ids.length, 1, '重试的项数');
    eq(ids[0], 'lore', '重试的是哪一项');
    eq(d.state.items.db.status, 'ok', '数据库应该保持完成');
    eq(d.state.items.db.ms, 500, '数据库耗时不该被清掉');
    eq(d.state.items.lore.status, 'running', 'LoreCodex 应该重新跑起来');
    eq(d.state.items.lore.attempts, 1, '重试次数');
    eq(d.state.phase, 'running', '重试后回到执行中');
    eq(await p, 'retry', '壳应该收到 retry');
});

test('A 状态机', 'A5 跳过 → 失败项标跳过，3 秒后收起', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000 });
    openBoth(d, clock);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'boom' });
    d.settle();
    const p = d.decide();
    d.skip();
    eq(await p, 'skip', '壳应该收到 skip');
    eq(d.state.items.lore.status, 'skipped', '失败项标跳过');
    eq(d.state.phase, 'closing', '阶段');
    clock.advance(3100);
    eq(d.tick(), 'close', '3 秒后收起');
});

test('A 状态机', 'A6 停止 → 立刻收起，不管在什么阶段', async () => {
    const clock = makeClock();
    // 等用户决定的时候停
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'boom' });
    d.settle();
    const p = d.decide();
    d.stop();
    eq(await p, 'stop', '壳应该收到 stop');
    eq(d.tick(), 'close', '停止后立刻收');
    eq(d.state.open, false, 'open');

    // 两项都在跑、还没失败的时候也能停
    const d2 = createDock({ now: clock.now });
    openBoth(d2, clock);
    d2.stop();
    eq(d2.tick(), 'close', '执行中也能立刻停');
});

test('A 状态机', 'A7 勾了自动重试 → 倒计时到点自动重试', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.setAuto(true, 3);
    openBoth(d, clock);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'boom' });
    d.settle();
    const p = d.decide();
    eq(d.snapshot().countdown, 3, '倒计时起始秒数');
    eq(d.snapshot().countdownKind, 'auto', '倒计时类型');
    clock.advance(2000);
    eq(d.tick(), '', '2 秒还没到');
    eq(d.snapshot().countdown, 1, '还剩几秒');
    clock.advance(1100);
    eq(d.tick(), 'auto-retry', '到点应该自动重试');
    let got = '';
    p.then((v) => { got = v; });
    await sleep(0);
    eq(got, '', '自动重试只是「到点」，真正点下去的是回调');
});

test('A 状态机', 'A8 没勾自动重试 → 30 秒兜底自动跳过（不把酒馆卡死）', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, decideTimeout: 30 });
    openBoth(d, clock);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'boom' });
    d.settle();
    const p = d.decide();
    eq(d.snapshot().countdownKind, 'timeout', '兜底倒计时');
    clock.advance(29_000);
    eq(d.tick(), '', '29 秒还没到');
    clock.advance(1100);
    eq(d.tick(), 'auto-skip', '30 秒后自动跳过');
    d.skip();
    eq(await p, 'skip', '壳收到 skip');
});

test('A 状态机', 'A9 失败项不能重试 → 不停下来（停下来也没用）', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal', { retryable: { db: false, lore: false } });
    d.run('db');
    d.run('lore');
    d.done('db', { ok: false, err: '数据库挂了' });
    d.done('lore', { ok: true });
    d.settle();
    eq(await d.decide(), 'continue', '不能重试就不该卡住酒馆');
    eq(d.state.items.db.status, 'failed', '但失败原因要留在浮板上');
});

test('A 状态机', 'A10 没参与这一轮的项不挡路', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal', { retryable: { db: false, lore: true }, items: { lore: 'hidden' } });
    d.run('db');
    d.done('db', { ok: true });
    eq(d.settle(), 'closing', '隐藏项不该让浮板一直转圈');
});

test('A 状态机', 'A11 done 幂等：气泡和事件各报一次不会翻来覆去', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    clock.advance(300);
    d.done('db', { ok: true });
    clock.advance(5000);
    d.done('db', { ok: false, err: '晚到的失败' });
    eq(d.state.items.db.status, 'ok', '已经是终态就不该被改写');
    eq(d.state.items.db.ms, 300, '耗时也不该变');
    // 终态之后晚到的「开始」也不该把它翻回执行中
    d.run('db', '又来了');
    eq(d.state.items.db.status, 'ok', '终态不该被 run 复活');
});

test('A 状态机', 'A12 一轮结束时有挂着的决定 → 作废并收起', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000 });
    openBoth(d, clock);
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: 'boom' });
    d.settle();
    const p = d.decide();
    d.abandon();
    eq(await p, 'continue', '作废后放行');
    clock.advance(3100);
    eq(d.tick(), 'close', '照常收起');
});

test('A 状态机', 'A13 新一轮开始会清干净上一轮的残留', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    d.done('db', { ok: false, err: '上一轮的错' });
    d.begin('normal', { retryable: { db: false, lore: true } });
    const snap = d.snapshot();
    eq(snap.items.db.status, 'idle', '数据库回到待命');
    eq(snap.items.db.err, '', '上一轮的错误不该带过来');
    eq(snap.items.lore.status, 'idle', 'LoreCodex 回到待命');
});

test('A 状态机', 'A14 秒数在跑：执行中按真实时间累加', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal');
    d.run('lore');
    clock.advance(1234);
    eq(d.snapshot().items.lore.elapsed, 1234, '执行中秒数');
    d.done('lore', { ok: true });
    clock.advance(5000);
    eq(d.snapshot().items.lore.elapsed, 1234, '完成后冻结在总耗时');
});

test('A 状态机', 'A15 只重试数据库：壳要等它重跑完才放行', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal', { retryable: { db: true, lore: true } });
    d.run('db', '剧情规划');
    d.run('lore', '翻书中');
    clock.advance(400);
    d.done('db', { ok: false, err: '规划失败' });
    d.done('lore', { ok: true });
    d.settle();
    eq(d.state.phase, 'deciding', '阶段');

    const p1 = d.decide();
    const ids = d.retry('db');
    eq(ids.join(','), 'db', '重试的项');
    eq(await p1, 'retry', '壳先拿到 retry');

    // 壳会立刻再问一次。数据库还在重跑，这一次必须挡住 ——
    // 挡不住正文就会按旧的用户消息生成，重试等于白跑。
    const p2 = d.decide();
    let settled = false;
    p2.then(() => { settled = true; });
    await sleep(10);
    eq(settled, false, '重跑没结束前不该放行');
    eq(d.snapshot().retrying, true, 'retrying 标记');
    eq(d.state.items.db.status, 'running', '数据库在重跑');

    clock.advance(900);
    d.done('db', { ok: true });
    eq(await p2, 'continue', '重跑成功后放行');
    eq(d.state.items.db.ms, 900, '重跑耗时按这一趟算');
});

test('A 状态机', 'A16 重试又失败：不偷偷放行，回去等用户再点', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal', { retryable: { db: true, lore: true } });
    d.run('db');
    d.run('lore');
    d.done('db', { ok: false, err: '第一次失败' });
    d.done('lore', { ok: true });
    d.settle();

    const p1 = d.decide();
    d.retry('db');
    await p1;
    const p2 = d.decide();          // 等重跑
    d.done('db', { ok: false, err: '第二次还是失败' });

    let verdict = '';
    p2.then((v) => { verdict = v; });
    await sleep(10);
    eq(verdict, '', '又失败了，应该继续等用户，而不是放行');
    eq(d.state.phase, 'deciding', '回到等用户');
    eq(d.state.items.db.attempts, 1, '重试次数');

    d.skip();
    eq(await p2, 'skip', '用户点跳过后才放行');
});

test('A 状态机', 'A17 重跑途中点停止：立刻收，壳拿到 stop', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal', { retryable: { db: true, lore: true } });
    d.run('db');
    d.run('lore');
    d.done('db', { ok: false, err: 'boom' });
    d.done('lore', { ok: true });
    d.settle();

    const p1 = d.decide();
    d.retry('db');
    await p1;
    const p2 = d.decide();
    d.stop();
    eq(await p2, 'stop', '停止要能打断「等重跑」');
    eq(d.tick(), 'close', '立刻收');
});

test('A 状态机', 'A18 完成时用外面量到的真实耗时，不被等数据库的那段污染', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    // 数据库还在跑，lore 自己 60 秒就完事了 —— 传 ms 就用 ms，不能拿 t0 差值
    clock.advance(60000);
    d.done('lore', { ok: true, ms: 60000 });
    eq(d.snapshot().items.lore.status, 'ok', '该标成完成');
    eq(d.snapshot().items.lore.elapsed, 60000, '耗时应该是检索自己的 60 秒');
    clock.advance(50000);
    eq(d.snapshot().items.lore.elapsed, 60000, '数据库又跑了 50 秒也不该加进来');
});

test('A 状态机', 'A19 先判成功、后到的权威结论说失败 → 只有 force 才允许改写', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    clock.advance(60000);
    d.done('lore', { ok: true, ms: 60000 });
    // 不带 force：晚到的结论一律忽略（气泡和事件会各报一次，不能翻来覆去）
    d.done('lore', { ok: false, err: '晚到的失败' });
    eq(d.snapshot().items.lore.status, 'ok', '没有 force 就不能把「完成」翻成「失败」');
    // 带 force：静默超时只能等壳进拦截器才认得出，这时候必须能改判
    d.done('lore', { ok: false, err: '跑了 90 秒，撞上限', force: true });
    eq(d.snapshot().items.lore.status, 'failed', '带 force 才允许 ok→failed');
    eq(d.snapshot().items.lore.elapsed, 60000, '改写状态不该改掉已经记下的耗时');
    eq(d.snapshot().items.lore.err, '跑了 90 秒，撞上限', '失败原因要落上');
    // 反过来（失败改成功）永远不允许
    d.done('lore', { ok: true, force: true });
    eq(d.snapshot().items.lore.status, 'failed', '失败不能被 force 改成成功');
});

test('A 状态机', 'A20 已经开始收起时，后到的权威失败要把浮板拉回「等用户决定」', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    openBoth(d, clock);
    d.done('db', { ok: true });
    clock.advance(60000);
    // 提前那一发自己结束了，看着是成功 → 浮板开始收起
    eq(d.done('lore', { ok: true, ms: 60000 }), false, '这不是改写，done 应该返回 false');
    eq(d.settle(), 'closing', '两项都好了 → 准备收起');
    // 壳进拦截器才认出这是静默超时 → 改判
    const flipped = d.done('lore', { ok: false, err: '撞 90 秒', force: true });
    eq(flipped, true, 'force 改写要让外面知道');
    eq(d.settle(flipped), 'deciding', '必须拉回来，否则用户连重试都点不到');
    eq(d.snapshot().phase, 'deciding', 'phase 要回到 deciding');
    eq(d.snapshot().countdown > 0, true, '要重新起倒计时');
});

test('A 状态机', 'A21 跳过常驻：两项都还在转的时候按下去也得有用', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000 });
    openBoth(d, clock);            // db / lore 都是 running，一个都没失败
    // 以前「跳过」只处理失败项，这会儿按下去等于没按 —— 而用户按它的时机恰恰就是
    // 「它没失败，只是太慢了」。所以执行中/还没开始的也一并跳过。
    d.skip();
    eq(d.state.items.db.status, 'skipped', '数据库那一行');
    eq(d.state.items.lore.status, 'skipped', '典籍那一行');
    eq(d.state.phase, 'closing', '阶段');
    clock.advance(3100);
    eq(d.tick(), 'close', '3 秒后收起');
});

test('A 状态机', 'A22 重跑途中点跳过：壳不能还挂在「等重跑」上', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000 });
    d.begin('normal', { retryable: { db: true, lore: true } });
    d.run('db');
    d.run('lore');
    d.done('db', { ok: false, err: '规划失败' });
    d.done('lore', { ok: true });
    d.settle();

    const p1 = d.decide();
    d.retry('db');
    await p1;
    // 壳第二次问：数据库还在重跑，它挂在「等重跑结束」那道闸门上
    const p2 = d.decide();
    let released = false;
    p2.then(() => { released = true; });
    await sleep(10);
    eq(released, false, '重跑没结束前不该放行');

    d.skip();                       // 用户改主意了：不要了，往下走
    eq(await p2, 'continue', '跳过之后必须放行，不能把酒馆转在这里');
    eq(d.state.items.db.status, 'skipped', '重跑中的项标跳过');
    eq(d.state.retryInFlight, false, 'retrying 标记清掉');
});

test('A 状态机', 'A23 重跑又失败：done 必须放下「等重跑」那道闸门，秒表也得停', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000 });
    d.begin('normal', { retryable: { db: false, lore: true } });
    d.run('db');
    d.run('lore');
    d.done('db', { ok: true });
    d.done('lore', { ok: false, err: '撞 90 秒' });
    d.settle();

    const p1 = d.decide();
    d.retry();                      // 用户点重试，只重跑 lore
    await p1;
    const p2 = d.decide();          // 壳挂在「等重跑结束」上
    let released = false;
    p2.then(() => { released = true; });
    await sleep(10);
    eq(released, false, '重跑没结束前不该放行');
    clock.advance(91000);
    eq(d.snapshot().items.lore.elapsed, 91000, '重跑途中秒表在走');

    // 重跑又撞 90 秒 —— 浮板必须在这一次 done 上放开闸门。
    // 以前壳只报 lore-retry-fail、没人接，于是这一行永远停在「执行中」，
    // 秒表一直数、壳一直挂着，酒馆就转在那里（用户看到的就是这个）。
    d.done('lore', { ok: false, err: '又撞 90 秒', force: true, ms: 90000 });
    await sleep(10);
    eq(d.state.retryInFlight, false, 'retrying 标记清掉，闸门放下');
    eq(d.state.phase, 'deciding', '重跑还是失败 → 回去等用户再决定');
    clock.advance(5000);
    eq(d.snapshot().items.lore.elapsed, 90000, '结论到了秒表就得钉住，不能接着数');
    eq(d.snapshot().items.lore.err, '又撞 90 秒', '失败原因要留在浮板上');

    // 壳被重新问了一次（拿到的是新那道闸门），这一次用户选择跳过 → 放行
    d.skip();
    eq(await p2, 'skip', '跳过之后必须放行');
});

test('A 状态机', 'A24 自动重试次数用完 → 改成自动跳过；手动重试仍然不限次数', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now, closeDelay: 3000, decideTimeout: 30 });
    eq(d.setRetryMax(1), 1, '设为 1 次');
    eq(d.setRetryMax(99), 10, '上限夹到 10');
    eq(d.setRetryMax(0), 1, '下限夹到 1');
    eq(d.setRetryMax('abc'), 2, '脏数据回默认 2');
    eq(d.setRetryMax(2), 2, '正常值');

    d.begin('normal', { retryable: { db: false, lore: true }, items: { db: 'hidden' } });
    d.setAuto(true, 3);
    d.run('lore');
    d.done('lore', { ok: false, err: '撞 90 秒' });
    d.settle();

    // 第 1 次自动重试：配额还在，倒计时是「自动重试」
    eq(d.snapshot().countdownKind, 'auto', '第 1 次还能自动重试');
    eq(d.snapshot().autoQuotaLeft, 2, '还剩 2 次配额');
    clock.advance(3100);
    eq(d.tick(), 'auto-retry', '到点自动重试');
    eq(d.snapshot().autoRetries, 1, '自动重试计数 +1');

    // 第 2 次：配额还有 1
    d.retry();                      // 浮板自己发起的，跟用户点的是一个入口
    d.done('lore', { ok: false, err: '又撞 90 秒', force: true, ms: 90000 });
    d.settle();
    eq(d.snapshot().countdownKind, 'auto', '第 2 次还能自动重试');
    clock.advance(3100);
    eq(d.tick(), 'auto-retry', '第 2 次自动重试');
    eq(d.snapshot().autoRetries, 2, '用了 2 次');

    // 第 3 次：配额用完 → 不再自动重试，改成 30 秒后自动跳过
    d.retry();
    d.done('lore', { ok: false, err: '第三次还是失败', force: true, ms: 90000 });
    d.settle();
    eq(d.snapshot().autoQuotaLeft, 0, '配额用完');
    eq(d.snapshot().countdownKind, 'timeout', '不再自动重试，改成自动跳过');
    // 关键：手动重试从来不看这个数
    eq(d.snapshot().items.lore.canRetry, true, '配额用完，手动重试照样能点');
    eq(d.snapshot().canRetryAny, true, '标题那颗也一样');
    clock.advance(3100);
    eq(d.tick(), '', '30 秒没到，不跳');
    clock.advance(27000);
    eq(d.tick(), 'auto-skip', '30 秒后自动跳过');

    // 手动重试不消耗自动配额（单开一轮验，别搅乱上面的时序）
    const d2 = createDock({ now: clock.now });
    d2.begin('normal', { retryable: { db: false, lore: true }, items: { db: 'hidden' } });
    d2.setAuto(true, 3);
    d2.setRetryMax(1);
    d2.run('lore');
    d2.done('lore', { ok: false, err: '失败' });
    d2.settle();
    d2.retry();                                   // 手动点
    eq(d2.snapshot().autoRetries, 0, '手动重试不吃自动配额');
    d2.done('lore', { ok: false, err: '又失败', force: true, ms: 1000 });
    d2.settle();
    eq(d2.snapshot().countdownKind, 'auto', '配额还在，自动重试照样能用');
});

test('A 状态机', 'A25 数据库还在跑的时候点「重试」→ 不能把这一轮挂死', async () => {
    const clock = makeClock();
    const d = createDock({ now: clock.now });
    d.begin('normal', { retryable: { db: false, lore: true } });
    d.run('db');
    d.run('lore');
    d.done('lore', { ok: false, err: '撞 90 秒' });   // lore 先失败，数据库还在跑
    eq(d.snapshot().phase, 'running', '还没到「等用户决定」');

    // 这时候点重试没有意义：壳根本没在问，'retry' 递不进去，没人会去重跑 lore
    eq(d.snapshot().items.lore.canRetry, false, '这一轮还没跑完，重试按钮该置灰');
    eq(d.snapshot().items.lore.retryWaiting, true, '要能说清是「还得等等」而不是「不能重试」');
    eq(d.snapshot().canRetryAny, false, '标题那颗也一样');

    // 就算硬点（老版本就是亮的），也不能把状态改坏：以前会把 lore 标成 running 并
    // 置上 retryInFlight，然后谁都不跑它 —— 数据库跑完后壳挂在「等重跑结束」上永远等
    eq(d.retry().length, 0, '没有待决定的事，retry 应该什么都不做');
    eq(d.state.items.lore.status, 'failed', '不能被改成 running（那样就没人跑了）');
    eq(d.state.retryInFlight, false, '不能置上重跑标记');

    // 数据库跑完之后才轮到用户决定
    d.done('db', { ok: true });
    eq(d.settle(), 'deciding', '都跑完了才问用户');
    eq(d.snapshot().items.lore.canRetry, true, '这时候重试才有意义');
    d.retry();
    eq(d.snapshot().items.lore.status, 'running', '点了就真的重跑');
});

// =====================================================================
// B. 壳里的重试：停下来等 → 重试 → 结果赶在提示词被读走之前写回
// =====================================================================
const KEY = 'loreCodexGenerateInterceptor';
const chat = [];
let textarea = '';
let prompt = {};

function makeEmitter() {
    const map = new Map();
    return {
        on(ev, fn) { if (!map.has(ev)) map.set(ev, []); map.get(ev).push(fn); },
        makeFirst(ev, fn) { if (!map.has(ev)) map.set(ev, []); const a = map.get(ev); const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); a.unshift(fn); },
        makeLast(ev, fn) { if (!map.has(ev)) map.set(ev, []); const a = map.get(ev); const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); a.push(fn); },
        removeListener(ev, fn) { const a = map.get(ev) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
        async emit(ev, ...args) {
            for (const fn of [...(map.get(ev) || [])]) {
                try { await fn(...args); } catch (e) { /* 忽略 */ }
            }
        },
    };
}
const emitter = makeEmitter();
const ctx = {
    chat, name1: 'User', name2: 'AI', chatId: 'chat-1', eventSource: emitter,
    extensionSettings: { st_tree_lore: { loreSenseEnabled: false } },
    extensionPrompts: prompt,
    substituteParams: (s) => String(s),
    stopGeneration: () => {},
};
globalThis.window = { SillyTavern: { getContext: () => ctx } };
globalThis.document = {
    getElementById: (id) => (id === 'send_textarea' ? { value: textarea } : null),
    // 默认什么都找不到 = 没有 LoreCodex 进度条 = 没有在飞的检索（cancelInFlight 会跳过）
    querySelector: () => null,
};
globalThis.toastr = {
    warning(msg) { if (/LoreCodex/i.test(String(msg))) lc.toasts.push(String(msg)); },
};

const lc = { calls: 0, toasts: [], failPlan: [], log: [], onCall: null, silent: false, hang: false, failThenHang: false };

/** 假 LoreCodex：按 failPlan 决定这一趟成不成；失败时跟真的一样自己 catch + toastr */
async function fakeInterceptor(chatArg, _cs, _abort, type) {
    if (type === 'quiet') return;
    lc.calls += 1;
    const n = lc.calls;
    const shouldFail = lc.failPlan[n - 1] === 'fail';
    lc.log.push({ n, phase: 'enter' });
    if (lc.onCall) lc.onCall();
    // 模拟「拦截器永远不 resolve」：LoreCodex 的 Promise.allSettled 里有 LoreSense
    // 那一趟没有超时，卡住就是这种表现
    if (lc.hang) { lc.log.push({ n, phase: 'hang' }); await new Promise(() => {}); }
    await sleep(5);
    if (shouldFail) {
        prompt.lorecodex_context = { value: '' };
        globalThis.toastr.warning(`LoreCodex 检索失败: 模拟第 ${n} 次失败`);
        lc.log.push({ n, phase: 'fail' });
        // 报完错不返回：真实里是 allSettled 的另一趟（LoreSense）还挂着
        if (lc.failThenHang) await new Promise(() => {});
        return;
    }
    // 静默超时那一路：跟真的一样，只把槽位清空，一句提示都不留
    if (lc.silent) {
        prompt.lorecodex_context = { value: '' };
        lc.log.push({ n, phase: 'silent' });
        return;
    }
    prompt.lorecodex_context = { value: `LORE(第${n}次)` };
    lc.log.push({ n, phase: 'ok', value: prompt.lorecodex_context.value });
}
window[KEY] = fakeInterceptor;

const sf = await load('../lib/parallel.js');
const { setEnabled, setDecider, setObserve, onEvent, state } = sf;

// ── LoreCodex 检索预算的探测 ───────────────────────────────────────────────
// 它现在是启动后拉一次 lorecodex 的 index.js、正则抠 RETRIEVAL_TIMEOUT_MS。
// 测试台给它一份假源码（90000），别让它真发请求；顺便把「读到了」这条路测了。
// 先预热一次：probe 只跑一次，后面的用例都吃这个值。
globalThis.location = { href: 'http://localhost/' };
globalThis.fetch = async (url) => ({
    ok: String(url).includes('st-tree-lore/index.js'),
    status: 200,
    text: async () => 'const RETRIEVAL_TIMEOUT_MS = 90000;\n',
});
setEnabled(true);
await sleep(20);
setEnabled(false);

function resetLore() {
    try { setEnabled(false); } catch (_) { /* 忽略 */ }
    setDecider(null);
    window[KEY] = fakeInterceptor;
    chat.length = 0;
    textarea = '';
    prompt = {};
    ctx.extensionPrompts = prompt;
    lc.calls = 0; lc.toasts.length = 0; lc.log.length = 0; lc.failPlan = [];
    lc.onCall = null; lc.silent = false; lc.hang = false; lc.failThenHang = false;
    state.last = null;
    emitter.events?.clear?.();
}

/** 走完一次真实发送：只跑到拦截器为止（提示词还没组装） */
async function sendTurn({ text = '第二句', loreSense = false } = {}) {
    ctx.extensionSettings.st_tree_lore.loreSenseEnabled = loreSense;
    textarea = text;
    await emitter.emit('generation_started', 'normal', {}, false);
    await emitter.emit('generation_after_commands', 'normal', {}, false);
    const t = textarea;
    textarea = '';
    if (t) {
        const m = { name: 'User', is_user: true, is_system: false, mes: t, send_date: 'x', extra: {} };
        chat.push(m);
        await emitter.emit('message_sent', chat.length - 1);
        await emitter.emit('user_message_rendered', chat.length - 1);
    }
    const aborted = [];
    await window[KEY](chat.slice(), 4096, (imm) => aborted.push(imm), 'normal');
    return { aborted, promptValue: prompt.lorecodex_context?.value || '' };
}

test('B 壳内重试', 'B1 失败 → 停在壳里等用户 → 重试成功 → 槽位是新结果', async () => {
    resetLore();
    lc.failPlan = ['fail', 'ok'];
    const events = [];
    const off = onEvent((e) => events.push(e));
    let decided = 0;
    setDecider(async () => {
        decided += 1;
        return 'retry';
    });
    setEnabled(true);
    const r = await sendTurn({ text: '第二句' });
    off();

    eq(lc.calls, 2, 'LoreCodex 跑了几次');
    eq(r.promptValue, 'LORE(第2次)', '提示词槽位里应该是重试的结果');
    eq(decided, 1, '问了几次「要不要重试」');
    ok(events.some((e) => e.kind === 'lore-first' && e.ok === false), '应该先报一次失败');
    ok(events.some((e) => e.kind === 'lore-retry' && e.attempt === 1), '应该报一次重试');
    ok(events.some((e) => e.kind === 'lore-exit' && e.ok === true), '最后应该是成功');
});

test('B 壳内重试', 'B2 用户选跳过 → 只跑一次，直接放行', async () => {
    resetLore();
    lc.failPlan = ['fail'];
    setDecider(async () => 'skip');
    setEnabled(true);
    const r = await sendTurn();
    eq(lc.calls, 1, '不该重跑');
    eq(r.promptValue, '', '跳过 = 本轮没有典籍注入');
    eq(r.aborted.length, 0, '跳过不该 abort');
});

test('B 壳内重试', 'B3 用户选停止 → abort(true) 递进去，不再重试', async () => {
    resetLore();
    lc.failPlan = ['fail'];
    setDecider(async () => 'stop');
    setEnabled(true);
    const r = await sendTurn();
    eq(lc.calls, 1, '不该重跑');
    eq(r.aborted.at(-1), true, '应该 abort(true)');
});

test('B 壳内重试', 'B4 没有浮板接管（decider 为 null）→ 行为跟以前一模一样', async () => {
    resetLore();
    lc.failPlan = ['fail'];
    setDecider(null);
    setEnabled(true);
    const r = await sendTurn();
    eq(lc.calls, 1, '只跑一次');
    eq(r.promptValue, '', '失败就是空槽位，跟以前一样');
    eq(r.aborted.length, 0, '不 abort');
});

test('B 壳内重试', 'B5 成功的一轮不会多问，也不会多跑', async () => {
    resetLore();
    let decided = 0;
    setDecider(async () => { decided += 1; return 'continue'; });
    setEnabled(true);
    const r = await sendTurn();
    eq(lc.calls, 1, '只跑一次');
    eq(r.promptValue, 'LORE(第1次)', '槽位是第一次的结果');
    eq(decided, 1, '成功也要问一句（数据库可能失败了），但只问一次');
});

test('B 壳内重试', 'B6 手动重试不限次数：用户一直点就一直跑（只留一道防跑飞的保险）', async () => {
    resetLore();
    lc.failPlan = ['fail', 'fail', 'fail', 'fail', 'fail'];
    let decided = 0;
    // 用户连点 4 次重试，第 5 次改点跳过
    setDecider(async () => { decided += 1; return decided <= 4 ? 'retry' : 'skip'; });
    setEnabled(true);
    const r = await sendTurn();
    eq(lc.calls, 5, '第一趟 + 4 次重跑');
    eq(decided, 5, '问了 5 轮');
    eq(r.promptValue, '', '最终还是没有注入');
});

test('B 壳内重试', 'B6b 自动重试的配额由浮板管：壳不看次数，只认「还回不回 retry」', async () => {
    resetLore();
    lc.failPlan = ['fail', 'fail', 'fail'];
    let decided = 0;
    // 模拟浮板：配额 1 次，用完就回 skip（这就是 dock-state 的 autoRetries 干的事）
    let quota = 1;
    setDecider(async () => {
        decided += 1;
        if (quota > 0) { quota -= 1; return 'retry'; }
        return 'skip';
    });
    setEnabled(true);
    const r = await sendTurn();
    eq(lc.calls, 2, '第一趟 + 1 次自动重跑');
    eq(r.promptValue, '', '还是没有注入');
});

test('B 壳内重试', 'B7 只观察模式：并发开关关着也能套壳、也能报事件', async () => {
    resetLore();
    const events = [];
    const off = onEvent((e) => events.push(e));
    setEnabled(false);
    setObserve(true);
    eq(typeof window[KEY] === 'function' && !!window[KEY].__sfParallel, true, '壳应该还在');
    const r = await sendTurn();
    off();
    eq(lc.calls, 1, '照样跑一次');
    eq(r.promptValue, 'LORE(第1次)', '结果照常写进槽位');
    ok(events.some((e) => e.kind === 'lore-enter'), '应该报到进入');
    ok(events.some((e) => e.kind === 'lore-exit' && e.ok === true), '应该报到结束');
    setObserve(false);
});

test('B 壳内重试', 'B8 lore 没事、只重试数据库：壳挡着重跑，不提前放行', async () => {
    resetLore();
    setEnabled(true);
    let asked = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    setDecider(async () => {
        asked += 1;
        if (asked === 1) return 'retry';   // 用户点了数据库那一行的「重试」
        await gate;                        // 浮板正在挡：数据库还没跑完
        return 'continue';
    });

    const turn = sendTurn({ text: '第二句' });
    let done = false;
    turn.then(() => { done = true; });
    await sleep(40);
    eq(done, false, '数据库还在重跑，壳不能放行');
    eq(lc.calls, 1, '不能顺手把 LoreCodex 也重跑一遍');
    eq(asked, 2, '应该再问一次，而不是直接放行');

    release();
    const r = await turn;
    eq(r.promptValue, 'LORE(第1次)', 'lore 的结果保持第一趟');
    eq(asked, 2, '问完这一次就够');
});

test('B 壳内重试', 'B9 壳收到 wait（只重试数据库）→ 不重跑 lore，也不放行', async () => {
    resetLore();
    setEnabled(true);
    let asked = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    setDecider(async () => {
        asked += 1;
        if (asked === 1) return 'wait';
        await gate;
        return 'continue';
    });

    const turn = sendTurn({ text: '第二句' });
    let done = false;
    turn.then(() => { done = true; });
    await sleep(40);
    eq(done, false, 'wait 期间壳不能走');
    eq(lc.calls, 1, 'wait 不该让 lore 重跑');

    release();
    const r = await turn;
    eq(r.promptValue, 'LORE(第1次)', 'lore 结果保持第一趟');
    eq(asked, 2, '只多问一次');
});

// =====================================================================

test('B 壳内重试', 'B10 跑满 90 秒、槽位被静默清空 → 记成失败（它自己不报错）', async () => {
    resetLore();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.onCall = () => { clock += 90000; };  // 这一趟"跑了 90 秒"
    lc.silent = true;                        // 不 toastr，只把槽位清空
    try {
        const events = [];
        const off = onEvent((e) => events.push(e));
        let decided = 0;
        setDecider(async () => { decided += 1; return 'skip'; });
        setEnabled(true);
        const r = await sendTurn({ text: '慢的一轮' });
        off();

        eq(r.promptValue, '', '槽位是空的');
        const first = events.find((e) => e.kind === 'lore-first');
        ok(!!first, '应该报一次首趟结果');
        eq(first.ok, false, '跑满 90 秒且槽位空 → 必须记成失败');
        ok(/90 秒/.test(String(first.err || '')), `失败原因要说清是 90 秒：${first.err}`);
        eq(decided, 1, '应该问一句要不要重试');
    } finally {
        globalThis.performance = real;
    }
});

test('B 壳内重试', 'B11 跑满 90 秒但槽位有东西 → 算成功，不误判', async () => {
    resetLore();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.onCall = () => { clock += 90000; };
    try {
        const events = [];
        const off = onEvent((e) => events.push(e));
        setDecider(async () => 'continue');
        setEnabled(true);
        const r = await sendTurn({ text: '慢但成了' });
        off();

        eq(r.promptValue, 'LORE(第1次)', '槽位有内容');
        const first = events.find((e) => e.kind === 'lore-first');
        eq(first.ok, true, '槽位有东西就不该判失败');
    } finally {
        globalThis.performance = real;
    }
});

test('B 壳内重试', 'B12 秒回但没检索到东西（槽位空）→ 不能误判成超时', async () => {
    resetLore();
    lc.silent = true;  // 正常返回，只是"没命中"
    const events = [];
    const off = onEvent((e) => events.push(e));
    setDecider(async () => 'continue');
    setEnabled(true);
    const r = await sendTurn({ text: '没命中' });
    off();

    eq(r.promptValue, '', '槽位是空的');
    const first = events.find((e) => e.kind === 'lore-first');
    eq(first.ok, true, '没命中 ≠ 超时，跑得快就当成功');
});

test('B 壳内重试', 'B13 重试那一趟又撞 90 秒 → 同样要记成失败（以前会假成功）', async () => {
    resetLore();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.failPlan = ['fail'];                                 // 第一趟失败，逼出「重试」
    lc.silent = true;                                       // 第二趟静默清空（不抛错、不 toastr）
    lc.onCall = () => { if (lc.calls >= 2) clock += 90000; }; // 只有重试那一趟跑满 90 秒
    try {
        const events = [];
        const off = onEvent((e) => events.push(e));
        let asked = 0;
        setDecider(async () => { asked += 1; return asked === 1 ? 'retry' : 'skip'; });
        setEnabled(true);
        const r = await sendTurn({ text: '重试也超时' });
        off();

        eq(lc.calls, 2, '应该真跑了两次');
        eq(r.promptValue, '', '两趟都没结果，槽位应该是空的');
        const bad = events.find((e) => e.kind === 'lore-retry-fail');
        ok(!!bad, '重试撞静默超时必须报失败 —— 以前这里会被当成成功，压根没有这个事件');
        ok(/90 秒/.test(String(bad.err || '')), `失败原因要说清是 90 秒：${bad.err}`);
        ok(!events.some((e) => e.kind === 'lore-retry-ok'), '不能又报一次「重试成功」');
    } finally {
        globalThis.performance = real;
    }
});

test('B 壳内重试', 'B14 数据库慢把「起跑到拦截器」拖过 88 秒，但检索自己只跑了 60 秒 → 不能误判超时', async () => {
    resetLore();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.silent = true;                                        // 没命中，槽位空
    lc.onCall = () => { clock += 60000; };                   // 检索自己只跑了 60 秒
    // 数据库那一段再拖 40 秒：起跑 → 拦截器 合计 100 秒，超过 88 秒阈值。
    // 先 sleep 一拍，等检索自己那 60 秒结算完，再把这 40 秒加上去 —— 否则假时钟
    // 会把 40 秒也算进检索的耗时里，测的就不是我们想测的东西了。
    const slowDb = async () => { await sleep(20); clock += 40000; };
    emitter.on('user_message_rendered', slowDb);
    try {
        const events = [];
        const off = onEvent((e) => events.push(e));
        setDecider(async () => 'continue');
        setEnabled(true);
        const r = await sendTurn({ text: '数据库很慢' });
        off();

        eq(r.promptValue, '', '没命中，槽位是空的');
        const first = events.find((e) => e.kind === 'lore-first');
        eq(first.ok, true, '检索自己 60 秒就跑完了，空槽位是「没命中」，不是撞上限');
    } finally {
        globalThis.performance = real;
        emitter.removeListener('user_message_rendered', slowDb);
    }
});

/**
 * 虚拟时间跑一次：把 performance.now() 换成假钟，定时器一到点就把假钟推过去。
 * 这样「等到 91 秒」这种用例不用真等 91 秒，而 elapsed / 阈值判断又是按真实
 * 逻辑走的（不是硬塞一个结果）。
 */
async function withVirtualTime(fn) {
    const realPerf = globalThis.performance;
    const realSetTimeout = globalThis.setTimeout;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    globalThis.setTimeout = (cb, ms, ...a) => realSetTimeout(() => { clock += (Number(ms) || 0); cb(...a); }, 1);
    try {
        return await fn(() => clock);
    } finally {
        globalThis.performance = realPerf;
        globalThis.setTimeout = realSetTimeout;
    }
}

test('B 壳内重试', 'B15 提前那一发永远不结束 + 注入位空 → 91 秒就认静默超时，不陪着它干等', async () => {
    resetLore();
    lc.hang = true;
    await withVirtualTime(async (clockNow) => {
        const events = [];
        const off = onEvent((e) => events.push(e));
        setDecider(async () => 'skip');
        setEnabled(true);
        const r = await sendTurn({ text: '卡死的检索' });
        off();

        const first = events.find((e) => e.kind === 'lore-first');
        ok(!!first, '到点也要报一次结果，不能一声不响');
        eq(first.ok, false, '卡住就是失败');
        // 以前这里只有「100 秒兜底」一条出路；现在先等到它自己的上限刚过一点
        // （90 秒 + 1 秒）就看一眼注入位，空的当场判静默超时 —— 那才是真相。
        ok(/90 秒/.test(String(first.err || '')), `原因要说清是它的上限：${first.err}`);
        ok(clockNow() < 100000, `不该等到 100 秒兜底，实际 ${clockNow()}ms`);
        eq(r.promptValue, '', '本轮没有典籍注入');
    });
});

test('B 壳内重试', 'B15b 永远不结束但注入位有东西 → 那是真卡住，走 100 秒兜底', async () => {
    resetLore();
    lc.hang = true;
    // 注入位已经有东西 = 检索其实出结果了，只是拦截器收不了尾（LoreSense 挂着）
    lc.onCall = () => { prompt.lorecodex_context = { value: 'LORE(卡住但有条目)' }; };
    await withVirtualTime(async (clockNow) => {
        const events = [];
        const off = onEvent((e) => events.push(e));
        setDecider(async () => 'skip');
        setEnabled(true);
        const r = await sendTurn({ text: '卡住但有结果' });
        off();

        const first = events.find((e) => e.kind === 'lore-first');
        ok(!!first, '兜底也要报一次结果');
        eq(first.ok, false, '卡住就是失败');
        ok(/100 秒/.test(String(first.err || '')), `注入位有东西就不是静默超时，要说兜底：${first.err}`);
        ok(clockNow() >= 100000, `应该等到兜底，实际 ${clockNow()}ms`);
        eq(r.promptValue, 'LORE(卡住但有条目)', '它已经写进去的东西不能被我们清掉');
    });
});

test('B 壳内重试', 'B15c 数据库比 lore 慢很多：兜底按「这一趟已经跑了多久」算，不重新起算', async () => {
    resetLore();
    const real = globalThis.performance;
    let clock = 0;
    globalThis.performance = { now: () => clock };
    lc.silent = true;                       // 没命中，槽位空
    lc.onCall = () => { clock += 60000; };  // 检索自己 60 秒跑完
    // 数据库再拖 40 秒 → 壳进拦截器时 lore 已经跑了 100 秒（早就落地了）
    const slowDb = async () => { await sleep(20); clock += 40000; };
    emitter.on('user_message_rendered', slowDb);
    try {
        const events = [];
        const off = onEvent((e) => events.push(e));
        setDecider(async () => 'continue');
        setEnabled(true);
        const r = await sendTurn({ text: '数据库特别慢' });
        off();

        const first = events.find((e) => e.kind === 'lore-first');
        eq(first.ok, true, '检索 60 秒就完了，空槽位是没命中');
        // 关键：壳不能因为「数据库慢」再等一个 100 秒 —— 那正是浮板一直计时的原因
        ok(clock < 120000, `不该重新起算兜底，实际时钟 ${clock}ms`);
        eq(r.promptValue, '', '没命中');
    } finally {
        globalThis.performance = real;
        emitter.removeListener('user_message_rendered', slowDb);
    }
});

test('B 壳内重试', 'B16 按停止 → 让 LoreCodex 自己掐掉还在飞的那一趟', async () => {
    resetLore();
    // 有进度条 = 翻书那趟还在跑
    document.querySelector = () => ({});
    lc.hang = true;
    try {
        setDecider(async () => 'stop');
        setEnabled(true);
        const turn = sendTurn({ text: '跑一半就停' });
        await sleep(20);
        eq(lc.calls, 1, '先正常起跑一趟');
        await emitter.emit('generation_stopped');
        await turn;
        // 停止时多调一次 orig，借它自己的 loreRagRunning 守卫去 abort
        eq(lc.calls, 2, '停止时要补一次调用，让它自己收手');
    } finally {
        delete document.querySelector;
        globalThis.document.querySelector = () => null;
    }
});

test('B 壳内重试', 'B17 没有进度条时不要乱掐（会白起一趟新检索）', async () => {
    resetLore();
    lc.hang = true;
    try {
        setDecider(async () => 'stop');
        setEnabled(true);
        const turn = sendTurn({ text: '跑一半就停' });
        await sleep(20);
        await emitter.emit('generation_stopped');
        await turn;
        eq(lc.calls, 1, '找不到进度条就别动它');
    } finally {
        globalThis.document.querySelector = () => null;
    }
});

test('B 壳内重试', 'B18 它弹了「检索失败」但拦截器不返回 → 当场记失败，不等它', async () => {
    resetLore();
    lc.failPlan = ['fail'];
    lc.failThenHang = true;   // 报完错卡住：真实里是 allSettled 的另一趟还挂着
    const events = [];
    const off = onEvent((e) => events.push(e));
    setDecider(async () => 'skip');
    setEnabled(true);
    const r = await sendTurn({ text: '报错了但卡住' });
    off();

    const failed = events.find((e) => e.kind === 'lore-failed');
    ok(!!failed, '听到 toastr 就该立刻报失败，不能等拦截器');
    ok(/检索失败/.test(String(failed.err || '')), `失败原因要带上：${failed.err}`);
    const first = events.find((e) => e.kind === 'lore-first');
    ok(!!first, '首趟也要有结论');
    eq(first.ok, false, '首趟结果必须是失败');
    eq(r.promptValue, '', '本轮没有典籍');
});

// =====================================================================

async function runAll(filter = '') {
    const list = results.filter((t) => !filter || t.name.startsWith(filter) || t.group === filter || t.group.startsWith(filter));
    let failed = 0;
    let lastGroup = '';
    for (const t of list) {
        if (t.group !== lastGroup) { console.log(`\n${t.group}`); lastGroup = t.group; }
        try {
            await t.fn();
            console.log(`  PASS  ${t.name}`);
        } catch (e) {
            failed += 1;
            console.log(`  FAIL  ${t.name}`);
            console.log(`        ${e instanceof Fail ? e.message : (e?.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e)}`);
        }
    }
    console.log(`\n共 ${list.length} 条，通过 ${list.length - failed}，失败 ${failed}`);
    if (muted.length) console.log(`（期间插件打了 ${muted.length} 条 warn，已静音）`);
    return failed;
}

const failed = await runAll(process.argv[2] || '');
process.exit(failed ? 1 : 0);
