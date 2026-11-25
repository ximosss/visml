const P = 'vis://bird-text2sql-rl';

export const NOTES: Record<string, string> = {
  'STATUS.md': `# STATUS

由 Claude Code 维护,人可以直接改。

## 正在跑

- \`lr2e-5-s1\`:学习率 2e-5 的对照,看更高的学习率能否更快到达 0.78。见 [验证集 avg@1](${P}/group/lr-sweep/metric/eval/bird-validation/avg@1)。

## 已有结论

- promptfmt v4 好于 v3:验证集 avg@1 末段约 [0.774](${P}/run/v4-pilot40/metric/eval/bird-validation/avg@1) 对 [0.741](${P}/run/v3/metric/eval/bird-validation/avg@1)。
- 熵奖励方案放弃:step 330 之后梯度范数指数增长,step 420 崩溃。见 [Grad norm](${P}/run/entbonus/metric/optim/grad_norm)。

## 下一步

- 等 \`lr2e-5-s1\` 跑完,再决定是否补 seed。
- 排查 v4 在 step 300–450 的回落,见 [截断问题排查](vis://workspace/note/notes/truncation-dip.md)。
`,
  'cards/promptfmt-v4.md': `---
title: 提示词格式 v4
status: done
verdict: supported
hypothesis: 把 schema 放进 system 提示并压缩列描述,验证集 avg@1 能超过 v3
groups: [promptfmt]
parent:
---

## 做了什么

v3 把完整的建表语句放在 user 消息里。v4 改为放进 system 提示,并把列描述压缩成一行一列。

## 结果

- 验证集 avg@1 末段:v4 约 [0.774](${P}/run/v4-pilot40/metric/eval/bird-validation/avg@1),v3 约 [0.741](${P}/run/v3/metric/eval/bird-validation/avg@1)。
- 训练奖励也更高,见 [对比图](${P}/group/promptfmt/metric/train/reward/effective/mean)。

## 保留意见

- 每个配置只有 1 个 seed。
- v4 同时改了 effective 的口径,训练奖励不能和 v3 直接比。见 [口径变化](vis://workspace/note/notes/effective-definition-change.md)。
`,
  'cards/lr-2e-5.md': `---
title: 学习率提到 2e-5
status: doing
verdict:
hypothesis: 学习率从 1e-5 提到 2e-5,能在 800 步内到达 0.78,且不引起不稳定
groups: [lr-sweep]
parent: promptfmt-v4
---

## 计划

- 其余配置与 v4-pilot40 相同,seed 换成 1。
- 重点看 mismatch KL 是否明显升高。

## 进展

- run \`lr2e-5-s1\` 运行中。
`,
  'cards/entropy-bonus.md': `---
title: 加熵奖励
status: dropped
verdict: refuted
hypothesis: 加 0.02 的熵奖励能避免输出过早变单一,提高后期的验证集表现
groups: [entropy-bonus]
parent: promptfmt-v4
---

## 结果

- 熵一路上升,奖励缓慢下降。
- step 330 之后 [梯度范数](${P}/run/entbonus/metric/optim/grad_norm@330..420) 指数增长,step 420 崩溃。

## 结论

系数 0.02 过大。暂时放弃,需要的话从 0.002 重试。
`,
  'cards/curriculum.md': `---
title: 按难度排课程
status: idea
verdict:
hypothesis: 先训练 simple 和 moderate 的题,后期再加入 challenging,能减少前期的截断
groups: []
parent: promptfmt-v4
---

BIRD 的题目自带难度标签,可以直接用。
`,
  'cards/schema-linking-reward.md': `---
title: 给 schema linking 加辅助奖励
status: idea
verdict:
hypothesis: 对“用到了正确的表和列”给部分奖励,能让奖励信号更密
groups: []
parent:
---

风险:模型可能学会堆砌表名来拿辅助奖励。
`,
  'cards/seed-repeat.md': `---
title: 给 v4 补 3 个 seed
status: idea
verdict:
hypothesis: v4 相对 v3 的优势在不同 seed 下稳定存在
groups: [promptfmt]
parent: promptfmt-v4
---

现在每个配置只有 1 个 seed,所有“谁更好”的结论都缺重复实验。
`,
  'cards/chat-template-fix.md': `---
title: 共用的 chat template 修复
status: doing
verdict:
hypothesis: 修复 tool 消息的模板拼接后,mismatch KL 会降到数值误差水平
groups: [promptfmt]
parent:
project: rlvr-math
---

这张卡片属于 rlvr-math 项目。它关联了本项目的 run 组,所以也显示在这里。
`,
  'notes/truncation-dip.md': `# 截断问题排查

v4-pilot40 的训练奖励在 [step 300–450](${P}/run/v4-pilot40/metric/train/reward/effective/mean@300..450) 有一段回落。

## 观察

- 同一区间 [截断率](${P}/run/v4-pilot40/metric/train/truncation_rate@300..450) 明显升高。
- [token 数](${P}/run/v4-pilot40/metric/train/num_total_tokens/effective/mean@300..450) 和轮数也同时升高。

## 猜测

模型在这段时间学会了反复试跑 SQL,轮数撞到上限后被截断,拿不到奖励。之后自己恢复了。

## 待办

- 看这一段被截断的 episode 样本。
`,
  'notes/effective-definition-change.md': `# effective 的口径在 v4 变了

\`src/revisql/orchestrator/batch.py\` 里的 \`effective()\` 在 v4 加了一个条件:超时的 episode 不再进入 batch。

影响:

- [Training reward (effective)](${P}/metric/train/reward/effective/mean) 在 v3 和 v4 之间不是同一个口径。v3 的均值里包含超时后记 0 的 episode。
- 比较 v3 和 v4 应当以验证集 avg@1 为准。
`,
  'notes/reading-list.md': `# 待读

- On-policy distillation
- GRPO 的组内 advantage 归一化
`,
};

export const UPDATES: Record<string, { minsAgo: number; by: string; text: string }[]> = {
  'cards/lr-2e-5.md': [
    { minsAgo: 12, by: 'Claude Code', text: 'step 800:验证集 avg@1 已高于同一步的 v4-pilot40。' },
    { minsAgo: 95, by: 'Claude Code', text: 'mismatch KL 稳定在 v4 的两倍左右,没有继续升高。' },
    { minsAgo: 410, by: 'Claude Code', text: '提交 run lr2e-5-s1。' },
  ],
  'cards/chat-template-fix.md': [{ minsAgo: 1500, by: 'Codex', text: '在 rlvr-math 里合入了模板修复,等待本项目重跑验证。' }],
};
