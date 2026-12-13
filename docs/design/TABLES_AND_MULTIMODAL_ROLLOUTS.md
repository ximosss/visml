# 统一表格、多模态媒体与 Rollouts（Traces / Samples）设计规范

本文档定义 Vis-ML 中 W&B 风格 `Table`、多模态媒体（图片 / GIF / 短视频 / 语音）、Prime-RL 风格折叠式 Trace Viewer，以及 **Metrics / Rollouts（Traces & Samples）** 职责边界、通用 Filter/Sort 与行级 Compare 的底层契约与交互设计。

相关文档：[PRD](../product/PRD.md) · [前端设计规范](FRONTEND_DESIGN_SPEC.md) · [后端状态与待办](../status/BACKEND_STATUS.md)。

---

## 1. 核心架构与职责边界

### 1.1 数据实体 vs 展示形式解耦

早期设计将 `Trajectories`（数据实体）与 `Tables`（展示形式）并列，容易造成“LLM Agent 轨迹有流式和表格两种模式”的认知混淆。重构后严格按**数据实体类型**划分：

| 页面 / 标签 | 承载的数据实体 | 展示与核心操作 |
|---|---|---|
| **Metrics** | 标量指标曲线 + **聚合/参数类小表**（不含媒体列且非样本级记录的汇总表） | 聚合小表直接作为**面板卡片**归入对应的指标 Section（如 `eval`）内（与标量图卡同级，支持 Open in tab），多 Run 默认采用纵向 **Group by Run 折叠分组**（默认只展开第 1 组，单 Run 自动退化为无分组单表）；左侧 Run Explorer 行 hover 提供眼睛显隐与 `Focus`（Solo 聚焦/恢复）；点击曲线任意 step 提供轻量快捷跳转 `Inspect samples @ step N →`。 |
| **Rollouts → `Traces`** | 多轮 Agent / LLM / VLM 交互轨迹（`vis_episodes` 与 Trackio `traces`） | 主视图本身就是一张交互式大表（通用搜索/Filter/Sort/Columns/行勾选对比），点击任意行直接弹出 **Prime-RL 折叠式 Trace Viewer** 完整大窗（100% 原始文本 + VLM 多模态内联）。 |
| **Rollouts → `Samples`** | 非对话式的视觉 / 语音 / 结构化样本与媒体大表（`trackio.Table` & 独立 `Image / Audio / Video`） | 多张表按顺序**纵向排列、各自可折叠、支持上/下移动与拖拽排序、每张表独立排序、折叠态懒加载**；顶部直接展示 `Expand all · Collapse all` 控制条，与 `Traces` 共用统一顶栏与行级双模式 Compare。 |

### 1.2 聚合小表 vs 样本大表的判定规则

在 `GET /projects/{p}/tables/catalog` 中为每个 Table / Media 条目输出 `category: "sample" | "summary"`：
- **`sample`（归入 Rollouts → `Samples`）**：
  - `kind === "media"`（独立图像 / GIF / 视频 / 音频），或
  - `media_kinds.length > 0`（包含任意媒体单元格的表格），或
  - 包含样本级标识/内容列（如 `sample_id`、`prompt`、`question`、`input`、`output`、`prediction`、`response`、`transcript`、`trajectory`、`messages`），或
  - 总行数 `count > 50`。
- **`summary`（聚合 / 参数类小表）**：其余不含媒体列、非样本级的小型汇总表（例如混淆矩阵、分类别评测汇总、消融参数表），在 **Metrics** 中各自以可折叠 Section 展示，同时在 **Rollouts → `Samples`** 中也可查看（当项目有 `sample` 表时，Metrics 顶部/底部提供轻量跳转至 Rollouts，不在 Metrics 塞入重型样本媒体大表）。

### 1.3 明确的设计约束

1. **Trace Viewer 100% 原始显示**：右侧采用 Prime-RL 风格的紧凑编号折叠列表（`01 SYSTEM` / `02 USER` / `03 ASSISTANT` / `04 TOOL`），**不做 Markdown 渲染、不做格式化改写、不解析/折叠 `<think>` 标签**，全部原文等宽直出；左侧保留 `Info` 信息栏；右上角 `Pop up` 仅保留图标按钮。
2. **统一顶部工具栏**：在 `Traces` 与 `Samples` 间切换时，顶部工具栏位置与结构保持一致（`[Traces | Samples]  [Search]  [Filter]  [Sort]  [Compare]  [Columns]`），消除专用 `step` 输入框、`All statuses`、`All steps` 与嵌套在表内的重复工具条。
3. **行级（Row-centric）双模式 Compare**：Compare 最小对比单位是一整条 **Row**（一条 Trace 或一张表中的一行 Sample），不再构造脱离主表的透视组合矩阵。直接在主表上通过两种方式确定对比集合：
   - **人工勾选（Manual Pick）**：在主表直接勾选特定 2~N 行（支持跨 Run、跨 Step），进入并排对比视图并支持动态移除/增选。
   - **通用 Filter 精准筛选（From Filter）**：用通用 Filter 在主表精准筛选出目标行集合（如 `sample_id = scene-sunset` 或 `step >= 40`），一键将当前筛选结果拉入并排对比视图。
