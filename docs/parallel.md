# 数据库 ∥ LoreCodex：并发是怎么控制的

这份文档讲的是 `lib/parallel.js` 一个文件里的事。看完应该能回答三个问题：

1. 为什么起跑点定在 `MESSAGE_SENT`；
2. 那时候 LoreCodex 拿到的为什么是**本轮**这句话；
3. 出各种岔子的时候会怎样。

> v1.9 起换过一次机制。旧版在 `GENERATION_STARTED` 抢跑，靠「临时拼一条消息再撤掉」
> 骗过 LoreCodex，世界书那趟会读到上一句。现在不拼了，等酒馆把真消息放进去再跑。

---

## 0. 一句话

**把 LoreCodex 的拦截器套一层壳。酒馆把用户消息推进 chat（`MESSAGE_SENT`）的那一刻，
不阻塞地把它的检索拉起来；酒馆后来真调它时，壳子直接等那一发，不再跑第二遍。**

省下来的时间 = `min(数据库召回耗时, LoreCodex 检索耗时)`。

之所以能这么干，是因为两家都**不往 chat 数组里塞消息**，各写各的 `setExtensionPrompt` 槽位：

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
4262  GENERATION_AFTER_COMMANDS   数据库在这里挂上待办就 return，不检索
4394  sendMessageAsUser           chat.push → saveChat → MESSAGE_SENT → 渲染
4505  runGenerationInterceptors   这时才轮到 LoreCodex
```

`MESSAGE_SENT` 就在 4394 调进去的那个函数里面：

```js
// script.js:5857-5860
chat.push(message);
await saveChatConditional();
await eventSource.emit(event_types.MESSAGE_SENT, chat_id);   // ← 我们在这里起跑
addOneMessage(message);
await eventSource.emit(event_types.USER_MESSAGE_RENDERED, chat_id);
```

所以顺序是死的：**`MESSAGE_SENT` 一定早于拦截器**。

> 旧文档里那张「MESSAGE_SENT 比拦截器晚 6ms」的实测表是错的（大概量到了 `coreChat`
> 或另一版代码），v1.9 按源码重写。

### 1.1 数据库慢的那一趟其实更晚

数据库的向量召回**不在** `AFTER_COMMANDS` 里等。那一步只挂待办：

```ts
// shujuku src/presentation/bootstrap/init.ts:1155
pendingVectorSend = send;
vectorGenerationSend = send;
return;                     // 立刻返回，不检索
```

真正 `await` 它的地方是 `USER_MESSAGE_RENDERED` 的等待门（`init.ts:1027-1039`），
而那个门是把 `source.emit` 包了一层、在监听器跑完之后才 `await`（`plot-send-event-gate.ts:86-100`）。

于是从 `MESSAGE_SENT` 到拦截器之间，有一整段**数据库独占、没人用**的时间 —— 这就是我们要填的空。

### 1.2 LoreCodex 只认 `getContext().chat`

```js
// lorecodex/extension/st-tree-lore/index.js:1099
const msgs = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat : (Array.isArray(chat) ? chat : []);
```

`ctx.chat` 非空时**永远优先用它**，传进去的 `chat` 参数会被无视。所以想让它看到什么，
就必须让 `ctx.chat` 本身是这个样子 —— 这也是为什么「拼一个数组传给它」没用。

### 1.3 它有两趟活，读消息的时刻不一样

拦截器里是 `Promise.allSettled` 并发的两件事（`index.js:1475-1478`）：

| 活 | 什么时候读 `ctx.chat` | 在 `MESSAGE_SENT` 起跑时读到 |
|---|---|---|
| `runLoreRetrieval`（翻书） | 第一个 `await` 之前（`:1099`） | **本轮这句话** |
| `runLoreSenseWorldbook`（世界书语义召回） | 两次 `await` 之后（`:1348`、`:1357-1358`） | **本轮这句话**（消息不会再被撤走） |

这正是 v1.9 换机制的原因：旧版拼的临时消息在 `splice` 之后就不在了，第二趟会读到上一句；
现在两趟读的都是真消息，所以 **LoreSense 开着也不用跳过**。

---

## 2. 正常分支

### 2.1 时序

```
用户点发送
   │
   ├─ GENERATION_STARTED ────────────────────────────────► onStarted()
   │     · quiet → 只记一笔，直接返回（不碰主线状态）
   │     · 清掉上一轮的 run / stopped / stopGate / abortFn
   │     · 记下 pendingType（只有 normal 会走到下一步）
   │
   ├─ GENERATION_AFTER_COMMANDS
   │     · 数据库：输入框有字 → 记 messageIndex = chat.length → return
   │     · （剧情模式会在这里把输入框内容改写成 finalMessage）
   │
   ├─ 酒馆读输入框 → chat.push → saveChat
   │
   ├─ MESSAGE_SENT(chat_id) ─────────────────────────────► onSent()
   │     · chat_id 必须 === chat.length - 1（只认追加到末尾）
   │     · 末尾必须是真用户楼（不是 system / isSmallSys）
   │     · run = fire(...)   ← **不 await**，立刻返回
   │
   │  ← 此刻 LoreCodex 已经在跑了，数据库的召回还没开始
   │
   ├─ addOneMessage → USER_MESSAGE_RENDERED
   │     · 数据库的召回在这里被 await（这一段和 LoreCodex 重叠）
   │
   ├─ 酒馆调 loreCodexGenerateInterceptor ──────────────► wrapped()
   │     · run 存在且 type 对得上 → await run.promise（多半已经跑完了）
   │     · 失败过？→ 老老实实再跑一遍 orig()
   │     · 记 headMs（酒馆来调时它已经跑了多久）
   │
   ├─ 组装提示词 → 发请求 → 收回复
   │
   └─ GENERATION_ENDED ──────────────────────────────────► onEnded()
         · run = null，pendingType 清空
