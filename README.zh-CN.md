<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg" />
    <img src="assets/logo.svg" width="84" height="84" alt="Vis-ML logo" />
  </picture>

  <h1>Vis-ML</h1>

  <p><strong>Agent 执行，人类理解并决策。Vis-ML 提供你理解实验所需的一切。</strong></p>
  <p>面向个人机器学习研究者的本地优先实验追踪、Rollout 轨迹检视与 Git 托管 Markdown 研究笔记工作区。</p>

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
  <img src="assets/demo.gif" width="100%" alt="Vis-ML 真实项目功能演示：Overview 总览、支持同步十字准星悬停的分组 RL Metrics 曲线、22.8 万条真实 SQL Rollouts 轨迹检视器、多项目切换、论文演进 Lineage 谱系与 Ideas 看板，以及 Git 托管的左右分栏 Markdown 笔记" />
</p>
<p align="center">
  <sub>真实数据全流程演示：Overview 总览 &rarr; Metrics（分组 RL 曲线与同步十字准星）&rarr; Rollouts（22.8 万条真实轨迹与奖励拆解）&rarr; 多项目切换 &rarr; Ideas（看板、论文演进 Lineage 谱系与卡片详情）&rarr; Git 托管的左右分栏 Markdown 研究笔记。</sub>
</p>

Vis-ML 是一款自包含、本地优先的云端实验追踪替代方案：

- **零基础设施的本地存储。** 训练脚本直接将标量、配置、摘要、表格、媒体与 Rollout Episode 写入 `~/.vis-ml/` 下的本地 SQLite——无需云端账号，训练期间也不必启动服务。
- **熟悉的 Python 记录体验。** 基于 [Trackio](https://github.com/gradio-app/trackio)（`trackio@0.45.1`）分支构建，保留 `import trackio as wandb` 核心用法，并扩展本地多进程 `shared` 模式与防崩溃落盘的 `EpisodeWriter`。
- **为深度检视而生。** 笔记风 Web 界面，支持分组曲线、精确 Run 对比、多种子聚合置信带、支持 token 级数值热力图的可折叠 RL/LLM Rollout 轨迹，以及多模态样本表格。
- **原生面向 Coding Agent。** Coding Agent 通过 [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) 调用 `vis` CLI（实时 HTTP 或 `--offline` 离线模式）检索指标、差异与轨迹，并将结论直接写入本地 Git 管理的纯 Markdown 笔记与 Idea 卡片。

## 快速开始

环境要求：Python **3.11+**、[uv](https://docs.astral.sh/uv/) 以及 **Node 22**（或 24）。

```bash
# 1. 克隆仓库并安装锁定的 Python 与前端依赖
git clone https://github.com/ximosss/visml.git && cd visml
make install

# 2. 构建一次 Web UI 并启动本地服务（默认读取 ~/.vis-ml/）
make build-web
.venv/bin/vis doctor
.venv/bin/vis serve     # http://127.0.0.1:7861
```

如需热重载开发模式（数据隔离在 `.local/data`），在两个终端分别运行 `make dev` 与 `make dev-web`。

> 若在远程训练机上运行，请通过 SSH 转发回环端口（`ssh -L 7861:127.0.0.1:7861 ...`）。详见 [SECURITY.md](SECURITY.md)。

## 核心功能

| 模块 | 核心能力 |
|---|---|
| **Overview（总览）** | 项目简介、主指标与目标值、基线 Run 以及 Run Group 快捷入口 |
| **Metrics（指标）** | 自动分区交互曲线、4 层 Run Explorer、自定义面板编辑器、精确 x 轴 Run 对比、范围对齐的多种子聚合带，以及跨项目 `vis://` 跳转 |
| **Rollouts（轨迹与样本）** | 统一的 `Traces`（原文消息/工具调用检视器 + token 热力图）与 `Samples`（可索引多模态表格、逐行并排对比与流式媒体） |
| **Artifacts（产物）** | 本地模型与数据集版本、别名、体积以及 Run 输入/输出血缘 |
| **Ideas & Notes（想法与笔记）** | 多看板 Idea 卡片（`Board` / `List` / `Lineage`），具备 **Needs review** 人工复核闭环、可点击 `vis://` 证据胶囊，以及支持本地图片资源的分屏 Markdown 阅读/编辑器 |
| **CLI & Ops（命令行与运维）** | `vis` CLI（HTTP + `--offline`）、只读 W&B 导入、全量离线备份/恢复、单项目可迁移打包、离线垃圾回收（`vis gc`）与可崩溃恢复的跨项目 Run 移动 |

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

# 撰写研究笔记并管理 Idea 卡片（自动提交至本地 Git）
vis note write --path projects/grpo-math-7b/notes/kl-findings.md --file findings.md
vis idea list grpo-math-7b
```

## 目录结构

```text
visml/          领域服务、HTTP/WS 服务、vis CLI、侧车缓存与内置 Skill
trackio/        Trackio 分支（Python SDK、SQLite 事实表、ASGI 基座、薄 _spi.py 钩子）
web/            Notebook 工作区单页应用（Vite + React + TypeScript + Tailwind v4 + ECharts）
.agents/        Agent Skill 定义（.agents/skills/visml/SKILL.md）
assets/         README 演示 GIF 与深浅色自适应 SVG Logo
scripts/        开发、worktree、Git hook、版本与文档链接检查脚本
tests/          全量离线回归测试套件（visml/、infra/、unit/）
benchmarks/     可选的延迟、内存与 k6 并发基准测试
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

## 相关文档

- [docs/USAGE.md](docs/USAGE.md) — 服务启动、Python SDK、Rollout Episode、`vis` CLI、Notebook UI、W&B 导入、备份、GC 与 Run 移动
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 系统架构、端到端数据流、代码地图、核心不变量与扩展指南
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — `Makefile` 入口、worktree 工作流、CI 门禁、打包与基准测试
- [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) · [SECURITY.md](SECURITY.md)

## 许可证与致谢

基于 [Trackio](https://github.com/gradio-app/trackio)（`trackio@0.45.1`）分支构建，保留 `trackio` 包名与 [MIT License](LICENSE)。
