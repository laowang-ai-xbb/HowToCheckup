#!/usr/bin/env node
/**
 * 机器升级门禁 · 执行层
 *
 * 干什么（每周一巡检之后跑）：
 *   1. 读 data/upgrade-candidates.json（AI 起草的候选引文；没有候选就安静退出，不联网不改动）；
 *   2. 抓候选来源的新版原文 + 官方现行版年份（自包含，不依赖巡检 artifact）；
 *   3. 交给 scripts/lib/upgrade-decide.mjs 出计划（三关 + 连续两次一致）；
 *   4. 计划非空：写原文快照 + 按白名单改 rules.json + 把连续计数落盘；
 *   5. 跑 test:logic；全绿才留下，红了整份回滚（规则/快照/计数一起退回去）；
 *   6. --pr：产品改动（规则+快照）走机器人 PR 留痕可回退；只有计数变化时直接推 main。
 *
 * 安全边界（和降级链路对称，方向相反所以更严）：
 *   - 机器绝不编造引文：引文只从候选文件来，且必须逐字命中新版原文；
 *   - 判定数字一个不动：数字和原规则对不上就直接拒绝，交回人改规则；
 *   - 白名单之外一个字段不写：status/year/quotes/checkedAt，四个，没有第五个；
 *   - 测试红了整份回滚，绝不留一个红的仓库在 main 上。
 *
 * 用法：
 *   node scripts/upgrade-apply.mjs                      # 本地演练：改文件+跑测试，不提交
 *   node scripts/upgrade-apply.mjs --dry-run            # 只打印计划，不写任何文件
 *   node scripts/upgrade-apply.mjs --fixture=f.json     # 线下验证：用本地 JSON 代替联网抓取
 *   node scripts/upgrade-apply.mjs --commit --pr        # CI：产品改动走 PR，计数直接推
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fetchSource, shortHash } from './lib/source-fetch.mjs';
import {
  parseAbList, extractDatePublished, maxPatternYear,
} from './lib/year-sentinel.mjs';
import { decideUpgrade, UPGRADE_WRITABLE } from './lib/upgrade-decide.mjs';

const argv = process.argv.slice(2);
const arg = (name) => (argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1] || '';
const dryRun = argv.includes('--dry-run');
const doCommit = argv.includes('--commit');
const doPr = argv.includes('--pr');
const fixturePath = arg('fixture');

const CANDIDATES = 'data/upgrade-candidates.json';
const STREAK = 'data/upgrade-streak.json';
const RULES = 'data/rules.json';
const INDEX = 'data/snapshots/_index.json';
const YEAR_WATCH = 'data/year-watch.json';
const AB_URL = 'https://www.uspreventiveservicestaskforce.org/uspstf/recommendation-topics/uspstf-a-and-b-recommendations';
const TOPIC = (slug) => `https://www.uspreventiveservicestaskforce.org/uspstf/recommendation/${slug}`;
const today = new Date().toISOString().slice(0, 10);

const loadJson = (path, fallback) => {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
};

if (!existsSync(CANDIDATES)) {
  console.log('没有候选文件 data/upgrade-candidates.json —— 升级门禁不产生任何改动。');
  process.exit(0);
}
const proposalDoc = loadJson(CANDIDATES, {});
const candidates = Array.isArray(proposalDoc.candidates) ? proposalDoc.candidates : [];
if (!candidates.length) {
  console.log('候选列表为空 —— 升级门禁待命（AI 起草候选后才会动手）。');
  process.exit(0);
}

/* ---------- 1) 抓新版原文 + 官方现行版年份 ---------- */
const fixture = fixturePath ? loadJson(fixturePath, {}) : null;
const newTexts = fixture?.newTexts ? { ...fixture.newTexts } : {};
const officialYears = fixture?.officialYears ? { ...fixture.officialYears } : {};

const grab = async (url) => {
  try { return (await fetchSource(url)).text; } catch (e) {
    console.warn(`  抓取失败：${url}（${String(e.message || e).slice(0, 100)}）`);
    return '';
  }
};

if (!fixture) {
  // USPSTF A&B 清单页抓一次，覆盖所有 A/B 主题
  const abText = await grab(AB_URL);
  if (abText) Object.assign(officialYears, parseAbList(abText));

  const yearWatch = loadJson(YEAR_WATCH, { sources: [] });
  const patternOf = new Map((yearWatch.sources || []).map((s) => [s.url, s.pattern]));
  for (const c of candidates) {
    if (!c.url) continue;
    if (!newTexts[c.url]) newTexts[c.url] = await grab(c.url);
    const slug = c.url.match(/uspreventiveservicestaskforce\.org\/uspstf\/recommendation\/([a-z-]+)/)?.[1];
    if (slug) {
      if (!officialYears[slug]) {
        const iso = extractDatePublished(await grab(TOPIC(slug)));
        if (iso) officialYears[slug] = iso.slice(0, 4);
      }
    } else {
      const pattern = patternOf.get(c.url);
      if (pattern && newTexts[c.url] && !officialYears[c.url]) {
        const y = maxPatternYear(newTexts[c.url], pattern);
        if (y) officialYears[c.url] = y;
      }
    }
  }
}

