#!/usr/bin/env node
/**
 * 把 skill/dist 打成可分发的 zip（howtocheckup-skill.zip）。
 * 先跑 build-skill.mjs 生成 dist，再跑本脚本打包。
 *
 * 用法：node scripts/pack-skill.mjs [--out <路径>]
 */
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DIST = join(ROOT, 'skill', 'dist');
const argOut = process.argv.indexOf('--out');
const OUT = argOut > -1 ? resolve(process.argv[argOut + 1]) : join(ROOT, 'skill', 'howtocheckup-skill.zip');

if (!existsSync(DIST)) {
  console.error('找不到 skill/dist，请先运行 node scripts/build-skill.mjs');
  process.exit(1);
}

// 收集所有文件
function walk(dir, base = dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, base, acc);
    else acc.push(p);
  }
  return acc;
}
const files = walk(DIST);

// 用系统 zip（避免新增依赖）；python 兜底
try {
  execFileSync('zip', ['-q', '-r', OUT, '.'], { cwd: DIST, stdio: 'inherit' });
} catch {
  // python 兜底：写一个临时脚本按相对路径入包
  const py = join(HERE, '.tmp-zip.py');
  writeFileSync(py, [
    'import sys, zipfile, os',
    'root, out = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:',
    '    for dp,_,fs in os.walk(root):',
    '        for f in fs:',
    '            p=os.path.join(dp,f); z.write(p, os.path.relpath(p,root))',
  ].join('\n'));
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', [py, DIST, OUT], { stdio: 'inherit' });
}
console.log(`已打包：${OUT}（${files.length} 个文件）`);
