# 数据库 ∥ LoreCodex：并发是怎么控制的

这份文档讲的是 `lib/parallel.js` 一个文件里的事。看完应该能回答三个问题：

1. 为什么只能在 `generation_started` 起跑；
2. 起跑的时候本轮那句话还不在 chat 里，怎么让 LoreCodex 拿到；
3. 出各种岔子的时候会怎样。

---

## 0. 一句话

**把 LoreCodex 的拦截器套一层壳。`generation_started` 一到，就自己把它的检索拉起来跑；
酒馆后来真调它时，壳子直接等那一发的结果，不再跑第二遍。**

省下来的时间 = `min(数据库召回耗时, LoreCodex 检索耗时)`。

之所以能这么干，是因为两家都**不往 chat 数组里塞消息**，各写各的 `setExtensionPrompt` 槽位：

| | 写到哪里 | 读什么 |
|---|---|---|
| 数据库（龙血玄黄 / shujuku） | 它自己的提示词槽位 | 它自己的库 |
| LoreCodex | `setExtensionPrompt('lorecodex_context', …)` | `getContext().chat` |

组装提示词时两个槽位都会被读到，谁先算完都不影响结果。所以「谁先插入」这件事根本不存在，
唯一要解决的是**时间**。

---

## 1. 三个硬约束

设计全部由这三条推出来，改代码前先确认它们没变。

### 1.1 只有 `generation_started` 在拦截器之前

真实发送（带数据库的 emit 壳）实测：

```
4514ms  GENERATION_STARTED        chat=0
4664ms  → 酒馆来调 lore 拦截器          ← runGenerationInterceptors 在这里 await
4670ms  chat.length → 1                 ← 本轮消息比拦截器还晚 6ms 才进 chat
4883ms  MESSAGE_SENT              chat=1
4897ms  USER_MESSAGE_RENDERED     chat=1
```

`MESSAGE_SENT` 和 `USER_MESSAGE_RENDERED` 都比拦截器晚。挂在它们上面 = 拦截器已经被调过、
并且老老实实跑完一遍了，我们才醒过来 —— 等于没提前。**只有 `generation_started` 在它前面。**

### 1.2 `generation_started` 那一刻，本轮消息还不在 chat 里

同上表：`chat=0`。这时候如果直接跑，LoreCodex 检索的是**上一句**。

### 1.3 LoreCodex 只认 `getContext().chat`

```js
// lorecodex/extension/st-tree-lore/index.js:1094
const msgs = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat : (Array.isArray(chat) ? chat : []);
```

`ctx.chat` 非空时**永远优先用它**，我们传进去的那个 `chat` 参数会被无视。
所以「拼一个数组传给它」是没用的，必须让 `ctx.chat` 本身带上这句话。

### 1.4 但它有两趟活，只有一趟吃得到临时消息

拦截器里是 `Promise.allSettled` 并发的两件事（`index.js:1462-1465`）：

| 活 | 什么时候读 `ctx.chat` | 临时消息还在吗 |
|---|---|---|
| `runLoreRetrieval`（翻书） | 第一个 `await` 之前（`:1097-1098`） | **在**，拿到本轮这句话 |
| `runLoreSenseWorldbook`（世界书语义召回） | 两次 `await` 之后（`:1338`、`:1347-1348`） | **不在**，拿到上一句 |

所以开关打开时，翻书那趟是对的，世界书那趟会慢一拍。
从 v1.8.7 起，**检测到 LoreSense 开着就整轮不提前**（`loreSenseOn()`），
交给酒馆正常调用 —— 那时消息已经在 `chat` 里，两趟都对。面板会写一句为什么没提前。
LoreSense 关着（默认）时，加速照常。见 §8.1。


---

## 2. 正常分支

### 2.1 时序

