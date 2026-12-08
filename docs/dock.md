# 执行浮板：两个插件的进度、重试、跳过、停止

这份文档讲的是 `lib/dock-state.js`（时序）+ `lib/dock.js`（渲染）+ `lib/dock-sources.js`（看数据库）
+ `lib/parallel.js` 里那段壳（看 LoreCodex）合起来干的事。

一句话：**把数据库和 LoreCodex 的进度收到一条吸在顶栏下面的浮板上，并且给失败留一个能重试的窗口。**

---

## 0. 先看时序，别先看按钮

浮板上三个动作的意义，全部由「酒馆一轮生成走到哪一步」决定：

```
① GENERATION_STARTED            用户按下发送（浮板在这时亮）
② GENERATE_AFTER_COMMANDS       数据库剧情推进在这里被 await
③ MESSAGE_SENT                  用户消息进 chat
④ USER_MESSAGE_RENDERED         数据库向量召回在这里被 await
⑤ runGenerationInterceptors     拦截器链，LoreCodex 在这里跑   ← 我们套了壳
⑥ getCombinedPrompt             提示词在这里被组装
⑦ GENERATE_AFTER_COMBINE_PROMPTS
⑧ 请求发出去
```

（行号见 `public/script.js` 的 4505 / 5184；`⑤` 是 `await` 的，`⑥` 在它返回之后。）

**关键事实：`extension_prompts` 是在 ⑥ 被读走的。** 所以：

- 在 ⑤ 里面重试 → 结果一定赶得上 ⑥ ✅
- ⑥ 之后再重试 → 结果写进去也没人读了 ❌

这就是浮板唯一一个「必须停下来」的地方：**壳不返回，⑤ 就不结束，⑥ 就不会发生。**
用户在浮板上点重试的时候，酒馆正卡在 ⑤ 里等我们 —— 不是我们在猜它走到哪了。

---

## 1. 什么时候亮、什么时候灭

| 时刻 | 浮板 |
|---|---|
| `GENERATION_STARTED` 且 `type === 'normal'` | 亮，两行都是「等待中」 |
| `type === 'quiet'`（别的插件做摘要） | **完全不亮**（`onStarted` 里直接 return） |
| 重生成 / 滑动 / 继续 | 不亮（不是新的一轮发送，没有可等的东西） |
| 两项都成功 | 显示耗时，3 秒后自己消失 |
| 有失败、且失败项能重试 | 停住，底部出现「重试 / 跳过」，等用户 |
| 有失败、但失败项**不能**重试 | 不停（停下来也没用），显示失败原因，3 秒后消失 |
| 用户点「跳过」 | 失败项标「已跳过」，放行，3 秒后消失 |
| 用户点「停止」 | 整轮作废，立刻消失 |
| `CHAT_CHANGED` / `GENERATION_ENDED` | 立刻收起（还没结论的项按「没参与」处理） |

3 秒这个数是 `createDock({ closeDelay })` 的默认值，改一处就够。

---

## 2. 三个按钮的语义

| 按钮 | 什么时候可点 | 干什么 |
|---|---|---|
| **停止** | **任何时候**（在浮板右上角，浮板一出现就在） | 调酒馆的 `stopGeneration()`：abort 掉请求 + 发 `generation_stopped`。数据库收到就撤掉向量等待门，我们收到就把拦截器壳放行，整轮作废 |
| **跳过** | 有失败、浮板停在 deciding 时 | 失败项标「已跳过」，本轮继续往下走。**跳过 = 本轮没有这一项的结果**（跳过 LoreCodex 就是没有典籍注入，跳过数据库就是没有剧情规划） |
| **重试** | 同上，且该失败项**有重试入口** | 只重跑失败的那一项，已完成的保持不动（耗时和结果都不动） |

行内也有一个「重试」（每一行右侧），它一直都在，只有失败时才可点 —— 点它只重跑这一行。

---

## 3. 自动重试（在侧栏面板里，不在浮板上）

```
☑ 数据库 ∥ LoreCodex 并发
  ☐ 失败后自动重试
    倒计时 [3] 秒（1–30）
```

- 默认**不勾**：重试要再花一次 API 费用
- 勾了之后：两项都跑完且有失败 → 开始倒计时，浮板底部写「3s 后自动重试…」
- 到点只重试失败的那一项
- 用户点了别的按钮 / 切了聊天 / 浮板收起 → 倒计时作废
- **没勾的时候不是无限等**：30 秒兜底自动「跳过」，浮板上会写「30s 后自动跳过…」。
  这条是为了不让「没人管」变成「酒馆卡死」。数值是 `createDock({ decideTimeout })`。

---

## 4. 状态是怎么拿到的

### LoreCodex：壳里自己报

`lib/parallel.js` 早就把它的拦截器套了壳（并发功能用的同一个壳）。壳里往外发事件：

| 事件 | 什么时候 |
|---|---|
| `lore-early` | 抢跑起跑（`generation_started` 那条路） |
| `lore-enter` | 酒馆真来调拦截器了 |
| `lore-first` | 第一趟出结果（**成没成就在这一刻确定**） |
| `lore-retry` | 用户点了重试，壳里再跑一遍 |
| `lore-exit` | 壳要返回了（酒馆的 ⑤ 结束） |

