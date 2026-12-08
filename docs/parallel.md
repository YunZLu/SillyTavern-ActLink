# 数据库 ∥ LoreCodex：并发是怎么控制的

这份文档讲的是 `lib/parallel.js` 一个文件里的事。看完应该能回答三个问题：

1. 起跑点为什么有两个（`GENERATION_STARTED` / `MESSAGE_SENT`）；
2. 什么时候能拿到**本轮**这句话；
3. 出各种岔子的时候会怎样。

> 版本沿革：v1.8.7 只有「抢跑 + 临时消息」一条路；v1.9.0 改成只有「等 `MESSAGE_SENT`」；
> **v1.9.1 起按 LoreSense 开关两条并存** —— 因为数据库有两种慢活，位置不一样。

---

## 0. 一句话

**把 LoreCodex 的拦截器套一层壳，让它提前开跑；酒馆后来真调它时，壳子直接等那一发，
不再跑第二遍。** 省下来的时间 = `min(数据库耗时, LoreCodex 检索耗时)`。

两家都**不往 chat 数组里塞消息**，各写各的 `setExtensionPrompt` 槽位：

| | 写到哪里 | 读什么 |
|---|---|---|
| 数据库（龙血玄黄 / shujuku） | 它自己的提示词槽位 | 它自己的库 |
| LoreCodex | `setExtensionPrompt('lorecodex_context', …)` | `getContext().chat` |

组装提示词时两个槽位都会被读到，谁先算完都不影响结果。所以「谁先插入」这件事根本不存在，
唯一要解决的是**时间**。

---

## 1. 真实顺序（对着源码核过）

全部发生在 `script.js:4231` 的同一个 `Generate()` 里：

```
4240  GENERATION_STARTED          这句话还在输入框，chat 里没有
4262  GENERATION_AFTER_COMMANDS   数据库在这里干活（剧情推进 = LLM 规划，很慢）
4394  sendMessageAsUser           chat.push → saveChat → MESSAGE_SENT → 渲染
4505  runGenerationInterceptors   这时才轮到 LoreCodex
```

`MESSAGE_SENT` 就在 4394 调进去的那个函数里面：

```js
// script.js:5857-5860
chat.push(message);
await saveChatConditional();
await eventSource.emit(event_types.MESSAGE_SENT, chat_id);
addOneMessage(message);
await eventSource.emit(event_types.USER_MESSAGE_RENDERED, chat_id);
```

所以顺序是死的：**`MESSAGE_SENT` 一定早于拦截器**。

> 旧文档里那张「MESSAGE_SENT 比拦截器晚 6ms」的实测表是错的（大概量到了 `coreChat`
> 或另一版代码），v1.9 起按源码重写。

### 1.1 数据库有两种慢活，位置不一样

| 慢活 | 在哪 | 相对「消息入 chat」 |
|---|---|---|
| **剧情推进**（plot，LLM 规划） | `AFTER_COMMANDS` 里被 `await`（`init.ts:1204`） | **更早**（那时 chat 里还没有这句话） |
| **向量召回**（vector） | `AFTER_COMMANDS` 只挂待办就 `return`（`init.ts:1155`），真正 `await` 在 `USER_MESSAGE_RENDERED` 的等待门（`init.ts:1027-1039`） | **更晚** |

这一条决定了一切：

- 想重叠**剧情推进**，就必须在消息入 chat **之前**起跑；
- 想拿到**真消息**，就必须在消息入 chat **之后**起跑。

两者不能同时满足，除非把消息临时塞进去。

### 1.2 LoreCodex 只认 `getContext().chat`

```js
// lorecodex/extension/st-tree-lore/index.js:1099
const msgs = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat : (Array.isArray(chat) ? chat : []);
```

`ctx.chat` 非空时**永远优先用它**，传进去的 `chat` 参数会被无视。想让它看到什么，
就必须让 `ctx.chat` 本身是这个样子。