/* ---------- 2) 决策 ---------- */
const rulesDoc = loadJson(RULES, { rules: [] });
const rules = rulesDoc.rules || rulesDoc;
const streak = loadJson(STREAK, {});
const { actions, blocked, summary, nextStreak } = decideUpgrade({
  candidates, rules, newTexts, officialYears, streak, today,
});

console.log(`升级门禁：候选 ${summary.candidates} / 放行 ${summary.ready} / 拦截 ${summary.blocked}`);
for (const b of blocked) {
  console.log(`  ✗ ${b.ruleId} [${b.gate}] ${b.reason}`);
}
for (const a of actions) {
  console.log(`  ✓ ${a.ruleId} ${a.url} → verified（指纹 ${a.fingerprint}）`);
}
if (dryRun) {
  console.log('\n--dry-run：不写任何文件。');
  process.exit(0);
}

/* ---------- 3) 备份：任何写入前留住原文件，失败整份回滚 ---------- */
const backups = new Map();
const backup = (path) => {
  if (backups.has(path)) return;
  backups.set(path, existsSync(path) ? readFileSync(path, 'utf8') : null);
};
const rollback = () => {
  for (const [path, orig] of backups) {
    if (orig === null) { try { rmSync(path); } catch { /* 原本就不存在 */ } }
    else writeFileSync(path, orig, 'utf8');
  }
};