```

### 2.2 为什么 `onSent` 里绝对不能 `await`

酒馆是**逐个 `await` 监听器**的（`lib/eventemitter.js:144-152`）。一旦我们在 `MESSAGE_SENT`
里等 LoreCodex 跑完，`emit` 就不会返回，`USER_MESSAGE_RENDERED` 也就发不出去，
数据库的召回被推到我们后面 —— 两件事又变回串行，加速全部消失。

```js
run = fire('normal', chat);   // 存起来就返回
return;                       // 不 await
```

这是整个文件里唯一「写错就白干」的地方。

### 2.3 为什么这时候的 chat 是对的

- `chat.push(message)` 已经在 4394 里做完了 → 第 `chat.length - 1` 格就是本轮这句话；
- `saveChatConditional()` 也做完了 → 存档里也有，不需要我们再存；
- 我们没有 push 任何东西，也没有 splice 任何东西 → 数据库记的格号、它等的
  `USER_MESSAGE_RENDERED(messageId)`、它自己那次 save 全都不受影响。

### 2.4 只认「追加到末尾」

`sendMessageAsUser` 还有一个 `insertAt` 分支（`script.js:5851`），会把消息插到中间。
那时最后一条不是本轮这句，LoreCodex 取「最后一条 user」会取错，所以：

```js
if (chatId !== chat.length - 1) return;
if (!last?.is_user || last.is_system || last.extra?.isSmallSys) return;
```

`isSmallSys` 那一条挡的是 `sendSystemMessage` —— 它内部也走 `sendMessageAsUser`。

---

## 3. 去重：一轮里最多真跑一次

`run` 是一个 `{ type, t0, ok, used, promise }`。酒馆调壳子时：

```js
if (!mine)                   → 没提前跑（或类型对不上），原样调 orig()
else if (!mine.ok)           → 提前那次失败了，再调一遍 orig()
else if (!mine.used)         → 正常，记 headMs，直接返回
else                         → 已经用过，什么都不做
```

`used` 挡的是**同一个拦截器被调用两次**的情况：`lorecodex/` 和 `lorecodex.bak.xxx/`
两份 manifest 声明了同一个 `generate_interceptor` 时，`runGenerationInterceptors`
会照清单挨个 await，同一个全局函数被调两次。第二遍走 `used` 分支，不会真检索两次。

另外 `onSent` 里有 `|| run` 判断：同一轮里如果又来一个 `MESSAGE_SENT`，不会覆盖正在跑的那一发。

---

## 4. 异常分支

| # | 情况 | 代码路径 | 结果 |
|---|---|---|---|
| 4.1 | LoreCodex 没加载 / 被停用 | `onSent` 里 `wrap()` 返回 false | 不提前；酒馆也调不到它，这一轮没有检索内容。面板会写「找不到拦截器」 |
| 4.2 | 提前跑抛错（异步） | `fire()` 的 `.then(_, err => …)` → `r.ok = false` | 酒馆来调时**再跑一遍**。跟没开一样，只多花一次失败的时间 |
| 4.3 | 提前跑同步抛错 | `fire()` 的 `try/catch`，`r.promise` 置为已解决 | 同上，走 `!mine.ok` 重跑 |
| 4.4 | 提前跑卡住不返回 | 无本地超时 | ①LoreCodex 自己 90 秒超时（`RETRIEVAL_TIMEOUT_MS`）会 abort；②用户按停止立刻脱身（4.5） |
| 4.5 | 用户按停止 | `onStopped()`：`abortFn(true)` + `stopGate.res()` | `runGenerationInterceptors` 立刻 break、`Generate()` return；壳子立刻返回，不等 LoreCodex 跑完 |
| 4.6 | 重生成 / 滑动 / 继续 | `onStarted` 里 `pendingType` 不设成 normal | **完全不起跑**。这三种不发 `MESSAGE_SENT`，也没有可重叠的东西 |
| 4.7 | 消息插到中间（`insertAt`） | `onSent` 里 `chatId !== chat.length - 1` | 不起跑，交回酒馆正常调用 |
| 4.8 | `quiet` 生成 | `onStarted` 只记 `lastWasQuiet` 就 return；`onEnded` 见到这个标记也不清 | 中途的 quiet 生成不会把主线这一轮搞丢。上游 LoreCodex 自己也对 quiet 直接 return（`index.js:1474`） |
| 4.9 | 拦截器被别家重新赋值 | `onSent` 每次都会 `wrap()`（幂等，看 `__sfParallel` 标记） | 下一轮自动补回，不用重启 |
| 4.10 | 数据库召回失败 | **不参与** | 见下 |
| 4.11 | 剧情模式改写了输入框 | 我们不读输入框，读的是真消息 | 检索输入 = 酒馆真正发出去的内容。旧版读输入框，这时会拿到**改写前**的原文，两边不一致 |
| 4.12 | 数据库整表替换 `chat`（填表边界提交） | 不参与 | 如果替换正好落在 LoreSense 读 `chat` 的那一刻，它读到的是中间态。概率低，见 §6 |
| 4.13 | 按停止后立刻再发一条 | 上一趟检索仍在飞（LoreCodex 不给取消接口） | 新一轮会撞上 LoreCodex 的单飞守卫 → abort 旧的并**清空注入** → 这一轮没有检索内容。见 §6 |

### 4.10 关于数据库失败

插件从头到尾不碰数据库的 `emit`、不改它的设置、不读它的内部状态，所以：

- 数据库**自己 catch 掉**的失败（正常情况）：跟开关关掉时完全一样，插件不受影响；
- 数据库把异常**抛到 `emit` 外面**（最坏情况）：那是酒馆 `await emit(...)` 那一行炸的，
  跟 SceneForge 无关，开关关掉也一样。

---

## 5. 不变量

改这个文件时，下面几条不能被破坏：

1. **一轮里 LoreCodex 最多真跑一次**（正常 1 次，提前跑失败时 2 次）。
   唯一例外是 §6 的停止场景：上一趟停不掉，下一轮会被 LoreCodex 自己挡掉。
2. **`onSent` 里不许 `await`**：一旦 await，数据库召回就被串行到我们后面，重叠归零。
3. **不碰 `chat`、不碰 `#send_textarea`**：任何一边被我们改动，数据库的格号假设都会失效。
4. **任何异常都不能阻止生成继续**（唯一例外是用户主动按停止）。
5. **关掉开关 = 完全等同没装**：`uninstall()` 会解绑所有监听并 `unwrap()` 还原全局函数。
6. **不接管任何提示消息**：不碰 toastr、不碰数据库的通知气泡、不改它们的设置。
7. **`generation_started` / `message_sent` 尽量排在最前**（`makeFirst`）：两个回调都是
   「立刻返回」，插到最前面不会耽误别人，但能拿到最大的重叠。