4. **多表纵向可折叠排列**：不论在 Rollouts → `Samples` 还是 Metrics 的聚合小表区，多张表一律**纵向顺序排列、各自可折叠**，取消固定的横向表头 Tab 栏，折叠时懒加载数据。
5. **Eval 样本指标与多模态范围**：聚合指标走 Metrics，样本级指标挂 Rollout / Table 且为可选自由键值（`scores: dict[str, number | bool | str]`）；覆盖 LLM Agent、VLM Agent、视觉模型（图/GIF/短视频）与语音模型（WAV/MP3 等），暂不为尚无通用标准的 UMM 引入张量/交错 token 协议。

---

## 2. 统一数据模型与 Schema

底层收敛为 **「统一媒体引用（MediaRef） + 统一样本信封（Envelope） + 两种载荷形态（Traces / Samples）」**，不修改已应用的 SQLite 迁移校验和（`vis_migrations`）。

### 2.1 统一媒体引用 `MediaRef`

所有 Table 单元格、VLM 对话消息、工具调用结果共用同一套媒体描述符：

```json
{
  "_type": "vis.media",
  "kind": "image | audio | video",
  "path": "<project>/<run>/<step>/<uuid>.png",
  "resource_id": "可选：vis_resources 中的受管资源 ID",
  "mime": "image/png | image/gif | audio/wav | audio/mpeg | video/mp4 | video/webm",
  "caption": "可选说明文字",
  "meta": {
    "width": 512,
    "height": 512,
    "duration_sec": 3.2,
    "sample_rate": 16000
  }
}
```

- **路径归一化**：Trackio SDK 写入的 `trackio.image / audio / video` 在查询层自动归一化为 `MediaRef`；`trackio.video` 为 `.gif` 时归为 `kind="image", mime="image/gif"`。
- **鉴权与路径安全**：
  - 媒体字节由 `GET /api/vis/v1/projects/{project}/media?path=<relative_path>` 提供，复用本机回环安全边界（校验 `Host`/`Origin`，无本机 token；响应附 `Cache-Control: private, max-age=300` 与 `X-Content-Type-Options: nosniff`）。
  - 服务端严格拒绝 `..`、反斜杠、空字节、跨项目路径、符号链接逃逸（`O_NOFOLLOW`）及非允许扩展名（拒绝 `.svg` 等）。

### 2.2 载荷形态 A：多模态 Traces（`vis_episodes`）

向后兼容扩展，不改表结构：
- 信封字段：`id`, `run_id`, `step`, `split`, `sample_id`, `sampling_group`, `sample_index`, `status`, `reward`（可空）, `reward_components`（纯数值字典）, 可选 **`scores`**（`dict[str, float | int | bool | str]`）。
- 多模态消息与工具事件：`messages[].content` 与 `tool_events[].content` 支持 **`str | list[ContentPart]`**（`type: "text"` 或 `type: "media"`）。
- `tokens` 与 `streams` 可选：无 token 流时自动隐藏 `Tokens` 视图切换。

### 2.3 载荷形态 B：Tabular / Media Samples（`metrics` 表非标量记录）

- **显式表格（`trackio.Table`）**：每行展开为带 `{id, run_id, step, key, record_id, timestamp, row_index, cells}` 的归一化行记录。
- **独立媒体（`trackio.Image / Audio / Video` 及其列表）**：自动映射为标准列 `["media", "caption"]`，与 `Table` 共享同一套查询、通用 Filter、Sort 与行级 Compare 能力。
### 2.4 索引文件与并发边界

`rollout_index.py` 在数据目录的 `.visml-cache/` 中按项目分别维护 Traces 与 Samples 的 SQLite 文件。缓存可包含原始样本文本、媒体路径和对话片段，按训练数据同等保护。备份不包含这些文件。缓存不可写时尝试使用进程私有临时目录。重建会增加冷查询延迟和磁盘占用。停掉查看进程后可删除对应索引让下次查询重建。

