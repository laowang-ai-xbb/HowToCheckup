/**
 * 机器升级门禁 · 离线自测（不联网、跑得飞快）
 *
 * 升级比降级危险：降错了是"少推荐"，升错了是"多推荐一个可能有害的检查"。
 * 所以每一种放行/拒绝都在这里钉死 —— 尤其：
 *   · 引文必须逐字命中（机器不许编）
 *   · 判定数字必须与原规则一致（机器不许改结论）
 *   · 年份必须等于官方现行版（机器不许拿旧版冒充新版）
 *   · 连续两次一致才放行（一次巧合不算）
 *   · 白名单之外一个字段都不写（不许碰 verdict/when/frequency/strength）
 *
 * 用法：node tests/upgrade-unit.mjs
 */
import {
  decideUpgrade, decisionNumbersOf, candidateFingerprint, candidateKey,
  UPGRADE_WRITABLE, UPGRADE_SAFE_FROM, REQUIRED_PASSES,
} from '../scripts/lib/upgrade-decide.mjs';

let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok   ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fails.push(name); console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

/* ---------- 测试夹具 ---------- */
const RULE = {
  id: 'colorectal-screening',
  verdict: '45–75 岁应做结直肠癌筛查',
  when: { any: [{ all: [{ ageMin: 45 }, { ageMax: 75 }] }] },
  frequency: { type: 'interval', text: '每 5 年 1 次', years: 5 },
  evidence: [{
    url: 'https://example.org/guide-2021',
    status: 'stale',
    strength: 'strong',
    year: '2021',
    quotes: ['old quote'],
    reviewNote: '自动巡检降级：待核实',
  }],
};
const URL = RULE.evidence[0].url;
const QUOTE = 'The USPSTF recommends screening for colorectal cancer in adults aged 45 to 49 years.';
const TEXT = `A long guideline body. ${QUOTE} And a second sentence about 75 years of age. Screening every 5 years.`;
const CAND = {
  ruleId: 'colorectal-screening', url: URL, year: '2021',
  quotes: [QUOTE], decisionNumbers: ['5', '45', '75'], reason: 'AI 起草：新版措辞更新',
};
const OFFICIAL = { [URL]: '2021' };
const TODAY = '2026-12-01';
const run = (over = {}) => decideUpgrade({
  candidates: [CAND], rules: [RULE], newTexts: { [URL]: TEXT },
  officialYears: OFFICIAL, streak: {}, today: TODAY, ...over,
});

/* ---------- 0. 常量本身 ---------- */
check('白名单只有四个字段', UPGRADE_WRITABLE.evidence.join(',') === 'status,year,quotes,checkedAt');
check('只允许从 stale/pending 升级', UPGRADE_SAFE_FROM.join(',') === 'stale,pending');
check('连续两次门槛', REQUIRED_PASSES === 2);
check('判定数字抽出且排除年份',
  decisionNumbersOf(RULE).join(',') === '5,45,75',
  decisionNumbersOf(RULE).join(','));

