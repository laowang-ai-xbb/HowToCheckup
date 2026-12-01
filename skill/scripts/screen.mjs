#!/usr/bin/env node
/**
 * 体检清单判定（skill 的唯一判定入口）
 *
 * 铁律：这个文件是唯一会跑规则的地方。AI 只负责把用户的话翻译成画像 JSON，
 *       然后把画像交给本脚本 —— 绝不允许 AI 自己推演"该做什么检查"。
 *
 * 判定引擎、规则库、匹配器与网页产品 health-screening-guide 完全同源
 * （打包时从那个仓库复制过来），所以 skill 与网页的结果不可能分裂。
 *
 * 用法：
 *   node scripts/screen.mjs --profile '{"age":52,"gender":"male","smoking":"yes"}'
 *   node scripts/screen.mjs --profile-file profile.json
 *   echo '{...}' | node scripts/screen.mjs
 *   node scripts/screen.mjs --profile '{...}' --json          # 机器可读（给 verify.mjs）
 *
 * 输出：A（建议做）/ B（看情况）/ C（不用做）三档，每条带依据条数与来源机构，
 *       末尾自动附署名行与免责声明（来自 data/attribution.json，不是 AI 写的）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, itemNames, ruleLabel, mutexNotes, upcoming, emptyProfile } from './lib/engine.js';
import { eggFor } from './lib/egg.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, '..', 'data');
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? null : argv[i + 1] || null;
};
const wantJson = argv.includes('--json');

/* ---------- 读画像 ---------- */
let profile;
const inline = arg('--profile');
const file = arg('--profile-file');
try {
  if (inline) profile = JSON.parse(inline);
  else if (file) profile = JSON.parse(readFileSync(file, 'utf8'));
  else {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) throw new Error('没有画像：用 --profile、--profile-file 或管道传入 JSON');
    profile = JSON.parse(text);
  }
} catch (e) {
  console.error('画像解析失败：' + e.message);
  process.exit(2);
}

/* 与产品同一份空画像合并：没答的字段用合法的"未答"值，不把 undefined 带进匹配 */
profile = { ...emptyProfile(), ...profile, age: Number(profile.age) || null };
if (!profile.age) {
  console.error('画像缺 age（年龄必填，且必须是 18 以上的数字）');
  process.exit(2);
}

/* ---------- 判定 ---------- */
const buckets = evaluate(profile);
const mutex = mutexNotes(buckets);
const soon = upcoming(profile, buckets);

/* ---------- 降级标记 ----------
 * verify.mjs 会把现场核对不过的规则 id 写进一个降级清单文件。
 * 有降级时，那条结论照常展示项目名，但依据一句改成"暂无法实时核实"，
 * 不让用户以为刚核过。没有降级文件时按原样输出。 */
const degradeFile = arg('--degraded');
let degraded = new Set();
if (degradeFile && existsSync(degradeFile)) {
  try {
    const d = JSON.parse(readFileSync(degradeFile, 'utf8'));
    degraded = new Set(Array.isArray(d) ? d : d.rules || []);
  } catch { /* 降级文件坏了就当没有，不影响判定 */ }
}

/* ---------- 署名 ---------- */
const attr = JSON.parse(readFileSync(join(DATA, 'attribution.json'), 'utf8'));
const signLine = attr.line.replace('{author}', attr.author);

const names = (rule) => (rule.shownIds || rule.catalogIds || []).map((id) => {
  try {
    const cat = JSON.parse(readFileSync(join(DATA, 'catalog.json'), 'utf8'));
    return cat.items.find((i) => i.id === id)?.name;
  } catch { return null; }
}).filter(Boolean);

const catAll = JSON.parse(readFileSync(join(DATA, 'catalog.json'), 'utf8')).items;
const nameOf = (id) => catAll.find((i) => i.id === id)?.name;

/* ---------- 渲染 ---------- */
const LEVELS = [
  ['A', '建议做'],
  ['B', '看你的情况'],
  ['C', '不用做'],
];
const lines = [];
lines.push(`# 体检清单 · ${profile.age} 岁${profile.gender === 'female' ? '女' : profile.gender === 'male' ? '男' : ''}`);
lines.push('');

for (const [key, label] of LEVELS) {
  const rules = buckets[key].filter((r) => !r.hidden);
  lines.push(`## ${label}（${rules.length} 条）`);
  if (!rules.length) {
    lines.push('（本档没有命中项）');
  } else {
    for (const r of rules) {
      const items = (r.shownIds || r.catalogIds || []).map(nameOf).filter(Boolean);
      const what = items.length ? items.join('、') : ruleLabel(r);
      const evCount = (r.evidence || []).length;
      const evOrgs = [...new Set((r.evidence || []).map((e) => e.org).filter(Boolean))].slice(0, 2).join('；');
      const basis = degraded.has(r.id)
        ? '依据暂无法实时核实（请以医生意见为准）'
        : evCount ? `依据 ${evCount} 条${evOrgs ? '：' + evOrgs : ''}` : '';
      lines.push(`- **${what}**${basis ? ' — ' + basis : ''}`);
      const note = mutex.get(r.id);
      if (note) lines.push(`  - ${note}`);
      const say = r.say || r.note || r.summary;
      if (say) lines.push(`  - ${say}`);
    }
  }
  lines.push('');
}

if (soon.length) {
  lines.push('## 再过几年可能加');
  for (const { rule, gap } of soon.slice(0, 6)) {
    const items = (rule.shownIds || []).map(nameOf).filter(Boolean);
    lines.push(`- ${gap} 年后：${items.join('、') || ruleLabel(rule)}`);
  }
  lines.push('');
}

/* 病友彩蛋：命中癌症/阿尔茨海默/心脏病（自己或家人）时给一句祝福。
 * 它不参与判定、不放免责小字（老板两次确认那行小字一个字不留），
 * 原话与落款全部来自 data/egg.json，脚本原样输出，AI 不许改写或补话。 */
const egg = eggFor(profile);
if (egg) {
  lines.push('---');
  lines.push(egg.zh);
  lines.push(`—— ${egg.sign}`);
  lines.push(`（${egg.wish}）`);
}

lines.push('---');
lines.push(signLine);
lines.push(attr.disclaimer);

const text = lines.join('\n');

if (wantJson) {
  const out = {
    profile,
    counts: { A: buckets.A.length, B: buckets.B.length, C: buckets.C.length },
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, rs]) => [
      k, rs.filter((r) => !r.hidden).map((r) => ({
        id: r.id,
        label: ruleLabel(r),
        items: (r.shownIds || r.catalogIds || []).map(nameOf).filter(Boolean),
        evidence: (r.evidence || []).map((e) => ({ org: e.org, url: e.url, quotes: e.quotes || [], year: e.year, grade: e.grade })),
        degraded: degraded.has(r.id),
        mutex: mutex.get(r.id) || null,
      })),
    ])),
    soon: soon.map(({ rule, gap }) => ({ gap, id: rule.id, items: (rule.shownIds || []).map(nameOf).filter(Boolean) })),
    degraded: [...degraded],
    egg: egg ? { zh: egg.zh, sign: egg.sign, wish: egg.wish, forFamily: egg.forFamily } : null,
    signLine,
    disclaimer: attr.disclaimer,
  };
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(text);
}
