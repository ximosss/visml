<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg" />
    <img src="assets/logo.svg" width="84" height="84" alt="Vis-ML logo" />
  </picture>

  <h1>Vis-ML</h1>

  <p><strong>人类理解并决策，Agent 执行。Vis-ML 提供你理解实验所需的一切。</strong></p>
  <p>本地优先的实验追踪、Rollout 轨迹检视与 Markdown 研究笔记——基于 Trackio 构建，面向个人机器学习研究者。</p>

  <p>
    <a href="https://github.com/ximosss/visml/actions/workflows/visml-ci.yml"><img src="https://github.com/ximosss/visml/actions/workflows/visml-ci.yml/badge.svg" alt="VisML CI" /></a>
    <img src="https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square" alt="Python 3.11+" />
    <img src="https://img.shields.io/badge/trackio-0.45.1-248F7D?style=flat-square" alt="Trackio 0.45.1 fork" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-52525B?style=flat-square" alt="License: MIT" /></a>
  </p>

  <p>
    <a href="README.md">English</a> &nbsp;&middot;&nbsp; <strong>简体中文</strong>
  </p>

  <p>
    <a href="#快速开始">快速开始</a> &nbsp;&middot;&nbsp;
    <a href="#核心功能">核心功能</a> &nbsp;&middot;&nbsp;
    <a href="#python-sdk">Python SDK</a> &nbsp;&middot;&nbsp;
    <a href="#与-coding-agent-协作">Agent CLI</a> &nbsp;&middot;&nbsp;
    <a href="#目录结构">目录结构</a> &nbsp;&middot;&nbsp;
    <a href="#相关文档">文档</a>
  </p>
</div>

---

<p align="center">
  <img src="assets/demo.gif" width="100%" alt="Vis-ML 功能演示：Overview 总览、支持十字准星悬停的 Metrics 曲线、带 token 级 advantage 热力图的 Rollouts 轨迹检视器，以及搭配 Git 托管 Markdown 笔记的 Ideas 看板" />
</p>
<p align="center">
  <sub>Overview 总览 &rarr; Metrics（分组 Run 与交互悬停）&rarr; Rollouts（轨迹检视器与 token 热力图）&rarr; Ideas 看板与 Git 托管的 Markdown 研究笔记。</sub>
</p>

Vis-ML 是一款轻量、自包含的云端实验追踪平台替代方案，专为个人科研工作流设计：