/* ---------- 4) 写入：快照 + 规则 + 连续计数 ---------- */
const touchedFiles = [];
if (actions.length) {
  backup(RULES);
  backup(INDEX);
  const doc = JSON.parse(readFileSync(RULES, 'utf8'));
  const list = doc.rules || doc;
  const index = loadJson(INDEX, {});
  for (const a of actions) {
    // 快照：新引文要能在仓库原文里逐字核到，否则 validate 会拦
    const file = `data/snapshots/${shortHash(a.url)}.txt`;
    backup(file);
    writeFileSync(file, a.snapshot.text, 'utf8');
    touchedFiles.push(file);
    index[a.url] = {
      file,
      fetchedAt: today,
      sha256: a.snapshot.sha256,
      chars: a.snapshot.chars,
      contentType: 'text/plain; charset=utf-8',
      usedBy: index[a.url]?.usedBy || [],
    };
    const rule = list.find((r) => r.id === a.ruleId);
    const ev = rule?.evidence?.find((e) => e.url === a.url);
    if (!ev) throw new Error(`写入时找不到 ${a.ruleId} 的 ${a.url} —— 规则被并发改动，整份回滚`);
    for (const [k, v] of Object.entries(a.fields)) {
      // 白名单兜底：decide 万一多给字段，这里也只认那四个
      if (UPGRADE_WRITABLE.evidence.includes(k)) ev[k] = v;
    }
    for (const k of a.removeKeys || []) delete ev[k];
  }
  mkdirSync(dirname(INDEX), { recursive: true });
  writeFileSync(INDEX, JSON.stringify(index, null, 2) + '\n', 'utf8');
  writeFileSync(RULES, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  touchedFiles.push(INDEX, RULES);
}

// 连续计数：即使本次没放行也要记（第一次通过是第二次的前提）
if (JSON.stringify(nextStreak) !== JSON.stringify(streak)) {
  backup(STREAK);
  writeFileSync(STREAK, JSON.stringify(nextStreak, null, 2) + '\n', 'utf8');
  touchedFiles.push(STREAK);
}

if (!touchedFiles.length) {
  console.log('全部已是最新/尚无候选进展（幂等），不跑测试、不提交。');
  process.exit(0);
}

/* 只有连续计数变化（还没有产品改动）时，不需要跑测试门禁：
 * 计数是"这次巡检通过了第一关"的备忘录，不是产品行为变化；
 * 跑全量测试只会让无关的红把计数清掉，导致两周永远攒不满。
 * 而且第一条已通过、第二条放行的节奏必须跨两次巡检 —— 第一次只落计数就收工。 */
const productTouched = touchedFiles.some((f) => f !== STREAK);
if (!productTouched) {
  backup(STREAK);
  if (doCommit) {
    try {
      execFileSync('git', ['add', STREAK], { stdio: 'inherit' });
      execFileSync('git', ['commit', '-m', `chore(auto): 升级门禁连续计数 ${today}`], { stdio: 'inherit' });
      execFileSync('git', ['push', 'origin', `HEAD:main`], { stdio: 'inherit' });
      console.log('连续计数已落盘并推送（没有产品改动，不跑全量测试）。');
    } catch (e) {
      console.error('计数提交失败（改动仍在工作区）：', e.message);
      process.exit(1);
    }
  } else {
    console.log('连续计数已落盘（本地演练，未提交）。');
  }
  process.exit(0);
}

/* ---------- 5) 门禁：全量测试，绿了才留下 ---------- */
let testOk = true;
try {
  // 走 shell：Windows 下 npm 是 .cmd，execFileSync 直接调会拿到 status=null。
  execSync('npm run test:logic', { stdio: 'inherit', env: process.env });
} catch {
  testOk = false;
}
if (!testOk) {
  // 测试红：计数也要退回 0，否则下次会带着一次"假通过"攒到两次
  const reset = { ...streak };
  for (const a of actions) {
    reset[a.key] = { fingerprint: a.fingerprint, passes: 0, lastSeen: today, lastBlocked: ['全量测试未通过，已回滚'] };
  }
  if (actions.length || JSON.stringify(reset) !== JSON.stringify(streak)) {
    if (existsSync(STREAK)) writeFileSync(STREAK, JSON.stringify(reset, null, 2) + '\n', 'utf8');
  }
  rollback();
  console.error('全量测试未通过 —— 已回滚规则/快照/计数，仓库保持原样。');
  process.exit(1);
}
console.log('全量测试通过，改动保留。');

/* ---------- 6) 提交：产品改动走 PR，计数直接推 ---------- */
if (doCommit) {
  try {
    if (actions.length && doPr) {
      const branch = `bot/upgrade-${today.replace(/-/g, '')}`;
      execFileSync('git', ['checkout', '-b', branch], { stdio: 'inherit' });
      const productFiles = touchedFiles.filter((f) => f !== STREAK);
      execFileSync('git', ['add', ...productFiles], { stdio: 'inherit' });
      const title = `chore(auto): 升级门禁放行 ${actions.length} 条依据（${today}）`;
      const body = [
        '机器升级门禁：三关全过 + 连续两次巡检一致，自动放行。',
        '',
        `候选 ${summary.candidates} / 放行 ${summary.ready} / 拦截 ${summary.blocked}`,
        '',
        '| 规则 | 来源 | 指纹 |',
        '|---|---|---|',
        ...actions.map((a) => `| ${a.ruleId} | ${a.url} | ${a.fingerprint} |`),
        '',
        '守卫：引文逐字命中新版原文；年份=官方现行版；判定数字与原规则一致；test:logic 全绿。',
        '',
        '回退：直接 revert 本 PR 的合并提交即可；依据会回到 stale（待核实），不会留下错误的 verified。',
      ].join('\n');
      execFileSync('git', ['commit', '-m', title], { stdio: 'inherit' });
      execFileSync('git', ['push', '-u', 'origin', branch], { stdio: 'inherit' });
      execFileSync('gh', ['pr', 'create', '--base', 'main', '--head', branch,
        '--title', title, '--body', body], { stdio: 'inherit' });
      // 计数文件不进 PR：它必须在 main 上，下周才读得到"已经通过一次"
      if (touchedFiles.includes(STREAK)) {
        execFileSync('git', ['checkout', 'main'], { stdio: 'inherit' });
        execFileSync('git', ['add', STREAK], { stdio: 'inherit' });
        execFileSync('git', ['commit', '-m', `chore(auto): 升级门禁连续计数 ${today}`], { stdio: 'inherit' });
        execFileSync('git', ['push', 'origin', 'HEAD:main'], { stdio: 'inherit' });
      }
    } else {
      execFileSync('git', ['add', ...touchedFiles], { stdio: 'inherit' });
      const msg = actions.length
        ? `chore(auto): 升级门禁放行 ${actions.length} 条依据（${today}）`
        : `chore(auto): 升级门禁连续计数 ${today}`;
      execFileSync('git', ['commit', '-m', msg], { stdio: 'inherit' });
      execFileSync('git', ['push', 'origin', 'HEAD:main'], { stdio: 'inherit' });
    }
    console.log('已提交。');
  } catch (e) {
    console.error('提交失败（测试已通过，改动仍在工作区）：', e.message);
    process.exit(1);
  }
}
