import { PROJECT } from './sample';

export interface CodeRef {
  role: string;
  file: string;
  lines: [number, number];
  snippet: string;
}

export interface ChainNode {
  title: string;
  desc: string;
  loc?: string;
  data?: string;
}

export interface CardContent {
  summary: string;
  definition: string;
  code: CodeRef[];
  chain: ChainNode[];
  reading: string;
}

export interface MetricCard extends CardContent {
  metricKey: string;
  commit: string;
  citedFiles: string[];
  author: string;
  createdAt: number;
}

const LOG_ORCH: CodeRef = {
  role: '聚合并记录',
  file: 'src/revisql/orchestrator/metrics.py',
  lines: [73, 84],
  snippet: `eff = effective(episodes)
monitor.log({
    "train/reward/effective/mean": mean(e.reward for e in eff),
    "train/num_total_tokens/effective/mean": mean(e.num_tokens for e in eff),
    "train/num_turns/effective/mean": mean(e.num_turns for e in eff),
    "train/error_rate": mean(not e.ok for e in episodes),
    "train/truncation_rate": mean(e.is_truncated for e in episodes),
}, step=step)`,
};

const EFFECTIVE: CodeRef = {
  role: '筛选 effective',
  file: 'src/revisql/orchestrator/batch.py',
  lines: [112, 116],
  snippet: `def effective(episodes: list[Episode]) -> list[Episode]:
    # v4: 超时的 episode 不再进入 batch
    return [e for e in episodes if e.ok and not e.is_timeout]`,
};

const SAMPLE_NODE: ChainNode = {
  title: '采样',
  desc: '每步从训练集取 40 道题,每题采样 8 次,共 320 条 episode。',
  loc: 'src/revisql/orchestrator/sampler.py:L30',
  data: 'episode(第一版不含查看器)',
};

const LOG_TRAIN: CodeRef = {
  role: '记录',
  file: 'src/revisql/trainer/train.py',
  lines: [201, 212],
  snippet: `monitor.log({
    "loss/mean": loss.item(),
    "entropy/all/mean": entropy.mean().item(),
    "mismatch_kl/all/mean": mismatch_kl.mean().item(),
    "optim/grad_norm": grad_norm.item(),
    "time/step": time.perf_counter() - t0,
    "perf/throughput": num_tokens / (time.perf_counter() - t0),
}, step=step)`,
};

