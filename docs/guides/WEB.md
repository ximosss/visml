# Notebook 工作区前端使用指南

[文档索引](../README.md) · [系统架构与知识库](../design/ARCHITECTURE.md) · [前端设计规范](../design/FRONTEND_DESIGN_SPEC.md) · [后端指南](BACKEND.md) · [验收状态](../status/BACKEND_STATUS.md)

`web/src/main.tsx` 启动 Vis-ML **ML 研究笔记本工作区**（React + Tailwind v4 + shadcn/ui + ECharts）。所有视图均直连真实 Vis-ML `/api/vis/v1` HTTP 与 WebSocket 接口，不含旧 demo 数据或模拟脚本。接口映射见[Notebook 工作区与 API 映射](../design/NOTEBOOK_WORKSPACE_API.md)。

## 启动

在安装完依赖的同一任务 worktree，两个终端分别运行：

```sh
make dev
make dev-web
```

两端默认端口由 worktree 派生，前端 Vite 代理自动指向同 worktree 后端。浏览器打开 Vite 打印的 loopback 地址即可直接使用，**无需配置或输入 `service.token`**。自定义后端端口时显式同步代理：

```sh
make dev PORT=18641 DATA_DIR=/absolute/path/to/isolated-data
VISML_API_TARGET=http://127.0.0.1:18641 make dev-web PORT=18642
```

- `make dev` 默认使用当前 worktree 的 `.local/data`，不会读取 `~/.vis-ml`。查看真实导入数据时须显式指定 `DATA_DIR`；需要测试写入时建议先做隔离副本（使用 SQLite backup 或 `vis backup`，不要直接拷贝正在写入的 `.db`）。
- Vite 代理 `/api/vis/v1` 的 HTTP 与 WebSocket，保留后端本机 `Host`/`Origin` 校验。
- `vis serve` 仅提供后端，未内嵌 Vite 前端；生产构建需要同源反向代理 `/api/vis/v1`（含 WebSocket）。本服务面向本机个人使用，请勿裸露到公网。

## 界面导航与核心工作流

顶栏分两段：**固定标签**（`Overview` · `Ideas` · `Workspace`）与**动态标签**（打开的单 Run、面板、表格、轨迹、样本或对比页），右侧提供实时同步状态、手动刷新、主题切换（暖纸浅色 / 沉静深色）与全局设置（语言、字号等）。

### 1. FrontPage 与 Overview

- **首页 / 所有项目**：按最近打开排序列出项目，支持新建项目与快速切换（最近访问的 6 个项目快照缓存在前端内存，切换即时响应）。
- **Overview**：可编辑项目封面（名称、brief、仓库路径、主指标、目标值与项目基线 `baseline_run`）、实验进度概览、Run 组入口与本地产物摘要。点击 Run 组可直接跳转 Workspace 并收窄至该组。

### 2. Ideas 与全局 Notes（`#/p/{p}/idea`）

- **Thought Blocks（离散思维块）**：支持 **Board（多看板 + 自定义列，持久化在 `projects/{p}/.visml-boards.md`）↔ List ↔ Lineage（谱系与孤立 Run）** 切换，支持列内快速建卡与拖拽改状态。卡片 UI 保持极简，外部 agent 可通过 `vis idea` 补充关联的 `runs`、`groups`、`related_cards` 与 `related_notes`。
- **Notes（Markdown 知识库）**：支持全局跨项目与当前项目文件树导航、全文搜索、新建/重命名/复制/删除笔记、**分栏 Markdown 阅读器（MarkdownSplitReader）**与**实时 Markdown 编辑器（LiveMarkdownEditor）**，每次保存自动提交到本地 Git。

### 3. Workspace：`Metrics`（`#/p/{p}/workspace/metrics`）

- **统一 4 层 Working Set 侧边栏（`RunExplorerSidebar`）**：
  - **Working Set / Group Scope**：查看全部 Run 或收窄到选定 Run Group / 自定义工作集。
  - **W&B 风格搜索、多条件过滤、多级分组与多级排序**：支持按名称/状态/标签/组/`config.*`/`summary.*`/`group.*` 过滤、按多字段分组（如先按 `groups` 再按 `config.lr`）及多级排序，支持隐藏空 Run 与隐藏手动关闭 Run，支持切换全宽 Run 表格与导出当前页。
  - **Eye 显隐与 Solo Focus**：行 hover 眼睛图标控制是否绘制在图表上，支持 Solo `Focus` 聚焦单个 Run 与组级开关。
  - **Checkbox 批量操作**：勾选多个 Run 批量分配/移出组、发起两 Run 对比或构建 Working Set，互不干扰绘图显隐。
