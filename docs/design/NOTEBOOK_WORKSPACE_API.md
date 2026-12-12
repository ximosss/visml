# Notebook 工作区与 Vis-ML API 映射

[系统架构与知识库](ARCHITECTURE.md) · [Notebook 设计规范](FRONTEND_DESIGN_SPEC.md) · [表格与多模态 Rollout 规范](TABLES_AND_MULTIMODAL_ROLLOUTS.md) · [后端指南](../guides/BACKEND.md)

## 产品与界面基线

Notebook 前端（`web/`）采用暖纸浅色 / 沉静深色主题、双段顶栏（`Overview` · `Ideas` · `Workspace` + 动态视图标签）、共享 `RunExplorerSidebar`、ECharts 图卡、`PanelEditorDialog`、Trace Viewer 与 Thought Blocks/Notes。所有交互均直接调用 Vis-ML `/api/vis/v1`，契约由 `visml/app.py`、`visml/contracts.py` 及对应领域模块定义。

参考模型：[W&B Workspace 官方模型](https://github.com/wandb/wandb-workspaces/blob/main/wandb_workspaces/workspaces/interface.py) · [W&B Models 工作区说明](https://wandb.ai/site/models-performance/)。团队协作、Sweep、云端 Registry 与 W&B 私有 GraphQL 不在当前本地 API 范围之内。

## 已落地的接口映射

下表路径相对于 `/api/vis/v1`。`p` 为项目 ID，`r` 为 run ID，`g` 为组 ID。所有接口仅执行本机 `Host`/`Origin` 白名单校验，不使用 `service.token`。

| 工作区能力 / 对标操作 | Vis-ML 接口 | Notebook 行为与后端机制 |
| --- | --- | --- |
| 项目列表、创建、元数据与概览 | `GET/POST /projects`，`GET/PATCH /projects/{p}`，`POST /projects/{p}/open`，`GET /projects/{p}/overview` | 首页按最近打开排序；Overview 展示/编辑项目封面、基线与聚合摘要；切项目缓存最近 6 个项目快照 |
| Run 列表、筛选、排序与分组 | `POST /projects/{p}/runs/query` | 支持 `filters`、`sort_by`、`group_id`、`group_by`、`offset`、`limit`（单页上限 500）；支持断连取消；与左侧 4 层 Working Set 侧边栏及全宽表联动 |
| 指标目录与按需曲线查询 | `GET /projects/{p}/metrics/catalog`，`POST /projects/{p}/metrics/query` | 后端维护 per-run 目录缓存与 mutation-safe 紧凑序列缓存，`metric_read_slots=4` 隔离并支持断连取消；前端 `MetricScheduler` 按 `P0`/`P1` 抢占调度、有界 LRU 与 per-run 增量刷新 |
| 工作区布局与面板 CRUD | `GET/PUT /projects/{p}/layouts/{name}`（默认 `runs`） | 持久化面板顺序、显式/自定义面板、隐藏面板、单指标覆盖、置顶、折叠区、分组与自定义 Run 颜色；自适应防抖 + `expected_revision` CAS |
| Run 对比与项目基线 | `POST /projects/{p}/runs/compare`，`baseline_run` | 两 Run 指标差、配置 diff 与可选历史 Git 代码 diff；支持弹窗及 `#/p/{p}/view/compare-runs` 独立标签页 |
| Run 组与种子聚合 | `GET/POST /projects/{p}/groups`，`DELETE /projects/{p}/groups/{g}`，`POST /projects/{p}/groups/{g}/runs`，`PUT/DELETE /projects/{p}/groups/{g}/runs/{r}`，`POST /projects/{p}/groups/{g}/aggregate` | 支持批量增删成员、Overview 入口与 Workspace 组收窄；聚合按精确公共 x 对齐原始点 |
| Run 详情、日志与受管资源 | `GET /projects/{p}/runs/{r}`，`/logs`，`/console`，`/resources`，`/resources/{id}` | Center Peek 与 `#/p/{p}/run/{r}` 全屏详情页按标签页加载 |
| 表格、多模态媒体与 Rollouts | `GET /projects/{p}/tables/catalog`，`POST /projects/{p}/tables/query`，`GET /projects/{p}/media?path=...`，`POST /projects/{p}/episodes/query`，`GET /projects/{p}/episodes/{id}`，`POST /projects/{p}/runs/{r}/episodes` | `tables/query` 经 `vis_table_rows` 索引表分页过滤排序；`episodes/query` 只读分页过滤；`heavy_read_slots=2` 隔离防饿死图表 |
| 本地产物目录与血缘 | `GET /projects/{p}/artifacts`，`GET /projects/{p}/runs/{r}/artifacts` | Workspace → `Artifacts`（Model / Dataset / Lineage）与 Run 详情输入输出关系 |
| 笔记与离散思维块（Ideas） | `GET /notes`，`GET /notes/search`，`POST /notes/rename`，`GET/PUT/DELETE /notes/{path}`，`GET/POST /projects/{p}/ideas`，`GET /projects/{p}/ideas/lineage`，`GET /projects/{p}/notes/tree`，`GET /projects/{p}/notes/search`，`PATCH /ideas/properties`，`POST /ideas/status` | 直接读写 `<data_dir>/notes/` Markdown 并自动 Git 提交（可选 `expected_hash` CAS）；支持多看板 `.visml-boards.md`、全局笔记导航、重命名与分栏阅读/编辑 |
| 全局地址解析、搜索与诊断 | `POST /resolve`，`POST /projects/{p}/contexts/search`，`GET /projects/{p}/state`，`GET /health`，`GET /schema`，`GET /diagnostics` | 解析 `vis://` 链接与跨对象搜索；`state` 返回工作区内容摘要 |
| 实时变更与隧道心跳 | `WS /api/vis/v1/events` | 首条消息发送 `{"project": p}`（无 token）；推送 `metrics.changed`、`workspace.changed` 及 15 秒 `ping` 心跳；客户端退避重连 |

## 请求与状态约定

- **Run 查询**：排序键支持 `name`、`last_step`、`last_timestamp`、`row_count`、`config.<key>`、`summary.<key>`；筛选规则统一为 `filters: [{field, op, value}]`。
- **曲线查询**：请求体为 `{run_ids, metric_keys, x_axis, smooth, range?, max_points, after?, raw?, producer_ids?}`（上限 200 run × 200 key、10,000 点）。同 `(x_axis, smooth)` 共享调度作用域；`statistics` 始终基于查询范围内的有限原始点，不从降采样点估算；`axis_definitions` 返回声明轴字段。
- **布局保存**：提交 `{expected_revision, payload}`。版本冲突保留本地草稿并提示重新加载。
- **URL 与标签状态**：固定路由 `#/p/{p}/overview`、`#/p/{p}/idea`、`#/p/{p}/workspace/{metrics|rollouts|artifacts}`；动态标签 `#/p/{p}/run/{r}` 与 `#/p/{p}/view/{panel|table|trace|sample|compare-runs|compare-samples|compare-traces}?...` 自包含目标身份，刷新不丢失。