export const CARD_SOURCE: Record<string, CardContent> = {
  'train/reward/effective/mean': {
    summary: '每步训练 batch 里有效 episode 的平均奖励;奖励为 SQL 执行结果是否与标准答案一致。',
    definition: `- 每条 episode 的奖励由环境给出:模型生成的 SQL 在数据库上执行,结果集与标准答案一致记 1,否则记 0,执行报错也记 0。
- **effective** 指实际进入训练 batch 的 episode。出错和超时的被丢弃,不算在内。
- 每步把这些 episode 的奖励取平均后记录。取值在 0 到 1 之间,可以读作“这一步训练题的执行正确率”。
- 它衡量的是训练题上的表现。题目每步都在换,所以它不能直接当作泛化能力,泛化要看验证集。`,
    code: [
      {
        role: '计算奖励',
        file: 'src/revisql/env/reward.py',
        lines: [41, 49],
        snippet: `def execution_reward(pred_sql: str, gold_sql: str, db: Database) -> float:
    try:
        pred = db.execute(pred_sql, timeout=30)
    except SQLError:
        return 0.0
    gold = db.execute(gold_sql)
    return 1.0 if result_set_equal(pred, gold) else 0.0`,
      },
      EFFECTIVE,
      LOG_ORCH,
    ],
    chain: [
      SAMPLE_NODE,
      { title: '执行并打分', desc: '每条 episode 的 SQL 在对应数据库上执行,与标准答案比对,得到 0 或 1。', loc: 'src/revisql/env/reward.py:L41' },
      { title: '筛选 effective', desc: '去掉出错和超时的 episode。v4 起超时的不再进入 batch。', loc: 'src/revisql/orchestrator/batch.py:L112' },
      { title: '批内平均', desc: '对剩下的 episode 的奖励取平均。', loc: 'src/revisql/orchestrator/metrics.py:L73' },
      { title: '记录', desc: '以当前训练步为横坐标写入。', loc: 'src/revisql/orchestrator/metrics.py:L74' },
    ],
    reading: `- 横轴是训练步。浅色线是每步的原始值,深色线是平滑后的值。
- 单步只是约 320 条 episode 的均值,原始值上下摆动 0.1 左右属于正常。
- 看趋势以平滑线为准。比较两个 run 时,差距要明显大于原始值的摆动才有意义。`,
  },
  'eval/bird-validation/avg@1': {
    summary: '每 20 步在固定的验证集上评测一次:500 道题各生成 1 次,SQL 执行正确的比例。',
    definition: `- 验证集是固定的 500 道题,训练中不会见到。
- 每次评测用当前权重对每道题生成 1 次(所以叫 avg@1),按与训练相同的规则判对错,再对 500 道题取平均。
- 这是本项目的主要指标,目标值 0.78,基线是 promptfmt-v3。`,
    code: [
      {
        role: '评测并记录',
        file: 'src/revisql/eval/run_eval.py',
        lines: [88, 97],
        snippet: `async def eval_epoch(env: EvalEnv, step: int) -> None:
    episodes = await env.rollout_all(n_samples=1)
    scores = [e.reward for e in episodes]
    monitor.log({
        f"eval/{env.name}/avg@1": mean(scores),
    }, step=step)`,
      },
    ],
    chain: [
      { title: '触发评测', desc: '每 20 个训练步触发一次。', loc: 'configs/rl/promptfmt_v4.toml:L31' },
      { title: '生成', desc: '用当前权重对验证集 500 道题各生成 1 次。', loc: 'src/revisql/eval/run_eval.py:L89', data: 'episode(第一版不含查看器)' },
      { title: '执行并打分', desc: '与训练用同一个奖励函数。', loc: 'src/revisql/env/reward.py:L41' },
      { title: '平均并记录', desc: '对 500 道题取平均,以触发时的训练步为横坐标写入。', loc: 'src/revisql/eval/run_eval.py:L91' },
    ],
    reading: `- 每 20 步一个点,比训练奖励稀疏得多。
- 验证集固定,所以不同步、不同 run 的点可以直接比较。
- 500 道题、正确率 0.77 左右时,一次评测的标准误约 0.019。相邻两点差 0.01 以内不说明问题,要看一段的走势。`,
  },
  'mismatch_kl/all/mean': {
    summary: '同一批 token 上,采样时的 logprob 与训练器重新算出的 logprob 之间的 KL,衡量推理端和训练端是否一致。',
    definition: `- 采样时推理服务器记下每个 token 的 logprob;训练器拿到同一批 token 后用自己的权重再算一遍。
- 两者的差取 KL 后在所有 token 上平均。
- 权重相同时它只反映数值误差,应当很小且平稳。它变大说明训练用的数据相对当前权重已经变旧,或者两端的提示词拼接不一致。
- 学习率越大,同样的滞后步数对应的 KL 越大。`,
    code: [
      {
        role: '计算',
        file: 'src/revisql/trainer/loss.py',
        lines: [58, 63],
        snippet: `log_ratio = trainer_logprobs - sampler_logprobs
mismatch_kl = torch.exp(log_ratio) - log_ratio - 1`,
      },
      LOG_TRAIN,
    ],
    chain: [
      { title: '采样时记录 logprob', desc: '推理服务器返回每个 token 的 logprob,随 episode 一起发给训练器。', loc: 'src/revisql/orchestrator/sampler.py:L64' },
      { title: '训练器重算', desc: '用当前权重对同一批 token 做一次前向。', loc: 'src/revisql/trainer/train.py:L148' },
      { title: '逐 token 求 KL', desc: '两组 logprob 的差换算成 KL。', loc: 'src/revisql/trainer/loss.py:L58' },
      { title: '平均并记录', desc: '在 batch 的所有 token 上取平均。', loc: 'src/revisql/trainer/train.py:L204' },
    ],
    reading: `- 数值很小(千分之几),看的是量级和是否突然抬升,而不是细微波动。
- 平稳的水平线是正常的。持续抬升或出现尖峰时,先查数据滞后的步数,再查提示词格式。`,
  },
  'train/num_total_tokens/effective/mean': {
    summary: '每步有效 episode 的平均 token 总数,包含提示词和所有轮次的生成。',
    definition: `- 每条 episode 的 token 数是提示词加上各轮生成和工具返回的总和。
- 对进入训练 batch 的 episode 取平均。
- 它没有“越大越好”或“越小越好”。它反映成本和上下文占用;突然变大通常意味着模型在绕圈或撞到长度上限。`,
    code: [EFFECTIVE, LOG_ORCH],
    chain: [
      SAMPLE_NODE,
      { title: '统计 token', desc: '每条 episode 结束时累计各轮的 token 数。', loc: 'src/revisql/orchestrator/sampler.py:L88' },
      { title: '筛选并平均', desc: '只对有效 episode 取平均。', loc: 'src/revisql/orchestrator/batch.py:L112' },
      { title: '记录', desc: '以当前训练步为横坐标写入。', loc: 'src/revisql/orchestrator/metrics.py:L76' },
    ],
    reading: `- 分布是右偏的,偶尔有很高的尖峰,所以原始值看起来毛刺很多。
- 训练初期下降是常见的:模型学会更快给出答案。`,
  },
  'entropy/all/mean': {
    summary: '策略在已采样 token 位置上的平均熵,反映输出有多确定。',
    definition: `- 训练器对每个生成 token 的位置计算下一 token 分布的熵,再在所有位置上平均。
- 熵缓慢下降是正常的,说明模型越来越确定。
- 熵很快降到接近 0 要警惕输出变单一;熵持续上升说明策略在变得更随机。`,
    code: [
      {
        role: '计算',
        file: 'src/revisql/trainer/loss.py',
        lines: [44, 47],
        snippet: `probs = torch.softmax(logits, dim=-1)
entropy = -(probs * torch.log_softmax(logits, dim=-1)).sum(-1)`,
      },
      LOG_TRAIN,
    ],
    chain: [
      { title: '前向', desc: '训练器对 batch 做前向,得到每个位置的 logits。', loc: 'src/revisql/trainer/train.py:L148' },
      { title: '逐 token 求熵', desc: '只在模型生成的 token 位置上计算。', loc: 'src/revisql/trainer/loss.py:L44' },
      { title: '平均并记录', desc: '在所有生成 token 上取平均。', loc: 'src/revisql/trainer/train.py:L203' },
    ],
    reading: `- 看方向和速度:平缓下降正常,陡降或持续上升都值得看样本。
- 单看熵不能下结论,要和奖励、输出长度一起看。`,
  },
  'optim/grad_norm': {
    summary: '每步参数更新前的梯度范数(裁剪之前)。',
    definition: `- 反向传播后、梯度裁剪前,所有可训练参数梯度的 L2 范数。
- 训练初期较大、随后回落并稳定是正常的。
- 指数式增长通常预示数值发散,随后会出现 NaN 或训练崩溃。`,
    code: [
      {
        role: '计算',
        file: 'src/revisql/trainer/train.py',
        lines: [176, 178],
        snippet: `loss.backward()
grad_norm = torch.nn.utils.clip_grad_norm_(params, cfg.max_grad_norm)`,
      },
      LOG_TRAIN,
    ],
    chain: [
      { title: '反向传播', desc: '对总损失求梯度。', loc: 'src/revisql/trainer/train.py:L176' },
      { title: '求范数并裁剪', desc: '函数返回的是裁剪前的范数。', loc: 'src/revisql/trainer/train.py:L177' },
      { title: '记录', desc: '以当前训练步为横坐标写入。', loc: 'src/revisql/trainer/train.py:L205' },
    ],
    reading: `- 纵轴的量级比细节重要。翻几倍要注意,翻几十倍基本就是发散。
- 出现发散时,把纵轴想成对数刻度来读。`,
  },
  'loss/mean': {
    summary: '训练器每步的总损失,在参与训练的 token 上平均。',
    definition: `- RL 损失是带重要性比值的策略梯度项,按 token 的 advantage 加权。
- 它的绝对值没有直观含义,不同奖励尺度下不可比。
- 主要用来确认训练在正常进行:没有 NaN,没有突然跳变。`,
    code: [
      {
        role: '计算',
        file: 'src/revisql/trainer/loss.py',
        lines: [70, 78],
        snippet: `ratio = torch.exp(trainer_logprobs - sampler_logprobs)
loss = -(ratio.clamp(max=cfg.clip) * advantages * mask).sum() / mask.sum()`,
      },
      LOG_TRAIN,
    ],
    chain: [
      { title: '分配 advantage', desc: '同一道题的 8 次采样内,奖励减去组内均值。', loc: 'src/revisql/orchestrator/batch.py:L140' },
      { title: '计算损失', desc: '逐 token 的策略梯度项,按掩码平均。', loc: 'src/revisql/trainer/loss.py:L70' },
      { title: '记录', desc: '以当前训练步为横坐标写入。', loc: 'src/revisql/trainer/train.py:L202' },
    ],
    reading: `- 不要用它判断模型好坏,判断好坏看奖励和验证集。
- 关注跳变和 NaN。`,
  },
  'train/num_turns/effective/mean': {
    summary: '每步有效 episode 的平均对话轮数。',
    definition: `- 一轮指模型的一次生成。模型可以先查看表结构或试跑 SQL,再给出最终答案。
- 对进入训练 batch 的 episode 取平均。
- 轮数上升常伴随 token 数上升;撞到最大轮数会被截断。`,
    code: [EFFECTIVE, LOG_ORCH],
    chain: [
      SAMPLE_NODE,
      { title: '计数', desc: '每条 episode 结束时记录模型生成的次数。', loc: 'src/revisql/orchestrator/sampler.py:L92' },
      { title: '筛选、平均并记录', desc: '只对有效 episode 取平均。', loc: 'src/revisql/orchestrator/metrics.py:L77' },
    ],
    reading: `- 和 token 数、截断率放在一起看。三者同时上升说明模型在绕圈。`,
  },
  'train/error_rate': {
    summary: '每步所有 episode 中出错的比例(环境或推理报错,不是答错)。',
    definition: `- 分母是这一步的全部 episode,不只是有效的。
- 出错指环境异常、推理请求失败等基础设施问题,答案错误不算。
- 出错的 episode 不进入训练。比例高时,有效 batch 变小,奖励均值的噪声变大。`,
    code: [LOG_ORCH],
    chain: [
      SAMPLE_NODE,
      { title: '标记出错', desc: 'episode 抛异常或推理失败时 ok 为假。', loc: 'src/revisql/orchestrator/sampler.py:L101' },
      { title: '求比例并记录', desc: '对全部 episode 求出错比例。', loc: 'src/revisql/orchestrator/metrics.py:L78' },
    ],
    reading: `- 应当接近 0 且平稳。持续高于 0.1 时先修基础设施,再看其他指标。`,
  },
  'train/truncation_rate': {
    summary: '每步所有 episode 中被截断的比例(撞到最大轮数或最大 token 数)。',
    definition: `- 分母是这一步的全部 episode。
- 截断指 episode 在给出最终答案前就达到了最大轮数或最大 token 数。
- 被截断的 episode 通常拿不到奖励,所以截断率上升会直接拉低平均奖励。`,
    code: [LOG_ORCH],
    chain: [
      SAMPLE_NODE,
      { title: '标记截断', desc: '达到 max_turns 或 max_tokens 时置位。', loc: 'src/revisql/orchestrator/sampler.py:L96' },
      { title: '求比例并记录', desc: '对全部 episode 求截断比例。', loc: 'src/revisql/orchestrator/metrics.py:L79' },
    ],
    reading: `- 和平均奖励对照着看:两者方向相反且时间吻合时,奖励的变化很可能来自截断。`,
  },
  'time/step': {
    summary: '训练器完成一步所用的秒数,包含等待 batch 的时间。',
    definition: `- 从上一步结束到这一步结束的墙钟时间。
- 包含等待采样数据、前向、反向和参数更新。
- episode 变长时采样变慢,这个时间也会变长。`,
    code: [LOG_TRAIN],
    chain: [
      { title: '等待 batch', desc: '训练器等采样端凑齐一步的数据。', loc: 'src/revisql/trainer/train.py:L131' },
      { title: '前向、反向、更新', desc: '一步的计算。', loc: 'src/revisql/trainer/train.py:L148' },
      { title: '计时并记录', desc: '两次记录之间的时间差。', loc: 'src/revisql/trainer/train.py:L206' },
    ],
    reading: `- 用来估算剩余时间和找瓶颈,不反映模型好坏。`,
  },
  'perf/throughput': {
    summary: '训练器每秒处理的 token 数。',
    definition: `- 这一步参与训练的 token 总数除以这一步的时间。
- 反映训练端的效率,和采样端无关。`,
    code: [LOG_TRAIN],
    chain: [
      { title: '统计 token', desc: '这一步 batch 里的 token 总数。', loc: 'src/revisql/trainer/train.py:L140' },
      { title: '除以用时并记录', desc: '得到每秒 token 数。', loc: 'src/revisql/trainer/train.py:L207' },
    ],
    reading: `- 应当大致平稳。明显下降时检查显存、数据加载和 batch 的填充比例。`,
  },
};

export const PREGENERATED = ['train/reward/effective/mean', 'eval/bird-validation/avg@1', 'mismatch_kl/all/mean'];

export function makeCard(metricKey: string, author: string, createdAt: number): MetricCard {
  const src = CARD_SOURCE[metricKey];
  return {
    ...src,
    metricKey,
    commit: PROJECT.head,
    citedFiles: [...new Set(src.code.map(c => c.file))],
    author,
    createdAt,
  };
}
