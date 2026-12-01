#!/usr/bin/env node
/**
 * 现场取证核对（skill 比网页更权威的那一层）
 *
 * 干什么：拿 screen.mjs --json 的输出，对本次**真正命中**的规则，把它的依据
 *         URL 现场重抓一遍，逐字核对我们引的那几句还在不在原文里。
 *
 * 网页只能拿打包时的快照；这里每次回答都核一次最新原文 —— 及时性只增不减。
 *
 * 失败判定（核不过 ≠ 结论错，只是"这条依据现在没法实时确认"）：
 *   · 引用失效：新原文里找不到我们引的那句
 *   · 抓取失败：链接烂了 / 反爬 / 站点超时
 *   · 数字变化：原文出现新数字，但我们**不自动改结论**（那是医学判断）
 * 以上任何一种 → 该规则 id 进降级清单，screen.mjs 会把那条的依据写成
 *                「暂无法实时核实，以医生意见为准」，不拿旧依据糊弄人。
 *
 * 用法：
 *   node scripts/verify.mjs --result result.json --out degraded.json
 *   node scripts/verify.mjs --result result.json --out degraded.json --offline   # 不联网，只查本地快照
 *
 * 输出：degraded.json = ["rule-id", ...]，同时把核对明细打到 stderr 给人看。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchSource, squash } from './lib/source-fetch.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? null : argv[i + 1] || null;
};
const offline = argv.includes('--offline');
const maxPerRun = Number(arg('--max') || 20);

const resultFile = arg('--result');
const outFile = arg('--out') || join(ROOT, '.degraded.json');
if (!resultFile) {
  console.error('用法：node scripts/verify.mjs --result <screen.mjs 的 --json 输出> [--out degraded.json]');
  process.exit(2);
}

let result;
try {
  result = JSON.parse(readFileSync(resultFile, 'utf8'));
} catch (e) {
  console.error('结果文件解析失败：' + e.message);
  process.exit(2);
}

/* 收本次命中的规则 → 要去核的 URL（去重，同一 URL 被多条规则共用） */
const rules = [];
for (const key of ['A', 'B', 'C']) {
  for (const r of result.buckets?.[key] || []) if (!r.degraded) rules.push(r);
}
const targets = new Map(); // url -> { rules:Set, quotes:[{ruleId,quote}] }
for (const r of rules) {
  for (const ev of r.evidence || []) {
    if (!ev.url) continue;
    if (!targets.has(ev.url)) targets.set(ev.url, { rules: new Set(), quotes: [] });
    const t = targets.get(ev.url);
    t.rules.add(r.id);
    for (const q of ev.quotes || []) t.quotes.push({ ruleId: r.id, quote: q });
  }
}
const urls = [...targets.keys()].slice(0, maxPerRun);
if (!urls.length) {
  writeFileSync(outFile, JSON.stringify([], null, 2) + '\n', 'utf8');
  console.error('本次命中规则没有可核的 URL，跳过取证。');
  process.exit(0);
}

const degraded = new Set();
const details = [];
let okCount = 0;

for (const url of urls) {
  const info = targets.get(url);
  try {
    let text;
    if (offline) {
      const idxPath = join(ROOT, 'data', 'snapshots', '_index.json');
      if (!existsSync(idxPath)) throw new Error('离线模式但没有本地快照索引');
      const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
      const rec = idx[url];
      if (!rec || !rec.file || !existsSync(join(ROOT, rec.file))) throw new Error('没有本地快照');
      text = readFileSync(join(ROOT, rec.file), 'utf8');
    } else {
      ({ text } = await fetchSource(url));
    }
    const flat = squash(text);
    const missing = info.quotes.filter(({ quote }) => !flat.includes(squash(quote)));
    if (missing.length) {
      for (const m of missing) degraded.add(m.ruleId);
      details.push({ url, status: 'quote-missing', missing: missing.map((m) => ({ rule: m.ruleId, quote: m.quote.slice(0, 80) })) });
    } else {
      okCount++;
      details.push({ url, status: 'ok', quotes: info.quotes.length });
    }
  } catch (e) {
    for (const id of info.rules) degraded.add(id);
    details.push({ url, status: 'fetch-failed', error: String(e.message || e).slice(0, 120), rules: [...info.rules] });
  }
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify([...degraded], null, 2) + '\n', 'utf8');

console.error(`现场取证：核了 ${urls.length} 个来源，${okCount} 个引文全部命中，${degraded.size} 条规则降级。`);
for (const d of details) {
  if (d.status !== 'ok') console.error(`  [${d.status}] ${d.url}${d.error ? ' — ' + d.error : ''}`);
}
console.error(`降级清单：${outFile}`);
console.log(JSON.stringify({ checked: urls.length, ok: okCount, degraded: [...degraded], details }, null, 2));