### 1.3 它有两趟活，读消息的时刻不一样

拦截器里是 `Promise.allSettled` 并发的两件事（`index.js:1475-1478`）：

| 活 | 什么时候读 `ctx.chat` | 临时消息还在吗 |
|---|---|---|
| `runLoreRetrieval`（翻书） | 第一个 `await` 之前（`:1099`） | **在** |
| `runLoreSenseWorldbook`（世界书语义召回） | 两次 `await` 之后（`:1348`、`:1357-1358`） | **不在**（只活一个同步块） |

这就是为什么要分两条路。

---

## 2. 两条起跑路径

### 2.1 路径 A：LoreSense 关着（默认）→ `GENERATION_STARTED` 抢跑

能重叠剧情推进 + 向量召回，最赚。

```
generation_started
   · 记 pendingType = normal
   · 输入框里还有刚打的字 → 拼一条 { is_user, mes } → chat.push
   · **同步**调 orig（LoreCodex 在第一个 await 之前就把 query 取走了）
   · **同步** chat.splice 掉
   · run = fire(...)  ← 存起来，不 await
```

`push` / 调用 / `splice` 三步在同一个同步块里，中间没有任何 `await`。JS 单线程，
数据库、酒馆、渲染循环都没有机会插进来看到这条临时消息。

**为什么安全**：`buildRetrievalInput`（`index.js:1067`）在第一次 `await` 之前就把 query
算完了，拿到的正是这条临时消息。所以 `fire` 里**不能**写成
`Promise.resolve().then(() => orig(...))` —— 那样会推到微任务，`splice` 已经先执行了。

**为什么只在这个模式下敢用**：第二趟（LoreSense）没开，不存在「读得晚」的问题。

### 2.2 路径 B：LoreSense 开着 → 等 `MESSAGE_SENT`

能拿到真消息（两趟都对），但剧情推进那一段错开。

```
message_sent(chat_id)
   · chat_id 必须 === chat.length - 1（只认追加到末尾）
   · 末尾必须是真用户楼（不是 system / isSmallSys）
   · run = fire(...)  ← **不 await**
```

**为什么不能 await**：酒馆是逐个 `await` 监听器的（`lib/eventemitter.js:144-152`）。
一旦等我们跑完，`emit` 不返回，`USER_MESSAGE_RENDERED` 发不出去，数据库的向量召回
就被推到我们后面 —— 两件事变回串行，加速全部消失。

### 2.3 两条路怎么选

```js
if (loreSenseOn()) → 只记一笔，等 message_sent
else               → kickEarly()，失败（输入框没字 / 拿不到拦截器）就等 message_sent
```

`onSent` 里有 `|| run` 判断，抢跑成功过就不会再起跑一次。

---

## 3. 去重：一轮里最多真跑一次

`run` 是一个 `{ type, via, t0, ok, used, headMs, promise }`。酒馆调壳子时：

```js
if (!mine)                   → 没提前跑（或类型对不上），原样调 orig()
else if (!mine.ok)           → 提前那次失败了，再调一遍 orig()
else if (!mine.used)         → 正常，记 headMs，直接返回
else                         → 已经用过，什么都不做
```

`used` 挡的是**同一个拦截器被调用两次**的情况：`lorecodex/` 和 `lorecodex.bak.xxx/`
两份 manifest 声明了同一个 `generate_interceptor` 时，`runGenerationInterceptors`
会照清单挨个 await，同一个全局函数被调两次。第二遍走 `used` 分支，不会真检索两次。

---

## 4. 异常分支

