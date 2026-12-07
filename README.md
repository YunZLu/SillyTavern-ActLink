# SceneForge 分幕工坊

把小说切成「幕」，再把幕按楼层导进酒馆的聊天记录。只做三件事：**切分 / 预览 / 导入**。

切分引擎移植自 [LoreCodex](https://github.com/lena13144/lorecodex)（MIT）的 `importer.js`，书库与 LoreCodex 共用同一个 IndexedDB（`lorecodex_browser_store_v2`），两边的书库互相可见。

## 安装

在酒馆里：**扩展面板 → 安装扩展 → 输入本仓库地址**

```
https://github.com/YunZLu/SillyTavern-SceneForge
```

或者手动 clone 到扩展目录：

```bash
cd SillyTavern/public/scripts/extensions/third-party
git clone https://github.com/YunZLu/SillyTavern-SceneForge
```

装完刷新页面，右侧扩展面板里会出现「SceneForge 分幕工坊」。

> 需要 SillyTavern 1.12.0 及以上（依赖 `ctx.openCharacterChat`）。

## 用法

1. 右侧扩展面板 → **SceneForge 分幕工坊**
2. **打开书库管理面板** → **导入新书库** → 选 `.txt` / `.md` / `.epub`
   - 离线切分，不调用任何模型 API，不花钱
   - 自动识别 UTF-8 / GB18030 编码
3. 在面板里看结构预检（卷/篇/幕/字数、异常提示）、分卷明细，点任意一幕看正文
4. 回到聊天页，**先打开一张角色卡**，再点 **导出当前幕到聊天记录**

## 导出规则

- 书库里的幕按 `卷 → 篇 → 幕` 的顺序拍平，一幕一楼，从 **0 楼** 开始
- 7 幕 → 0–6 楼，全部是 AI 回复（`is_user: false`）
- 每幕写入该幕的完整正文（`textsData[node_id].text`），不截断
- 生成的是一个**新聊天**（文件名 `<角色名> - <时间戳>`），不会覆盖已有聊天
- 导出范围可选「整本书库」或某一卷

## 目录结构

```
manifest.json     扩展清单（酒馆靠它识别扩展）
index.js          面板 UI、导入与导出流程
lib/importer.js   文本切分引擎（移植自 LoreCodex）
lib/scenes.js     卷/篇/幕树与拍平
lib/store.js      IndexedDB 读写（与 LoreCodex 共库）
lib/core_utils.js 通用小工具
lib/llm_flags.js  LLM 相关标记
style.css         面板样式
```

## 已知边界

- 只支持 IndexedDB 存储；LoreCodex 的 `st-files` 跨设备模式不读
- 只导入 `.txt` / `.md` / `.epub`；世界书 `.json` 和 `.lorepack.json` 请在 LoreCodex 里导入（导完这里能看见）
- 不做 LLM 摘要、不做角色绑定、不做检索注入——这些留在 LoreCodex
- 手机 / 竖屏下书库管理面板改为全屏铺满（`100dvh` + 安全区内边距），不再用桌面那种居中浮层

## 更新记录

### v1.0.2
- 修复分章漏切：标题里带引号（`第28章 强化“吸掌”`）或以句号结尾（`第1645章 结束，也是开始。`）时，原来会被「防散文误判」挡掉，标题行并入上一章正文，导致总章数偏少（《斗破苍穹》1646 章被切成 1643 章）。现在数字编号的 `第N章` 一律按标题处理，只有 `第三回合，他赢了！` 这类中文数字/回话式标记才保留严格的标点拦截。

## 许可

MIT，见 [LICENSE](LICENSE)。

`lib/importer.js`（文本切分引擎）移植自 [LoreCodex](https://github.com/lena13144/lorecodex) 的 `extension/st-tree-lore/engine/importer.js`，同样以 MIT 发布，版权归 **Copyright (c) 2026 lena13144**，已按 MIT 要求在 `LICENSE` 与源文件头部保留其版权声明。
