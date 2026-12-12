# Vis-ML 前端设计规范与组件架构

定位：**ML 研究笔记本 — 人与外部 Coding Agent 协作的本地实验与知识工作区**。相关文档：[系统架构与知识库](ARCHITECTURE.md) · [PRD](../product/PRD.md) · [Notebook API 映射](NOTEBOOK_WORKSPACE_API.md) · [表格与多模态 Rollout 规范](TABLES_AND_MULTIMODAL_ROLLOUTS.md) · [前端指南](../guides/WEB.md) · [实现状态](../status/BACKEND_STATUS.md)。

## 1. 核心设计原则

1. **研究笔记本隐喻**：不是监控大屏，也不是企业级后台；以暖纸浅色（`#FAF9F7` / `#FFFFFF`）为主战场、同步提供沉静深色，靠留白、清晰字重与克制配色建立视觉秩序。
2. **三层信息暴露纪律（静默默认，按需展开）**：
   - **L1 常驻画布**：仅呈现当前思考必需的核心信息（Run 色点与短名、图卡标题与曲线、极简思维块标题/状态/关联徽标）。
   - **L2 轻触显现**：Hover 浮现 Run 眼睛/Solo Focus 图标、图卡工具条与十字准星读数（默认关闭跨卡同步避免误显全选）。
   - **L3 深度检视**：点击进入 Center Peek / 弹窗（Run 详情、Panel Editor 分栏预览、Trace Viewer、思维块详情、Row Compare），或通过共享 `OpenInTabButton` 在顶栏动态标签 / 浏览器新标签打开独立 URL。
3. **统一 4 层 Working Set 与 SwanLab 16 色调色板**：
   - `Metrics` 与 `Rollouts` 共享左侧 `RunExplorerSidebar`，严格分离 **Working Set 范围 / 过滤分组排序 / Eye 绘图显隐 / Checkbox 批量操作** 四个正交层级。
   - 曲线色板采用 **SwanLab 16 色哑光分类色板**（前 10 色冷暖交替高区分主色 + 暗色表面提亮变体），对当前可见 Run 优先做无冲突槽位分配（最多 16 条同时绘制曲线互不撞色），并支持单 Run 颜色覆盖。
4. **离散思维块与直接 Markdown 知识库**：
   - 底层为 `<data_dir>/notes/` 下的普通 Markdown 文件（`cards/*.md` 与 `notes/*.md`），每次写入自动 Git 提交，无嵌入式审批墙或提案队列。
   - 支持 **Board（多看板 + 自定义列）↔ List ↔ Lineage（谱系与孤立 Run）** 切换；卡片 UI 极简，外部 agent 通过 `vis idea` 丰富 `runs`、`groups`、`related_cards` 与 `related_notes` 关联。
   - 全局/项目 Notes 内置分栏阅读器（`MarkdownSplitReader`）与实时编辑器（`LiveMarkdownEditor`）。

## 2. 技术栈与目录架构

- **基础组件库**：`Tailwind CSS v4` + `shadcn/ui`（`@radix-ui/*` 原语落在 `web/src/components/ui/`）+ `lucide-react`（统一 `1.5px` 线性图标）。
- **图表与 Markdown**：`echarts`（`<NotebookChart />` / `<PanelCharts />`）+ `<DataTablePanel />` + `marked`。
- **协议与状态边界**：全部数据经 `web/src/lib/api.ts` 访问同源 `/api/vis/v1` HTTP/WS（无本机 token 流程）；高并发按需指标加载由 `web/src/lib/metricScheduler.ts` 与 `useWorkspaceMetrics.ts` 驱动，支持 `P0`/`P1` 优先级抢占、有界 LRU 与断连取消。

```text
web/src/
├── main.tsx                     # 应用入口（加载 NotebookApp）
├── styles/tokens.css            # 暖纸浅色 / 沉静深色语义 Tokens、SwanLab 色板与排版规则
├── components/
│   ├── ui/                      # shadcn/ui (Radix UI) 标准原语
│   └── notebook/                # NotebookChart, PanelCharts, PanelEditorDialog, DataTablePanel,
│                                # FilterSortControls, TraceViewer, RowCompareDialog, MediaAsset,
│                                # LiveMarkdownEditor, MarkdownSplitReader, MarkdownView, DiffView,
│                                # OpenInTabButton, StatusGlyph, ErrorBoundary
├── features/
│   ├── shell/                   # NotebookApp, TopBar (Overview|Ideas|Workspace + 动态标签),
│   │                            # FrontPage / AllProjectsPage, ViewTabPage, SettingsDialog
│   ├── overview/                # OverviewView（可编辑项目封面、目标、Run 组与产物入口）
│   ├── workspace/               # WorkspaceView（共享侧边栏与状态）, RolloutsView, ArtifactsView
│   ├── runs/                    # RunsView, RunExplorerSidebar, RunTable, RunDetailPeek,
│   │                            # RunCompareDialog, useWorkspaceMetrics
│   └── idea/                    # IdeaView（多看板/列表/谱系 + 全局 Notes）, ThoughtBlockPeek
└── lib/                         # api, liveRoute, openTab, metricScheduler, panelBank,
                                 # runExplorer, colors, boards, thoughtBlocks, tables, rollouts,
                                 # artifacts, address, chartSync, notebookLayout, stats,
                                 # markdownOutline, extendedTypes, ideaTypes, i18n, i18nDict, cn
```
