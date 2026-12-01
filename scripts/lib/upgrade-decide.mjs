/**
 * 机器升级门禁 · 决策层（纯函数，不联网、不写文件）
 *
 * 和 scripts/lib/auto-decide.mjs 是一对：
 *   auto-decide  管「降级」——发现依据变旧，机器往回退，只降不升（安全方向）；
 *   本文件       管「升级」——确认新版可靠，机器才往前推（危险方向，三关+两周才放行）。
 *
 * 老板 2026-11-24 定的第二层防线原话：
 *   AI 起草候选引文 → 机器逐字匹配新版原文 → 年份/数字核对 → 全量测试全绿
 *   → 三关全过才升级，任一关失败保持降级。连续两次巡检一致才执行。
 *   全部通过机器人 PR 留痕可回退。
 *
 * 分工（这条边界不能破）：
 *   · 候选引文只能来自 data/upgrade-candidates.json（AI 起草 / 人复核后落文件）；
 *     机器绝不自己拼一句引文 —— 那是"机器编造依据"，比漏升级坏得多。
 *   · 机器只判三件可判定的事：引文是否逐字在新版原文里、年份是否等于官方现行版、
 *     判定数字是否与原规则一致。判定数字变了必须人去改规则，机器不猜。
 *   · 白名单之外一个字段都不写（status/year/quotes/checkedAt），verdict/when/
 *     frequency/strength/grade/org/point/url 全部不许碰。
 *
 * 为什么拆纯函数：升级一旦误判就是"多推荐一个可能有害的检查"，必须在离线单测里
 * 把每一种放行/拒绝都钉死，不能靠线上观察。
 */
import { createHash } from 'node:crypto';
import { squash } from './source-fetch.mjs';

/** 执行层只准写这四个字段；多一个都不写 */
export const UPGRADE_WRITABLE = Object.freeze({
  evidence: ['status', 'year', 'quotes', 'checkedAt'],
});
/** 只有已降级的依据才允许升回来；verified 一律跳过（幂等） */
export const UPGRADE_SAFE_FROM = Object.freeze(['stale', 'pending']);
/** 同一候选要连续通过这么多次巡检才真的执行（每周巡检 = 两周） */
export const REQUIRED_PASSES = 2;

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export const candidateKey = (c) => `${c.ruleId}|${c.url}`;

/**
 * 候选指纹：内容一字不变才算"同一个候选"。
 * 不含 streak 计数、不含抓取时间 —— 否则每次巡检都算新候选，永远攒不满两次。
 */
export const candidateFingerprint = (c) =>
  sha256(JSON.stringify({
    ruleId: c.ruleId,
    url: c.url,
    year: c.year,
    quotes: c.quotes,
    decisionNumbers: c.decisionNumbers,
  })).slice(0, 12);

/**
 * 从规则判定字段抽"会改变结论的数字"（年龄/间隔），排除年份。
 * 升级后引文必须还能回读这些数字，否则说明新版把判定数字改了 —— 机器不猜。
 */
export const decisionNumbersOf = (rule) => {
  // 只从"判定字段"抽：verdict 文案、when 里的年龄、frequency.years 间隔。
  // 不抽 frequency.text —— 那是给人看的句子，"每 5 年 1 次"里的"1 次"不是判定数字，
  // 抽进来只会让 AI 起草的候选永远对不齐（噪声卡住正事）。
  const s = [
    rule.verdict || '',
    JSON.stringify(rule.when || {}),
    rule.frequency?.years ?? '',
  ].join(' ');
  const out = new Set();
  for (const m of s.matchAll(/\d+/g)) {
    const n = m[0];
    if (/^(?:19|20)\d{2}$/.test(n)) continue; // 年份（2015/2025）不是判定数字
    out.add(String(Number(n)));
  }
  return [...out].sort((a, b) => Number(a) - Number(b));
};

/** 文本里是否 standalone 出现这个数字（45 不能命中 2045 / 450） */
const hasNumber = (text, n) =>
  new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(text);

/**
 * 主决策：candidates + 新版原文 + 官方现行版年份 + 上次 streak → 动作计划。
 *
 * @param {object} args
 * @param {Array}  args.candidates   候选（来自 data/upgrade-candidates.json）
 * @param {Array}  args.rules        rules.json 的 rules
 * @param {Object} args.newTexts     url → 新抓的原文正文（执行层抓；抓不到就没有这个键）
 * @param {Object} args.officialYears  官方现行版年份，来自巡检报告 yearSentinel.officialYears
 * @param {Object} args.streak       上次连续通过记录
 * @param {string} args.today        今天 YYYY-MM-DD（由执行层给，纯函数不读时钟）
 * @returns {{actions:Array, blocked:Array, summary:Object, nextStreak:Object}}
 */