- **本地优先的 SQLite 存储。** 训练脚本直接将标量指标、配置、摘要、表格、媒体文件与 Rollout Episode 写入 `~/.vis-ml/`——无需云端账号，训练期间也不必启动服务。
- **熟悉的 Python 记录方式。** 基于 [Trackio](https://github.com/gradio-app/trackio)（`trackio@0.45.1`）分支构建，保留 `import trackio as wandb` 基础用法，并支持本地多进程 `shared` 模式与防崩溃落盘缓冲的 `EpisodeWriter`。
- **为深度检视而生，而非堆砌仪表盘。** 暖纸/静墨（Warm-paper / quiet-ink）笔记风界面，提供分组曲线、交互式 Run 对比、支持 token 级数值热力图的可折叠 RL/LLM Rollout 轨迹，以及多模态样本表格。
- **原生面向 Coding Agent。** Coding Agent（Codex、Claude Code、Antigravity 等）可通过 [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) 调用 `vis` CLI（实时 HTTP 或 `--offline` 离线模式）查询指标、轨迹与差异，并将结论直接写入 Git 托管的 Markdown 笔记与 Idea 卡片。

## 快速开始

环境要求：Python **3.11+**、[uv](https://docs.astral.sh/uv/) 以及 **Node 22**（或 24）。

```bash
# 1. 克隆仓库并安装锁定的 Python 与前端依赖
git clone https://github.com/ximosss/visml.git && cd visml
make install

# 2. 以隔离开发模式启动（两个终端；数据保存在 .local/data）
make dev         # 后端服务，绑定 127.0.0.1
make dev-web     # Notebook UI，代理 /api/vis/v1
```

如需查看 `~/.vis-ml/` 中的真实实验数据（可通过 `TRACKIO_DIR` 或 `--data-dir` 覆盖），构建一次前端后直接启动 `vis serve` 即可（单进程内置托管 UI，访问 `http://127.0.0.1:7861`）：

```bash
make build-web
.venv/bin/vis doctor
.venv/bin/vis serve     # http://127.0.0.1:7861
```

> **Schema 基线说明**：本版本采用干净的 **v1** SQLite Schema 基线并执行严格校验和检查（新建项目库与原生上游 Trackio 库开箱即用；不兼容历史预发布开发版 v1–v7 数据库）。若在远程训练机上运行，请通过 SSH 转发回环端口（`ssh -L 7861:127.0.0.1:7861 ...`）。详见 [SECURITY.md](SECURITY.md)。

## 核心功能

| 模块 | 核心特性 | 底层实现 |
|---|---|---|
| **Overview（总览）** | 项目简介、核心指标与目标值、基线 Run，以及 Run Group 快捷入口 | `<project>.db`（`vis_project_info`、`vis_groups`） |
| **Metrics（指标）** | 自动分区的 ECharts 曲线、16 色哑光调色板、4 层 Run Explorer、自定义 Panel Editor、精确对齐 x 轴差值、支持范围缩放与 `peak_std` 峰值的多种子聚合，以及跨项目 `vis://` 跳转 | 写入时列式分块 + 可随时重建的 `.visml-cache/` 侧车缓存 |
| **Rollouts（轨迹与样本）** | 统一的 `Traces`（原文消息/工具调用检视器 + token 流热力图）与 `Samples`（可索引多模态表格、逐行并排对比） | `vis_episodes` + >64 KiB CAS `.visml-blobs/`、冷热拆分 `samples-v2`、FTS5 全文检索与 Range 流式媒体 |
| **Artifacts（产物）** | 本地模型/数据集版本、别名、体积与 Run 输入/输出血缘追踪 | Trackio registry + `vis_resources` |
| **Ideas & Notes（想法与笔记）** | 多看板 Idea 卡片（`Board` / `List` / `Lineage`），具备 **Needs review** 人工复核闭环、可点击 `vis://` 证据胶囊与分屏 Markdown 阅读/编辑器 | `<data_dir>/notes/` 下的纯 Markdown 文件，带 stat 缓存、CAS 串行保存与自动 Git 提交 |
| **CLI & Ops（命令行与运维）** | `vis` CLI（HTTP + `--offline`）、内置 SPA 托管、只读 W&B 导出/导入、离线备份、可迁移项目打包、`vis gc` 垃圾回收、网络盘守卫，以及可崩溃恢复的 Run 移动 | `visml/cli.py`、`visml/imports.py`、`visml/backup.py`、`visml/gc.py`、`visml/run_moves.py` |

## Python SDK

训练过程直接写入本地 SQLite，无需预先启动 `vis serve`：

```python
import trackio as wandb
from visml import EpisodeWriter

with wandb.init(
    project="grpo-math-7b",
    id="grpo-kl001-s1",
    config={"lr": 1e-6, "kl_coef": 0.01, "seed": 42},
) as run:
    wandb.define_metric("*", step_metric="step")
    wandb.define_metric("eval/math500", step_metric="step", summary="max")

    with EpisodeWriter(run=run, max_pending=4) as writer:
        for step in range(200):
            wandb.log({"step": step, "train/loss": 1 / (step + 1), "eval/math500": 0.78})
            if step % 20 == 0:
                writer.submit([{
                    "step": step,
                    "sample_id": "aime24-p07",
                    "reward": 1.0,
                    "status": "normal",
                    "messages": [
                        {"turn": 0, "role": "user", "content": "Find subsets of {1..12} with sum divisible by 3."},
                        {"turn": 1, "role": "assistant", "content": "By roots-of-unity filter: \\boxed{1376}."},
                    ],
                    "tokens": ["By", " roots-of-unity", " filter:", " \\boxed{1376}"],
                    "streams": {"advantage": [0.22, 0.68, 0.31, 0.89]},
                }])
        writer.flush()
```

多进程本地记录（`settings=wandb.Settings(mode="shared", ...)`）与控制台日志捕获（`vis run --project ... -- python train.py`）详见 [docs/USAGE.md](docs/USAGE.md)。

## 与 Coding Agent 协作

让你的 Coding Agent 读取 [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md)（同时内置打包于 `visml/skill/SKILL.md`），或直接调用 `vis` CLI——未启动服务时加上 `--offline` 即可：

```bash
# 查看实验、对比 Run 与检索 Rollout 轨迹
vis overview grpo-math-7b
vis runs grpo-math-7b --sort-by summary.eval/math500 --limit 10
vis compare grpo-math-7b sft-baseline grpo-kl001-s1 --keys eval/math500,train/loss --include-code
vis episode list grpo-math-7b --search-content --search "roots-of-unity"

# 撰写研究笔记并更新 Idea 卡片（自动提交至本地 Git）
vis note write --path projects/grpo-math-7b/notes/kl-findings.md --file findings.md
vis idea list grpo-math-7b
```

## 目录结构

```text
visml/          领域服务、/api/vis/v1 HTTP/WS、vis CLI、侧车缓存与内置 Skill 副本
trackio/        运行时 Trackio 分支（SDK、SQLite 事实表、ASGI、薄 _spi.py 钩子）
web/            Notebook 工作区单页应用（Vite + React + TypeScript + Tailwind v4 + ECharts）
.agents/        Vis-ML Agent Skill（.agents/skills/visml/SKILL.md）
assets/         README 展示素材（演示 GIF 与深浅色自适应 SVG Logo）
scripts/        Makefile 开发、worktree、Git hook、版本与文档链接检查脚本
tests/          全量离线回归测试套件（visml/、infra/、unit/）
benchmarks/     可选的 k6 并发压测套件与 4 类工作负载性能分析器
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

## 相关文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 代码地图、前后端严格分层边界、干净 v1 存储不变量与扩展指南
- [docs/USAGE.md](docs/USAGE.md) — SDK 记录、`shared` 模式、多模态 Rollout、`vis` CLI、W&B 导入、备份、`vis gc` 与离线 Run 移动
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — `Makefile` 固定入口、隔离 worktree 工作流、CI 门禁、打包与基准测试
- [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) · [SECURITY.md](SECURITY.md)

## 许可证与致谢

基于 [Trackio](https://github.com/gradio-app/trackio)（`trackio@0.45.1`）分支构建，保留 `trackio` 包名与 [MIT License](LICENSE)。