| # | 情况 | 代码路径 | 结果 |
|---|---|---|---|
| 4.1 | LoreCodex 没加载 / 被停用 | `wrap()` 返回 false | 不提前；酒馆也调不到它，这一轮没有检索内容 |
| 4.2 | 提前跑抛错（异步） | `fire()` 的 `.then(_, err => …)` → `r.ok = false` | 酒馆来调时**再跑一遍** |
| 4.3 | 提前跑同步抛错 | `fire()` 的 `try/catch` | 同上，走 `!mine.ok` 重跑 |
| 4.4 | 提前跑卡住不返回 | 无本地超时 | ①LoreCodex 自己 90 秒超时（`RETRIEVAL_TIMEOUT_MS`）会 abort；②用户按停止立刻脱身（4.5） |
| 4.5 | 用户按停止 | `onStopped()`：`abortFn(true)` + `stopGate.res()` | `runGenerationInterceptors` 立刻 break、`Generate()` return；壳子立刻返回 |
| 4.6 | 重生成 / 滑动 / 继续 | `onStarted` 里 `pendingType` 不设成 normal | **完全不起跑**，等酒馆正常调用 |
| 4.7 | 消息插到中间（`insertAt`） | `onSent` 里 `chatId !== chat.length - 1` | 不起跑 |
| 4.8 | `quiet` 生成 | `onStarted` 只记 `lastWasQuiet`；`onEnded` 见到标记也不清 | 中途 quiet 不会把主线这一轮搞丢 |
| 4.9 | 拦截器被别家重新赋值 | 每次起跑前 `wrap()`（幂等，看 `__sfParallel`） | 下一轮自动补回 |
| 4.10 | 数据库召回失败 | **不参与** | 见下 |
| 4.11 | 剧情模式改写输入框 | 路径 A 用**改写前**的原话；路径 B 用改写后的 `finalMessage` | 见 §5 |
| 4.12 | 数据库整表替换 `chat`（填表边界提交） | 不参与 | 路径 A 几乎碰不到（同步撤走了）；路径 B 可能读到中间态 |
| 4.13 | 按停止后立刻再发一条 | 上一趟检索仍在飞 | 新一轮撞上 LoreCodex 单飞守卫 → abort 旧的并**清空注入** → 这一轮没有检索内容 |
| 4.14 | 输入框没字（`send_if_empty` 之类） | `kickEarly()` 里 `!text` 直接返回 | 回落到 `MESSAGE_SENT` 那条路，不会漏检索 |

### 4.10 关于数据库失败

插件从头到尾不碰数据库的 `emit`、不改它的设置、不读它的内部状态，所以：

- 数据库**自己 catch 掉**的失败（正常情况）：跟开关关掉时完全一样；
- 数据库把异常**抛到 `emit` 外面**（最坏情况）：那是酒馆 `await emit(...)` 那一行炸的，
  跟 SceneForge 无关，开关关掉也一样。

---

## 5. 剧情模式下用哪个 query

数据库会在 `AFTER_COMMANDS` 里把输入框内容改写成 `finalMessage`（`init.ts:1231`），
里面是「你的原话 + 注入的表格/纪要」。于是：

| 路径 | 检索 query | 好不好 |
|---|---|---|
| A（LoreSense 关） | 改写**前**的原话 | 检索更干净（没有注入噪声），但和最终发出去的内容不完全一样 |
| B（LoreSense 开） | 改写**后**的 `finalMessage` | 和真正发出去的一致 |

两条都「对」，只是取舍不同：A 优先速度与检索纯净度，B 优先一致性。

---

## 6. 不变量

1. **一轮里 LoreCodex 最多真跑一次**（正常 1 次，提前跑失败时 2 次）。
   唯一例外是 §7 的停止场景：上一趟停不掉，下一轮会被 LoreCodex 自己挡掉。
2. **`onSent` 里不许 `await`**：一旦 await，数据库召回就被串行到我们后面。
3. **`kickEarly()` 前后 `chat.length` 必须相等**（push / splice 必须成对）。
4. **任何异常都不能阻止生成继续**（唯一例外是用户主动按停止）。
5. **关掉开关 = 完全等同没装**：`uninstall()` 解绑所有监听并 `unwrap()` 还原全局函数。
6. **不接管任何提示消息**：不碰 toastr、不碰数据库的通知气泡、不改它们的设置。
7. **`generation_started` / `message_sent` 尽量排在最前**（`makeFirst`）。