export const decideUpgrade = ({
  candidates = [], rules = [], newTexts = {}, officialYears = {},
  streak = {}, today = '',
} = {}) => {
  const actions = [];
  const blocked = [];
  const nextStreak = { ...streak };
  const ruleById = new Map(rules.map((r) => [r.id, r]));
  const seen = new Set();

  for (const c of candidates) {
    const key = candidateKey(c);
    if (seen.has(key)) {
      blocked.push({ ruleId: c.ruleId, url: c.url, gate: 'duplicate', reason: '同一规则的同一来源重复起草了候选' });
      continue;
    }
    seen.add(key);

    const reasons = [];
    const rule = ruleById.get(c.ruleId);
    const ev = rule?.evidence?.find((e) => e.url === c.url);

    /* ---- 前置关：只对"已降级"的依据动手 ---- */
    if (!rule) reasons.push(['state', '规则不存在']);
    if (!ev) reasons.push(['state', '该规则下找不到这条来源']);
    else {
      if (!UPGRADE_SAFE_FROM.includes(ev.status)) {
        reasons.push(['state', `当前状态 ${ev.status}，只升 stale/pending（verified 不动）`]);
      }
      if (!ev.strength) {
        reasons.push(['state', '缺 strength；validate 要求 verified 必须有推荐强度标签']);
      }
    }

    /* ---- 关 1：逐字匹配新版原文 ---- */
    const text = newTexts[c.url];
    if (!Array.isArray(c.quotes) || !c.quotes.length) {
      reasons.push(['quote', '候选没有引文']);
    } else if (!text) {
      reasons.push(['quote', '新版原文没抓到，逐字匹配无从谈起']);
    } else {
      const flat = squash(text);
      for (const q of c.quotes) {
        if (typeof q !== 'string' || q.length < 8) {
          reasons.push(['quote', '引文太短或不是文本， refusing to upgrade']);
          continue;
        }
        if (!flat.includes(squash(q))) {
          reasons.push(['quote', `引文没有逐字命中新版原文：「${q.slice(0, 32)}…」`]);
        }
      }
    }

    /* ---- 关 2a：年份 = 官方现行版 ---- */
    const slug = c.url?.match(/uspreventiveservicestaskforce\.org\/uspstf\/recommendation\/([a-z-]+)/)?.[1];
    const official = officialYears[slug || c.url];
    if (!official) {
      reasons.push(['year', '巡检报告里没有这条来源的官方现行版年份，不能确认新版']);
    } else if (String(official) !== String(c.year)) {
      reasons.push(['year', `候选年份 ${c.year} ≠ 官方现行版 ${official}`]);
    }

    /* ---- 关 2b：判定数字必须与原规则一致（数字变了要人改规则） ---- */
    const ruleNums = rule ? decisionNumbersOf(rule) : [];
    const candNums = (c.decisionNumbers || []).map((n) => String(Number(n)));
    if (!candNums.length) {
      reasons.push(['number', '候选未声明 decisionNumbers，机器无法核对判定数字']);
    } else if (ruleNums.join(',') !== [...candNums].sort((a, b) => Number(a) - Number(b)).join(',')) {
      reasons.push(['number', `规则判定数字 ${ruleNums.join('/')} ≠ 候选 ${candNums.join('/')}；数字变化须人工改规则后重新起草`]);
    } else if (text) {
      const flat = squash(text);
      for (const n of candNums) {
        if (!hasNumber(flat, n)) {
          reasons.push(['number', `新版原文里找不到判定数字 ${n}`]);
        }
      }
    }

    const fp = candidateFingerprint(c);

    /* ---- 任一静态关失败：保持降级，并清空连续计数 ---- */
    if (reasons.length) {
      nextStreak[key] = {
        fingerprint: fp, passes: 0, lastSeen: today,
        lastBlocked: reasons.map(([, r]) => r),
      };
      for (const [gate, reason] of reasons) {
        blocked.push({ ruleId: c.ruleId, url: c.url, gate, reason });
      }
      continue;
    }

    /* ---- 关 3（前半）：连续两次同一候选 ---- */
    const prev = nextStreak[key];
    const passes = prev && prev.fingerprint === fp ? (prev.passes || 0) + 1 : 1;
    nextStreak[key] = { fingerprint: fp, passes, lastSeen: today };
    if (passes < REQUIRED_PASSES) {
      blocked.push({
        ruleId: c.ruleId, url: c.url, gate: 'streak',
        reason: `同一候选连续通过 ${passes}/${REQUIRED_PASSES} 次巡检，本次不升级`,
      });
      continue;
    }

    /* ---- 三关全过 + 连续两次一致 → 生成动作 ----
     * 注意：这里只产出计划；写文件、跑全量测试、开 PR 都在 upgrade-apply.mjs。
     * 测试若红，执行层整份回滚，并把 streak 清零。 */
    actions.push({
      type: 'UPGRADE_EVIDENCE',
      ruleId: c.ruleId,
      url: c.url,
      fields: {
        status: 'verified',
        year: String(c.year),
        quotes: [...c.quotes],
        checkedAt: today,
      },
      removeKeys: ['reviewNote'], // 降级时写的"待核实"备注，升级后必须抹掉
      snapshot: {
        url: c.url,
        text,
        sha256: sha256(text),
        chars: text.length,
      },
      key,
      fingerprint: fp,
    });
    // 已放行的候选从 streak 移除：下次 state 关会因为 verified 自动跳过（幂等）
    delete nextStreak[key];
  }

  const summary = {
    candidates: candidates.length,
    ready: actions.length,
    blocked: blocked.length,
    noop: !actions.length,
  };
  return { actions, blocked, summary, nextStreak };
};
