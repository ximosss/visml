import type { Locale } from './i18nDict';

export function codeMapNotePath(projectId: string): string {
  return `projects/${projectId}/notes/code-map.md`;
}

export function buildCodeMapTemplate(
  project: { id: string; name?: string | null; repo?: string | null },
  locale: Locale,
): string {
  const title = project.name || project.id;
  const repoLine = project.repo ? `\`${project.repo}\`` : (locale === 'zh-CN' ? '（待在 Overview 中填写仓库路径）' : '(set repository path in Overview)');

  if (locale === 'zh-CN') {
    return [
      `---`,
      `title: 代码地图 · ${title}`,
      `project: ${project.id}`,
      `---`,
      ``,
      `# 代码地图 · ${title}`,
      ``,
      `> 面向人与 Agent 的 L1 项目代码索引：记录**模块职责、核心文件路径/关键符号与隐性约定**，无需写死行号（单个指标的精确行号与 commit 校验由 Metric Card 负责）。可按项目实际形态增删章节，也可点击右上角「与 Agent 协作」让 Agent 扫描仓库补全。`,
      ``,
      `- **本地仓库**：${repoLine}`,
      ``,
      `<!-- visml:agent:start -->`,
      `## 1. 数据与 Prompt（Data & Prompt Formatting）`,
      `- 数据加载与过滤：`,
      `- Chat template / Prompt 拼接与截断规则：`,
      ``,
      `## 2. 采样与环境交互（Rollout & Environment，纯 SFT 可删）`,
      `- Rollout 生成、采样参数与 stop tokens：`,
      `- Tool call 解析、环境执行与超时/截断处理：`,
      ``,
      `## 3. 奖励、打分与优化目标（Reward / Verifier & Loss / Advantage）`,
      `- Verifier / Reward 计算与惩罚项：`,
      `- Loss mask、KL 项与 Advantage（如 GRPO / RLOO）计算：`,
      ``,
      `## 4. 模型与并行封装（Model & Parallelism）`,
      `- 基座模型封装、LoRA / Adapter 与精度配置：`,
      `- FSDP / TP / 推理引擎权重同步：`,
      ``,
      `## 5. 训练与评测流程（Train / Eval Pipeline & Orchestration）`,
      `- 训练主循环与入口脚本：`,
      `- 评测流程与 benchmark 入口：`,
      `- 异步/多进程调度与关键不变量（如 off-policy 步数差）：`,
      ``,
      `## 6. 指标定义与日志口径（Metrics Logging & Step Semantics）`,
      `- 主要 \`log()\` 调用位置与 producer 角色：`,
      `- 横轴 \`step\` 语义（例如训练步 vs 记录序号）与聚合分母口径：`,
      `<!-- visml:agent:end -->`,
      ``,
    ].join('\n');
  }

  return [
    `---`,
    `title: Code Map · ${title}`,
    `project: ${project.id}`,
    `---`,
    ``,
    `# Code Map · ${title}`,
    ``,
    `> Project-level L1 code index for humans and agents: record **module responsibilities, key file paths / symbols, and non-obvious invariants**. Skip line numbers — per-metric line citations and commit hashes live in Metric Cards. Trim or extend sections to fit the project, or use "Collaborate with Agent" to populate from the repository.`,
    ``,
    `- **Local repository**: ${repoLine}`,
    ``,
    `<!-- visml:agent:start -->`,
    `## 1. Data & Prompt Formatting`,
    `- Dataset loading, splits, and filtering:`,
    `- Chat template, prompt formatting, and truncation rules:`,
    ``,
    `## 2. Rollout & Environment (remove for pure SFT)`,
    `- Rollout generation, sampling config, and stop tokens:`,
    `- Tool-call parsing, environment execution, and timeout handling:`,
    ``,
    `## 3. Reward / Verifier & Loss / Advantage`,
    `- Verifier / reward computation and penalties:`,
    `- Loss masking, KL terms, and advantage calculation (e.g., GRPO / RLOO):`,
    ``,
    `## 4. Model & Parallelism`,
    `- Base model wrapper, LoRA / adapters, and precision setup:`,
    `- FSDP / TP and inference-engine weight sync:`,
    ``,
    `## 5. Train / Eval Pipeline & Orchestration`,
    `- Training entrypoints and main loop:`,
    `- Evaluation runner and benchmark scripts:`,
    `- Async / multi-process orchestration and key invariants:`,
    ``,
    `## 6. Metrics Logging & Step Semantics`,
    `- Key \`log()\` call sites and producer roles:`,
    `- Declared \`step\` axis semantics and aggregation denominators:`,
    `<!-- visml:agent:end -->`,
    ``,
  ].join('\n');
}