- **SwanLab 16 色哑光调色板**：为当前可见 Run 优先分配高区分主色（最多 16 条同时绘制曲线无颜色碰撞），配套暗色可读变体，支持单 Run 自定义颜色覆盖。
- **分区、面板 CRUD 与 `PanelEditorDialog`**：
  - 指标按前缀自动分节（内部 `_` 前缀分区排在训练指标之后），支持分区折叠/分页、拖拽调整分区与面板顺序、隐藏与撤销（`N hidden` 恢复浮层）。
  - 聚合小表（`category === "summary"`）直接作为面板卡片内嵌在对应指标分区中。
  - 点击编辑打开分栏预览 **Panel Editor**：配置多 Y 指标芯片、自定义 X 轴对齐（step / timestamp / record / defined）、分组聚合、平滑算法、图表样式与图例；预览直接复用前端缓存序列与当前绘制色，即时渲染。布局自动按自适应防抖（1000ms/1500ms）通过 revision CAS 保存。
- **抢占式按需加载**：可见图卡为 `P0` 优先加载，相邻页为 `P1` 预取；滚动或翻页时立即取消离屏请求（触发后端 SQLite 读取消），内存受有界 LRU 控制。点击曲线任意数据点可携带 `step = N` 规则直接跳转 `Rollouts`。

### 4. Workspace：`Rollouts`（`#/p/{p}/workspace/rollouts`）

- 与 `Metrics` 共用同一份左侧 `RunExplorerSidebar` 与 4 层 Working Set 状态。
- 统一单行顶栏切换 **`Traces`**（多轮 LLM/VLM Agent 轨迹）与 **`Samples`**（`trackio.Table` 与独立图像/GIF/音频/视频），共享 `Search`、`Filter`、`Sort`、`Compare`（已选行 / 当前筛选结果双模式行级对比）与 `Columns`。
- Traces 汇合 Vis-ML Episode 与 Trackio Trace，搜索可匹配消息和工具内容。首次搜索按需生成文本索引。原生 Trace 未声明可识别状态时显示“未记录”。长 token 流每次渲染 1,024 个，编号、颜色范围及统计保持整条轨迹的尺度。
- 默认第一页按所选排序跟随新记录。点击“暂停跟随”或翻页会固定当前数据范围。点击“回到最新”恢复第一页。每张 Samples 表独立控制。筛选条件改变或原快照失效时重新取页。断线重连后自动刷新，暂停全局自动刷新期间积累的事件会在恢复后合并处理。
- 点击任意 Trace 行弹出 **Prime-RL 风格折叠式 Trace Viewer**（100% 原始等宽文本直出，内联 VLM 多模态媒体，有 token 流时可切换 Tokens 视图）；`Samples` 多表按顺序纵向折叠并按需懒加载。详见[表格与多模态 Rollout 规范](../design/TABLES_AND_MULTIMODAL_ROLLOUTS.md)。

### 5. Workspace：`Artifacts`（`#/p/{p}/workspace/artifacts/{model|dataset|lineage}`）

- 展示本地登记的模型/数据集产物版本、别名、大小与简洁的输入/输出血缘关系。

### 6. 动态多标签（Open in Tab）

- Run 详情、指标面板、聚合表格、Trace、Sample 以及 Run/Sample/Trace 并排对比均支持点击 **Open in tab**（原生链接，支持 Cmd/中键新开浏览器标签页），路由形如 `#/p/{p}/run/{r}` 或 `#/p/{p}/view/{kind}?...`。刷新浏览器后当前标签状态自动恢复；`panel` 与 `table` 标签在活跃 Workspace 中渲染，持续跟随 Run 选择与布局。

## 实时同步

WebSocket `/api/vis/v1/events` 监听 `metrics.changed`、`workspace.changed` 与 15 秒 `ping` 心跳：
- 活跃训练追加数据时，仅增量重拉版本号递增的 Run，不闪烁其余已缓存曲线；列表与目录刷新按周期节流合并。
- 支持顶栏开关自动刷新（关闭时显示待更新提示，手动刷新后同步）。
- 断线后按退避策略自动重连并恢复同步；已有 W&B 导入 run 的后续变更仍需显式重新导入。

## 验证

```sh
make check-web      # ESLint（零警告）+ TypeScript（浏览器 src 与 Node vite.config.ts）
make test-web       # Node 纯函数与调度/调色板/路由/面板/表格单测
make build-web      # TypeScript + Vite 生产构建
make ci             # 后端 + 前端完整离线门禁
```

浏览器端到端验收使用隔离数据副本单独运行，不混入默认离线 CI。