```
用户点发送
   │
   ├─ GENERATION_STARTED ────────────────────────────────► onStarted()
   │     · 记下 type（normal）、chat 当前长度 baseLen
   │     · 清掉上一轮的 run / stopped / stopGate / abortFn
   │     · kick(true)
   │          ├─ 输入框里还有刚打的字？→ 走「拼消息」
   │          │     push(fake) → orig(...) 同步调用 → splice(fake)
   │          └─ 已经在 chat 里？→ 直接 orig(...)
   │
   │  ← 此刻 LoreCodex 已经在跑了，数据库的召回还没开始
   │
   ├─ （世界书 / 数据库召回 …… 几秒）
   │
   ├─ 酒馆调 loreCodexGenerateInterceptor ──────────────► wrapped()
   │     · **先吃掉本轮**：pendingType 清空 + 停掉 watch
   │       （不然消息一进 chat，watch / message_sent 会再起跑一次）
   │     · 记下酒馆给的 abort
   │     · run 存在且 type 对得上 → await run.promise（这一发已经在跑/跑完了）
   │     · 失败过？→ 老老实实再跑一遍 orig()
   │     · 记 headMs（酒馆来调时它已经跑了多久）
   │
   ├─ 组装提示词 → 发请求 → 收回复
   │
   └─ GENERATION_ENDED ──────────────────────────────────► onEnded()
         · run = null，pendingType 清空，停掉 watch
```

### 2.2 「拼消息」那一步的细节

```js
const fake = { name, is_user: true, is_system: false,
               mes: ctx.substituteParams(text), send_date, extra: {} };
chat.push(fake);
try {
    run = fire(type, chat);      // 同步调用 orig(...)
} finally {
    const i = chat.indexOf(fake);
    if (i >= 0) chat.splice(i, 1);
    if (chat.length !== before) console.warn(...);
}
```

`mes` 一定要过一遍 `substituteParams`：酒馆真正入楼时会做（`script.js:5823`），
不过的话句子里带 `{{user}}` / `{{char}}` 时，LoreCodex 拿到的是没展开的原文。
`USER_INPUT` 正则那一道拿不到（酒馆没暴露 `getRegexedString`），这是已知的剩余差异。

为什么这样是安全的：

- **`push` / 调用 / `splice` 之间没有任何 `await`。** JS 单线程，这三步在一个同步块里跑完，
  酒馆、数据库、渲染循环都没有机会插进来看到这条临时消息。
- LoreCodex 的 `buildRetrievalInput`（`index.js:1065`）在**第一次 `await` 之前**就把
  query 算完了：
  ```js
  const lastUserMsg = (chat || []).filter(m => m && m.is_user && !m.is_system && m.mes).slice(-1)[0];
  const query = cleanMessage(lastUserMsg.mes, stripTags);
  ```
  它取的是最后一条 `is_user && !is_system && mes` —— 正好是我们刚拼的那条。
- 所以 `fire` 里**不能**写成 `Promise.resolve().then(() => orig(...))`：那样会推到微任务，
  `splice` 已经先执行了，LoreCodex 看到的就是没有这句话的 chat。
- `finally` 里除了 `splice` 还会核对一次 `chat.length`，万一没清干净会打 warn，
  不会静默把脏数据留在聊天记录里。

### 2.3 为什么用「输入框里的字」

实测 `generation_started` 那一刻，`#send_textarea` 里**还留着刚打的那句**（`message_sent`
才清空）。这是唯一能拿到「本轮要发什么」的地方。

拿不到就不拼（见 §4.7），**宁可不提前，也不拿错的内容去检索**。

---

## 3. 去重：一轮里最多真跑一次

`run` 是一个 `{ type, t0, ok, used, promise }`。酒馆调壳子时：

```js
if (!r)                      → 没提前跑，原样调 orig()
else if (!r.ok)              → 提前那次失败了，再调一遍 orig()
else if (!r.used)            → 正常，记 headMs，直接返回
else                         → 已经用过，什么都不做
```

`used` 这一条挡的是**同一个拦截器被调用两次**的情况：`lorecodex/` 和
`lorecodex.bak.xxx/` 两份 manifest 声明了同一个 `generate_interceptor` 时，
`runGenerationInterceptors` 会照清单挨个 await，同一个全局函数被调两次。
第二遍走 `used` 分支，直接返回，不会真的检索两次。

还有一条更隐蔽的重复起跑：§4.7 的 watch 路径下，酒馆已经调过壳子了，消息才进 chat，
10ms 轮询会把它当成「新消息来了」再起跑一次。所以 `wrapped()` 一进来就把本轮吃掉
（`pendingType` 清空 + `stopWatch()`），`message_sent` 那条兜底也不会再补一发。

---

## 4. 异常分支

