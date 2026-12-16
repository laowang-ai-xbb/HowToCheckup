#!/usr/bin/env node
/**
 * 无障碍树导出（Accessibility.getFullAXTree，Chrome DevTools Protocol，无第三方依赖）。
 *
 * 用途：
 *   1. AI 代理阅读：无障碍树是浏览器为"辅助技术"计算的语义结构（角色、名称、状态），
 *      比原始 DOM 更接近"这段内容是什么、能不能点、当前是什么状态"。
 *      代理拿到本脚本的输出，等于拿到一份标准化的页面语义地图，不必解析 CSS/DOM 猜交互。
 *   2. 盲人开发者/测试者自查：树中每个节点都带 role + name + 状态，
 *      可直接转成文本给读屏或转喻工具消费。
 *
 * 覆盖的应用状态（与 tests/browser-check.mjs 相同的驱动方式）：
 *   home     首页（年龄/性别输入）
 *   quiz     第 3 题（吸烟题，代表性单选题）
 *   result   结果页（一份 45 岁男性画像的完整清单）
 *   evidence 依据说明页（e.html 静态页）
 *
 * 用法：
 *   npm run a11y:tree                 # 先构建，再预览服务器上抓取四份树
 *   BASE=http://127.0.0.1:5173 npm run a11y:tree   # 打 dev server
 *   NO_BUILD=1 npm run a11y:tree      # 跳过构建（已有产物时）
 *
 * 输出：
 *   docs/a11y-tree-<view>.json   机器可读：完整 CDP 节点数组（含 ignored 节点，便于调试）
 *   docs/a11y-tree-<view>.txt    人/代理可读：缩进文本树（role name 关键状态）
 *   docs/a11y-tree-summary.md    汇总：四棵树的节点数、可交互元素清单、可疑项统计
 */
import { spawn, execSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:4173';
const PORT = 9339;
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'docs');

if (!process.env.BASE && !process.env.NO_BUILD) {
  execSync('npm run build', { stdio: 'inherit', cwd: ROOT });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 结果页需要一个真实画像。使用与 tests/browser-check.mjs 相同风格的 45 岁男性画像
 * （吸烟、家族史阳性），足以让 A/B/C 三档都有内容，树结构最具代表性。 */
const DEMO_PROFILE = {
  age: 45,
  gender: 'male',
  smoking: 'quit',
  packYears: 20,
  smokingQuitYears: 'lt5',
  familyHistory: 'yes',
  pastHistory: 'no',
  hpStatus: 'unknown',
  alcohol: 'no',
  secondhand: 'declined',
  occupationDust: 'no',
  bodyMode: 'bmi',
  bodyHeight: 172,
  bodyWeight: 70,
  bodyWaist: 0,
};

const b64url = (obj) =>
  Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  '--disable-dev-shm-usage', '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + (process.env.TMP || '/tmp') + '/a11y-tree-profile',
  'about:blank',
], { stdio: 'ignore' });

let ws;
let seq = 0;
const pending = new Map();

const send = (method, params = {}) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); rej(new Error('CDP 超时: ' + method)); }
    }, 40000);
    pending.set(id, { res, rej, timer });
  });
};

/** 语义行格式化：role + name + 关键状态，一行一个节点 */
const fmtName = (n) => {
  const bits = [];
  if (n.name?.value) bits.push(`"${String(n.name.value).replace(/\s+/g, ' ').slice(0, 80)}"`);
  if (n.value?.value !== undefined && n.value?.value !== '') {
    const v = String(n.value.value).replace(/\s+/g, ' ').slice(0, 60);
    bits.push(`value="${v}"`);
  }
  const flags = [];
  if (n.properties) {
    for (const p of n.properties) {
      if (p.name === 'focusable' && p.value.value) flags.push('focusable');
      if (p.name === 'focused' && p.value.value) flags.push('FOCUSED');
      if (p.name === 'pressed') flags.push(`pressed=${p.value.value}`);
      if (p.name === 'checked') flags.push(`checked=${p.value.value}`);
      if (p.name === 'expanded') flags.push(`expanded=${p.value.value}`);
      if (p.name === 'required' && p.value.value) flags.push('required');
      if (p.name === 'invalid' && p.value.value && p.value.value !== 'false') flags.push(`invalid=${p.value.value}`);
      if (p.name === 'level' && p.value.value) flags.push(`h${p.value.value}`);
      if (p.name === 'disabled' && p.value.value) flags.push('disabled');
      if (p.name === 'url' && p.value.value) flags.push(`→ ${String(p.value.value).slice(0, 70)}`);
    }
  }
  if (n.description?.value) bits.push(`desc:"${String(n.description.value).replace(/\s+/g, ' ').slice(0, 60)}"`);
  return [n.role.value, ...bits, flags.length ? `[${flags.join(' ')}]` : '']
    .filter(Boolean).join(' ');
};