- `trace_index.py` 按源表游标合并摘要。Trackio 原始 ID 允许含斜杠，页面使用独立别名。未记录有效状态的原生轨迹标为 `unknown`，未评分保持 null。正文搜索首次按需构建，复用 Trackio `search_text`，Vis-ML 只抽取消息和工具事件。选择详情时按 ID 读源表。
- `tables.py` 一次遍历更新行、列和步数。历史更新、删除、回填及 run 重建会使相关 run 失效。`read_table_summary` 只读已发布版本并报告 `current`、`stale` 或 `unknown`。媒体引用归一化由 `rollout_media.py` 共享。
- 动态字段排序按请求前缀保留候选行。实时第一页最多缓存 32 个查询，每项编码上限 512 KiB。纯追加时仅对新增候选排序，再与已缓存的前 K 行合并。条件、方向、页大小或索引代次改变时重新计算。任意文本包含查询和深分页仍可能扫描大量行。

## 3. 后端 HTTP API 契约

在 `/api/vis/v1` 下提供以下能力，全部向后兼容：

| 方法与路径 | 说明 |
|---|---|
| `GET /projects/{p}/tables/catalog` | 经增量索引（`vis_run_table_meta`）返回所有 Table / Media 键目录：`key`, `section`, `kind` (`"table" \| "media"`), `category` (`"sample" \| "summary"`), `media_kinds`, `runs`, `count`, `columns`, `steps_by_run`；隔离在 `heavy_read_slots` 并支持断连取消。 |
| `POST /projects/{p}/tables/query` | 经 `vis_table_rows` 索引支持 `run_ids`（上限 2,000）, `keys`（上限 100）, `step` / `step_min` / `step_max`, `search`, **`filters: list[{field, op, value}]`**, **`sort_by`**, **`descending`**, `limit`（上限 500）, `offset`，返回 `{items, total, columns, steps, limit, offset}`。 |
| `POST /projects/{p}/episodes/query` | 以 `readonly=True` 只读连接执行，保留原有字段并向后兼容扩展 **`search`**、**`filters: list[{field, op, value}]`**（支持 `step`, `status`, `split`, `sample_id`, `sampling_group`, `reward`, `num_turns`, `num_tokens`, `reward_components.*`, `scores.*`）以及动态 **`sort_by`**（含 `sample_id`, `status`, `reward_components.*`, `scores.*`），在摘要中返回 `scores`；受 `heavy_read_slots` 保护与断连取消。 |
| `GET /projects/{p}/media?path=...` | 受安全边界保护的项目媒体字节读取端点。 |
| `POST /projects/{p}/runs/{r}/episodes` | 支持多模态 `ContentPart[]` 与可选 `scores`。 |

**实时查询扩展**

- 两类查询可传 `live=true` 获得 `snapshot`，后续页同时传回该值及原条件。快照冻结追加水位，不持有跨请求数据库事务。历史改写或重建会使快照过期。客户端遇到 `Rollout snapshot expired` 时回到第一页。默认按 step 排序，同 step 的实时查询优先展示索引中新追加的记录。
- `episodes/query` 默认只展示 Vis-ML 记录。传 `include_native=true` 后同时返回 Trackio Trace 和来源标记，`search_content=true` 扩大搜索范围。详情含原始 `native` 对象。
- `tables/catalog?compact=1` 省略每个 run 的步数列表并提供每个 key 的 `revision`。`tables/query` 传 `compact=true` 时 `steps` 为空数组。默认接口继续返回完整步数。

### 通用 Filter 规则契约

前后端共用同一套规则对象（与 `RunFilter` 一致）：

```json
{
  "field": "step | status | reward | sample_id | scores.grounding_iou | clip_score | ...",
  "op": "eq | ne | gt | gte | lt | lte | contains",
  "value": "40"
}
```

---

## 4. 前端交互架构

### 4.1 统一 Filter / Sort / Compare 基础设施

- **`web/src/lib/tables.ts`**：统一定义 `StructuredFilterRule`、`FilterFieldOption`、规则序列化与表格辅助函数，复用在 `Traces`、`Samples` 和 `Metrics` 聚合小表中。
- **`web/src/components/notebook/FilterSortControls.tsx`**：紧凑的 `Filter` Popover（添加/清除多条 `Field + Op + Value` 规则）与 `Sort` Popover（任意字段 + 升/降序）以及生效条件 Chip 条。
- **`web/src/components/notebook/RowCompareDialog.tsx`**（行级并排对比弹窗，并支持通过 `OpenInTabButton` 在 `#/p/{p}/view/compare-samples` / `compare-traces` 标签页打开）：
  - **Samples 行对比**：选中的 2~N 行以**每行一列**并排对齐所有可见属性（文本、数值、图像/GIF/音频/视频），高亮各列间存在差异的属性，支持列头 `×` 移除单项与 `Columns` 控制。
  - **Traces 行对比**：选中的 2~4 条轨迹以**每条一列**并排，顶部对齐核心 `Info` 指标，下方直接复用 Prime-RL 折叠式 Trace Viewer，支持逐轮对照。

