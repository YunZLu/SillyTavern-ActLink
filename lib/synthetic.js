/**
 * 「这次事件是我们自己派发的」这个标记。
 *
 * 为什么需要：数据库的重试没有官方入口，只能照酒馆自己的做法把它挂在
 * `message_sent` / `GENERATION_AFTER_COMMANDS` 上的那一摊重新跑一遍。
 * 但这两个事件同时也被我们自己监听（parallel.js 的抢跑、index.js 的收尾），
 * 不拦一下就会自己踩自己 —— 最糟的是 `message_sent` 会触发 LoreCodex 抢跑，
 * 那正是这次重试**绝对不能**发生的事。
 *
 * 所以派发前把标记立起来，派发完放下去；自家的监听器看到标记就装没看见。
 * 只认「我们派发的这一次」，别人的事件一律照常处理。
 *
 * 用一个计数而不是布尔：万一嵌套（以后再加别的合成事件）也不会提前放下去。
 */

let depth = 0;

export function beginSynthetic() {
    depth += 1;
}

export function endSynthetic() {
    depth = Math.max(0, depth - 1);
}

/** 现在这次事件是不是我们自己派发的 */
export function isSynthetic() {
    return depth > 0;
}