/** CDP 节点数组 → 缩进文本树（节点带 parentId/childIds，重构成层级） */
const buildTextTree = (nodes) => {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const childrenOf = new Map();
  for (const n of nodes) {
    const pid = n.parentId || '';
    if (!childrenOf.has(pid)) childrenOf.set(pid, []);
    childrenOf.get(pid).push(n.nodeId);
  }
  const lines = [];
  const walk = (id, depth) => {
    const n = byId.get(id);
    if (!n) return;
    // ignored 节点是纯视觉/装饰，树文本里跳过（JSON 里保留）
    if (!n.ignored) lines.push(`${'  '.repeat(depth)}- ${fmtName(n)}`);
    for (const cid of childrenOf.get(id) || []) walk(cid, n.ignored ? depth : depth + 1);
  };
  for (const n of nodes) if (!n.parentId) walk(n.nodeId, 0);
  return lines.join('\n');
};

/** 统计可交互元素，供 summary 使用 */
const interactives = (nodes) => nodes
  .filter((n) => !n.ignored && ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'slider', 'tab', 'menuitem'].includes(n.role.value))
  .map((n) => fmtName(n));

try {
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch { /* 端口未就绪 */ }
  }
  if (!target) throw new Error('连不上 Chrome 调试端口');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
    }
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Accessibility.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  mkdirSync(OUT, { recursive: true });

  /** 等待某表达式为真（页面异步渲染需要） */
  const waitFor = async (expr, label, timeout = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      if (r.result?.value) return;
      await sleep(150);
    }
    throw new Error('等待超时：' + label);
  };

  const capture = async (viewName) => {
    const full = await send('Accessibility.getFullAXTree', {});
    const nodes = full.nodes;
    writeFileSync(join(OUT, `a11y-tree-${viewName}.json`), JSON.stringify({
      view: viewName,
      url: (await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true })).result.value,
      capturedAt: new Date().toISOString(),
      nodeCount: nodes.length,
      nodes,
    }, null, 1));
    writeFileSync(join(OUT, `a11y-tree-${viewName}.txt`), buildTextTree(nodes));
    const ints = interactives(nodes);
    writeFileSync(join(OUT, `a11y-tree-${viewName}.interactives.txt`), ints.join('\n'));
    console.log(`[a11y] ${viewName}: ${nodes.length} 节点, ${ints.length} 个可交互元素`);
    return { view: viewName, nodes: nodes.length, interactives: ints.length };
  };

  const results = [];

  // --- 首页 ---
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(1500);
  await waitFor(`!!document.querySelector('#ageHome')`, '首页年龄输入框');
  results.push(await capture('home'));

  // --- 问卷第 3 题（吸烟单选） ---
  await send('Runtime.evaluate', {
    expression: `(() => {
      const inp = document.querySelector('#ageHome');
      inp.value = '45';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-act=sex][data-v=male]').click();
      document.querySelector('[data-act=begin]').click();
    })()`,
    awaitPromise: true,
  });
  await sleep(400);
  // 红旗题不选直接往下，落在「吸烟」单选页 —— 用它抓 radiogroup/radio/aria-checked 语义
  await send('Runtime.evaluate', {
    expression: `document.querySelector('[data-act=multi-next]')?.click()`,
    awaitPromise: true,
  });
  await sleep(700);
  await waitFor(`document.querySelector('.qtitle')?.textContent.includes('吸烟')`, '吸烟单选题面');
  results.push(await capture('quiz'));

  // --- 结果页（带画像的分享链接） ---
  await send('Page.navigate', { url: BASE + '/r.html#p=' + b64url(DEMO_PROFILE) });
  await sleep(2500);
  await waitFor(`!!document.querySelector('.rhead')`, '结果页页头');
  results.push(await capture('result'));

  /* --- 结果页·展开态（2026-12-16 补）：12 月新增的口腔卡/未提项目依据块都是
   * 默认折叠的 details——收起时它们的读屏语义在树里只有一行 summary，
   * 盲人用户展开前后能碰到的东西、AI 代理能读到的东西都要有据可查。 --- */
  await send('Runtime.evaluate', {
    expression: `(() => {
      const open = (sel) => { const d = document.querySelector(sel); if (d && !d.open) d.querySelector('summary')?.click(); };
      open('[data-note=oral]');
      open('.unlisted .ul-src');
      open('[data-note=free-services]');
    })()`,
    awaitPromise: true,
  });
  await sleep(400);
  results.push(await capture('result-open'));

  // --- 结果页·大字模式（读屏用户的常用设置，按钮改口「标准字」也是语义变化） ---
  await send('Runtime.evaluate', {
    expression: `document.querySelector('[data-act=ls]')?.click()`,
    awaitPromise: true,
  });
  await sleep(400);
  await waitFor(`document.documentElement.dataset.ls === 'big'`, '大字模式生效');
  results.push(await capture('result-big'));

  // --- 结果页·分享浮层（点「存成一张图」后的 sheet，含关闭按钮） ---
  await send('Runtime.evaluate', {
    expression: `(() => {
      // 先关大字，回到标准态再开分享层，两个状态不混在一起
      document.querySelector('[data-act=ls]')?.click();
      document.querySelector('[data-act=share-img]')?.click();
    })()`,
    awaitPromise: true,
  });
  await sleep(600);
  await waitFor(`!!document.querySelector('.sheet')`, '分享浮层');
  results.push(await capture('result-sheet'));

  // --- 404 页（边缘路径也要可导航：back to home 链接的名称是否可读） ---
  await send('Page.navigate', { url: BASE + '/404.html' });
  await sleep(1200);
  results.push(await capture('p404'));

  // --- 依据页 ---
  await send('Page.navigate', { url: BASE + '/e.html' });
  await sleep(1500);
  results.push(await capture('evidence'));

  // --- 汇总 ---
  const totalInt = results.reduce((s, r) => s + r.interactives, 0);
  const md = [
    '# 无障碍树快照汇总',
    '',
    `生成时间：${new Date().toISOString()}　BASE：${BASE}`,
    '',
    '| view | 节点数 | 可交互元素 | 文件 |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.view} | ${r.nodes} | ${r.interactives} | a11y-tree-${r.view}.txt / .json |`),
    '',
    `合计 ${totalInt} 个可交互元素。`,
    '',
    '## 给 AI 代理的使用说明',
    '',
    '- `.txt` 是缩进文本树，行格式：`role "名称" [状态]`。role 采用 W3C Core-AAM 标准（heading/button/link/textbox/radiogroup…）。',
    '- `.json` 保留完整 CDP 节点（含 ignored 装饰节点与全部属性），需要精确定位时使用。',
    '- `.interactives.txt` 只列可交互元素（按钮/链接/输入框等），适合快速盘点"这一页能做什么"。',
    '- 树结构与真实 DOM 一一对应；如果某元素在树里没有名称（name 为空），对盲人用户来说它就是不可用的 —— 发现请修复。',
  ].join('\n');
  writeFileSync(join(OUT, 'a11y-tree-summary.md'), md);
  console.log('[a11y] 完成：docs/a11y-tree-summary.md');
} finally {
  try { ws?.close(); } catch { /* noop */ }
  chrome.kill();
}