### 4.2 Prime-RL 折叠式 Trace Viewer（`TraceViewer.tsx`）

- 左侧固定 `Info` 信息列（`reward`, `step`, `split`, `sample #`, `turns/tok`, `Reward Components`, `Scores`, `Token Stream`, `View run config & logs`）。
- 右侧主体：
  - 顶栏右侧仅保留 `[Messages | Tokens]`（有 token 时）、`[Collapse]`、`[Expand]`、`[Bot]`、以及**纯图标 `Maximize2` 弹窗按钮**（无文字，无 `Compare sample`）。
  - 消息/工具事件统一按原始顺序渲染为扁平紧凑编号折叠行：`01 SYSTEM`、`02 USER`、`03 ASSISTANT`、`04 TOOL`（含 tool name / status 标签）。
  - 折叠时同行展示单行原始文本预览；展开时 100% 原始等宽直出（`font-mono whitespace-pre-wrap break-words`），不做任何 Markdown 渲染、格式化或标签折叠；VLM 多模态 `media` 块原样内联 `<MediaAsset>`。
  - 每行右侧提供轻量图标复制按钮与折叠箭头。

### 4.3 页面集成

1. **Rollouts 页（`RolloutsView.tsx`）**：
   - 左侧保持统一的 `RunExplorerSidebar`（默认显示全部 Run，行 hover 提供纯图标 `Focus` Solo 聚焦/恢复及悬停高亮联动）。
   - 右侧固定单行顶栏：`[ Traces | Samples ]` + 紧凑 `Search` + `Filter` + `Sort` + 精简 `Compare`（支持 **已选行** & **当前筛选** 两种模式）+ `Columns`（Traces 模式）+ 计数。
   - `Traces`：交互式主表（每行左侧带勾选框，点击任意行直接弹出完整 Trace Viewer 窗口，支持 `scores.*` / `reward_components.*` 列显隐）。
   - `Samples`：画布顶部直接提供与 Metrics 一致的 `Expand all · Collapse all` 条；所有表按顺序纵向排列为可折叠、可上移/下移与拖拽排序的 `CollapsibleTableSection`，每张表独立维护点击表头的排序状态，默认平铺便于跨 Run 筛选对比，并支持一键切换纵向 `Group by Run` 折叠分组（单 Run 自动退化为无分组单表）。
2. **Metrics 页（`RunsView.tsx`）**：
   - 默认与 Rollouts 共享 4 层 Working Set，保持标量指标曲线为主体；`category === "summary"` 的聚合/参数类小表直接作为**面板卡片**归入对应的曲线 Section（如 `eval`）内展示（不再嵌套次级折叠子区），多 Run 时默认按 `Group by Run` 纵向折叠分组且只展开第 1 组（单 Run 自动退化为无分组单表），并支持在独立标签页（`#/p/{p}/view/table?...`）打开。
   - 点击曲线任意数据点（以及放大图弹窗中）提供轻量快捷跳转 **`Inspect samples @ step N →`**，点击后携带一次性 `step = N` 规则直接跳入 `Rollouts` 检视该步样本（离开后自动消费，不重复覆盖）；单 Run 详情页（`RunWorkspacePage`）继续承接单实验视图。
   - Rollouts 详情缓存采用前端有界 LRU（`MAX_CACHED_EPISODE_DETAILS = 40`）与折叠按需请求，避免大项目浏览时内存膨胀。

---

## 5. 测试与验收边界

- **后端自动化测试**：覆盖 `tables/catalog` 的 `category` 分类、`tables/query` 的通用 `filters` 与服务端排序、`episodes/query` 的 `search` / `filters` / 动态 `sort_by` 与 `scores` 返回，以及媒体边界与旧数据兼容。
- **前端自动化测试**：覆盖通用 Filter/Sort 规则匹配、Trace 原始顺序结构化（无 `"Tasks"` 伪造标题与无改写）、行级 Compare 集合与差异计算，并通过全量 `make check`、`make test-web` 与生产构建。