---

## 6. 已知边界

- **LoreCodex 内部那趟检索取消不掉**：它没暴露 `AbortSignal`，按停止只能做到
  「不拖住这一轮、消息不发」，后台那趟仍会跑完。
- **停止 → 立刻再发，这一轮可能没有检索**（4.13）：LoreCodex 的单飞守卫会清空注入。
  开关关掉也一样，只是关掉时不会提前起跑、撞上的概率低一些。
- **数据库整表替换 `chat`**（4.12）：如果替换正好发生在 LoreCodex 第二趟读 `chat` 的那一刻，
  世界书那趟会读到中间态。方向上比旧版更安全 —— 旧版读到的是**数据库改写后**的内容
  （可能变成「数据库补记的楼」），新版读到的是用户原话。
- **数据库硬失败兜不住**：见 §4.10，那要改酒馆或数据库的行为，不该由这个插件做。
- **只对「正常发一条新消息」生效**：重生成 / 滑动 / 继续都不加速（它们本来就没有可重叠的窗口）。

---

## 7. 怎么验证

跑 `node test/parallel-harness.mjs ALL`，十个场景：

| 场景 | 断言 |
|---|---|
| A 正常路径 | 只调 1 次；query = 本轮这句话；`idx` = 真实楼层；`chatLen` 只多 1 条；数据库格号对得上 |
| B 数据库召回 800ms | 总耗时 ≈ 800ms（不是 800+300）；`headMs` ≈ 800 |
| C 中途插一次 quiet | 只调 1 次，注入不丢 |
| D 剧情模式改写输入框 | query = 改写后的 `finalMessage`，不是用户原话 |
| E 按停止 | `abort(true)` 被递进去；只调 1 次 |
| F 拦截器先到（检索慢） | 只调 1 次，等它收尾 |
| G LoreSense 开着 | 照样提前；翻书与世界书两趟都拿到本轮这句话 |
| H 重生成 | 不起跑，酒馆正常调 1 次 |
| I 插到中间（`insertAt`） | 不起跑 |
| J 提前跑失败 | 回退重跑，共 2 次，最终注入正常 |

真机验证：

| 场景 | 期望 |
|---|---|
| 真实发送，看 LoreCodex 日志里的 query | 就是刚发的那句；`chat.length` 只多 1 条 |
| 数据库召回卡 2.5 秒 | 重叠 > 1 秒；LoreCodex 只跑 1 次；面板显示 `headMs` |
| 按停止 | 请求数 0；壳子 < 30ms 返回；`abort(true)` 被调用 |
| `type` 四种取值 | `normal` 提前起跑；`swipe` / `regenerate` / `continue` 都不起跑，各被调用 1 次 |
| 关掉开关 | `window.loreCodexGenerateInterceptor.__sfParallel` 为 `undefined` |