| # | 情况 | 代码路径 | 结果 |
|---|---|---|---|
| 4.1 | LoreCodex 没加载 / 被停用 | `kick()` 里 `wrap()` 返回 false | 不提前，酒馆调不到它，这一轮没有检索内容。面板状态行会写「找不到拦截器」 |
| 4.2 | 提前跑抛错（异步） | `fire()` 的 `.then(_, err => ...)` → `r.ok = false` | 酒馆来调时**再跑一遍**（`if (!r.ok) orig(...)`）。跟没开一样，只是多花了一次失败的时间 |
| 4.3 | 提前跑同步抛错 | `fire()` 的 `try/catch`，`r.promise` 置为已解决 | 同上，走 `!r.ok` 重跑 |
| 4.4 | 提前跑卡住不返回 | 无本地超时 | ①LoreCodex 自己 90 秒超时（`RETRIEVAL_TIMEOUT_MS`）会 abort；②用户按停止立刻脱身（§4.5） |
| 4.5 | 用户按停止 | `onStopped()`：`abortFn(true)` + `stopGate.res()` | `runGenerationInterceptors` 立刻 break、`Generate()` return、**消息不发**；壳子 18~24ms 内返回，不等 LoreCodex 跑完 |
| 4.6 | 重生成 / 滑动 / 继续 | `onStarted` 里 `pendingType !== 'normal'` 直接 return | **完全不起跑**。这三种不往 chat 加新消息、数据库也不召回，没有可重叠的东西 |
| 4.7 | 正常发送但输入框没字 | `kick()` 返回 false → 起 watch | 10ms 轮询 `chat`，等真消息进来再跑；5 秒还没等到就放手 |
| 4.8 | 临时消息没清干净 | `finally` 里核对 `chat.length` | 打 `console.warn`，不静默 |
| 4.9 | 拦截器被别家重新赋值 | `kick()` 每次都会 `wrap()`（幂等，看 `__sfParallel` 标记） | 下一轮自动补回，不用重启 |
| 4.10 | `quiet` 生成 | `onStarted` 里只记 `lastWasQuiet` 就 return，不碰 `run` / 闸门；`onEnded` 见到这个标记也不清 | 中途的 quiet 生成（别的插件做摘要之类）不会把主线这一轮搞丢。LoreCodex 自己也对 quiet 直接 return，没必要提前 |
| 4.11 | 数据库召回失败 | **不参与** | 见下 |
| 4.12 | 数据库先替我们建了楼（末尾已经是同一句） | `kick()` 的 1b 分支：直接拿真 chat 起跑，不再拼 | 不会出现重复楼层，检索缓存键也不会漂一位 |
| 4.13 | 数据库整表替换 `chat`（填表边界提交） | 不参与；watch 只看「变长 + 末尾是 user」 | **会误判**成新消息，拿别人的楼去检索。见 §8 |
| 4.14 | 按停止后立刻再发一条 | `onStopped` 停 watch；但上一趟检索仍在飞（LoreCodex 不给取消接口） | 新一轮会撞上 LoreCodex 的单飞守卫 → 它 abort 旧的并**清空注入** → 这一轮没有检索内容。见 §8 |

### 4.11 关于数据库失败

插件从头到尾不碰数据库的 `emit`、不改它的设置、不读它的内部状态，所以：

- 数据库**自己 catch 掉**的失败（正常情况）：跟开关关掉时完全一样，插件不受影响；
- 数据库把异常**抛到 `emit` 外面**（最坏情况）：酒馆调用 `eventSource.emit('user_message_rendered')`
  的地方没有 await，reject 变成 unhandled，整轮会断在 `message_sent` 之后 ——
  这跟 SceneForge 无关，开关关掉也一样。

---

## 5. 不变量

改这个文件时，下面几条不能被破坏：

1. **一轮里 LoreCodex 最多真跑一次**（正常 1 次，提前跑失败时 2 次）。
   唯一例外是 §8 的停止场景：上一趟停不掉，下一轮会被 LoreCodex 自己挡掉。
2. **`kick()` 执行前后 `chat.length` 必须相等**（拼消息必须成对 push/splice）。
3. **任何异常都不能阻止生成继续**（唯一例外是用户主动按停止）。
4. **关掉开关 = 完全等同没装**：`uninstall()` 会解绑所有监听并 `unwrap()` 还原全局函数。
5. **不接管任何提示消息**：不碰 toastr、不碰数据库的通知气泡、不改它们的设置。
6. **酒馆一旦调了壳子，这一轮就不再自己起跑**：`wrapped()` 进来先清 `pendingType` 并停 watch。
7. **`generation_started` 尽量排在最前**（`makeFirst`）：酒馆是逐个 await 监听器的，
   排在数据库后面 = 重叠为 0。

