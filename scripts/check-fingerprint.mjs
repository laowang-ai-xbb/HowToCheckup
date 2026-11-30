#!/usr/bin/env node
/**
 * 指纹校验：确认构建标识真的进了产物。
 *
 * 为什么需要这一条：指纹只有「被编进 dist」才有用。一旦有人重构 main.js 时
 * 顺手删掉那一行，产物里就没有标识了 —— 页面照常工作，测试全绿，
 * 等到真要证明"这份代码是我写的"那天才发现没留下来。
 *
 * 用法：node scripts/check-fingerprint.mjs（dist 不存在时只校验源码，不报错）
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const out = [];
const ok = (n, x = '') => out.push(`ok   ${n}${x ? ' — ' + x : ''}`);
const bad = (n, x = '') => out.push(`FAIL ${n}${x ? ' — ' + x : ''}`);

const fp = JSON.parse(readFileSync('data/fingerprint.json', 'utf8'));
const main = readFileSync('src/main.js', 'utf8');

if (!/^tjzn-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/.test(fp.id || '')) bad('fingerprint.json 的 id 格式', fp.id);
else ok('fingerprint.json 的 id 格式', fp.id);

if (!/import fp from '\.\.\/data\/fingerprint\.json'/.test(main)) bad('main.js 没有引入 fingerprint.json');
else ok('main.js 引入了 fingerprint.json');

if (!/dataset\.v = fp\.id/.test(main)) bad('main.js 没有把 id 写进 html[data-v]');
else ok('main.js 把 id 写进 html[data-v]');

const canaries = fp.canaries || [];
if (canaries.length < 3) bad('埋点少于 3 处', String(canaries.length));
else ok('埋点登记齐全', `${canaries.length} 处`);

/* 以前只数个数，登记项写成什么都能过。
 * 注意：sha256_16 是"埋点明文"的哈希，明文按设计存在仓库外，
 * 所以本地/CI 没法重算哈希值 —— 不要假装校验了。
 * 能在这里查的是：file 指向真实存在的源码文件、哈希字段是 16 位小写十六进制。
 * 这样至少能挡住"登记项被删空/写歪"这种让指纹名存实亡的改动。 */
const canaryProblems = [];
for (const c of canaries) {
  if (!c || typeof c !== 'object') { canaryProblems.push('登记项不是对象'); continue; }
  if (typeof c.file !== 'string' || !/^[\w./-]+\.(?:js|mjs|css|html)$/.test(c.file) || !existsSync(c.file)) {
    canaryProblems.push(`file 非法或不存在：${String(c.file)}`);
  }
  if (!/^[0-9a-f]{16}$/.test(c.sha256_16 || '')) {
    canaryProblems.push(`sha256_16 格式非法：${String(c.file)}`);
  }
}
if (canaryProblems.length) bad('埋点登记有效性', canaryProblems.join('；'));
else ok('埋点登记有效性', `${canaries.length} 处 file 存在、哈希字段格式合法（明文在仓库外，无法本地重算）`);

/* dist 不存在（还没构建）就跳过产物校验 —— 这不是失败，是"还没到那一步" */
const dir = 'dist/assets';
if (!existsSync(dir)) {
  ok('产物校验', 'dist 还没构建，跳过');
} else {
  const js = readdirSync(dir).filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  if (!js.includes(fp.id)) bad('构建产物里找不到构建标识', fp.id);
  else ok('构建产物里能找到构建标识', fp.id);
}

console.log(out.join('\n'));
const failed = out.filter((l) => l.startsWith('FAIL')).length;
console.log(`\n${out.length - failed}/${out.length} 通过`);
if (failed) process.exit(1);
