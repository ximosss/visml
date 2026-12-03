# Vis-ML 前端设计规范与组件架构

定位：**ML 研究笔记本 — 人与 Agent 协作的实验笔记本**。相关需求见 [PRD](../product/PRD.md)，后端状态见 [BACKEND_STATUS](../status/BACKEND_STATUS.md)，运行与浏览器验收见 [WEB](../guides/WEB.md)。

实验工作流和接口映射见 [Notebook 工作区与 W&B API](NOTEBOOK_WORKSPACE_API.md)。

## 1. 核心原则

1. **研究笔记本隐喻**：不是监控大屏，也不是企业级后台；以暖纸浅色（`#FAF9F7` / `#FFFFFF`）为主战场、同步提供沉静深色，靠留白与清晰字重建立视觉秩序。
2. **三层信息暴露纪律（静默默认，按需展开）**：
   - **L1 常驻画布**：仅呈现当前思考必需的 1–2 个对象（Run 色点与短名、图卡标题与曲线、核心趋势结论、离散思维块编号/状态图标/标题与一句假设）。
   - **L2 轻触显现**：Hover 浮现图卡「研究 / 定义」、十字准星读数、工具调用单行折叠、默认上下文 Popover。
   - **L3 深度检视**：点击进入 Center Peek 模态窗（Run 详情、思维块详情、冻结 Prompt 预览、历史源码 Diff）或独立研究标签页。
3. **离散思维块（Thought Blocks · OpenAI Symphony + Linear 启发）**：
   - 将 Symphony 的「人机交接工单工作流」迁移到 ML 研究的**离散思维块**（底层仍为 `cards/*.md`）。
   - 每个思维块带稳定短编号（`THO-01`）、Linear 几何状态图标、父子层级关系与关联 Run 组。
   - **Symphony 人机协作状态流**：`想法 (Backlog)` → `验证中 (Active)` → **`待验收 (Review)`**（存在待审 Agent 提案，或关联实验已结束等待人做判断时自动浮出）→ `已定论 (Concluded)` / `搁置 (Archived)`。
   - 支持 **Board（看板） ↔ List（按状态分组列表） ↔ Lineage（谱系与孤立 Run）** 一键切换。

## 2. 技术栈与目录架构

- **基础组件库**：`Tailwind CSS v4` + `shadcn/ui`（`@radix-ui/*` 原语源码落在 `web/src/components/ui/`）+ `lucide-react`（统一 `1.5px` 线性图标）。
- **图表与表格**：`echarts`（统一封装 `<NotebookChart />`）+ shadcn `<Table />` 可排序对比表 + `marked`。
- **协议与安全边界**：完整复用 `web/src/lib/` 真实 API/WS 客户端与纯函数状态机；鉴权 Token 与界面主题仅驻留内存，不写入 `localStorage`/`sessionStorage`；笔记永远只提案、人审 Diff 后 CAS 应用。

```text
web/src/
├── styles/tokens.css            # 暖纸浅色 / 沉静深色语义 Tokens 与排版规则
├── components/
│   ├── ui/                      # shadcn/ui (Radix UI) 标准原语
│   └── notebook/                # NotebookChart, StatusGlyph, MarkdownView, DiffView
├── features/
│   ├── shell/                   # 单顶栏双段 Tab 壳层、FrontPage、Token 鉴权浮层
│   ├── overview/                # 可编辑项目封面、目标进度、Run 组入口
│   ├── runs/                    # 极简 Run 列表 / TanStack 对比表格、Run 详情 Peek、去噪图网格
│   ├── research/                # 吸顶刷选图、精简结论、默认折叠指标卡、静默对话与冻结预览
│   ├── idea/                    # 离散思维块 (Board/List/Lineage + Peek)、科研笔记、提案 Diff 审批
│   └── history/                 # 已关闭研究页归档与恢复
└── lib/                         # 复用并扩展真实 API/WS、路由与状态机
```