---

## 6. 怎么验证

| 场景 | 期望 |
|---|---|
| 真实发送，看 LoreCodex 起跑时 `ctx.chat` 末尾 | 就是刚打的那句；`chat.length` 只多 1 条，最终不留重复 |
| 数据库召回卡 2.5 秒 | 召回 ∥ 检索重叠 > 1 秒；LoreCodex 只跑 1 次 |
| 按停止 | 请求数 0；壳子 < 30ms 返回；`abort(true)` 被调用 |
| `type` 四种取值 | `normal` 提前起跑；`swipe` / `regenerate` / `continue` 都不起跑，各被调用 1 次 |
| 提前跑抛错 | 日志出现「提前跑失败，这一轮改回酒馆正常调用」，随后重跑一次 |
| 关掉开关 | `window.loreCodexGenerateInterceptor.__sfParallel` 为 `undefined` |
| 中途来一次 `quiet` 生成 | 主线这一轮仍然只跑 1 次，注入不丢（v1.8.7 起） |
| 数据库先建了同一句楼 | 检索时 `chat.length` 不多一条，`idx` 就是真实楼层（v1.8.7 起） |
| 面板注入之后再打开开关 | 起跑点仍在数据库之前（靠 `makeFirst`，v1.8.7 起） |

---

## 7. 已知边界

- **LoreCodex 内部那趟检索取消不掉**：它没暴露 `AbortSignal`，按停止只能做到
  「不拖住这一轮、消息不发」，后台那趟仍会跑完。
- **数据库硬失败兜不住**：见 §4.11，那要改酒馆或数据库的行为，不该由这个插件做。
- **依赖输入框里的文字**：如果别的插件在 `generation_started` 之前把 `#send_textarea` 清空了，
  就退化成 §4.7 的「盯 chat」路径，重叠会少一些，但不会检索错。
- **`chat` 数组必须是同一个引用**：`getContext().chat` 如果在某一轮被整体替换成新数组，
  这一轮的 `baseLen` 判断会失效 —— 表现是多等一会儿（走 watch），不会出错。

---

## 8. 改不掉的两条（要改得动 LoreCodex）

这两条是 v1.8.7 实测确认的，**不是本文件能修的**，写在这里免得下次又当成 bug 查。

### 8.1 世界书语义召回读得晚（§1.4）—— 现在用「不提前」规避

`runLoreSenseWorldbook` 读 `ctx.chat` 的时候临时消息已经没了，它拿到的是上一句。
两条看似可行的修法都不可取：

- 让临时消息活到它读完 → 中途 `sendMessageAsUser` 的 `saveChatConditional` 会把它写进聊天记录；
- 不拼临时消息、等真消息进 chat 再起跑 → 数据库的召回是在 `GENERATION_AFTER_COMMANDS`
  里 `await` 的（`shujuku/.../init.ts:978 waitForVectorRecall`），它跑完酒馆才 push 消息，
  等 push 再起跑 = 召回已经结束，重叠归零。

所以 v1.8.7 起：`st_tree_lore.loreSenseEnabled` 为真时，这一轮**不提前起跑**，
让酒馆在消息入 chat 之后正常调它。代价是 LoreSense 用户没有加速，换来的是两趟检索都用对消息。
默认（LoreSense 关）不受影响。

> 真要两全，只能改 LoreCodex：把 `runLoreSenseWorldbook` 里 `const msgs = ...` 那一行
> 提到两个 `await` 之前，跟 `runLoreRetrieval` 的写法对齐。一行的事，但不是本插件该做的。

### 8.2 按停止之后，下一轮可能整轮没检索（§4.14）

`runLoreRetrieval` 有单飞守卫：已经在跑就直接 abort 旧的 + `clearInjection` + return
（`index.js:1080-1087`）。我们停不掉它（没取消接口），所以用户「停止 → 立刻再发」时，
新一轮会撞上还在飞的旧检索，被守卫清空。这是 LoreCodex 自己的行为，开关关掉也一样，
只是关掉时不会提前起跑、撞上的概率低一些。