---

## 7. 已知边界

- **LoreSense 开着时，剧情推进那一段重叠不到**（§2.2）：它的第二趟读消息太晚，
  临时消息活不到那时候。想要这一段就得关掉 LoreSense。
- **LoreCodex 内部那趟检索取消不掉**：它没暴露 `AbortSignal`，按停止只能做到
  「不拖住这一轮、消息不发」。
- **停止 → 立刻再发，这一轮可能没有检索**（4.13）：LoreCodex 的单飞守卫会清空注入。
- **数据库整表替换 `chat`**（4.12）：路径 B 下如果替换正好落在 LoreSense 读 `chat`
  的那一刻，会读到中间态。路径 A 因为同步撤走，几乎碰不到。
- **数据库硬失败兜不住**：见 §4.10。
- **只对「正常发一条新消息」生效**：重生成 / 滑动 / 继续都不加速。

---

## 8. 怎么验证

`node test/parallel-harness.mjs` 跑全部 20 条（带断言，退出码非 0 = 有失败）：

| 组 | 用例 | 断言要点 |
|---|---|---|
| 正常 | N1 LLM / 交火抢跑 | 1 次调用；query = 本轮这句；抢跑时刻早于数据库跑完；总耗时被重叠掉 |
| 正常 | N2 不弄脏 chat | `chat` 只多 1 条、无重复楼；数据库在 `AFTER_COMMANDS` 看到的长度 = 消息入 chat 前的长度；格号对得上 |
| 正常 | N3 向量表格模式 | 召回在消息之后，总耗时 ≈ 数据库召回耗时 |
| 正常 | N4 带宏消息 | 抢跑拼的 `mes` 与酒馆真正入楼的 `mes` 逐字段一致（`name` / `is_user` / `is_system` / `mes`） |
| 正常 | N5 一轮调两次 | 只真跑 1 次 |
| 分支 | B1 LoreSense 开 | 走 `MESSAGE_SENT`；翻书与世界书两趟都是本轮这句；`headMs = 0` |
| 分支 | B2 / B3 剧情模式 | 关 LoreSense 用改写前原话；开 LoreSense 用改写后 `finalMessage` |
| 分支 | B4 重生成 | 不起跑，酒馆正常调 1 次 |
| 分支 | B5 `insertAt` | 检索仍用本轮这句，`chat` 不错位 |
| 分支 | B6 空输入框 | 回落到 `MESSAGE_SENT`，`via = sent` |
| 分支 | B7 中途 quiet | 主线只跑 1 次，注入不丢 |
| 分支 | B8 拦截器被重赋值 | 下一轮自动补壳，仍只跑 1 次 |
| 异常 | E1 / E2 提前跑抛错 | 异步、同步两种都回退重跑，最终注入正常 |
| 异常 | E3 拦截器不存在 | 只 warn，不抛，不提前 |
| 异常 | E4 按停止 | `abort(true)` 被递进去，不重复检索 |
| 异常 | E5 chat 为空 | 不崩，不起跑 |
| 异常 | E6 `getContext` 抛错 | 异常不外泄到 `emit` |
| 异常 | E7 关开关 | 全局函数还原、监听解绑、不再提前 |

真机验证：

| 场景 | 期望 |
|---|---|
| 真实发送，看 LoreCodex 日志里的 query | 就是刚发的那句；`chat.length` 只多 1 条 |
| 剧情推进卡 2.5 秒（LoreSense 关） | 面板显示提前 ≈2.5s；LoreCodex 只跑 1 次 |
| 剧情推进卡 2.5 秒（LoreSense 开） | 面板显示「等消息进 chat 再起跑」，提前 ≈0 |
| 按停止 | 请求数 0；壳子 < 30ms 返回 |
| 关掉开关 | `window.loreCodexGenerateInterceptor.__sfParallel` 为 `undefined` |