/* ---------- 1. 关一：逐字匹配 ---------- */
{
  const r = run();
  check('第一次一致：不升级，只记一次通过', r.summary.ready === 0 && r.nextStreak[candidateKey(CAND)].passes === 1,
    JSON.stringify(r.blocked));
  check('第一次拦截原因是连续次数不够', r.blocked.some((b) => b.gate === 'streak'));
}
{
  const r = run({ candidates: [{ ...CAND, quotes: ['The USPSTF recommends screening adults aged 30 to 49 years.'] }] });
  check('引文不在新版原文 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'quote'));
}
{
  const r = run({ newTexts: {} });
  check('新版原文抓不到 → 拒绝（不猜）', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'quote'));
}
{
  const r = run({ candidates: [{ ...CAND, quotes: [''] }] });
  check('空引文 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'quote'));
}
/* squash 归一：全角数字 / 换行断词不该误伤 */
{
  const r = run({
    newTexts: { [URL]: `前言。The USPSTF recommends screening for colorectal cancer in adults aged 45\nto 49 years. 结语。` },
    candidates: [{ ...CAND, quotes: ['The USPSTF recommends screening for colorectal cancer in adults aged 45 to 49 years.'] }],
  });
  check('排版换行抹平后仍逐字命中', r.blocked.every((b) => b.gate !== 'quote'), JSON.stringify(r.blocked));
}

/* ---------- 2. 关二 a：年份 ---------- */
{
  const r = run({ officialYears: {} });
  check('官方年份抓不到 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'year'));
}
{
  const r = run({ candidates: [{ ...CAND, year: '2017' }] });
  check('候选年份 ≠ 官方现行版 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'year'));
}

/* ---------- 2. 关二 b：判定数字 ---------- */
{
  const r = run({ candidates: [{ ...CAND, decisionNumbers: ['3', '45', '75'] }] });
  check('候选判定数字与规则不一致 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'number'));
}
{
  const r = run({ candidates: [{ ...CAND, decisionNumbers: [] }] });
  check('候选没声明判定数字 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'number'));
}
{
  const r = run({ candidates: [{ ...CAND, decisionNumbers: ['45', '5', '75'] }], newTexts: { [URL]: '新版正文一个数字都没有。' } });
  // 引文也配不上，但数字关该独立报出来
  check('判定数字在新版原文里找不到 → 报数字关', r.blocked.some((b) => b.gate === 'number'));
}

/* ---------- 3. 前置关：只升已降级 ---------- */
{
  const verified = { ...RULE, evidence: [{ ...RULE.evidence[0], status: 'verified' }] };
  const r = run({ rules: [verified] });
  check('verified 不重复升级（幂等）', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'state'));
}
{
  const noStrength = { ...RULE, evidence: [{ ...RULE.evidence[0], strength: undefined }] };
  const r = run({ rules: [noStrength] });
  check('缺 strength → 拒绝（validate 会拦 verified）', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'state'));
}
{
  const r = run({ rules: [] });
  check('规则不存在 → 拒绝', r.summary.ready === 0 && r.blocked.some((b) => b.gate === 'state'));
}

/* ---------- 4. 连续两次一致 ---------- */
const key = candidateKey(CAND);
{
  const first = run();
  const second = run({ streak: first.nextStreak });
  check('第二次同一候选 → 放行', second.summary.ready === 1, JSON.stringify(second.blocked));
  check('放行后计数清除（幂等，不重复开 PR）', !second.nextStreak[key]);
  const action = second.actions[0];
  check('动作字段恰好是白名单四个',
    Object.keys(action.fields).sort().join(',') === 'checkedAt,quotes,status,year',
    Object.keys(action.fields).join(','));
  check('status 升到 verified', action.fields.status === 'verified');
  check('降级备注被抹掉', action.removeKeys.includes('reviewNote'));
  check('动作带原文快照', action.snapshot.text === TEXT && /^[0-9a-f]{64}$/.test(action.snapshot.sha256));
}
{
  const first = run();
  // 第二次引文变了 → 指纹变 → 重新从 1 数
  const changed = { ...CAND, quotes: [QUOTE, 'And a second sentence about 75 years of age. Screening every 5 years.'] };
  const second = run({ candidates: [changed], streak: first.nextStreak });
  check('候选内容变了 → 指纹变 → 重新计数，不放行', second.summary.ready === 0 && second.nextStreak[key].passes === 1);
  check('指纹不同', candidateFingerprint(CAND) !== candidateFingerprint(changed));
}
{
  const first = run();
  // 中间一次失败 → 计数清零
  const failed = run({ candidates: [{ ...CAND, year: '2017' }], streak: first.nextStreak });
  check('中间一次关卡失败 → 连续计数归零', failed.nextStreak[key].passes === 0 && failed.nextStreak[key].lastBlocked?.length > 0);
  const after = run({ streak: failed.nextStreak });
  check('归零后再过一次仍不放行', after.summary.ready === 0);
}

/* ---------- 5. 重复候选 ---------- */
{
  const r = run({ candidates: [CAND, { ...CAND }] });
  check('同一规则同一来源重复起草 → 拦截', r.blocked.some((b) => b.gate === 'duplicate'));
}

/* ---------- 6. 空输入不炸 ---------- */
{
  const r = decideUpgrade();
  check('空输入返回 noop', r.summary.noop === true && r.actions.length === 0);
}

console.log(`\n${pass} 通过 / ${fails.length} 失败`);
if (fails.length) { console.error('失败项：', fails); process.exit(1); }
