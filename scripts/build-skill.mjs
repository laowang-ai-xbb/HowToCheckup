#!/usr/bin/env node
/**
 * 从仓库根生成可分发的 skill 包（唯一数据源）。
 *
 * 为什么要生成、不直接提交：
 *   判定引擎（src/engine.js）和规则数据（data/*.json）是网页与 skill 共用的唯一真相。
 *   如果 skill 里再存一份，两边迟早漂移 —— 网页说该做、对话说不用做，在医疗内容上致命。
 *   所以 skill 目录只提交「不随数据变」的壳（SKILL.md / references / screen.mjs / verify.mjs），
 *   引擎链和数据在每次构建时从根复制过来，并改写 import 路径。
 *
 * 用法：
 *   node scripts/build-skill.mjs              # 生成到 skill/dist
 *   node scripts/build-skill.mjs --check      # 校验 skill/dist 与根是否一致，不写文件
 *
 * 产物结构（skill/dist/）就是可直接解压使用的 howtocheckup-skill。
 */
import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SKILL = join(ROOT, 'skill');
const OUT = join(SKILL, 'dist');
const checkOnly = process.argv.includes('--check');

// 从根复制到 skill 引擎链文件：源(相对根) -> 目标(相对 skill/dist/scripts/lib)
const ENGINE_FILES = [
  ['src/engine.js', 'scripts/lib/engine.js'],
  ['scripts/lib/match.mjs', 'scripts/lib/match.mjs'],
  ['scripts/lib/safety.mjs', 'scripts/lib/safety.mjs'],
  ['scripts/lib/facts.mjs', 'scripts/lib/facts.mjs'],
];

// 从根复制到 skill 的数据文件：源 -> data/。
// rules/catalog/vaccines/egg 都是判定与文案的真相源，必须与根一致；
// attribution.json 与 inputs.schema.json 是 skill 专属固定文件，已随壳提交，不在这里覆盖。
const DATA_FILES = ['rules.json', 'catalog.json', 'vaccines.json', 'egg.json'];

// engine.js 复制后需要改写的 import 路径（根布局 -> skill 布局）
const IMPORT_REWRITES = [
  ["from '../data/", "from '../../data/"],
  ["from '../scripts/lib/match.mjs'", "from './match.mjs'"],
  ["from '../scripts/lib/safety.mjs'", "from './safety.mjs'"],
];

function rewriteImports(src) {
  let out = src;
  for (const [from, to] of IMPORT_REWRITES) out = out.split(from).join(to);
  return out;
}

function normalNewlines(s) {
  return s.replace(/\r\n/g, '\n');
}

// 收集「期望内容」：目标相对路径 -> 文本（null 表示二进制/目录，直接复制）
function expected() {
  const files = new Map();
  for (const [srcRel, dstRel] of ENGINE_FILES) {
    const text = readFileSync(join(ROOT, srcRel), 'utf8');
    files.set('scripts/lib/' + dstRel.split('scripts/lib/')[1], rewriteImports(normalNewlines(text)));
  }
  for (const name of DATA_FILES) {
    files.set('data/' + name, readFileSync(join(ROOT, 'data', name), 'utf8'));
  }
  return files;
}

let problems = 0;
const exp = expected();

if (checkOnly) {
  for (const [rel, want] of exp) {
    const p = join(OUT, rel);
    if (!existsSync(p)) {
      console.error('缺失:', rel);
      problems++;
      continue;
    }
    const got = normalNewlines(readFileSync(p, 'utf8'));
    if (got !== want) {
      console.error('漂移:', rel, '(dist 内容与根不一致，需重新 build-skill)');
      problems++;
    }
  }
  if (problems) {
    console.error(`\n同源校验失败：${problems} 处不一致。`);
    process.exit(1);
  }
  console.log(`同源校验通过：${exp.size} 个生成文件与根一致。`);
  process.exit(0);
}

// 生成：先清空 dist，复制固定壳，再写生成文件
if (existsSync(OUT)) rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
// 逐个复制 skill 顶层的固定条目，显式排除 dist 与生成器本身
for (const name of readdirSync(SKILL)) {
  if (name === 'dist' || name === 'build-skill.mjs' || name.endsWith('.zip')) continue;
  cpSync(join(SKILL, name), join(OUT, name), { recursive: true });
}
for (const [rel, content] of exp) {
  const p = join(OUT, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content, 'utf8');
}

// 自检：生成完立刻校验一次
let bad = 0;
for (const [rel, want] of exp) {
  const got = normalNewlines(readFileSync(join(OUT, rel), 'utf8'));
  if (got !== want) { console.error('生成后自检失败:', rel); bad++; }
}
if (bad) { console.error('生成失败'); process.exit(1); }

console.log(`已生成 skill/dist（${exp.size} 个文件由根同步，判定与网页同源）。`);
console.log('下一步：node scripts/pack-skill.mjs 打包。');