**怎么判断「成没成」**：LoreCodex 失败时**不抛错** —— 它自己 `catch` 掉、`clear()` 槽位、再
`toastr.warning('LoreCodex 检索失败: …')`（`extension/st-tree-lore/index.js:957`）。
所以壳里旁听了 `toastr.warning`，只认带 `LoreCodex` 前缀的那句，其它原样放行。
「槽位是空的」不能当失败判据：没命中、被停用、没输入也都是空的。

### 数据库：看它自己的气泡 + 酒馆事件

它没有对外接口（整个包里只有两个 `ACU_*` 全局），进度只画在自己的通知气泡里：

```html
<div class="acu-notice-bubble acu-notice-bubble--info|warning|error">
  <p class="acu-notice-bubble__heading">剧情规划</p>   ← 任务名
  <p class="acu-notice-bubble__text">…</p>             ← 进度 / 错误原文
</div>
```

- **开始**：认出标题里带「剧情规划 / 交火召回 / 交火索引 / 自动填表 / 正文优化 / 向量索引 / 纪要召回」
  的气泡 → 点亮这一行，把气泡里的字当备注，并把原气泡藏起来（`data-sf-owned`，浮板收起时还原）
- **失败原因**：气泡的 class 变成 `--error` 时记下那句原文
- **结束**：**不看气泡消失**（气泡是个 toast，任务完了还会挂几秒，拿它当结束信号会把「完成」显示成「还在跑」）。
  改用酒馆事件，把监听器挂到**最后**：

  | 事件 | 管哪种模式 |
  |---|---|
  | `GENERATION_AFTER_COMMANDS` | 剧情推进（llm / 交火） |
  | `USER_MESSAGE_RENDERED` | 向量召回（向量表格） |

  酒馆是逐个 `await` 监听器的（`public/lib/eventemitter.js:144-152`），`makeLast` 挂上去就等于
  「数据库这一摊干完了」。

  两个事件都没见到气泡 → 这一轮数据库没干活 → 整行隐藏（`classic` 且没开向量召回时就是这样）。

---

## 5. 重试为什么只有 LoreCodex 有

| | 重试入口 | 能不能做 |
|---|---|---|
| LoreCodex | `globalThis.loreCodexGenerateInterceptor`，我们本来就套着壳 | **能**，就在壳里再调一次 |
| 数据库 | 无。剧情推进那条路（`orchestrateAfterCommandsStrategy2_ACU` → `runOptimizationLogicWithUI_ACU`）全在 bundle 内部，没有暴露 | **不能**，除非改 shujuku |

所以浮板上数据库那一行的「重试」是灰的，底部「重试」在只有数据库失败时也是灰的。
不是没做完，是**没有入口**：硬要重跑只能重新 `emit` 一次 `GENERATION_AFTER_COMMANDS`，
那会把别家（比如鱼忆）的监听器一起再触发一遍，等于赌它幂等 —— 不值得。

留了钩子：`index.js` 的 `dbRetryEntry()` 认 `window.ACU_retryLastPlot_ACU`。
哪天 shujuku 挂出这么一个全局（一个「按上一次的参数再跑一遍剧情推进」的函数），
把上面 `retryable.db` 自动变成 `true`，按钮就活了，浮板这边一行都不用改。

---

## 6. 已知边界（都是刻意的取舍）

1. **认气泡靠文案和 class**。shujuku 改了任务名或 `.acu-notice-bubble` 这个 class，浮板就认不出来。
   认不出来时**什么都不做**：不隐藏原气泡、不改状态，页面回到它原来的样子。
   宁可两个都显示，也不要什么都不显示。
2. **只观察，不改两家的执行**。浮板不接管任何一步计算，只是在它们中间插了一个「要不要停一下」。
   并发开关关着的时候壳也还在（只观察模式），但**不抢跑**，时序跟没开一样。
3. **停在 deciding 时酒馆是真的停着**。这是重试能生效的前提（见第 0 节）。
   所以才有 30 秒兜底，以及「没勾自动重试时到底等多久」这个可调的 `decideTimeout`。
4. **LoreCodex 连续失败两次就收手**（`MAX_RETRY = 2`），不会无限重试烧钱。
5. **数据库那一路的「跳过」没有实际动作**：它失败之后本来就自己放行了，浮板上的跳过只是
   把这一行标成「已跳过」，不再提示重试。
6. 浮板位置每次显示时现量 `#top-settings-holder` 的高度，并监听 `resize`。
   拿不到就退回 50px。换主题、切 compact 模式都不会错位。

---

## 7. 测试

```bash
node test/dock-harness.mjs        # 全部 21 条
node test/dock-harness.mjs A      # 只跑状态机（A1–A14）
node test/dock-harness.mjs B      # 只跑壳内重试（B1–B7）
```

- A 组：纯状态机，用假时钟把「亮灭时机 / 按钮语义 / 倒计时 / 幂等」一条条跑一遍，不碰 DOM
- B 组：假酒馆 + 假 LoreCodex（失败时跟真的一样自己 `catch` + `toastr.warning`），
  验证「停下来 → 重试 → 结果赶在提示词被读走之前写回槽位」
