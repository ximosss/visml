# Notebook 工作区与 W&B API 映射

[Notebook 设计规范](FRONTEND_DESIGN_SPEC.md) · [产品需求](../product/PRD.md) · [后端指南](../guides/BACKEND.md)

## 产品与界面基线

以 `feat/web-notebook-ui` 的源码和当前未提交的前端版本为起点。在已有的暖纸主题、双段顶栏、Run 列表、图卡、Center Peek 和 Thought Blocks 上逐步展开操作。常驻画布继续留给笔记、run 和曲线。筛选、面板属性与可视化配置放在已有的工具栏、Popover 或对话框。沿用 Tailwind、shadcn/ui 与 `NotebookChart` 的设计约定。

W&B 官方的 Workspace 模型把 run set、分区、面板和轴等设置作为独立对象。附件 `wandb-frontend-rebuild.tar.gz` 中的 `docs/api/README.md` 与 GraphQL 索引补充了前端操作名、参数意图和返回结构。附件数据来自静态分析，可用于识别工作流。实际调用统一走 Vis-ML 的 `/api/vis/v1`，契约由 `visml/app.py`、`visml/contracts.py` 及相应服务定义。[W&B Workspace 官方模型](https://github.com/wandb/wandb-workspaces/blob/main/wandb_workspaces/workspaces/interface.py) · [W&B Models 工作区说明](https://wandb.ai/site/models-performance/)

## 可落地的接口

下表中的路径相对于 `/api/vis/v1`。`p` 为项目 ID，`r` 为 run ID，`g` 为组 ID。

| W&B 设计或操作 | Vis-ML 接口 | Notebook 行为 |
| --- | --- | --- |
| `FetchProjectRuns`、`RunSetSummary`、`AllRunGroups` | `POST /projects/{p}/runs/query` | 以 `offset`、`limit`、`total` 翻页。组合已有的排序、字段筛选、组筛选和 config 分组。图表选中的 run 保留独立身份，翻页不清空选择 |
| `HistoryKeys`、`QuickAddMetricSearch`、`RunHistoryQuery` | `GET /projects/{p}/metrics/catalog`、`POST /projects/{p}/metrics/query` | 按分区发现指标，按轴和 EMA 分批取曲线。只请求展示中的图卡及其 run。面板请求按设置划分，研究入口沿用该面板的轴、EMA 及已应用选区 |
| `MultiRunWorkspace`、`UpsertView2` | `GET /projects/{p}/layouts/runs`、`PUT /projects/{p}/layouts/runs` | 在自动发现的目录上保存面板顺序、显式面板和单指标覆盖设置、置顶、折叠区、过滤与全局 EMA。草稿基于读到的 revision 保存，冲突后保留编辑并提供读取最新布局入口 |
| `RunComparer` 和 run set 的 baseline 设置 | `POST /projects/{p}/runs/compare`，项目的 `baseline_run` | 保留现有对比对话框和两个真实 run ID。以项目基线为入口时直接预填左侧，指标差、配置差与 Git 比较由服务解释 |
| `AllRunGroups`、`upsertRunGroup` | `GET/POST /projects/{p}/groups`，`PUT/DELETE /projects/{p}/groups/{g}/runs/{r}`，`POST /projects/{p}/groups/{g}/aggregate` | 沿用 Overview 的组管理和 Runs 的聚合曲线。均值与区间来自后端原始点对齐结果 |
| `RunDetails`、`FetchRunOutputLog`、`RunFilesAndFolders` | `GET /projects/{p}/runs/{r}` 及 `/logs`、`/console`、`/resources` | 保留 Center Peek 和完整 Run 页。详情按标签页加载；日志和可用资源按服务端游标读取 |
| `RunArtifactVersions`、`RegistryProjectArtifactTypes` | `GET /projects/{p}/artifacts`、`GET /projects/{p}/runs/{r}/artifacts` | 沿用 Overview 的本地产物目录和 Run 详情中的输入、输出关系。版本、别名和大小直接来自返回内容 |
| W&B Workspace 保存分析上下文的交互 | `POST /projects/{p}/pages/open`、研究页 CAS、冻结证据与线程接口 | 通过 Notebook 的研究标签页发送已预览的冻结快照，延续评注、Idea、Episode 和笔记提案流程 |

项目之间以真实 ID 隔离状态，实时连接在鉴权后通过 WebSocket 收到失效通知并刷新数据。自动面板应让后续记录的新指标可发现。自定义图表的展示属性以现有布局 schema 为准。团队、Sweep、云端 Registry、自动运行控制和 W&B 私有 GraphQL 调用留在当前本地 API 范围之外。

## 请求与状态约定

- Run 表格请求将排序键映射为 `last_step`、`row_count`、`config.<key>` 或 `summary.<key>`。筛选组合使用 `filters: [{field, op, value}]`。响应中的 `items` 驱动当前页，`total` 决定页数，`groups` 用于该页的分组标题。导出使用当前页和当前显示列。
- 曲线请求包含 `run_ids`、`metric_keys`、`x_axis`、`smooth`、可选 `range` 与 `max_points`。相同轴和 EMA 共享请求批次。图卡覆盖横轴后，工作区选区只在同轴图卡上生效。详情表的 `statistics` 来自后端全量查询，`axis_definitions` 解释声明轴的实际字段。
- 布局保存提交 `{ expected_revision, payload }`。图卡保存既支持普通单指标覆盖，也支持置顶或多指标面板。同一指标可出现在普通分区和置顶面板，并使用不同的轴与 EMA。超出布局容量时优先保存用户设置，自动图卡继续从目录发现。散点、柱状、平行坐标及手动纵轴范围为当前会话设置。
- 研究页按指标和 Run 集合复用身份。复用或恢复时，以 CAS 更新选区，再保留原线程跳转；历史页面冲突维持现有恢复或新建选择。鉴权令牌由文件输入在浏览器内读取，凭证只用于当前本机 Vis-ML 会话。

## 实现与验收顺序

1. 保存这份映射，建立新 worktree，再导入 Notebook 底稿的前端差异。
2. 把 run 查询的分页、组与选择状态接到原有表格，补项目基线的对比入口。
3. 让图卡的标题、轴、EMA、对数刻度和布局 revision 经过保存与重新载入闭环。确保清空 run 选择在实时刷新后仍清空，慢查询不会被高频通知反复取消。
4. 用隔离数据检查原有研究、产物和 Episode 入口。浏览器验证实际图卡、筛选分页、布局冲突、深链接和凭证读取，运行相同的 `make ci` 门禁。
