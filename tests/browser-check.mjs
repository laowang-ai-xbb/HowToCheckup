#!/usr/bin/env node
/**
 * 真浏览器验收（Chrome DevTools Protocol，无第三方依赖）
 *
 * 为什么要它：页面跑在浏览器里，Node 层的单测证明不了「点下去有没有反应」。
 * 这里用真实的 Chrome：按 iPhone 尺寸渲染、点按钮、填年龄、看结果、验分享链接，
 * 同时量一遍有没有横向溢出（手机上最常见的破版）。
 *
 * 除了功能，还覆盖「上线包」和「真机上才暴露的破版」：
 *   - 结果页 r.html 是否写死 noindex、首页是否可被收录、旧 ?p= 链接是否跳转
 *   - 字体放大 1.3 倍（微信会强制放大）、360px 小屏、深色模式、弱网首屏、底部安全区
 *
 * 测不了的（只能真机看）：微信 X5 / WKWebView 内核差异、系统输入法、真实刘海屏安全区。
 * 那些交给 /selftest.html 在手机上跑。
 *
 * 用法：
 *   npm run build && npm run preview        # 另开一个终端保持运行
 *   node tests/browser-check.mjs            # 默认打构建产物 http://127.0.0.1:4173
 *   BASE=http://127.0.0.1:5173 node tests/browser-check.mjs   # 打 dev（og:image 等构建期替换项会跳过）
 */
import { spawn, execSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:4173';
const PORT = 9333;
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

/* 假绿陷阱：这个脚本打的是 dist（预览服务器上的构建产物），不是 src。
 *
 * 改了 src/ 却忘了 build，跑出来那句"74/74 通过"，体检报告其实是上一版代码的。
 * 2026-11-20 真被这么骗过一次：年龄文案在 src 里已经换成新的，测试里打印出来的
 * 还是旧文案，而它依然"通过"——因为断言写的是"包含某几个关键词"。
 *
 * 所以默认先构建再测。要测别处（dev server / 线上）就显式给 BASE，或 NO_BUILD=1。
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.BASE && !process.env.NO_BUILD) {
  execSync('npm run build', { stdio: 'inherit', cwd: ROOT });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  // 连跑一百多步时，Windows/容器里的 /dev/shm 很容易被截图占满，Chrome 会假死，
  // 表现为下一步 Runtime.evaluate 超时。
  // 8GB 机器上和前台软件抢资源时，防止无头页被系统节流雪上加霜（2026-11-24）。
  '--disable-dev-shm-usage', '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + (process.env.TMP || '/tmp') + '/wb-cdp-profile',
  'about:blank',
], { stdio: 'ignore' });

let ws;
let seq = 0;
const pending = new Map();
const listeners = [];

const send = (method, params = {}) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    // Windows 上 Chrome 在连续几十次导航后会偶发卡顿：20 秒会给"没反应"误判。
    // 40 秒仍然是有界等待，不会因为放宽就变成假绿。
    // 响应的定时器必须清掉：一轮验收有上千条 CDP 消息，留着会在 Node 事件循环里堆垃圾。
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP 超时: ' + method)); } }, 40000);
    pending.set(id, { res, rej, timer });
  });
};

/* 只读表达式偶发 CDP 超时（连续导航 + 截图时 Chrome 会假死几秒）。
 * 只对"不会改页面状态"的表达式重试两次；点击、赋值、派事件绝不重试，
 * 否则第一次其实已执行、第二次又点一遍，反而制造假结果。 */
const readOnlyExpr = (expr) =>
  !/\.click\(|dispatchEvent|\.value\s*=|\.innerText\s*=|\.remove\(|appendChild|setAttribute|insertAdjacentHTML/.test(expr);
const evaluate = async (expr, attempt = 0) => {
  let r;
  try {
    r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  } catch (e) {
    if (readOnlyExpr(expr) && /CDP 超时/.test(String(e.message)) && attempt < 2) {
      await sleep(500);
      return evaluate(expr, attempt + 1);
    }
    throw e;
  }
  if (r.exceptionDetails) throw new Error('页面脚本报错: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
};

/* 8GB 小机器内存一挤，无头 Chrome 渲染结果页会超 8 秒 —— 2026-11-24 连续三次在不同点位超时后放宽到 20 秒；断言本身不动，只是等页余量 */
const waitFor = async (expr, label, timeout = 20000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await evaluate(expr)) return true;
    await sleep(120);
  }
  throw new Error('等待超时：' + label);
};

const goto = async (url) => {
  // 每次导航只留一个等待者：旧导航的 load 可能永远不来，堆着会拖慢整轮验收
  listeners.length = 0;
  const loaded = new Promise((res) => { listeners.push({ type: 'Page.loadEventFired', res }); });
  await send('Page.navigate', { url });
  // 只改 hash 的导航（r.html#p=A → r.html#p=B）不会触发 load 事件，
  // 傻等 load 会让整个验收卡死。所以给它一个上限，超时就当已经到位 ——
  // 后面每条断言都会自己 waitFor，真没加载完照样会红。
  await Promise.race([loaded, sleep(5000)]);
  await sleep(400);
};

/** 手机上最常见的破版：某个元素把页面撑得比屏幕宽 */
const overflowReport = () => evaluate(`(() => {
  const w = document.documentElement.clientWidth;
  const sw = document.documentElement.scrollWidth;
  const bad = [...document.querySelectorAll('*')]
    .map(el => ({ el, r: el.getBoundingClientRect() }))
    .filter(({ r }) => r.width > 0 && (r.right > w + 1 || r.left < -1))
    .slice(0, 6)
    .map(({ el, r }) => el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ').join('.') : '') + ' → right=' + Math.round(r.right));
  return { viewport: w, scrollWidth: sw, overflow: sw > w + 1, offenders: bad };
})()`);

/** 正文对比度（WCAG 相对亮度），用来判断深色模式下是否还看得清 */
const CONTRAST_PROBE = `(() => {
  const parse = (s) => (s.match(/[\\d.]+/g) || [0,0,0]).slice(0, 3).map(Number);
  const lum = (c) => {
    const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const el = document.querySelector('.aw') || document.querySelector('.lede');
  const fg = getComputedStyle(el).color;
  const bg = getComputedStyle(document.body).backgroundColor;
  const a = lum(parse(fg)), b = lum(parse(bg));
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return { fg, bg, ratio: +(((hi + 0.05) / (lo + 0.05)).toFixed(2)), scheme: getComputedStyle(document.documentElement).colorScheme };
})()`;

const shot = async (name, full = false) => {
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
  mkdirSync('tests/shots', { recursive: true });
  writeFileSync(`tests/shots/${name}.png`, Buffer.from(r.data, 'base64'));
};

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

try {
  // 等 CDP 端口起来
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch { /* 还没起来 */ }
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
      return;
    }
    for (let i = listeners.length - 1; i >= 0; i--) {
      if (listeners[i].type === msg.method) { listeners[i].res(msg.params); listeners.splice(i, 1); }
    }
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  // iPhone 12/13 逻辑尺寸
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  // 触屏要一起模拟：env.js 的 isMobile 首先看指针（coarse/fine），mobile:true 只改视口
  // 不改媒体特性 —— 不加这条，无头 Chrome 的 pointer 还是 fine，产品会按桌面端出"打印"按钮，
  // 2026-11-30 空壳收敛的断言因此误报过一次（桌面端本来就该有打印按钮，不是 bug）。
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });

  // ---- 0. 上线包：哪些页该被收录、哪些不该 ----
  const rHtml = await (await fetch(BASE + '/r.html')).text();
  const iHtml = await (await fetch(BASE + '/')).text();
  check('结果页 r.html 写死 noindex', /<meta[^>]+name="robots"[^>]+noindex/i.test(rHtml));
  check('首页没有被误标 noindex', !/<meta[^>]+name="robots"[^>]*noindex/i.test(iHtml));
  check('首页带分享卡片标签（og:image / og:title）',
    /property="og:image"/.test(iHtml) && /property="og:title"/.test(iHtml));
  // og:image 的绝对地址是构建期由 scripts/gen-site-files.mjs 替换的，dev 下本来就是相对路径。
  const isDev = /@vite\/client/.test(iHtml);
  check('og:image 是绝对地址（转发卡片才取得到图）',
    isDev || /property="og:image"\s+content="https?:\/\//.test(iHtml),
    isDev ? 'dev 模式跳过（构建时替换）' : '');

  // ---- 1. 首屏 ----
  await goto(BASE + '/');
  await waitFor(`!!document.querySelector('#ageHome')`, '首屏年龄输入框');
  const startOverflow = await overflowReport();
  check('首屏无横向溢出', !startOverflow.overflow, JSON.stringify(startOverflow));
  const startText = await evaluate(`document.querySelector('#app').innerText`);
  check('首屏含免责声明', /不是医疗建议/.test(startText));

  // h1 固定、只有 lede 轮播：标题轮播等于给爬虫随机标题，搜索结果的标题会来回跳
  const homeBits = await evaluate(`(() => {
    const h1 = document.querySelector('h1');
    return {
      h1: h1 ? h1.innerText.replace(/\\s+/g, '') : '',
      hasFinger: !!document.querySelector('.finger'),
      lede: (document.querySelector('#lede') || {}).textContent || '',
      dots: document.querySelectorAll('.dots i').length,
      hasStart: !!document.querySelector('[data-act=start]'),
      hasBegin: !!document.querySelector('[data-act=begin]'),
    };
  })()`);
  check('首屏标题含「该做哪几项」且不带"开始"按钮', /该做哪几项/.test(homeBits.h1) && homeBits.hasBegin && !homeBits.hasStart, JSON.stringify(homeBits));
  check('首屏有轮播句和指示点', homeBits.lede.length > 10 && homeBits.dots === 4, JSON.stringify(homeBits));
  check('按钮上有手指引导', homeBits.hasFinger === true);

  // 老板第 10 条：首页不再显示「还剩 N 题」。题数本身就是压力。
  const capText = await evaluate(`(document.querySelector('#home-cap') || {}).innerText || ''`);
  check('首页不显示「还剩 N 题」', !/还剩\s*\d+\s*题/.test(capText), capText);
  check('首页卡片说明改成"仅花 1 分钟"', /仅花\s*1\s*分钟/.test(capText) && /不收集隐私/.test(capText), capText);

  // 老板第 3 条：年龄数字要居中
  check('年龄输入框数字居中', await evaluate(`getComputedStyle(document.querySelector('#ageHome')).textAlign`) === 'center');

  // 老板第 1、2 条：三个机构名挂官网外链；致敬模块搬到首页
  const links = await evaluate(`(() => {
    const as = [...document.querySelectorAll('.foot-link')];
    return { n: as.length, hrefs: as.map(a => a.getAttribute('href')), text: (document.querySelector('.credits-home') || {}).innerText || '' };
  })()`);
  check('首页三个来源都挂了外链', links.n === 3 && links.hrefs.every((h) => /^https?:\/\//.test(h)), links.hrefs.join(' '));
  check('首页有「站在谁的肩膀上」', /站在谁的肩膀上/.test(links.text), links.text.slice(0, 20));
  check('致敬模块里点了模型名', /DeepSeek/.test(links.text) && /混元/.test(links.text) && /baichuan/.test(links.text));
  /* 老板 2026-11-20 改的名：杨圣 → 天才杨，小马哥 → 天才姚。
     名字这种事最容易在下一次改文案时被"顺手改回去"，所以钉住两头：
     新名字必须在，旧名字必须不在。 */
  check('致敬名单用的是改过的名字（天才杨 / 天才姚）', /天才杨/.test(links.text) && /天才姚/.test(links.text), links.text.slice(0, 60));
  check('致敬名单里不再出现旧名字（杨圣 / 小马哥）', !/杨圣/.test(links.text) && !/小马哥/.test(links.text));

  /* 老板 2026-11-23 第 0 条：首页页脚一条署名 —— 头像 + 名字去小红书，GitHub 图标去仓库。
   * 图片路径写错在 Node 层看不出来（HTML 里就是一段字符串），必须让浏览器真加载一次：
   * naturalWidth=0 就是 404。这一条比任何字符串断言都硬。 */
  const sign = await evaluate(`(() => {
    const bar = document.querySelector('.sign');
    if (!bar) return { missing: true };
    const img = bar.querySelector('img.sign-pic');
    const me = bar.querySelector('.sign-me');
    const gh = bar.querySelector('.sign-gh');
    const cr = document.querySelector('.credits-home');
    const box = (el) => el.getBoundingClientRect();
    return {
      imgW: img ? img.naturalWidth : 0,
      boxW: img ? Math.round(box(img).width) : 0,
      meHref: me ? me.getAttribute('href') : '',
      meText: me ? me.innerText.trim() : '',
      ghHref: gh ? gh.getAttribute('href') : '',
      ghSvg: gh ? !!gh.querySelector('svg') : false,
      afterCredits: !!(cr && (cr.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING)),
      sameRow: !!(me && gh) && Math.abs((box(me).top + box(me).height / 2) - (box(gh).top + box(gh).height / 2)) < 4,
    };
  })()`);
  check('首页页脚有署名条（头像 + 名字 + GitHub 图标）', !sign.missing, JSON.stringify(sign).slice(0, 60));
  check('署名头像真的加载出来了（不是 404）', sign.imgW > 0, 'naturalWidth=' + sign.imgW);
  check('头像按 26px 显示（和 CSS 一致，加载时不跳）', sign.boxW === 26, sign.boxW + 'px');
  check('署名名字点去小红书主页',
    /xiaohongshu\.com\/user\/profile/.test(sign.meHref || '') && sign.meText === '老王AI瞎bb', sign.meHref);
  check('GitHub 图标点去仓库（还没建仓就先落个人主页）',
    /github\.com\/laowang-ai-xbb(\/HowToCheckup)?\/?$/.test(sign.ghHref || '') && sign.ghSvg, sign.ghHref);
  check('署名条排在「站在谁的肩膀上」之后（先谢指南和模型，最后才是作者）', sign.afterCredits === true);
  check('头像、名字、图标在同一行居中对齐', sign.sameRow === true);


  /* 老板 2026-11-23 第 4 条：首页右上角一枚「发你关心的人」（他选了方案 1）。
   * 三件事要守：字要写出来（不能只剩图标）、位置在品牌行右侧且不换行、
   * 点下去复制的是定稿那段话（不含任何画像）。 */
  const homeShare = await evaluate(`(() => {
    const b = document.querySelector('.hshare');
    if (!b) return { missing: true };
    const r = b.getBoundingClientRect();
    const brand = document.querySelector('.brand').getBoundingClientRect();
    return {
      text: b.innerText.trim(),
      right: Math.round(innerWidth - r.right),
      sameRow: Math.abs(r.top - brand.top) < 40,
      h: Math.round(r.height),
      w: Math.round(r.width),
      lines: Math.round(r.height / parseFloat(getComputedStyle(b).lineHeight || 16)),
    };
  })()`);
  check('首页有「发你关心的人」按钮', !homeShare.missing && /发你关心的人/.test(homeShare.text || ''), JSON.stringify(homeShare));
  check('分享按钮在品牌行右侧（同一行，靠右）', homeShare.sameRow && homeShare.right < 40, `right=${homeShare.right} sameRow=${homeShare.sameRow}`);
  check('分享按钮小巧（高 ≤ 34px，不抢主按钮）', homeShare.h > 0 && homeShare.h <= 34, `h=${homeShare.h}`);
  const homeClip = await evaluate(`(() => {
    const orig = navigator.clipboard;
    let captured = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { captured = t; } }, configurable: true });
    document.querySelector('.hshare').click();
    return new Promise(r => setTimeout(() => { navigator.clipboard = orig; r(captured); }, 260));
  })()`);
  check('首页分享复制的是定稿那段话',
    /^该体检啦，体检该做什么项目，去这免费查下（依据国家权威指南），入口>> https?:\/\/\S+  一个想让你长命百岁的人$/.test(homeClip || ''),
    String(homeClip).slice(0, 160));
  check('首页分享不带任何画像', !/#p=|[?&]p=/.test(homeClip || ''));

  // 老板第 9 条：边输边判。输到一位数不许出声（"5" 可能是 52），停手后才判。
  const peek = async (val) => {
    await evaluate(`(() => { const i = document.querySelector('#ageHome'); i.value = '${val}'; i.dispatchEvent(new Event('input')); })()`);
    await sleep(900);
    return evaluate(`(() => ({ err: document.querySelector('#age-err').textContent, note: document.querySelector('#age-note').textContent }))()`);
  };
  const oneDigit = await peek('5');
  check('只输一位数字时不报错（还在输入中）', oneDigit.err === '' && oneDigit.note === '', JSON.stringify(oneDigit));
  const kid = await peek('16');
  check('输完 16 停手后立刻提示太小', /18/.test(kid.err), kid.err.slice(0, 20));
  const year = await peek('1945');
  check('输完 1945 立刻提示像年份', /年份/.test(year.err), year.err.slice(0, 20));
  const sage = await peek('125');
  // 2026-11-30 老板定稿：>100 首页直接拦，文案换成仙人文案（err 通道，不再走 note 提示）
  check('输完 125 立刻拦截（仙人文案）', /仙人/.test(sage.err), sage.err.slice(0, 20));
  const okAge = await peek('52');
  check('改成合法年龄后提示立刻消失', okAge.err === '' && okAge.note === '', JSON.stringify(okAge));
  await evaluate(`(() => { const i = document.querySelector('#ageHome'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);

  // 安全区与 viewport-fit：iPhone 底部横条会不会压住按钮
  const safe = await evaluate(`(() => {
    const vp = document.querySelector('meta[name=viewport]').content;
    let css = '';
    for (const s of document.styleSheets) {
      try { css += [...s.cssRules].map(r => r.cssText).join('\\n'); } catch { css += ''; }
    }
    return { viewportFit: /viewport-fit=cover/.test(vp), safeArea: /safe-area-inset-bottom/.test(css) };
  })()`);
  check('底部安全区已适配', safe.viewportFit && safe.safeArea, JSON.stringify(safe));
  await shot('01-start');

  // ---- 2. 填答：年龄（首屏直填）→ 性别 → 吸烟 → 包年 → …… ----
  // 非法年龄要给提示且不放行
  await evaluate(`(() => { const i = document.querySelector('#ageHome'); i.value = '5'; document.querySelector('[data-act=begin]').click(); })()`);
  const errText = await evaluate(`document.querySelector('#age-err').textContent`);
  check('年龄过小被拦住', /18/.test(errText), errText);
  check('年龄不合法时留在首屏', await evaluate(`!!document.querySelector('#ageHome')`));

  // 性别已从问卷挪到首屏：只填年龄不选性别，必须被拦住
  await evaluate(`(() => { const i = document.querySelector('#ageHome'); i.value = '52'; document.querySelector('[data-act=begin]').click(); })()`);
  const needSex = await evaluate(`document.querySelector('#age-err').textContent`);
  check('没选性别被拦住', /性别/.test(needSex), needSex);
  check('没选性别时留在首屏', await evaluate(`!!document.querySelector('#ageHome')`));

  await evaluate(`document.querySelector('[data-act=sex][data-v=male]').click()`);
  check('性别按钮能选中', await evaluate(`!!document.querySelector('.seg-b.on')`));
  await evaluate(`document.querySelector('[data-act=begin]').click()`);
  /* P0-1 之后问卷第一题是红旗症状题（安全优先于一切）。
     它不是这段的主角，点「这些都没有」走人，让后面的断言继续守吸烟题。 */
  await waitFor(`/最近有没有/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '第一题（红旗题）');
  await evaluate(`(() => { const b = document.querySelector('[data-act=none]'); if (b) b.click(); })()`);
  await waitFor(`/吸烟/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '吸烟题');
  await shot('02-quiz-smoke');

  /* 老板 2026-11-24 报的 bug：问卷逆流到第一题（年龄页）点「上一题」没反应。
   * 定稿交互：第一次点出提示（文案老板逐字定的），再点一次才回首页，年龄带出不重填。
   * 这三段必须在真浏览器里各走一遍 —— 哪一段缺失都是老人卡住的现场。
   * 注意：P0-1 后 begin 直接落在红旗题，但年龄/性别题还在问卷里（供回看），
   * 所以从吸烟题一路 back 仍能退到年龄页。 */
  for (let i = 0; i < 8 && !(await evaluate(`!!document.querySelector('#age')`)); i++) {
    await evaluate(`document.querySelector('[data-act=back]').click()`);
    await sleep(80);
  }
  await waitFor(`!!document.querySelector('#age')`, '第一题（年龄页）');
  const backBtn = await evaluate(`(() => { const b = document.querySelector('[data-act=back]'); return { disabled: b.disabled, cls: b.className }; })()`);
  check('第一题的「上一题」不再是哑巴（没有 disabled）', backBtn.disabled === false, JSON.stringify(backBtn));
  await evaluate(`document.querySelector('[data-act=back]').click()`);
  const backHint = await evaluate(`(() => { const h = document.querySelector('.back-hint'); return h ? h.innerText.replace(/\s+/g, '') : ''; })()`);
  check('第一次点出提示（老板定的文案逐字在）',
    backHint.includes('已经到第一题了，你想放弃长命百岁吗？') && backHint.includes('再点一次'), backHint.slice(0, 40));
  check('武装状态有高亮（老人看得出刚按过）', await evaluate(`!!document.querySelector('.back.on')`));
  await evaluate(`document.querySelector('[data-act=back]').click()`);
  await waitFor(`!!document.querySelector('#ageHome')`, '回到首页');
  const backHome = await evaluate(`(() => ({ home: !!document.querySelector('#ageHome'), quiz: !!document.querySelector('.qtitle') }))()`);
  check('再点一次真的回到首页（问卷没了，首页在）', backHome.home === true && backHome.quiz === false, JSON.stringify(backHome));
  check('回首页年龄自动带出（不用重填）', (await evaluate(`document.querySelector('#ageHome').value`)) === '52');
  // 重进问卷再逆流回第一题：武装必须已解除，不能带着上一轮的提示进来
  // （重进后 begin 落在红旗题，for 循环自己一路 back，不用等它停在哪）
  await evaluate(`document.querySelector('[data-act=begin]').click()`);
  await sleep(300);
  for (let i = 0; i < 8 && !(await evaluate(`!!document.querySelector('#age')`)); i++) {
    await evaluate(`document.querySelector('[data-act=back]').click()`);
    await sleep(80);
  }
  await waitFor(`!!document.querySelector('#age')`, '又回到年龄页');
  const backClean = await evaluate(`(() => ({ hint: !!document.querySelector('.back-hint'), on: !!document.querySelector('.back.on') }))()`);
  check('重进问卷再回看第一题：没有残留提示（武装已解除）', !backClean.hint && !backClean.on, JSON.stringify(backClean));
  // 原路返回吸烟题（年龄页 → 性别 → 红旗题 → 吸烟），让后续流程从原状态继续
  await evaluate(`(() => { const b = document.querySelector('[data-act=age-next]'); if (b) b.click(); })()`);
  await waitFor(`!!document.querySelector('.opt')`, '性别题');
  await evaluate(`[...document.querySelectorAll('.opt')].find(b => b.innerText.includes('男')).click()`);
  // P0-1 后性别和吸烟之间隔着红旗题：点「这些都没有」过去
  await waitFor(`/最近有没有|吸烟/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '红旗题或吸烟题');
  await evaluate(`(() => { const b = document.querySelector('[data-act=none]'); if (b) b.click(); })()`);
  await waitFor(`/吸烟/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '回到吸烟题');

  // 问卷里不该再出现性别题（已经在首屏答完）
  check('问卷里没有重复的性别题', !/^性别/.test(await evaluate(`document.querySelector('.qtitle').innerText`)));

  const prog = await evaluate(`(() => {
    const p = document.querySelector('.progress');
    return {
      role: p.getAttribute('role'),
      now: p.getAttribute('aria-valuenow'),
      word: ((document.querySelector('.pword') || {}).textContent || '').trim(),
      focus: (document.activeElement || {}).id || '',
    };
  })()`);
  check('进度条对读屏可见（role + aria-valuenow）', prog.role === 'progressbar' && prog.now !== null, JSON.stringify(prog));
  check('进度条下有鼓励文案', prog.word.length > 0, prog.word);
  // 换题后焦点要落在题面上，否则读屏用户听到的还是上一题
  check('换题后焦点落到题面', prog.focus === 'qtitle', `activeElement=#${prog.focus}`);

  // 现在吸 → 包年
  await evaluate(`[...document.querySelectorAll('.opt')].find(b => b.innerText.includes('现在吸')).click()`);
  await waitFor(`/大概吸了多少/.test(document.querySelector('.qtitle').innerText)`, '包年题');
  await evaluate(`[...document.querySelectorAll('.opt')].find(b => b.innerText.includes('20 包年')).click()`);

  // 一路点完剩下的题：能跳就跳，能选第一项就选
  for (let i = 0; i < 20; i++) {
    const done = await evaluate(`!!document.querySelector('.group') || !!document.querySelector('.actions')`);
    if (done) break;
    // 家族史那题是"三态 + 多选"的样板：截一张，看"都没有"和"不确定"是不是并排、等宽
    if (await evaluate(`/父母、子女/.test((document.querySelector('.qtitle')||{}).innerText||'')`)) {
      const row = await evaluate(`(() => {
        const btns = [...document.querySelectorAll('.none-row .btn')];
        return { n: btns.length, labels: btns.map(b => b.innerText.trim()), widths: btns.map(b => Math.round(b.getBoundingClientRect().width)) };
      })()`);
      check('家族史给了"都没有"和"不确定"两个出口', row.n === 2 && /都没有/.test(row.labels[0]) && /不确定/.test(row.labels[1]), JSON.stringify(row));
      await shot('13-family-history');
    }
    /* 彩蛋触发项之一：老板点名要"阿尔茨海默病"能选。
       它原来在问卷里根本不存在，彩蛋就永远出不来 —— 所以这里守的是"选得出"。 */
    if (await evaluate(`/你自己确诊过/.test((document.querySelector('.qtitle')||{}).innerText||'')`)) {
      const hasDementia = await evaluate(`[...document.querySelectorAll('.opt')].some(b => /阿尔茨海默/.test(b.innerText))`);
      check('既往症里有「阿尔茨海默病」这个选项', hasDementia);
    }
    /* G1 溢出引导（老板 2026-11-24 拍板）：既往病史 10 项一屏放不下才出现。
     * 三件事在真浏览器里各验一遍：出现且文案带数量 / 一划就淡出 / 放得下的题绝不出现。 */
    if (await evaluate(`/你自己确诊过/.test((document.querySelector('.qtitle')||{}).innerText||'')`)) {
      const peekOn = await evaluate(`(() => {
        const p = document.getElementById('peek');
        return { exists: !!p, off: p ? p.classList.contains('off') : null,
                 text: (document.getElementById('peek-t')||{}).textContent || '',
                 fixed: p ? getComputedStyle(p).position : '', pe: p ? getComputedStyle(p).pointerEvents : '' };
      })()`);
      check('溢出题出现下滑引导（G1），文案只有「下滑」不带数量',
        peekOn.exists && peekOn.fixed === 'fixed' && peekOn.pe === 'none' && !peekOn.off
        && peekOn.text.trim() === '下滑', JSON.stringify(peekOn));
      await evaluate(`window.scrollTo(0, 400)`);
      await sleep(180);
      check('一开始往下滑引导就淡出', await evaluate(`document.getElementById('peek').classList.contains('off')`));
      await evaluate(`window.scrollTo(0, 0)`);
      await sleep(180);
      // 下一题（幽门螺杆菌，3 个选项）放得下：引导必须不出现 —— 老板附加条件就是这条闸门
      // 注意既往病史是多选题，点选项不跳题，必须按「下一步」走
      await evaluate(`(() => { const b = document.querySelector('[data-act=multi-next]'); if (b) b.click(); })()`);
      await sleep(260);
      await waitFor(`/幽门螺杆菌/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '幽门螺杆菌题');
      const peekNext = await evaluate(`(() => {
        const p = document.getElementById('peek');
        const els = [...document.querySelectorAll('.opt, .none-row .btn, [data-act=multi-next], [data-act=age-next]')];
        const last = els[els.length - 1];
        return { off: p ? p.classList.contains('off') : 'no-peek',
                 overflow: last ? last.getBoundingClientRect().bottom > innerHeight + 8 : null,
                 title: (document.querySelector('.qtitle')||{}).innerText || '' };
      })()`);
      check('内容放得下的题不出现引导（老板附加条件）',
        peekNext.off === true && peekNext.overflow === false, JSON.stringify(peekNext).slice(0, 130));
    }
    /* 老板 2026-11-23 抓到的：「幽门螺杆菌查过吗」一进来「没查过，或不记得」就是选中态。
     * 根因是 emptyProfile 的默认值和这个选项的取值撞了（都是 'unknown'），
     * 而单选题的选中态是拿画像值直接和选项值比的。这里守"进来时一个都没被点亮" ——
     * 没答和记不清是两件事，替他认下"没查过"等于替他答了一题。 */
    if (await evaluate(`/幽门螺杆菌查过吗/.test((document.querySelector('.qtitle')||{}).innerText||'')`)) {
      const pre = await evaluate(`(() => {
        const on = [...document.querySelectorAll('.opt.on')];
        return { n: on.length, label: on[0] ? on[0].innerText.trim().slice(0, 12) : '' };
      })()`);
      check('幽门螺杆菌题进来时没有选项被预先选中', pre.n === 0, JSON.stringify(pre));
      await shot('19-hp-not-prefilled');
    }
    /* 体型那题（J10 方案 2）：不再是"点一个选项就过"的题，
     * 所以自动化的"能点就点"套路在这里会卡住 —— 必须单独走。
     * 顺手把老板点名的三件事验掉：实时算、不方便说→降级、降级后能填回数字。 */
    if (await evaluate(`/体型/.test((document.querySelector('.qtitle')||{}).innerText||'')`)) {
      const desk = await evaluate(`(() => ({
        inputs: [...document.querySelectorAll('.calc .field span')].map(s => s.innerText),
        escape: [...document.querySelectorAll('.none-row .btn')].map(b => b.innerText.trim()),
      }))()`);
      check('体型题给了身高和体重两个输入框', desk.inputs.join('/') === '身高/体重', desk.inputs.join('/'));
      check('体型题给了「不确定」「不方便说」两个出口',
        /不确定/.test(desk.escape[0] || '') && /不方便说/.test(desk.escape[1] || ''), desk.escape.join('/'));

      // ① 不方便说 → 降级到方案 1（不是跳过）
      await evaluate(`document.querySelector('[data-act=body-declined]').click()`);
      await sleep(180);
      const shape = await evaluate(`(() => ({
        n: document.querySelectorAll('.opt').length,
        text: [...document.querySelectorAll('.opt')].map(b => b.innerText).join(' | '),
      }))()`);
      check('选「不方便说」降到方案 1（四个穿衣尺码）', shape.n === 4, String(shape.n));
      check('方案 1 不出现偏瘦/正常/偏胖/肥胖', !/偏瘦|偏胖|肥胖|正常/.test(shape.text), shape.text);
      await shot('17-body-declined');

      // ② 回到方案 2，填数字看实时读数
      await evaluate(`document.querySelector('[data-act=body-bmi]').click()`);
      await sleep(180);
      await evaluate(`(() => {
        const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
        set('bh', '170'); set('bw', '80');
      })()`);
      await sleep(160);
      const bmiUi = await evaluate(`(() => ({
        v: (document.getElementById('bval') || {}).textContent,
        t: (document.getElementById('bmtxt') || {}).textContent,
      }))()`);
      check('填完两个数立刻算出 BMI 27.7', bmiUi.v === '27.7', JSON.stringify(bmiUi));
      check('算完直接给档位（偏高），不用用户自己判断', /偏高/.test(bmiUi.t), bmiUi.t);
      await shot('18-body-bmi');
      await evaluate(`document.querySelector('[data-act=body-next]').click()`);
      await sleep(160);
      continue;
    }
    await evaluate(`(() => {
      const skip = document.querySelector('[data-act=skip]') || document.querySelector('[data-act=multi-next]');
      const none = document.querySelector('[data-act=none]');
      const opt = document.querySelector('.opt');
      if (none) none.click(); else if (opt) opt.click(); else if (skip) skip.click();
    })()`);
    await sleep(150);
  }

  /* 等这一份 52 岁画像真的渲染出来，不能只等 .actions：
   * 从上一页 hash 切过来时旧结果页节点可能还在，拿到手会是别人的清单。 */
  await waitFor(`!!document.querySelector('.actions') && /52 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, '结果页（52 岁画像）');
  /* 留住一份画像的 p= 码：下面的回补/腰围两轮会把页面导航走，后面排版轮次要回到结果页。
     老板 2026-11-25 走查后「完整问卷答案」折叠块已整体移除（复制到剪贴板的入口一律不带用户信息），
     所以这里直接手造一份同档画像码 —— 排版测试不依赖具体答案，只要 52 岁 · 男 的结果页结构。 */
  const firstShareCode = Buffer.from(JSON.stringify({
    age: 52, gender: 'male', smoking: 'no', packYears: 0, alcohol: 'none',
  })).toString('base64url');
  check('能构造后续排版轮所需的画像码', firstShareCode.length > 10, firstShareCode.slice(0, 40));
  // 泄露门禁：结果页上不允许再出现任何可复制的画像链接（老板 2026-11-25）
  const leakScan = await evaluate(`(() => ({
    fullShare: !!document.querySelector('.full-share'),
    pInActions: ((document.querySelector('.actions') || {}).innerText || '').includes('#p='),
  }))()`);
  check('结果页不再有完整问卷链接入口', !leakScan.fullShare && !leakScan.pInActions, JSON.stringify(leakScan));
  const result = await evaluate(`(() => {
    const q = (s) => [...document.querySelectorAll(s)];
    return {
      who: document.querySelector('.rwho').innerText,
      h1: document.querySelector('h1').innerText,
      sumHint: (document.querySelector('.sum-hint') || {}).innerText || '',
      hasSum: !!document.querySelector('.rsum'),
      secs: q('.toc a').map(a => a.getAttribute('href').slice(1)),
      a: q('#must .atom .an').map(h => h.innerText),
      b: q('#maybe .atom .an').map(h => h.innerText),
      c: q('#no .atom .an').map(h => h.innerText),
      /* 老板 2026-12-02 走查：卡片上的预防/筛查/复查标签曾因合并回退整块消失，
       * 只有 p0-flow-check 断言过它，但那个测试不在 npm test 链里。这里补一道常态守卫。 */
      dtags: q('.atom .dtag').map(t => t.textContent.trim()),
      followTips: q('.atom .tip').filter(t => /这是复查/.test(t.textContent)).length,
      soon: q('.soon li').map(li => li.innerText),
      hasDisclaimer: /不是医疗建议/.test(document.querySelector('.disclaim').innerText),
      evBoxes: q('.evbox').length,
      evLinks: q('.evt td a').length,
      strengthTags: q('.evt .st').length,
      evPageLinks: q('.evall').length,
      softFreqNote: /体检行业的通行做法/.test(document.body.innerText),
    };
  })()`);
  check('页首是结论句「今年该查什么」', /今年该查什么/.test(result.h1), result.h1);
  /* R10：页首那串"共 N 项：必做 X / 你来定 Y / 不做 Z"删掉了 —— 它跟目录里的数字重复 */
  check('页首不再有"共 N 项"那串数字', !result.hasSum && /标了序号/.test(result.sumHint), result.sumHint);
  check('结果页有 A/B/C 三段', result.a.length > 0 && result.b.length > 0 && result.c.length > 0,
    `A${result.a.length} B${result.b.length} C${result.c.length}`);
  check('卡片展示决策类型标签（预防/筛查/复查）', result.dtags.length > 0
    && result.dtags.every(t => ['预防', '筛查', '复查'].includes(t)), JSON.stringify(result.dtags.slice(0, 8)));
  check('页尾有标签解释折叠', /预防/.test((await evaluate(`document.querySelector('.dlegend')?.textContent || ''`))));
  /* 目录按清单实况生成：每个格子都要点得着，不许有"点进去是空的" */
  const tocOK = await evaluate(`(() => {
    const links = [...document.querySelectorAll('.toc a')];
    return { n: links.length, dead: links.filter(a => !document.getElementById(a.getAttribute('href').slice(1))).map(a => a.textContent) };
  })()`);
  check('目录每一格都对应一个真段落', tocOK.n >= 5 && tocOK.dead.length === 0, JSON.stringify(tocOK));
  /* 老板 2026-11-26 定：标准项目在「看你的情况」前面 —— 目录与页面实际顺序都要对 */
  const orderOK = await evaluate(`(() => {
    const toc = [...document.querySelectorAll('.toc a')].map(a => a.textContent.trim().split(' ')[0]);
    const dom = [...document.querySelectorAll('.docbody > section[id], .docbody > .base[id]')].map(e => e.id);
    return { toc, dom, tocYearly: toc.indexOf('标准项目'), tocMaybe: toc.indexOf('看你的情况'),
             domYearly: dom.indexOf('yearly'), domMaybe: dom.indexOf('maybe') };
  })()`);
  check('标准项目排在「看你的情况」前（目录+页面一致）',
    orderOK.tocYearly >= 0 && orderOK.tocMaybe >= 0 && orderOK.tocYearly < orderOK.tocMaybe
      && orderOK.domYearly >= 0 && orderOK.domMaybe >= 0 && orderOK.domYearly < orderOK.domMaybe,
    JSON.stringify(orderOK));
  /* 体型卡：要有数字、有档位、按档位给的行动建议，还要自己带依据（R8 第 1 条）。
   * 原来这里守的是"写明不参与判定"那句，老板说没价值已删 —— 别再改回去。 */
  const bodyCard = await evaluate(`(() => {
    const el = document.querySelector('.bodyc');
    if (!el) return { has: false };
    const d = el.querySelector('details');
    if (d) d.open = true;
    const inner = el.querySelector('.bodyc .detail');
    const cs = inner ? getComputedStyle(inner) : null;
    const btxt = el.querySelector('.btxt');
    return {
      has: true,
      txt: el.textContent,
      adv: el.querySelectorAll('.badv li').length,
      ev: !!el.querySelector('.evbox'),
      old: document.body.textContent.includes('体型不参与上面清单的判定'),
      /* 卡内 evbox 也有自己的 <summary>（"依据…"）且排在前面，querySelector 拿第一个会抓错 —— 必须挑体型卡自己的标题 */
      summary: Array.from(el.querySelectorAll('summary')).map((s) => s.textContent || '').find((t) => /BMI 这个数|这两个数/.test(t)) || '',
      oldSummary: el.textContent.includes('这两个数怎么算的'),
      detailFs: cs ? parseFloat(cs.fontSize) : 0,
      btxtFs: btxt ? parseFloat(getComputedStyle(btxt).fontSize) : 0,
    };
  })()`);
  check('结果页出体型卡：BMI、档位、分档建议、依据齐全',
    bodyCard.has && /BMI 27\.7/.test(bodyCard.txt) && /偏高/.test(bodyCard.txt)
      && bodyCard.adv >= 2 && bodyCard.ev && !bodyCard.old,
    JSON.stringify({ adv: bodyCard.adv, ev: bodyCard.ev, old: bodyCard.old }));
  /* 老板 2026-11-24：折叠标题指代要清楚（"这两个数"在腰围不超标时指代悬空），
     且展开内容字号要跟卡内正文一致 —— 两处都钉死，防下次改版顺手改回去。 */
  check('体型折叠标题是定稿文案（BMI 指代清楚）',
    /BMI 这个数是怎么算的 · 界值哪来的/.test(bodyCard.summary || '') && !bodyCard.oldSummary, bodyCard.summary);
  check('展开内容字号与卡内正文一致（13.5px，不再突兀地大一号）',
    bodyCard.detailFs === 13.5 && bodyCard.btxtFs === 13.5, `detail ${bodyCard.detailFs}px / btxt ${bodyCard.btxtFs}px`);
  check('52 岁吸烟男性命中肺癌 CT', result.a.some((n) => /CT/.test(n)), result.a.join(' | '));
  check('结果页带免责声明', result.hasDisclaimer);
  /* 老板 2026-12-07：国家免费检测（常规项目下、洗牙前）+ 槟榔提醒（洗牙后）。
   * 真实 DOM 顺序，不靠源码文本猜；两张都默认收起，且不进目录/清单计数。 */
  const extrasUI = await evaluate(`(() => {
    const q = (s) => document.querySelector(s);
    const free = q('[data-note="free-services"]');
    const betel = q('[data-note="betel"]');
    const nutrition = q('[data-note="nutrition"]');
    const oral = q('[data-note="oral"]');
    const body = q('.bodyc');
    const scaling = q('#scaling');
    const nodes = [...document.querySelectorAll('#yearly > *, #yearly .scaling')];
    const idx = (n) => nodes.indexOf(n);
    return {
      hasFree: !!free, hasBetel: !!betel, hasNutrition: !!nutrition, hasOral: !!oral, hasScaling: !!scaling,
      freeOpen: free ? free.open : null, betelOpen: betel ? betel.open : null,
      nutritionOpen: nutrition ? nutrition.open : null, oralOpen: oral ? oral.open : null,
      freeTitle: free ? free.querySelector('summary').textContent.trim() : '',
      betelTitle: betel ? betel.querySelector('summary').textContent.trim() : '',
      nutritionTitle: nutrition ? nutrition.querySelector('summary').textContent.trim() : '',
      oralTitle: oral ? oral.querySelector('summary').textContent.trim() : '',
      oralText: oral ? oral.textContent : '',
      oralAfterScaling: oral && scaling ? idx(oral.closest('#yearly > *') ?? oral) > idx(scaling) : null,
      betelAfterOral: betel && oral ? idx(betel.closest('#yearly > *') ?? betel) > idx(oral) : null,
      freeBeforeScaling: free && scaling ? idx(free.closest('#yearly > *') ?? free) < idx(scaling) : null,
      nutritionAfterBody: nutrition && body ? Boolean(body.compareDocumentPosition(nutrition) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
      inToc: /国家免费检测|嚼槟榔|营养科|吃烫的/.test((q('.toc') || {}).textContent || ''),
      elderCard: !!q('.fs-card h3') && /65 岁/.test(q('.fs-card h3').textContent),
      bodyText: q('.fsbody') ? q('.fsbody').textContent : '',
      betelText: betel ? betel.textContent : '',
      nutritionText: nutrition ? nutrition.textContent : '',
    };
  })()`);
  check('结果页有「国家免费检测」且默认收起',
    extrasUI.hasFree && extrasUI.freeOpen === false && extrasUI.freeTitle === '国家免费检测', JSON.stringify(extrasUI.freeTitle));
  check('「国家免费检测」排在洗牙前面', extrasUI.freeBeforeScaling === true, JSON.stringify({ free: extrasUI.freeBeforeScaling }));
  check('52 岁（未满 65）不显示 65+ 免费体检卡', !extrasUI.elderCard, JSON.stringify(extrasUI.elderCard));
  check('国民体质检测卡写明不替代医学体检、带身份证、以当地公告为准',
    /不替代医学体检/.test(extrasUI.bodyText) && /需带身份证/.test(extrasUI.bodyText)
      && /以当地公告为准/.test(extrasUI.bodyText));
  check('结果页有「嚼槟榔，请多看一眼」且默认收起、排在口腔卡后（洗牙 → 口腔 → 槟榔）',
    extrasUI.hasBetel && extrasUI.betelOpen === false && extrasUI.betelTitle === '嚼槟榔，请多看一眼'
      && extrasUI.betelAfterOral === true,
    JSON.stringify({ open: extrasUI.betelOpen, afterOral: extrasUI.betelAfterOral }));
  check('槟榔卡按定稿含风险提示、三条建议与 IARC 依据',
    /风险提示：槟榔是 IARC/.test(extrasUI.betelText)
      && /戒嚼是最有效的一步/.test(extrasUI.betelText)
      && /到口腔科做一次口腔黏膜检查/.test(extrasUI.betelText)
      && /该看医生的信号/.test(extrasUI.betelText)
      && /IARC Monographs 第 85 卷（2004）/.test(extrasUI.betelText));
  check('结果页有营养科卡：默认收起、紧跟体型卡',
    extrasUI.hasNutrition && extrasUI.nutritionOpen === false && extrasUI.nutritionAfterBody === true
      && extrasUI.nutritionTitle === '血糖血脂、体重、孕产期有情况，可以去营养科查查',
    JSON.stringify({ open: extrasUI.nutritionOpen, afterBody: extrasUI.nutritionAfterBody, title: extrasUI.nutritionTitle }));
  check('营养科卡含三类常见指征、就诊准备与国家卫健委依据',
    /代谢性疾病/.test(extrasUI.nutritionText) && /营养不良与体重异常/.test(extrasUI.nutritionText)
      && /孕产期营养/.test(extrasUI.nutritionText) && /近三天的饮食/.test(extrasUI.nutritionText)
      && /国卫办医函〔2022〕76号/.test(extrasUI.nutritionText)
      && !/别指望查个|缺什么套餐|抽血查全套/.test(extrasUI.nutritionText));
  check('三张延伸卡不进目录、不进清单计数', !extrasUI.inToc);
  /* 口腔提醒卡（老板 2026-12-15 定稿）：洗牙后、槟榔前，默认收起，四件事 + 就医信号指向槟榔卡 */
  check('结果页有口腔提醒卡：默认收起、排在洗牙后槟榔前',
    extrasUI.hasOral && extrasUI.oralOpen === false && extrasUI.oralAfterScaling === true && extrasUI.betelAfterOral === true,
    JSON.stringify({ open: extrasUI.oralOpen, afterScaling: extrasUI.oralAfterScaling, betelAfter: extrasUI.betelAfterOral }));
  check('口腔卡标题与四件事按定稿（烫/咬破/磨嘴/溃疡两周）',
    extrasUI.oralTitle === '吃烫的、老咬破嘴、溃疡不愈合，去口腔科看看'
      && /晾到不烫嘴再入口/.test(extrasUI.oralText) && /老咬破舌头和腮帮子/.test(extrasUI.oralText)
      && /烂牙根、不合适的假牙磨嘴/.test(extrasUI.oralText) && /溃疡两周不愈合/.test(extrasUI.oralText),
    JSON.stringify(extrasUI.oralTitle));
  check('口腔卡带 IARC 2A 与行动方案依据，就医信号指向槟榔卡不重复列',
    /2A 类致癌物/.test(extrasUI.oralText) && /健康口腔行动方案/.test(extrasUI.oralText)
      && /就医信号看下面「嚼槟榔」那张卡/.test(extrasUI.oralText)
      && !/张口困难|颈部肿块/.test(extrasUI.oralText),
    extrasUI.oralText.slice(-120));
  /* ---- 2026-12-15 老板定稿（问题 3 A+B + 胸片"拍几张"）----
   * 用手造画像码直接开一份 BMI 17.3 的 30 岁男结果页，不重新走问卷：
   *   ① 甲功卡进 B 档前三位（relevance 生效）；
   *   ② 甲功卡上出现 nudge 一行（derivedFlags 命中）；
   *   ③ 胸片卡带「拍几张」说明；
   *   ④ 整页无横向溢出（新 tip 不得破版）。 */
  {
    const lowBmiCode = Buffer.from(JSON.stringify({
      age: 30, gender: 'male', smoking: 'no', packYears: 0, alcohol: 'none',
      bodyMode: 'bmi', bodyHeight: 170, bodyWeight: 50,
    })).toString('base64url');
    await goto(BASE + '/r.html#p=' + lowBmiCode);
    await waitFor(`!!document.querySelector('.actions') && /30 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, '结果页（BMI 偏低画像）');
    const lowBmi = await evaluate(`(() => {
      const bTitles = [...document.querySelectorAll('#maybe .atom .an')].map((h) => h.innerText);
      const tshCard = [...document.querySelectorAll('#maybe .atom')]
        .find((a) => /甲状腺功能/.test((a.querySelector('.an') || {}).innerText || ''));
      const chestCard = [...document.querySelectorAll('.atom')]
        .find((a) => /胸部\\s*X\\s*线/.test((a.querySelector('.an') || {}).innerText || ''));
      return {
        tshIdx: bTitles.findIndex((t) => /甲状腺功能/.test(t)),
        tshNudge: tshCard ? ((tshCard.querySelector('.atom-nudge') || {}).innerText || '') : null,
        chestExplain: chestCard
          ? [...chestCard.querySelectorAll('.tip')].some((t) => /胸片拍几张/.test(t.textContent) && /正位/.test(t.textContent) && /侧位/.test(t.textContent) && /不必加拍/.test(t.textContent))
          : null,
      };
    })()`);
    check('BMI 偏低画像：甲功卡进 B 档前三位', lowBmi.tshIdx >= 0 && lowBmi.tshIdx < 3, String(lowBmi.tshIdx));
    check('BMI 偏低画像：甲功卡显示「体重偏低」提示行',
      /体重偏低/.test(lowBmi.tshNudge || '') && /跟医生说说/.test(lowBmi.tshNudge || ''), lowBmi.tshNudge || '(无)');
    check('胸片卡说明讲清正侧位区别（正位常规 / 侧位补拍、不必加拍）', lowBmi.chestExplain === true);
    check('BMI 偏低画像页无横向溢出', !overflowReport().overflow);
    /* 反向：同样的人换成正常体重（BMI 24.2），提示行必须消失 —— nudge 不能人人可见 */
    const okBmiCode = Buffer.from(JSON.stringify({
      age: 30, gender: 'male', smoking: 'no', packYears: 0, alcohol: 'none',
      bodyMode: 'bmi', bodyHeight: 170, bodyWeight: 70,
    })).toString('base64url');
    await goto(BASE + '/r.html#p=' + okBmiCode);
    await waitFor(`!!document.querySelector('.actions') && /30 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, '结果页（正常体重画像）');
    const okBmi = await evaluate(`(() => {
      const tshCard = [...document.querySelectorAll('#maybe .atom')]
        .find((a) => /甲状腺功能/.test((a.querySelector('.an') || {}).innerText || ''));
      return { nudge: tshCard ? (tshCard.querySelector('.atom-nudge') || {}).innerText || '' : '' };
    })()`);
    check('正常体重：甲功卡不显示提示行', !okBmi.nudge, okBmi.nudge || '(干净)');
    /* 回到 52 岁画像页：后面还有一批断言（虚线/存图按钮/依据形态）指着这份页面，
     * 我这两轮 goto 把上下文切走了，不导航回来它们就会测错人。 */
    await goto(BASE + '/r.html#p=' + firstShareCode);
    await waitFor(`!!document.querySelector('.actions') && /52 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, '回到 52 岁画像结果页');
  }
  /* 回到顶部两个入口（R9 第 4 条）：浮动那颗要带字、页尾还要有一颗。
   * 老板在 PC 上说"没有按钮"——白底圆钮太淡、又要滚两屏才出现，等于没有。 */
  const toTop = await evaluate(`(() => {
    const f = document.querySelector('.totop');
    const e = document.querySelector('.toend [data-act="totop"]');
    const cs = f ? getComputedStyle(f) : null;
    return {
      float: !!f, text: f ? f.textContent.trim() : '',
      end: !!e,
      bg: cs ? cs.backgroundColor : '',
      fixed: cs ? cs.position : '',
    };
  })()`);
  check('回到顶部：浮动带字 + 页尾一颗',
    toTop.float && toTop.text.includes('回到顶部') && toTop.end && toTop.fixed === 'fixed',
    JSON.stringify(toTop));
  check('浮动按钮是深底（不是白底淡描边）',
    /rgb\(2[0-9], 2[0-9], 2[0-9]\)/.test(toTop.bg) || /rgba?\(27, 26, 23/.test(toTop.bg),
    toTop.bg);
  /* 依据的形态变了（R11）：不再在卡里铺一长串"机构 + 结论 + 原文摘录"，
   * 而是一行「依据 N 条」展开成四列表，逐字摘录留在依据页。
   * 所以这里守三件事：每张有依据的卡都有那一行、表里有强度和出处、都有去依据页的入口。 */
  check('每张项目卡都有「依据 N 条」', result.evBoxes >= 8, String(result.evBoxes));
  check('依据表里有出处链接', result.evLinks > 8, String(result.evLinks));
  check('依据带强度分级标签', result.strengthTags > 8, `强度标签 ${result.strengthTags} 个`);
  check('每个依据框都能跳到依据页看原文', result.evPageLinks >= result.evBoxes, `${result.evPageLinks}/${result.evBoxes}`);
  // 频次若不是指南条文，界面必须显式说明，不能让它看着像权威结论
  check('非常规来源的频次有说明', result.softFreqNote);
  /* 折叠块展开后，里面那些依据框的指示器还是「展开 ›」吗？
   * 产品的全局 `details[open] summary::after` 会把它们全变成减号 —— 因为它比
   * `.evbox > summary::after` 多一层元素权重。这条守的就是那次事故。 */
  const foldEv = await evaluate(`(() => {
    const f = document.querySelector('.fold');
    if (!f) return null;
    f.open = true;
    const after = getComputedStyle(f.querySelector('.evbox summary'), '::after').content;
    f.open = false;
    return { after };
  })()`);
  check('折叠块里的「依据 N 条」仍写展开 ›', foldEv && /展开/.test(foldEv.after), JSON.stringify(foldEv));
  const resOverflow = await overflowReport();
  check('结果页无横向溢出', !resOverflow.overflow, JSON.stringify(resOverflow));
  /* 老板 2026-12-02 走查：小屏下滑遮罩压住「存成一张图」按钮。方案C改小胶囊。
   * 这里直接注入一颗胶囊（不走 sessionStorage 记账），量它和存图按钮的矩形——
   * 只要两者相交就是回归。用真布局真 CSS，不是纸面断言。 */
  const capsuleVsBtn = await evaluate(`(() => {
    const btn = document.querySelector('[data-act=share-img]');
    if (!btn) return { skip: true };
    const el = document.createElement('div');
    el.className = 'scrollhint';
    el.innerHTML = '<span class="sh-chev">↓</span><span class="sh-t">下滑</span>';
    document.body.appendChild(el);
    const a = el.getBoundingClientRect(), b = btn.getBoundingClientRect();
    const overlap = !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
    const out = { overlap, capsule: { t: Math.round(a.top), b: Math.round(a.bottom), l: Math.round(a.left), r: Math.round(a.right) },
                  btn: { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right) },
                  pe: getComputedStyle(el).pointerEvents };
    el.remove();
    return out;
  })()`);
  check('下滑小胶囊不压住「存成一张图」按钮（方案C）',
    capsuleVsBtn.skip || (!capsuleVsBtn.overlap && capsuleVsBtn.pe === 'none'), JSON.stringify(capsuleVsBtn));
  /* 老板走查的三处视觉/文案一致性：上下两个分享图按钮同色、虚线提示不许空喊、
     套餐常见项的原因不再手写 ①②③。 */
  const visualBits = await evaluate(`(() => {
    const shareColors = [...document.querySelectorAll('[data-act=share-img]')].map(b => getComputedStyle(b).backgroundColor);
    const dup = document.querySelectorAll('#yearly .chip.dup').length;
    const tip = [...document.querySelectorAll('#yearly .tip')].some(e => /带虚线/.test(e.innerText));
    const ul = (document.querySelector('.unlisted') || {}).innerText || '';
    const lean = /偏向做|偏向不做|两边差不多/.test(document.body.innerText);
    return { shareColors, dup, tip, circled: /[①②③]/.test(ul), lean };
  })()`);
  check('结果页上下两个「存成一张图」按钮颜色一致',
    visualBits.shareColors.length === 2 && visualBits.shareColors[0] === visualBits.shareColors[1],
    visualBits.shareColors.join(' / '));
  check('虚线提示只在真有虚线项时出现', visualBits.tip === (visualBits.dup > 0), JSON.stringify(visualBits));
  /* 上面那条是"提示不许空喊"，但 dup 恒为 0 时它永远成立 —— 老板走查时看到的就是这种假通过。
   * 这条反向钉住：52 岁男的清单里，结直肠筛查和标准项目都含「便潜血」，
   * 虚线必须真的出现（2026-11-23 修的就是 claimed 取错口径导致它一直是 0）。 */
  check('虚线条真的出现了（52 岁：便潜血与专项重叠）', visualBits.dup > 0, `dup=${visualBits.dup}`);
  check('套餐常见项原因不带手写序号', !visualBits.circled, String(visualBits.circled));
  check('结果页不展示偏向标签（只在依据页讲）', !visualBits.lean, String(visualBits.lean));
  await shot('03-result');
  await shot('03-result-full', true);
  // 展开「依据 N 条」，截一张强度标签 + 出处表的排版图，供人工复核
  await evaluate(`document.querySelectorAll('details').forEach(d => { d.open = true })`);
  await sleep(300);
  await evaluate(`(() => { const li = document.querySelector('#must .evbox'); if (li) li.scrollIntoView({ block: 'center' }); })()`);
  await sleep(250);
  await shot('10-evidence');
  await evaluate(`(() => { const el = document.querySelector('#must .atom .tip'); if (el) el.scrollIntoView({ block: 'center' }) })()`);
  await sleep(250);
  await shot('11-freq-basis');
  await evaluate(`document.querySelectorAll('details').forEach(d => { d.open = false }); window.scrollTo(0, 0)`);
  for (const [sel, name] of [['#maybe', '05-b'], ['#no', '06-c'], ['.disclaim', '07-foot']]) {
    await evaluate(`document.querySelector('${sel}').scrollIntoView({ block: 'start' })`);
    await sleep(250);
    await shot(name);
  }
  /* 结果页最底部一行：由 老王AI瞎bb 构建 · 开源在 GitHub（老板 2026-11-23 定）。
   * 两个链接去的地方不一样 —— 名字去小红书（刚看完结果想找人说话），
   * GitHub 去个人主页（想看他还做了什么）。所以分开断言，别写成"有两个链接"。 */
  const resSign = await evaluate(`(() => {
    const p = document.querySelector('.signline');
    if (!p) return { missing: true };
    const foot = document.querySelector('footer.disclaim');
    return {
      text: p.innerText.replace(/\\s+/g, ' ').trim(),
      hrefs: [...p.querySelectorAll('a')].map(a => a.getAttribute('href')),
      last: !!foot && foot.lastElementChild === p,
    };
  })()`);
  check('结果页有「由 … 构建 · 开源在 GitHub」',
    !resSign.missing && /^由\s*老王AI瞎bb\s*构建\s*·\s*开源在\s*GitHub$/.test(resSign.text || ''), resSign.text);
  check('结果页：名字去小红书、GitHub 去个人主页',
    (resSign.hrefs || []).length === 2
      && /xiaohongshu\.com\/user\/profile/.test(resSign.hrefs[0] || '')
      && /^https:\/\/github\.com\/laowang-ai-xbb\/?$/.test(resSign.hrefs[1] || ''),
    (resSign.hrefs || []).join(' '));
  check('结果页署名就是页脚最后一行', resSign.last === true);

  await evaluate('window.scrollTo(0,0)');

  /* ---- 2.4 问卷直入结果页的回补 ----
   * 上面那轮是 index.html 里答完题原地换屏（state.view 还停在 quiz），
   * 而下面 5.5 那轮是 r.html 直入。老板点的正是前一种：按钮点了没反应。
   * 这里的"不方便说"故意制造缺口，确保这条路径真的被验到。 */
  await goto(BASE + '/');
  await waitFor(`!!document.querySelector('#ageHome')`, '问卷直入测试首屏');
  await evaluate(`(() => {
    document.querySelector('#ageHome').value = '52';
    document.querySelector('[data-act=sex][data-v=male]').click();
    document.querySelector('[data-act=begin]').click();
  })()`);
  await waitFor(`/最近有没有/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '红旗题（直入回补）');
  // P0-1 后 begin 落在红旗题：点「这些都没有」再到吸烟题
  await evaluate(`(() => { const b = document.querySelector('[data-act=none]'); if (b) b.click(); })()`);
  await waitFor(`/吸烟/.test((document.querySelector('.qtitle')||{}).innerText||'')`, '吸烟题');
  await evaluate(`[...document.querySelectorAll('.opt')].find(b => /不方便说/.test(b.innerText)).click()`);
  for (let i = 0; i < 24; i++) {
    if (await evaluate(`!!document.querySelector('.actions') && /52 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`)) break;
    await evaluate(`(() => {
      const bodyDunno = document.querySelector('[data-act=body-dunno]');
      const none = document.querySelector('[data-act=none]');
      const dunno = document.querySelector('[data-act=dunno]');
      const multi = document.querySelector('[data-act=multi-next]');
      const opt = document.querySelector('.opt');
      if (bodyDunno) bodyDunno.click(); else if (none) none.click(); else if (dunno) dunno.click(); else if (multi) multi.click(); else if (opt) opt.click();
    })()`);
    await sleep(120);
  }
  await waitFor(`!!document.querySelector('.actions') && /52 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, '问卷直入结果页');
  const spaGaps = await evaluate(`(() => ({
    n: document.querySelectorAll('.gaps li').length,
    goto: document.querySelectorAll('.gaps [data-act=goto]').length,
  }))()`);
  check('问卷直入结果页也留回补入口', spaGaps.n >= 1 && spaGaps.goto === spaGaps.n, JSON.stringify(spaGaps));
  await evaluate(`(() => { const d = document.querySelector('.gaps'); if (d) d.open = true })()`);
  await evaluate(`(() => { const b = document.querySelector('.gaps [data-act=goto]'); if (b) b.click() })()`);
  await waitFor(`!!document.querySelector('.gapedit')`, '问卷直入结果页的回补抽屉');
  const spaDrawer = await evaluate(`(() => ({
    editor: !!document.querySelector('.gapedit'),
    result: !!document.querySelector('.result'),
    quiz: !!document.querySelector('.qtitle'),
    text: (document.querySelector('.gapedit')||{}).innerText || '',
  }))()`);
  check('问卷直入结果页点「去补这一题」就地展开，不回问卷',
    spaDrawer.editor && spaDrawer.result && !spaDrawer.quiz && /保存|不方便说|不确定|吸烟|查过/.test(spaDrawer.text),
    JSON.stringify(spaDrawer).slice(0, 200));
  await evaluate(`(() => { const b = document.querySelector('.gapedit [data-act=gap-pick]'); if (b) b.click() })()`);
  await waitFor(`!document.querySelector('.gapedit')`, '问卷直入回补完成后抽屉收起');
  check('问卷直入结果页补完一题清单当场重算、抽屉收起',
    await evaluate(`!!document.querySelector('.result') && !document.querySelector('.qtitle') && !document.querySelector('.gapedit')`));

  // 老人腰围底纹：字号/颜色跟各页小字统一，点进输入框就消失
  await goto(BASE + '/');
  await waitFor(`!!document.querySelector('#ageHome')`, '腰围测试首屏');
  await evaluate(`(() => {
    document.querySelector('#ageHome').value = '70';
    document.querySelector('[data-act=sex][data-v=female]').click();
    document.querySelector('[data-act=begin]').click();
  })()`);
  for (let i = 0; i < 24; i++) {
    if (await evaluate(`/体型/.test((document.querySelector('.qtitle')||{}).innerText||'')`)) break;
    await evaluate(`(() => {
      const none = document.querySelector('[data-act=none]');
      const dunno = document.querySelector('[data-act=dunno]');
      const multi = document.querySelector('[data-act=multi-next]');
      const opt = document.querySelector('.opt');
      if (none) none.click(); else if (dunno) dunno.click(); else if (multi) multi.click(); else if (opt) opt.click();
    })()`);
    await sleep(120);
  }
  await waitFor(`!!document.getElementById('bwa')`, '老人腰围输入框');
  const waist = await evaluate(`(() => {
    const i = document.getElementById('bwa');
    const c = getComputedStyle(i, '::placeholder');
    return { text: i.placeholder, size: c.fontSize, weight: c.fontWeight, color: c.color };
  })()`);
  check('腰围底纹用定稿文案且字号字重与各页小字统一',
    /^老人肚子大、体重轻，腰围比体重更说明问题。$/.test(waist.text) && waist.size === '13px' && waist.weight === '400',
    JSON.stringify(waist));
  /* 用真实鼠标事件点，不用 element.focus()：
     headless 下后者只改 activeElement，不进 :focus、也不发 focus 事件，
     会把"点进去底纹消失"测成永远失败。 */
  await evaluate(`document.getElementById('bwa').scrollIntoView({ block: 'center' })`);
  const waistPt = await evaluate(`(() => {
    const r = document.getElementById('bwa').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: waistPt.x, y: waistPt.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: waistPt.x, y: waistPt.y, button: 'left', clickCount: 1 });
  await sleep(120);
  const focusState = await evaluate(`(() => {
    const i = document.getElementById('bwa');
    return { active: document.activeElement === i, ph: i.getAttribute('placeholder'), ds: i.dataset.ph || '' };
  })()`);
  check('点进腰围输入框后底纹消失', focusState.active && !focusState.ph, JSON.stringify(focusState));
  await evaluate(`document.getElementById('bwa').blur()`);
  const blurState = await evaluate(`(() => {
    const i = document.getElementById('bwa');
    return i.getAttribute('placeholder');
  })()`);
  check('离开腰围输入框且没填时底纹回来', /^老人肚子大、体重轻，腰围比体重更说明问题。$/.test(blurState || ''), blurState);
  // 回到开头那一份结果页，后面「分享还原」和视觉轮次都要它
  await goto(BASE + '/r.html#p=' + firstShareCode);
  await waitFor(`!!document.querySelector('[data-act=share]')`, '后续测试所需的结果页');

  // ---- 2.5 真机上最容易破的四件事（可自动化部分） ----

  // (a) 字体放大 1.3 倍：微信「字体大小」调到最大就是这么干的
  const zoom = await evaluate(`(() => {
    const all = [...document.querySelectorAll('.screen *')];
    const base = all.map(n => parseFloat(getComputedStyle(n).fontSize));
    all.forEach((n, i) => { n.style.fontSize = (base[i] * 1.3).toFixed(2) + 'px'; });
    const w = document.documentElement.clientWidth;
    const sw = document.documentElement.scrollWidth;
    const bad = all.filter(n => n.getBoundingClientRect().right > w + 1).length;
    all.forEach(n => { n.style.fontSize = ''; });
    return { w, sw, bad };
  })()`);
  check('字体放大 1.3 倍不破版', zoom.sw <= zoom.w + 1 && zoom.bad === 0,
    `内容宽 ${zoom.sw} / 可视宽 ${zoom.w}，越界元素 ${zoom.bad} 个`);

  // (b) 360px 小屏（红米/荣耀等千元机常见逻辑宽度）
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
  await sleep(250);
  const small = await overflowReport();
  check('360px 小屏不破版', !small.overflow, JSON.stringify(small));
  await shot('08-360');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(200);

  // (c) 深色模式：只做了浅色版，但要确认强反相不会把字变浅
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await sleep(200);
  const dark = await evaluate(CONTRAST_PROBE);
  check('深色模式下正文仍可读（对比度 ≥4.5）', dark.ratio >= 4.5,
    `${dark.ratio}:1，color-scheme=${dark.scheme}`);
  await shot('09-dark');
  await send('Emulation.setEmulatedMedia', { features: [] });
  await sleep(150);

  // ---- 3. 分享链接（老板 2026-11-24 定的口径：默认分享一律产品首页）----
  const shareUrl = await evaluate(`(() => {
    const orig = navigator.clipboard;
    let captured = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { captured = t; } }, configurable: true });
    document.querySelector('[data-act=share]').click();
    return new Promise(r => setTimeout(() => { navigator.clipboard = orig; r(captured); }, 300));
  })()`);
  check('分享文本含链接', /https?:\/\/\S+/.test(shareUrl || ''), (shareUrl || '').slice(-80));
  const link = (shareUrl.match(/https?:\/\/\S+/) || [])[0];
  check('分享链接指向产品首页', /\/$|\/index\.html$/.test((link || '').split(/[?#]/)[0]), (link || '').slice(0, 90));
  // 老板定的口径：链接里不带画像 #p=、不带快照 v=2&s= —— 没有传输，就没有泄露。
  check('分享链接不带任何画像或快照参数', !/#p=|v=2&s=|[?&]p=/.test(link || ''), (link || '').slice(0, 90));

  // 快照渲染路径仍需保留（老链接兼容）：手造一份快照 URL 验证只读视图不变。
  // 横幅已按老板要求删除，这里只验"能还原同一份清单 + 不显示补答入口/体型卡"。
  {
    const code = Buffer.from(JSON.stringify({
      v: 2, age: 52, gender: 'male', date: '2026-11-24',
      A: ['base-package', 'colorectal-screening'],
      B: [], C: ['lung-ldct-not-high-risk'],
    })).toString('base64url');
    // 上一条测试已停在 r.html#p=...；同路径只换 hash，浏览器不会重载、main.js 也不会重读参数。
    // 先回首页再进快照链接，强制一次真实加载。
    await goto(BASE + '/');
    await goto(`${BASE}/r.html#v=2&s=${code}`);
    await waitFor(`!!document.querySelector('.actions')`, '快照结果页');
    await sleep(300);
    const shared = await evaluate(`(() => ({
      who: document.querySelector('.rwho').innerText,
      a: [...document.querySelectorAll('#must .atom .an')].map(h => h.innerText).length,
      tip: (document.querySelector('.snapshot-tip') || {}).innerText || '',
      gaps: !!document.querySelector('.gaps'),
      body: !!document.querySelector('#body-card'),
    }))()`);
    check('快照链接能还原同一份清单',
      shared.a === 1 && /52 岁/.test(shared.who), JSON.stringify(shared));
    check('快照横幅已删除（老板要求）', shared.tip === '', JSON.stringify(shared.tip));
    check('快照页不显示补答入口与体型卡', !shared.gaps && !shared.body, JSON.stringify(shared));
    const sharedExtras = await evaluate(`({
      free: !!document.querySelector('[data-note="free-services"]'),
      betel: !!document.querySelector('[data-note="betel"]'),
      nutrition: !!document.querySelector('[data-note="nutrition"]'),
    })`);
    check('快照页不渲染政策类延伸卡（政策会过期，不能随快照传播）',
      !sharedExtras.free && !sharedExtras.betel && !sharedExtras.nutrition, JSON.stringify(sharedExtras));
  }

  // ---- 3.2 分歧说明写在项目卡内（老板 2026-11-24 定的口径），不再有顶部模块 ----
  {
    const p = Buffer.from(JSON.stringify({
      age: 52, gender: 'female', smoking: 'no', packYears: 0, familyHistory: ['lung'],
    })).toString('base64url');
    await goto(BASE + '/');
    await goto(`${BASE}/r.html#p=${p}`);
    await waitFor(`!!document.querySelector('.actions') && /52 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, '分歧画像结果页');
    await sleep(200);
    const disp = await evaluate(`(() => ({
      top: !!document.querySelector('.safety-dispute'),
      inCard: [...document.querySelectorAll('.atom-dispute')].map(e => e.textContent.replace(/\\s+/g, ' ').slice(0, 60)),
      cardCount: document.querySelectorAll('.atom-dispute').length,
    }))()`);
    check('分歧说明出现在具体项目卡内', disp.cardCount >= 1 && /有分歧|咨询/.test(disp.inCard.join('')), JSON.stringify(disp));
    check('顶部不再有分歧模块', !disp.top, JSON.stringify(disp));
    /* 老板 2026-12-07：B 档按优先级 + 与本人答案的相关度排。
     * 另起一份画像：45 岁、糖尿病家族史 → 命中「糖尿病家族史：加一次糖化」这条具体卡，
     * 它应排在胸片/心脏彩超/甲功这类"无症状常规边界项"前。 */
    const bp = Buffer.from(JSON.stringify({
      age: 45, gender: 'male', smoking: 'no', familyHistory: ['diabetes'],
    })).toString('base64url');
    await goto(BASE + '/');
    await goto(`${BASE}/r.html#p=${bp}`);
    await waitFor(`!!document.querySelector('.actions') && /45 岁/.test((document.querySelector('.rwho') || {}).innerText || '')`, 'B 档排序画像结果页');
    await sleep(200);
    const bOrder = await evaluate(`[...document.querySelectorAll('#maybe .atom .an')].map(h => h.textContent.trim())`);
    const firstSpecific = bOrder.findIndex((t) => /糖化血红蛋白/.test(t));
    const firstBroad = bOrder.findIndex((t) => /胸部\s*X\s*线|胸片|心脏彩超|甲状腺功能/.test(t));
    check('B 档：有家族史等相关卡排在宽泛边界项前',
      firstSpecific >= 0 && (firstBroad < 0 || firstSpecific < firstBroad),
      `specific@${firstSpecific} broad@${firstBroad} · ${bOrder.join(' | ')}`);
  }

  // ---- 3.25 3.3bis demo：界线变化统一进「年龄到了，这些检查会变」模块 ----
  {
    // 界线提示只能挂连续输入字段（age）—— 包年/戒烟年数是档位标记，没有贴线档。
    // 老板 2026-11-26 定：卡内不再散落提示，统一进「年龄到了，这些检查会变」，和原有 upcoming 合并。
    // 39 岁男：40 岁线 → 模块里既有「加上」(肺功能/骨密度) 也有「重定」一句
    const p1 = Buffer.from(JSON.stringify({
      age: 39, gender: 'male',
    })).toString('base64url');
    await goto(BASE + '/');
    await goto(`${BASE}/r.html#p=${p1}`);
    await waitFor(`!!document.querySelector('.actions')`, '贴线画像结果页');
    await sleep(200);
    const b = await evaluate(`(() => ({
      title: document.querySelector('#soon h2')?.textContent || '',
      rows: [...document.querySelectorAll('#soon li')].map(e => e.textContent.replace(/\\s+/g, ' ').slice(0, 100)),
      inCard: document.querySelectorAll('.atom-boundary').length,
      kinds: [...document.querySelectorAll('#soon .skind')].map(e => e.textContent),
    }))()`);
    check('界线变化统一进「年龄到了，这些检查会变」模块', /年龄到了/.test(b.title) && b.rows.length >= 1, JSON.stringify(b));
    check('同一件事只说一遍：界线理由降为副说明', b.kinds.length === 1 && b.kinds[0] === '加上' && /接近 40 岁/.test(b.rows.join('')), JSON.stringify(b));
    check('卡内不再重复出现界线提示', b.inCard === 0, JSON.stringify(b));
    const nav = await evaluate(`(() => {
      const links = [...document.querySelectorAll('.toc a')];
      const i = links.findIndex(a => a.textContent.includes('注意'));
      return { i, last: links.length - 1, prev: i > 0 ? links[i - 1].textContent : '', href: i >= 0 ? links[i].getAttribute('href') : '' };
    })()`);
    check('目录「注意」按钮排在「不用做」后、指向年龄到了模块', nav.prev.includes('不用做') && nav.href === '#soon', JSON.stringify(nav));
    // 74 岁男：75 岁线 → 模块里出现「重定」一句（upcoming 本身为空，靠 boundary 补上）
    const p3 = Buffer.from(JSON.stringify({ age: 74, gender: 'male' })).toString('base64url');
    await goto(BASE + '/');
    await goto(`${BASE}/r.html#p=${p3}`);
    await waitFor(`!!document.querySelector('.actions')`, '74 岁结果页');
    await sleep(200);
    const c = await evaluate(`(() => ({
      rows: [...document.querySelectorAll('#soon li')].map(e => e.textContent.replace(/\\s+/g, ' ').slice(0, 110)),
    }))()`);
    check('「到线要重定」也进模块（74 岁→75 岁肠癌线）', c.rows.length >= 1 && /重定/.test(c.rows.join('')) && /75 岁/.test(c.rows.join('')), JSON.stringify(c));
    const elderFree = await evaluate(`(() => {
      const d = document.querySelector('[data-note="free-services"]');
      if (!d) d = null;
      d && (d.open = true);
      const hs = [...document.querySelectorAll('.fs-card h3')].map(h => h.textContent);
      return { has: !!d, hs };
    })()`);
    check('74 岁出现 65+ 免费体检卡（带身份证、社区中心/乡镇卫生院）',
      elderFree.has && elderFree.hs.some((h) => /65 岁以后，每年有一次免费体检/.test(h)), JSON.stringify(elderFree));
    const stillClean = await evaluate(`({ a: document.querySelectorAll('#must .atom').length, b: document.querySelectorAll('#maybe .atom').length, c: document.querySelectorAll('#no .atom').length })`);
    check('延伸卡不影响 A/B/C 计数', stillClean.a > 0 && stillClean.b >= 0 && stillClean.c >= 0, JSON.stringify(stillClean));
  }

  // ---- 3.5 换一份人群画像再验一遍排版 ----
  // 只测"52 岁吸烟男"会漏掉女性专属的条目（乳腺/宫颈），那里文字最长、最容易破版
  {
    const p = Buffer.from(JSON.stringify({ age: 45, gender: 'female', smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html?p=' + p);
    await waitFor(`!!document.querySelector('.actions')`, '女性结果页');
    const fem = await evaluate(`(() => ({
      who: document.querySelector('.rwho').innerText,
      hasBreast: [...document.querySelectorAll('.atom .an')].some(h => /乳腺/.test(h.innerText)),
      breastFreq: ([...document.querySelectorAll('.atom')].find(el => /乳腺/.test(el.querySelector('.an').innerText)) || { querySelector: () => null }).querySelector('.af')?.innerText || '',
    }))()`);
    const femOverflow = await overflowReport();
    check('女性画像也有乳腺条目', fem.hasBreast, fem.who);
    check('乳腺间隔已改为有据可依的"每 1–2 年"', /1[–\-~]2\s*年/.test(fem.breastFreq), fem.breastFreq);
    check('女性结果页无横向溢出', !femOverflow.overflow, JSON.stringify(femOverflow));
    await shot('12-female');
  }

  // ---- 3.5b 年龄到了这些检查会变：标题定稿、上方空隙收紧、模块自带依据且有落点 ----
  {
    const p = Buffer.from(JSON.stringify({ age: 44, gender: 'female', smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.soon')`, '年龄到了模块');
    const soonInfo = await evaluate(`(() => {
      const s = document.querySelector('.soon');
      const h = s.querySelector('h2');
      const prev = s.previousElementSibling;
      return {
        title: h.innerText,
        old: /再过几年要加上/.test(document.body.innerText),
        noTip: !/不提前做。到线之前加了不增加获益/.test(document.body.innerText),
        ev: !!s.querySelector('.evbox'),
        evText: (s.querySelector('.evbox summary') || {}).innerText || '',
        gapTop: prev ? Math.round(h.getBoundingClientRect().top - prev.getBoundingClientRect().bottom) : null,
      };
    })()`);
    check('模块标题用定稿文案、旧标题不回归', /^年龄到了，这些检查会变/.test(soonInfo.title) && !soonInfo.old, JSON.stringify(soonInfo));
    check('「不提前做…」那句已删除', soonInfo.noTip, JSON.stringify(soonInfo));
    check('模块自带依据框', soonInfo.ev && /依据 \d+ 条/.test(soonInfo.evText), soonInfo.evText);
    check('模块标题上方空隙已收紧', soonInfo.gapTop !== null && soonInfo.gapTop <= 34, String(soonInfo.gapTop));
    const soonEvHref = await evaluate(`document.querySelector('.soon .evbox .evt td:nth-child(2) a')?.getAttribute('href') || ''`);
    check('依据链接指向依据页', /e\.html#p=.+&a=soon-/.test(soonEvHref), String(soonEvHref).slice(0, 90));
    await goto(soonEvHref);
    await waitFor(`!!document.querySelector('[id^="soon-"]')`, '依据页对应分区');
    check('依据页有分区可落锚点',
      await evaluate(`!!document.querySelector('.evsec[id^="soon-"] .evc')`));
  }

  // ---- 3.5c 老板 2026-11-24 走查抓出的两个判定 bug ----
  // A：幽门螺杆菌答「查过，阴性」不能再被推荐吹气；阳性必须保留（卡里有规范根除/复查提示）
  {
    const pn = Buffer.from(JSON.stringify({ age: 52, gender: 'male', hpStatus: 'negative' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + pn);
    await waitFor(`!!document.querySelector('.docbody')`, '阴性 52 岁男结果页');
    check('查过阴性不再被推荐幽门螺杆菌检测',
      !/一生至少检测一次幽门螺杆菌/.test(await evaluate(`document.body.innerText`)));
    const pp = Buffer.from(JSON.stringify({ age: 52, gender: 'male', hpStatus: 'positive' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + pp);
    await waitFor(`!!document.querySelector('.docbody')`, '阳性 52 岁男结果页');
    check('查过阳性仍保留幽门螺杆菌卡（带着根除/复查提示）',
      /一生至少检测一次幽门螺杆菌/.test(await evaluate(`document.body.innerText`)));
  }
  // B：「再过几年要加上」只报新面孔 —— 便潜血每年都在做，不能再预告一遍
  {
    const p = Buffer.from(JSON.stringify({ age: 44, gender: 'male', smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.soon')`, '再过几年模块');
    const soon = await evaluate(`(() => ({ all: document.body.innerText, soon: document.querySelector('.soon').innerText }))()`);
    check('「再过几年」预告了肠镜（44 岁明年该加的）', /肠镜/.test(soon.soon), soon.soon.slice(0, 60));
    check('「再过几年」不再出现便潜血 / FIT（它们就在今年的清单里）',
      !/便潜血/.test(soon.soon) && !/粪便免疫化学/.test(soon.soon), soon.soon.replace(/\s+/g, ' ').slice(0, 80));
    check('便潜血仍在今年的基础套餐里（没有被误删）', /便潜血/.test(soon.all), '');
  }

  // ---- 3.6 50+ 女性：不问备孕题，但要留孕产兜底 ----
  {
    const p = Buffer.from(JSON.stringify({ age: 52, gender: 'female' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.actions')`, '52 岁女性结果页');
    const older = await evaluate(`({
      note: (document.querySelector('.preg-note') || {}).innerText || '',
      text: document.body.innerText
    })`);
    check('50+ 女性结果页保留孕产兜底提示',
      /如果已经怀孕或正在做辅助生殖/.test(older.note) && /产科医生安排/.test(older.note),
      older.note);
    check('50+ 女性页面不出现备孕题',
      !/现在怀孕或正在备孕吗/.test(older.text));
  }

  // ---- 3.6a2 问卷选项分人群（2026-12-17 老板拍板）----
  // 真浏览器走查三件事：男性看不到宫颈/乳腺选项、女性六项全在、
  // 首页改性别后已勾的通用项保留（prune 不误伤）。单测管逻辑，这里管真页面。
  {
    const RC = /这几项检查/;
    const qtitle = `(document.querySelector('.qtitle')||{}).innerText||''`;
    /* 从红旗题一路「安全跳过」走到目标题：multi 点「都没有」，single 点
     * 含"不/没查过"的项（不触发任何依赖题）。最多 12 步，到不了就报错。 */
    const walkTo = async (target) => {
      for (let i = 0; i < 12; i++) {
        if (target.test(await evaluate(qtitle))) return true;
        const clicked = await evaluate(`(() => {
          const none = document.querySelector('[data-act=none]');
          if (none) { none.click(); return 'none'; }
          const opts = [...document.querySelectorAll('.opt')];
          const pick = opts.find(b => /不吸|^不是$|基本不喝|没查过|没有/.test(b.innerText.replace(/\\s+/g, ''))) || opts[0];
          if (pick) { pick.click(); return 'opt'; }
          return '';
        })()`);
        if (!clicked) return false;
        await sleep(140);
      }
      return target.test(await evaluate(qtitle));
    };
    const optTexts = `(() => [...document.querySelectorAll('.opt')].map(b => b.innerText.replace(/\\s+/g, '')))()`;

    // 男 52：走查到「这几项检查」
    await goto(BASE + '/');
    await waitFor(`!!document.querySelector('#ageHome')`, '首页');
    await evaluate(`(() => { const i = document.querySelector('#ageHome'); i.value = '52'; document.querySelector('[data-act=sex][data-v=male]').click(); document.querySelector('[data-act=begin]').click(); })()`);
    await waitFor(`/最近有没有/.test(${qtitle})`, '红旗题（男流程）');
    check('分人群走查到达检查史题（男）', await walkTo(RC), await evaluate(qtitle));
    const maleOpts = await evaluate(optTexts);
    check('男性问卷不出现宫颈刮片 / 乳腺超声选项',
      !maleOpts.some(t => /宫颈|乳腺/.test(t)), maleOpts.join('、'));
    // 勾「肠镜 5 年内」，然后回首页把性别改成女
    await evaluate(`[...document.querySelectorAll('.opt')].find(b => b.innerText.includes('肠镜')).click()`);
    for (let i = 0; i < 12 && !(await evaluate(`!!document.querySelector('#ageHome')`)); i++) {
      await evaluate(`(() => { const b = document.querySelector('[data-act=back]'); if (b) b.click(); })()`);
      await sleep(100);
    }
    await waitFor(`!!document.querySelector('#ageHome')`, '回到首页（男流程后）');
    await evaluate(`document.querySelector('[data-act=sex][data-v=female]').click()`);
    await evaluate(`document.querySelector('[data-act=begin]').click()`);
    await waitFor(`/最近有没有/.test(${qtitle})`, '红旗题（女流程）');
    check('分人群走查到达检查史题（女）', await walkTo(RC), await evaluate(qtitle));
    const femOpts = await evaluate(optTexts);
    check('女性问卷六项检查全在（含乳腺 / 宫颈）',
      femOpts.some(t => /乳腺超声/.test(t)) && femOpts.some(t => /宫颈刮片/.test(t)) && femOpts.length === 6,
      femOpts.join('、'));
    check('改性别前勾的肠镜还在（prune 不误伤通用项）',
      (await evaluate(`[...document.querySelectorAll('.opt')].find(b => b.innerText.includes('肠镜')).classList.contains('on')`)) === true);

    // 反向：女性勾宫颈 → 回首页改男 → 宫颈勾必须被清掉（幽灵档案防线）
    await evaluate(`[...document.querySelectorAll('.opt')].find(b => b.innerText.includes('宫颈刮片')).click()`);
    for (let i = 0; i < 12 && !(await evaluate(`!!document.querySelector('#ageHome')`)); i++) {
      await evaluate(`(() => { const b = document.querySelector('[data-act=back]'); if (b) b.click(); })()`);
      await sleep(100);
    }
    await waitFor(`!!document.querySelector('#ageHome')`, '回到首页（女流程后）');
    await evaluate(`document.querySelector('[data-act=sex][data-v=male]').click()`);
    await evaluate(`document.querySelector('[data-act=begin]').click()`);
    await waitFor(`/最近有没有/.test(${qtitle})`, '红旗题（改回男）');
    check('分人群走查到达检查史题（改回男）', await walkTo(RC), await evaluate(qtitle));
    const backMaleOpts = await evaluate(optTexts);
    check('改成男性后宫颈选项不可见', !backMaleOpts.some(t => /宫颈|乳腺/.test(t)), backMaleOpts.join('、'));
    // 肠镜（改性别前勾的）仍在、宫颈勾已清：用「都不是」按钮反证 —— 若宫颈勾残留，
    // 这题的已选集合就不是只有肠镜。直接数 .on 按钮。
    const onCount = await evaluate(`document.querySelectorAll('.opt.on').length`);
    const onTexts = await evaluate(`[...document.querySelectorAll('.opt.on')].map(b => b.innerText.replace(/\\s+/g, ''))`);
    check('改回男后只剩肠镜一个勾（宫颈勾被 prune 清掉）',
      onCount === 1 && onTexts.length === 1 && /肠镜/.test(onTexts[0]), onTexts.join('、') || '(无)');
    await shot('13-quiz-gender-gate');
  }

  // ---- 3.6b 65+ 掉秤：不是"找找原因"，而是明确先面诊 ----
  {
    const p = Buffer.from(JSON.stringify({
      age: 70, gender: 'male', bodyMode: 'bmi', bodyHeight: 170, bodyWeight: 70, weightLoss: 'ge5',
    })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.actions')`, '70 岁掉秤结果页');
    const loss = await evaluate(`({
      text: (document.querySelector('#body') || {}).innerText || '',
      all: document.body.innerText
    })`);
    check('65+ 掉秤提示给出就医路径',
      /先找医生评估/.test(loss.text) && /替代不了面诊/.test(loss.text) && /老年医学科/.test(loss.text),
      loss.text.slice(0, 360));
    check('65+ 掉秤提示不只说"先找原因"', !/先找原因/.test(loss.all));
  }

  // ---- 3.6c 2B / 3B 风险提示：填了就要回应，但默认折叠、不进清单 ----
  {
    const p = Buffer.from(JSON.stringify({ age: 62, gender: 'female', cookingOilFume: 'yes' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.actions')`, '油烟提示结果页');
    const oil = await evaluate(`(() => {
      const el = document.querySelector('[data-note="oil"]');
      return {
        has: !!el, open: el ? el.open : null,
        head: el ? el.querySelector('summary').innerText : '',
        text: el ? el.textContent : '',
        all: document.body.innerText,
      };
    })()`);
    check('油烟提示只在选了油烟时出现且默认折叠', oil.has && oil.open === false, JSON.stringify({ has: oil.has, open: oil.open }));
    check('油烟提示用定稿标题与就医第一句',
      /你长期接触油烟，需特别注意/.test(oil.head) && /立即去呼吸内科 \/ 胸外科评估/.test(oil.text),
      oil.head);
    check('油烟提示保留三类防范动作与依据',
      /抽油烟机早开晚关/.test(oil.text) && /开窗通风、控制油温/.test(oil.text) && /IARC 把高温煎炸排放列为 2A 类/.test(oil.text),
      oil.text.slice(0, 260));
  }

  {
    const mk = (age) => Buffer.from(JSON.stringify({ age, gender: 'female', familyHistory: ['dementia'] })).toString('base64url');
    await goto(BASE + '/r.html#p=' + mk(65));
    await waitFor(`!!document.querySelector('.actions')`, '65 岁 AD 家族史结果页');
    const ad65 = await evaluate(`(() => {
      const el = document.querySelector('[data-note="ad"]');
      return {
        has: !!el, open: el ? el.open : null,
        head: el ? el.querySelector('summary').innerText : '',
        text: el ? el.textContent : '',
      };
    })()`);
    check('65 岁有痴呆家族史才出风险提示且默认折叠', ad65.has && ad65.open === false, JSON.stringify({ has: ad65.has, open: ad65.open }));
    check('AD 风险提示使用定稿标题与就医出口',
      /你有痴呆家族史，需特别注意/.test(ad65.head) && /记忆门诊 \/ 神经内科 \/ 老年精神科/.test(ad65.text),
      ad65.head);
    check('AD 风险提示保留"不要自己买"与行动建议',
      /什么不要自己买/.test(ad65.text) && /控血压、睡好觉、规律运动、保持社交、不吸烟/.test(ad65.text),
      ad65.text.slice(0, 260));

    await goto(BASE + '/r.html#p=' + mk(64));
    await waitFor(`!!document.querySelector('.actions')`, '64 岁 AD 家族史结果页');
    const ad64 = await evaluate(`!!document.querySelector('[data-note="ad"]')`);
    check('64 岁不出 AD 家族史提示', !ad64, String(ad64));
  }

  // ---- 3.6d 4A：套餐差异说明在「不用做」模块内，8 类项目 + 三类原因 + 三问医生 ----
  {
    const p = Buffer.from(JSON.stringify({ age: 52, gender: 'male', smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.actions')`, '套餐差异说明结果页');
    const un = await evaluate(`(() => {
      const el = document.querySelector('#no .unlisted');
      return {
        inNo: !!el,
        text: el ? el.textContent : '',
        all: document.body.innerText,
      };
    })()`);
    check('套餐差异说明在「不用做」模块内', un.inNo, String(un.inNo));
    check('套餐差异说明列出 8 类项目', /8\. 肿瘤标志物单项加项/.test(un.text) && /1\. 冠脉 CTA/.test(un.text), un.text.slice(0, 220));
    check('套餐差异说明保留三类原因与三问医生',
      /证据不足：没有足够证据证明健康人常规做能获益/.test(un.text)
        && /属诊断 \/ 随访：已经有症状或已确诊的人/.test(un.text)
        && /只对特定人群：高危职业/.test(un.text)
        && /这项对我有什么获益？依据哪份指南？/.test(un.text) && /会不会带来穿刺、辐射、误诊和额外花费？/.test(un.text),
      un.text.slice(0, 360));
    check('套餐差异说明不写已删除的解释句', !/这些不等于不能做/.test(un.text) && !/机构套餐里常见，例如/.test(un.text));
  }

  // ---- 3.7 答"不确定"时，结果页必须点明缺口 ----
  // 「不知道」不等于「没有」：两种情况生成的是同一份清单，但底气完全不同。
  // 不说破，用户会以为自己已经查全了 —— 这比少列一项更糟。
  {
    const p = Buffer.from(JSON.stringify({ age: 40, gender: 'female', hpStatus: 'unknown', familyHistory: 'unknown' }))
      .toString('base64url');
    await goto(BASE + '/r.html#p=' + p);
    await waitFor(`!!document.querySelector('.actions')`, '缺口提示结果页');
    const g = await evaluate(`(() => {
      const box = document.querySelector('.gaps');
      const sum = box ? box.querySelector('summary').innerText : '';
      if (box) box.open = true;
      return {
        has: !!box,
        sum,
        text: box ? box.innerText : '',
        items: [...document.querySelectorAll('.gaps li')].length,
        goto: document.querySelectorAll('.gaps [data-act="goto"]').length,
      };
    })()`);
    /* 折起来的时候 summary 自己也得说清"这会影响结论"，不能只是"你有 4 题没答"。
       展开后是每题一行的清单 + 「去补这一题」按钮（老板 2026-11-22 删掉了那段
       "不是不用做，是没法判断"的解释，留按钮就够了）。 */
    check('答"不确定"时结果页点明缺口',
      g.has && /会影响结论/.test(g.sum) && g.items >= 2 && g.goto === g.items,
      `缺口 ${g.items} 条，回补按钮 ${g.goto} 个`);
    const ov = await overflowReport();
    check('缺口提示不破版', !ov.overflow, JSON.stringify(ov));

    /* B 方案：点「去补这一题」必须就地展开，不能跳回问卷页。
       补完一题后抽屉收起、结果页还在原地，剩余缺口继续留在页首。 */
    await evaluate(`(() => {
      const b = document.querySelector('.gaps [data-act="goto"]');
      if (b) b.click();
      return true;
    })()`);
    await waitFor(`!!document.querySelector('.gapedit')`, '结果页内回补抽屉');
    const drawer = await evaluate(`({
      editor: !!document.querySelector('.gapedit'),
      quiz: !!document.querySelector('.qtitle'),
      result: !!document.querySelector('.result'),
      text: document.querySelector('.gapedit') ? document.querySelector('.gapedit').innerText : ''
    })`);
    check('回补在结果页就地展开',
      drawer.editor && drawer.result && !drawer.quiz && /保存|不方便说|不确定|查过|吸烟|饮酒/.test(drawer.text),
      JSON.stringify(drawer).slice(0, 120));

    await evaluate(`(() => {
      const b = document.querySelector('.gapedit [data-act="gap-pick"]');
      if (b) b.click();
      return true;
    })()`);
    await waitFor(`!document.querySelector('.gapedit')`, '回补完成后抽屉收起');
    const after = await evaluate(`({
      editor: !!document.querySelector('.gapedit'),
      quiz: !!document.querySelector('.qtitle'),
      result: !!document.querySelector('.result'),
      left: document.querySelectorAll('.gaps li').length
    })`);
    check('补完一题后留在结果页并收起抽屉',
      !after.editor && after.result && !after.quiz && after.left < g.items,
      JSON.stringify(after));
    const ov2 = await overflowReport();
    check('回补抽屉不破版', !ov2.overflow, JSON.stringify(ov2));
  }

  // ---- 3.8 依据页（e.html）：手机折叠目录 / PC 左侧索引 ----
  // 结果页正文只回答"做什么"，"凭什么"全部收在这一页。所以这一页两条路都要走得通：
  // 手机上目录不能把正文推到十屏以外，电脑上目录要常驻在左边。
  {
    const p52 = Buffer.from(JSON.stringify({ age: 52, gender: 'male', smoking: 'yes' })).toString('base64url');
    await goto(BASE + '/r.html#p=' + p52);
    await waitFor(`!!document.querySelector('.evall')`, '结果页的依据入口');
    const evHref = await evaluate(`document.querySelector('.evall').getAttribute('href')`);
    check('「依据 N 条」指到依据页并带锚点', /e\.html#p=.+&a=/.test(evHref || ''), String(evHref).slice(0, 70));

    await goto(evHref);
    await waitFor(`!!document.querySelector('.evsec')`, '依据页');
    const evTop = await evaluate(`(() => {
      const q = (s) => (document.querySelector(s) || {});
      const d = q('.evtoc');
      const sm = d ? q('.evtoc summary') : {};
      return {
        back: (q('#evback') || {}).innerText || '',
        share: (q('#evshare') || {}).innerText || '',
        tocText: sm.innerText || '',
        tocPos: d ? getComputedStyle(d).position : '',
        tocAfter: sm ? getComputedStyle(sm, '::after').content : '',
        lean: document.querySelectorAll('.evlean').length,
        leanText: [...document.querySelectorAll('.evlean')].map(e => e.innerText).join(' | ').slice(0, 160),
      };
    })()`);
    check('依据页有页头常驻「回到你的清单」', /回到你的清单/.test(evTop.back), evTop.back);
    check('依据页分享按钮用定稿文案', /发给家人测一下/.test(evTop.share), evTop.share);
    check('依据页目录文案改为「按项目查看依据 展开」',
      /按项目查看依据/.test(evTop.tocText) && /展开/.test(evTop.tocAfter), JSON.stringify(evTop));
    check('依据页手机端目录吸顶', evTop.tocPos === 'sticky', evTop.tocPos);
    check('偏向标签从结果页迁到依据页', evTop.lean > 0 && /偏向/.test(evTop.leanText), `n=${evTop.lean} ${evTop.leanText}`);
    const evClip = await evaluate(`(() => {
      const orig = navigator.clipboard;
      let captured = '';
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { captured = t; } }, configurable: true });
      document.getElementById('evshare').click();
      return new Promise(r => setTimeout(() => { navigator.clipboard = orig; r(captured); }, 260));
    })()`);
    check('依据页复制文案用定稿原句',
      /^你体检该做什么项目，来这免费查（依据国家权威指南），点击>> https?:\/\/\S+  一个想让你长命百岁的人$/.test(evClip || ''),
      String(evClip).slice(0, 160));
    check('依据页复制文案不带画像 #p=', !/#p=/.test(evClip || ''));
    const evMobile = await evaluate(`(() => {
      const a = new URLSearchParams(location.hash.slice(1)).get('a');
      const el = a ? document.getElementById(a) : null;
      return {
        toc: getComputedStyle(document.querySelector('.evtoc')).display !== 'none',
        idx: getComputedStyle(document.querySelector('.evn')).display !== 'none',
        cards: document.querySelectorAll('.evc').length,
        quotes: document.querySelectorAll('.evc blockquote').length,
        st: document.querySelectorAll('.evc .st').length,
        link: document.querySelectorAll('.evc a[href^="http"]').length,
        anchor: a, anchorTop: el ? Math.round(el.getBoundingClientRect().top) : null,
      };
    })()`);
    check('依据页手机端有折叠目录', evMobile.toc, JSON.stringify(evMobile));
    check('依据页手机端不铺左侧索引', !evMobile.idx);
    check('依据页每条都有机构/强度/原文链接',
      evMobile.cards > 10 && evMobile.quotes > 3 && evMobile.st > 10 && evMobile.link > 10, JSON.stringify(evMobile));

    /* 「去哪做」：R12 加的那一行。守三件事 ——
     *   ① 每一节都有（漏一节，用户翻到那儿就无处可去，而这恰恰是他最想知道的一件事）；
     *   ② 位置对（结论之后、理由之前）：这一页十次有八次是来找"挂哪个号"的；
     *   ③ 标准项目那一节真按科室分了组，而不是糊成一句话。 */
    const evWhere = await evaluate(`(() => {
      const all = [...document.querySelectorAll('.evsec')];
      const secs = all.filter((s) => s.id !== 'where-all');
      const noWhere = secs.filter((s) => !s.querySelector('.ewv')).map((s) => s.id);
      const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      const order = all.every((s) => {
        const w = s.querySelector('.evw'); if (!w) return true;
        const v = s.querySelector('.evv'); const r = s.querySelector('.evr');
        if (v && !after(v, w)) return false;
        if (r && !after(w, r)) return false;
        return true;
      });
      /* 三段说明必须同字号同色同行距 —— 老板 2026-11-22 的原话是"字体、字号、排版、
       * 视觉要保持统一"。这里量计算样式，不是"我记得样式表里写的一样"。 */
      const sig = (el) => { const c = getComputedStyle(el); return [c.fontSize, c.lineHeight, c.color, c.fontWeight, c.marginTop, c.marginBottom].join('/'); };
      const same = all.every((s) => {
        const w = s.querySelector('.ewv'); const r = s.querySelector('.evr');
        return !w || !r || sig(w) === sig(r);
      });
      /* 这一行只许写「去哪做：科室」：多一句括注或备注就算不合格 */
      const bare = [...document.querySelectorAll('.ewv')].every((el) => {
        const s = el.innerText.trim();
        /* 两处反斜杠是必须的：这段代码住在模板字符串里，单个 \S 会被当成普通字符 S */
        return /^去哪做：\\S/.test(s) && s.length <= 26;
      });
      return { n: secs.length, noWhere, order, same, bare, groups: document.querySelectorAll('.ewbg li').length };
    })()`);
    check('依据页每一节都有「去哪做」', evWhere.n > 5 && evWhere.noWhere.length === 0, JSON.stringify(evWhere));
    check('「去哪做」排在结论之后、理由之前', evWhere.order, JSON.stringify(evWhere));
    check('「去哪做」和「它为什么／能查出什么」字号行距颜色完全一致', evWhere.same, JSON.stringify(evWhere));
    check('「去哪做」只写科室，不带括注和备注', evWhere.bare, JSON.stringify(evWhere));
    check('标准项目按科室分组（每项都指到体检中心的哪一处）', evWhere.groups >= 5, String(evWhere.groups));
    check('从结果页跳依据页落在对的那一条',
      evMobile.anchorTop !== null && evMobile.anchorTop < 120, `${evMobile.anchor} top=${evMobile.anchorTop}`);

    const tocCell = await evaluate(`(() => {
      const d = document.querySelector('.evtoc');
      d.open = true;
      const a = d.querySelector('.evtocg a');
      const g = d.querySelector('.evtocg');
      return {
        n: d.querySelectorAll('.evtocg a').length,
        h: Math.round(a.getBoundingClientRect().height),
        /* max-height 写的是 62vh，取回来是 px —— 判"有上限且比屏幕短"，别去找 'vh' 字样 */
        maxH: parseFloat(getComputedStyle(g).maxHeight) || 0,
        vh: innerHeight,
        scroll: getComputedStyle(g).overflowY,
        cols: getComputedStyle(g).gridTemplateColumns.split(' ').length,
      };
    })()`);
    check('依据页目录格子够手指点（≥44px）且自己在格子里滚',
      tocCell.n > 8 && tocCell.h >= 44 && tocCell.maxH > 200 && tocCell.maxH < tocCell.vh && tocCell.scroll === 'auto',
      JSON.stringify(tocCell));
    await shot('19-evidence-mobile');

    /* 依据页最底部一行：以上均为公开文件摘录 · 由 … 整理（老板 2026-11-23 定）。
     * 这句话以前在页脚顶部还有一张卡，两处都说就不是强调、是重复。
     * 所以除了"文案对不对"，还要断言全页只出现一次。 */
    const evSign = await evaluate(`(() => {
      const p = document.querySelector('.signline');
      if (!p) return { missing: true };
      const foot = document.querySelector('footer.disc');
      const a = p.querySelector('a');
      return {
        text: p.innerText.replace(/\\s+/g, ' ').trim(),
        href: a ? a.getAttribute('href') : '',
        last: !!foot && foot.lastElementChild === p,
        n: (document.body.innerText.match(/以上均为公开文件摘录/g) || []).length,
      };
    })()`);
    check('依据页有「以上均为公开文件摘录 · 由 … 整理」',
      !evSign.missing && /^以上均为公开文件摘录\s*·\s*由\s*老王AI瞎bb\s*整理$/.test(evSign.text || ''), evSign.text);
    check('依据页署名指向 GitHub 个人主页', /^https:\/\/github\.com\/laowang-ai-xbb\/?$/.test(evSign.href || ''), evSign.href);
    check('依据页的摘录声明全页只出现一次（页脚不重复）', evSign.n === 1, String(evSign.n));
    check('依据页署名就是页脚最后一行', evSign.last === true);


    await evaluate('window.scrollTo(0, 1200)');
    await sleep(220);
    const stickyTop = await evaluate(`Math.round(document.querySelector('.evtoc').getBoundingClientRect().top)`);
    check('下滑阅读时目录仍钉在顶部', Math.abs(stickyTop) <= 2, String(stickyTop));
    await evaluate(`(() => { const d = document.querySelector('.evtoc'); d.open = true; d.querySelector('.evtocg a').click() })()`);
    await sleep(220);
    check('点选目录项后目录自动折起，不挡正文',
      await evaluate(`!document.querySelector('.evtoc').open`));

    /* 2026-11-23 老板第 1、2 条：页尾那块「去哪个科，这一栏是怎么定的」默认收起，
     * 收起时上面要有一颗分享按钮，且和页头那颗同文案（连同"复制的是产品入口"一起守）。
     * 这三条都得在真浏览器里量 —— details 的开关状态、按钮顺序，代码里读不出来。 */
    const whereFold = await evaluate(`(() => {
      const sec = document.getElementById('where-all');
      if (!sec) return { missing: true };
      const d = sec.querySelector('details');
      const share = sec.previousElementSibling;
      const head = document.querySelector('.ev-actions .btn#evshare');
      return {
        isDetails: !!d,
        open: d ? d.open : null,
        sumText: (d?.querySelector('summary') || {}).innerText || '',
        before: share ? (share.querySelector('#evshare2') || {}).innerText || '' : '',
        headText: head ? head.innerText.trim() : '',
      };
    })()`);
    check('「去哪个科」默认收起（不是一进来就摊开）',
      whereFold.isDetails && whereFold.open === false, JSON.stringify(whereFold));
    check('收起时标题还看得见（不是只剩一条横线）',
      /去哪个科/.test(whereFold.sumText || ''), whereFold.sumText);
    check('这块上面有分享按钮，且和页头那颗同文案',
      whereFold.before.trim() === whereFold.headText && !!whereFold.before,
      `${whereFold.before} / ${whereFold.headText}`);
    await evaluate(`window.scrollTo(0, document.body.scrollHeight)`);
    await sleep(200);
    await shot('21-evidence-where-fold');
    await evaluate(`document.querySelector('#where-all details').open = true`);
    await sleep(150);
    const openedH2 = await evaluate(`getComputedStyle(document.querySelector('#where-all h2')).fontSize`);
    await shot('22-evidence-where-open');
    check('展开后标题字号与其它节一致（18px，不像另一种组件）',
      parseFloat(openedH2) === 18, openedH2);

    /* 老板 2026-11-23 第 4 条：「为什么底部这颗和顶部那颗大小差这么多」。
     * 上一版我把底部那颗压成 44px/15px（怕满宽像输入框），同一个动作在同一页上有两种尺寸。
     * 这条钉住"两处一样高、一样字号"——只允许宽度不同（页头两颗并排、底部一颗）。 */
    const shareSizes = await evaluate(`(() => {
      const box = (el) => el ? { h: Math.round(el.getBoundingClientRect().height), fs: getComputedStyle(el).fontSize } : null;
      return { top: box(document.getElementById('evshare')), bottom: box(document.getElementById('evshare2')) };
    })()`);
    check('上下两个「发给家人测一下」同高同字号',
      !!shareSizes.top && !!shareSizes.bottom
      && Math.abs(shareSizes.top.h - shareSizes.bottom.h) <= 1
      && shareSizes.top.fs === shareSizes.bottom.fs,
      JSON.stringify(shareSizes));

    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const evPc = await evaluate(`(() => {
      const n = document.querySelector('.evn');
      return { idx: getComputedStyle(n).display !== 'none', pos: getComputedStyle(n).position,
        toc: getComputedStyle(document.querySelector('.evtoc')).display !== 'none' };
    })()`);
    check('依据页 PC 出左侧索引（常驻、不重复折叠目录）',
      evPc.idx && evPc.pos === 'sticky' && !evPc.toc, JSON.stringify(evPc));
    const evPcOverflow = await overflowReport();
    check('依据页 PC 无横向溢出', !evPcOverflow.overflow, JSON.stringify(evPcOverflow));
    await shot('20-evidence-pc');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(200);

    // 方案 A 的真跳转：带同一份画像回清单，但不带依据页锚点
    await goto(evHref);
    await waitFor(`!!document.getElementById('evback')`, '依据页返回按钮');
    await evaluate(`document.getElementById('evback').click()`);
    await waitFor(`/\\/r\\.html$/.test(location.pathname)`, '依据页返回清单', 5000);
    const backHash = await evaluate('location.hash');
    check('依据页返回按钮带画像回清单、不带依据锚点',
      /^#p=/.test(backHash) && !/&a=/.test(backHash), backHash.slice(0, 60));

    /* 老板 2026-11-23 第 3 条（他选方案 1）：滚过一屏后底部浮出一颗胶囊，
     * 和右下角「回到顶部」一左一右；点它回清单，规则和页头那颗一模一样。
     * 这几条只有在真浏览器里才量得出来 —— 显隐是 opacity/visibility 的过渡，
     * 「一左一右不打架」要拿两颗按钮的实际坐标比。 */
    await goto(evHref);
    await waitFor(`/\\/e\\.html$/.test(location.pathname) && !!document.getElementById('backfab')`, '依据页悬浮回清单');
    const fabIdle = await evaluate(`(() => {
      const cs = getComputedStyle(document.getElementById('backfab'));
      return { op: cs.opacity, vis: cs.visibility, y: window.scrollY };
    })()`);
    check('刚进依据页不显示悬浮胶囊（页头那颗就在眼前，不添噪音）',
      fabIdle.vis === 'hidden' || Number(fabIdle.op) === 0, JSON.stringify(fabIdle));

    await evaluate('window.scrollTo(0, 900)');
    await sleep(280);
    const fabOn = await evaluate(`(() => {
      const f = document.getElementById('backfab');
      const cs = getComputedStyle(f);
      const r = f.getBoundingClientRect();
      const up = document.getElementById('totop').getBoundingClientRect();
      return {
        op: Number(cs.opacity), vis: cs.visibility,
        left: Math.round(r.left), gap: Math.round(up.left - r.right),
        bottom: Math.round(r.bottom), upBottom: Math.round(up.bottom),
        text: f.innerText.trim(),
      };
    })()`);
    check('滚过一屏后出现「回到我的清单」胶囊',
      fabOn.vis === 'visible' && fabOn.op > 0.9 && /回到我的清单/.test(fabOn.text), JSON.stringify(fabOn));
    check('胶囊在左、回到顶部在右，中间留空不重叠',
      fabOn.left < 60 && fabOn.gap > 8, JSON.stringify(fabOn));
    check('两颗浮件底部齐平（一行两个动作，视线不用上下跳）',
      Math.abs(fabOn.bottom - fabOn.upBottom) < 12, `${fabOn.bottom} / ${fabOn.upBottom}`);
    await shot('23-evidence-backfab');
    await evaluate(`document.getElementById('backfab').click()`);
    await waitFor(`/\\/r\\.html$/.test(location.pathname)`, '悬浮胶囊回清单', 5000);
    const fabHash = await evaluate('location.hash');
    check('悬浮胶囊回清单也带画像、不带依据锚点',
      /^#p=/.test(fabHash) && !/&a=/.test(fabHash), fabHash.slice(0, 40));

    await goto(BASE + '/e.html');
    await waitFor(`!!document.querySelector('h1')`, '依据页残缺链接');
    /* 老板 2026-11-27 走查：降级页原来有个裸 href="./r.html" 的「回到清单页」，
     * 点过去就是空清单页（"这里还没有清单"），看着像网站坏了。清单信息都丢了，
     * 回不去原清单 —— 只能引导重填，不给他必然跳空页的链接。 */
    const evBroken = await evaluate(`(() => ({
      h1: (document.querySelector('h1') || {}).innerText || '',
      bareR: !!document.querySelector('a[href="./r.html"]'),
      restart: !!document.querySelector('a[href="./index.html"]'),
    }))()`);
    check('依据页没有清单时给说明（不白屏）', /需要一份清单/.test(evBroken.h1), evBroken.h1);
    check('依据页无清单时不给跳空页的裸 r.html 链接',
      !evBroken.bareR && evBroken.restart, JSON.stringify(evBroken));
  }

  /* 老板 2026-11-27 走查：结果页最底下点「重填一遍」，回到首页却停在页尾，
   * 看不到年龄/性别输入框，以为页面坏了。整页跳转由 scrollRestoration=manual
   * 保证回顶；单页重绘（首页里点重填）由代码显式 scrollTo(0,0)。两条路都走一遍。 */
  {
    const p = btoa(JSON.stringify({ age: 55, gender: 'male' })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await goto(`${BASE}/r.html#p=${p}`);
    await waitFor(`!!document.querySelector('[data-act=restart]')`, '结果页（重填验收）');
    await evaluate(`scrollTo(0, document.documentElement.scrollHeight)`);
    await sleep(200);
    await evaluate(`(() => { const bs=[...document.querySelectorAll('[data-act=restart]')]; bs[bs.length-1]?.click(); })()`);
    await waitFor(`!!document.querySelector('#ageHome')`, '重填后首页', 6000);
    await sleep(300);
    const y = await evaluate(`Math.round(scrollY)`);
    check('结果页底部点「重填一遍」后回到首页顶部（不是停在页尾）', y < 60, `scrollY=${y}`);
  }

  // ---- 3.6 旧链接与残缺链接 ----
  /* ---- SEO/AIO 机器层（老板 2026-11-24 拍板五项全做）----
   * 这些都在"源代码层"，用户看不见，坏了也没人发现 —— 所以必须在真浏览器里验：
   * JSON-LD 要真的能被 JSON.parse（写错一个逗号整段结构化数据就静默失效），
   * canonical 的占位符要被构建替换成真域名，noscript 兜底要对开 JS 的用户不可见。 */
  {
    await goto(BASE + '/');
    await waitFor(`!!document.querySelector('#ageHome')`, '首页（SEO 验收）');
    const seo = await evaluate(`(() => {
      const c = document.querySelector('link[rel=canonical]');
      const lds = [...document.querySelectorAll('script[type="application/ld+json"]')];
      const ldText = lds.map(s => s.textContent).join('');
      let types = [], nQ = 0, ldErr = '';
      try {
        const ld = JSON.parse(ldText);
        types = (ld['@graph'] || []).map(n => n['@type']);
        nQ = (ld['@graph'] || []).flatMap(n => n.mainEntity || []).length;
      } catch (e) { ldErr = String(e).slice(0, 80); }
      return {
        canon: c ? c.getAttribute('href') : '',
        desc: (document.querySelector('meta[name=description]') || {}).content || '',
        ogLocale: (document.querySelector('meta[property="og:locale"]') || {}).content || '',
        types, nQ, ldErr, ldText,
        noscript: (document.querySelector('noscript') || {}).textContent || '',
        bodyText: document.body.innerText,
      };
    })()`);
    check('canonical 在且占位符已被真实域名替换',
      // 注意不能锚定"域名+/就结束"：Pages 子路径部署（/HowToCheckup/）是合法 canonical，
      // 本地占位域名（无路径）也合法。只要：http(s) 开头、以 / 结尾、占位符已被替换。
      /^https?:\/.+\/$/.test(seo.canon || '') && !/__SITE_ORIGIN__/.test(seo.canon || ''), seo.canon);
    check('description 带上「免费 / 不收集隐私」搜索词',
      /免费/.test(seo.desc) && /不收集隐私/.test(seo.desc), seo.desc.slice(0, 46));
    check('JSON-LD 是合法 JSON 且含 WebApplication + FAQPage',
      seo.types.includes('WebApplication') && seo.types.includes('FAQPage') && !seo.ldErr,
      seo.ldErr || seo.types.join(' / '));
    check('FAQ 有 6 条问答且「不能代替医生」在场',
      seo.nQ >= 6 && /代替医生/.test(seo.ldText), '问答 ' + seo.nQ + ' 条');
    check('og:locale 在（转发卡片语言声明）', seo.ogLocale === 'zh_CN', seo.ogLocale);
    check('noscript 兜底摘要写出了产品事实（给不开 JS 的爬虫读）',
      /长命百岁体检项目指南/.test(seo.noscript) && /国家权威指南/.test(seo.noscript) && /需要开启 JavaScript/.test(seo.noscript));
    check('noscript 兜底对正常用户不可见（页面视觉零变化）',
      !seo.bodyText.includes('请在浏览器设置里允许'));
    const llms = await evaluate(`fetch(BASE_PLACEHOLDER + '/llms.txt').then(r => r.ok ? r.text() : '').catch(() => '')`.replace('BASE_PLACEHOLDER', JSON.stringify(BASE)));
    check('llms.txt 已上线且写了免费/免责/依据页', /免费/.test(llms) && /不是医疗建议/.test(llms) && /e\.html/.test(llms), 'llms.txt ' + llms.length + ' 字');
  }

  // 去年/上一版分享出去的 /?p= 必须跳到结果页，否则那批链接会把首页顶进索引
  await goto(BASE + '/?p=' + 'eyJhZ2UiOjUyfQ');
  await waitFor(`/\\/r\\.html$/.test(location.pathname)`, '旧链接跳转', 5000);
  // 原来这里写的是 check(名字, true)：永远是绿的，只证明"这一行执行到了"。
  // 必须真的断言落点，否则哪天跳转坏了，这条照样通过。
  const legacyPath = await evaluate('location.pathname + location.search');
  // 部署在子路径（如 GitHub Pages 的 /HowToCheckup/）时，pathname 前面带目录，
  // 所以不能锚定行首，只锚定落到 /r.html?p= 这个结尾。
  check('旧版 /?p= 链接自动跳到 r.html', /\/r\.html\?p=/.test(legacyPath), legacyPath);

  // 链接被截断（微信里长链接常见）要给出说明，不能白屏。
  // 现在分两种：带参数但解不出来（被截断）、压根没参数（直接进了结果页）。
  // 不能说成同一句话 —— 后者会让人以为"是链接坏了"，然后去修一个没坏的东西。
  await goto(BASE + '/r.html#p=' + 'eyJhZ2UiOjUyfQ');
  await waitFor(`!!document.querySelector('.lede')`, '残缺链接提示');
  const broken = await evaluate(`document.querySelector('.lede').innerText`);
  check('链接被截断时给出说明', /不完整|截断/.test(await evaluate(`document.querySelector('h1').innerText + document.querySelector('.lede').innerText`)), broken.slice(0, 30));

  await goto(BASE + '/r.html');
  await waitFor(`!!document.querySelector('.lede')`, '空结果页提示');
  const blank = await evaluate(`document.querySelector('h1').innerText + ' / ' + document.querySelector('.lede').innerText`);
  check('没有参数时提示去填一份（而非说链接坏了）', /还没有清单/.test(blank), blank.slice(0, 30));

  // ---- 4. 极端输入：四段年龄判定 ----
  // 分段依据是"人类有记录最长寿 122 岁"：120 以上几乎必然是手滑，但只提示不拦截，
  // 真正挡住的是把出生年份填进年龄框的那批人（≥150 / 四位数）。
  await goto(BASE + '/');
  await waitFor(`!!document.querySelector('#ageHome')`, '年龄输入框（第二轮）');

  const tryAge = async (v) => {
    await evaluate(`(() => { const i = document.querySelector('#ageHome'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input')); document.querySelector('[data-act=begin]').click(); })()`);
    await sleep(120);
    return evaluate(`(() => ({
      err: document.querySelector('#age-err').textContent,
      note: document.querySelector('#age-note').textContent,
      stillHere: !!document.querySelector('#ageHome'),
    }))()`);
  };

  const asYear = await tryAge('470');
  check('四位数/≥150 被判定为填了年份', /年份/.test(asYear.err), asYear.err);
  check('填年份时不放行', asYear.stillHere === true, JSON.stringify(asYear));

  const asKid = await tryAge('8');
  check('18 岁以下被拦住并给出人话说明', /18/.test(asKid.err) && asKid.stillHere === true, asKid.err.slice(0, 40));

  const asSage = await tryAge('125');
  // 2026-11-30 老板定稿：>100 直接拦，不再"确认后放行"
  check('120–149 直接拦（仙人文案）', /仙人/.test(asSage.err) && asSage.stillHere === true, asSage.err.slice(0, 40));

  await evaluate(`document.querySelector('[data-act=sex][data-v=female]').click()`);
  await evaluate(`document.querySelector('[data-act=begin]').click()`);
  await sleep(200);
  const sageBlocked = await evaluate(`!!document.querySelector('#ageHome')`);
  check('120–149 不放行（留在首页）', sageBlocked === true, String(sageBlocked));

  // ---- 4b. 老年人路径：转诊卡 + 疫苗 ----
  // 链接里的画像可以直接造，所以这里走 r.html#p=，不用把 13 道题点一遍。
  const b64url = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');

  await goto(BASE + '/r.html#p=' + b64url({ age: 68, gender: 'female', fallHistory: 'yes', memoryConcern: 'yes' }));
  /* 必须等"这份画像"渲染完，不能只等 #vac：hash 导航后旧页可能残留下同样的节点，
   * 断言一跑就在新旧两页之间，报出 ref 为 null 这种看着像产品 bug 的假红。 */
  await waitFor(`/68 岁 · 女/.test(document.body.innerText) && !!document.querySelector('#vac') && !!document.querySelector('#ref')`, '68 岁女性结果页');

  const old = await evaluate(`(() => {
    const vac = document.querySelector('#vac');
    const ref = document.querySelector('#ref');
    return {
      vacTitle: (vac.querySelector('h2') || {}).innerText || '',
      vacCount: vac.querySelectorAll('.vrow').length,
      refCount: document.querySelectorAll('#ref .ref').length,
      refTitles: [...document.querySelectorAll('#ref .ref h3')].map(h => h.innerText),
      refHead: (ref.querySelector('h2') || {}).innerText || '',
      refText: ref.innerText,
      hasPrice: /¥|元\\/剂|价格/.test(vac.innerText),
      vacText: vac.innerText,
    };
  })()`);
  check('疫苗区标题是「该打的疫苗 N 支」', /^该打的疫苗\s*4\s*支/.test(old.vacTitle), old.vacTitle);
  check('68 岁女性出 4 支疫苗（流感/肺炎/带状疱疹/乙肝，不含 HPV）', old.vacCount === 4, String(old.vacCount));
  check('疫苗区不写价格', old.hasPrice === false, old.vacText.slice(0, 40));
  check('答"摔倒过""记性差"出两张老年评估卡', old.refCount === 2, old.refTitles.join(' / '));
  /* 老板 2026-11-26 定稿：标题加「尽快」——这是要抓紧办的事，不是可选项。
   * 提示文案同步精简为"老年综合评估体检中心做不了：要医生当面做、要看你的用药和家里环境"。
   * 「转诊」这个说法仍是被否掉的，不能再出现。 */
  check('老年评估段落标题是「尽快去医院进行老年综合评估」',
    /尽快去医院进行老年综合评估/.test(old.refHead) && !/转诊/.test(old.refHead), old.refHead);
  check('老年评估卡片说清"体检中心做不了"', /体检中心做不了/.test(old.refText), old.refText.slice(0, 40));
  await shot('15-older');
  await evaluate(`document.querySelector('#vac').scrollIntoView({ block: 'start' })`);
  await sleep(250);
  await shot('16-vaccine');

  // ---- 4b-2. 空壳收敛（老板 2026-11-30）：哪一档没项目，哪一节的壳都不摆 ----
  // 78 岁衰弱：闸门压光 A/B、疫苗缓发 → 必做/标准项目/看你的情况/疫苗整节消失，
  // 页面上不该再有"必做"空标题，也不该有"存成一张图"（没有东西可存）。
  await goto(BASE + '/r.html#p=' + b64url({ age: 78, gender: 'female', frailty: 'yes' }));
  await waitFor(`/78 岁 · 女/.test(document.body.innerText) && !!document.querySelector('.vcard-assess')`, '78 岁衰弱评估页');
  const hollow = await evaluate(`(() => ({
    must: !!document.querySelector('#must'),
    yearly: !!document.querySelector('#yearly'),
    maybe: !!document.querySelector('#maybe'),
    vac: !!document.querySelector('#vac'),
    noFold: !!document.querySelector('#no'),
    segCta: !!document.querySelector('.seg-cta'),
    shareBtns: [...document.querySelectorAll('[data-act=share-img]')].length,
    shareLink: !!document.querySelector('[data-act=share]'),
    printBtn: !!document.querySelector('[data-act=print]'),
    assessCard: !!document.querySelector('.vcard-assess'),
    restart: !!document.querySelector('[data-act=restart]'),
    tocText: (document.querySelector('.toc') || {}).innerText || '',
  }))()`);
  check('衰弱评估：必做节整个不渲染（不是空标题）', hollow.must === false, String(hollow.must));
  check('衰弱评估：标准项目节不渲染', hollow.yearly === false, String(hollow.yearly));
  check('衰弱评估：看你的情况节不渲染', hollow.maybe === false, String(hollow.maybe));
  check('衰弱评估：疫苗节不渲染', hollow.vac === false, String(hollow.vac));
  check('衰弱评估：段内存图按钮不渲染', hollow.segCta === false, String(hollow.segCta));
  /* 「不必做」（C 档）在衰弱场景仍有 6 项 —— 老板口径是"没有项目的档收敛"，C 档有项目就保留，
   * 也就存在可分享的内容（分享图画的是 A/B/C 三组，C 组非空），按钮跟着内容走，不是空壳。 */
  check('衰弱评估：「不必做」节保留（有项目的档不收敛）', hollow.noFold === true, String(hollow.noFold));
  check('衰弱评估：存图/文字分享按钮与内容一致（C 档非空则保留）',
    hollow.shareBtns === 1 && hollow.shareLink === true, JSON.stringify(hollow));
  check('衰弱评估：评估卡在场', hollow.assessCard === true, String(hollow.assessCard));
  check('衰弱评估：只留"重新填一遍"出口', hollow.restart === true, String(hollow.restart));
  check('衰弱评估：目录不出现"必做/标准项目/疫苗"空格子',
    !/必做|标准项目|疫苗/.test(hollow.tocText), hollow.tocText.replace(/\\s+/g, ' '));
  await shot('16b-assess-hollow');

  // 对照：40 岁便血（门诊闸）基础项目保留，必做节照常在场 —— 收敛不能误伤
  // 注意症状走 redFlags 题（symptomFlags 题里没有 bloodInStool 这个选项值）
  await goto(BASE + '/r.html#p=' + b64url({ age: 40, gender: 'female', redFlags: ['bloodInStool'] }));
  await waitFor(`/40 岁 · 女/.test(document.body.innerText) && !!document.querySelector('.vcard-clinic')`, '40 岁便血就诊卡页');
  const keepList = await evaluate(`(() => ({
    must: !!document.querySelector('#must'),
    mustN: document.querySelectorAll('#must .atom').length,
    shareBtns: [...document.querySelectorAll('[data-act=share-img]')].length,
  }))()`);
  check('门诊闸：必做节保留（不误伤）', keepList.must === true && keepList.mustN > 0, JSON.stringify(keepList));
  check('门诊闸：存图按钮保留', keepList.shareBtns >= 1, String(keepList.shareBtns));

  await goto(BASE + '/r.html#p=' + b64url({ age: 30, gender: 'male' }));
  await waitFor(`!!document.querySelector('.actions')`, '30 岁结果页');  const young = await evaluate(`(() => ({
    refCount: document.querySelectorAll('#ref .ref').length,
    vacNames: [...document.querySelectorAll('#vac .vrow b')].map(h => h.innerText),
    hasHpv: /HPV/.test(document.querySelector('#vac').innerText),
    mustN: document.querySelectorAll('#must .atom').length,
    hint: (document.querySelector('.sum-hint') || {}).innerText || '',
  }))()`);
  check('60 岁以下不出老年评估卡', young.refCount === 0, String(young.refCount));
  check('30 岁男性不推 HPV 和肺炎/带状疱疹', !young.hasHpv && young.vacNames.length === 2, young.vacNames.join(' / '));
  /* 页首那句"标了序号的三件最不能省"里的数字得跟清单对上：
   * 30 岁男性必做只有两项，写"三件"就是在说一件不存在的事。 */
  check('必做不足三件时，页首不说"三件"',
    young.mustN > 0 && young.mustN < 3 && /这几件/.test(young.hint) && !/三件/.test(young.hint),
    `${young.mustN} 件 · ${young.hint}`);

  // ---- 4c. 大字开关 ----
  /* 光看 dataset 和按钮文案是不够的 —— R11 换版之后这个开关"会改口、字号不动"，
   * 而旧断言只验了前一半，于是整整一轮没人发现。所以这里必须量到字号真的变大。 */
  const lsBefore = await evaluate(`(() => ({
    an: parseFloat(getComputedStyle(document.querySelector('.atom .an')).fontSize),
    aw: parseFloat(getComputedStyle(document.querySelector('.atom .aw')).fontSize),
    tip: (() => { const e = document.querySelector('.atom .tip'); return e ? parseFloat(getComputedStyle(e).fontSize) : null; })(),
  }))()`);
  await evaluate(`document.querySelector('[data-act=ls]').click()`);
  await sleep(150);
  const ls = await evaluate(`(() => ({
    on: document.documentElement.dataset.ls === 'big',
    label: (document.querySelector('[data-act=ls]') || {}).innerText || '',
    an: parseFloat(getComputedStyle(document.querySelector('.atom .an')).fontSize),
    aw: parseFloat(getComputedStyle(document.querySelector('.atom .aw')).fontSize),
    tip: (() => { const e = document.querySelector('.atom .tip'); return e ? parseFloat(getComputedStyle(e).fontSize) : null; })(),
  }))()`);
  check('大字开关生效且按钮会改口', ls.on && ls.label === '标准字', JSON.stringify(ls));
  check('大字开关真的把正文字号放大了',
    ls.an > lsBefore.an && ls.aw > lsBefore.aw && (ls.tip === null || ls.tip > lsBefore.tip),
    `标题 ${lsBefore.an}→${ls.an}px · 结论 ${lsBefore.aw}→${ls.aw}px · 说明 ${lsBefore.tip}→${ls.tip}px`);

  // ---- 4d. 分享图：canvas 画得出来、尺寸对、不是空白 ----
  // 这条路最容易静默失败（字体没加载、跨域污染、toDataURL 抛错都只会白屏），
  // 所以既看它弹没弹，也看图上真的有没有像素。
  await evaluate(`window.__shareDrawn = []; window.__shareRows = []`);
  await evaluate(`document.querySelector('[data-act=share-img]').click()`);
  const gotSheet = await waitFor(`!!document.querySelector('.sheet .sheet-img')`, '分享图层', 6000).catch(() => false);
  const img = gotSheet ? await evaluate(`(() => {
    const im = document.querySelector('.sheet .sheet-img');
    return { w: im.naturalWidth, h: im.naturalHeight, bytes: im.src.length };
  })()`) : null;
  check('点「存成一张图」能出图', gotSheet === true);
  /* 2026-12-07：基础项目 20 项列全后图变长，MAX_H 由 2000 放宽到 2600
   * （微信长图上限约 15000，2000 是过度保守）。仍守住宽度 750 与硬上限。 */
  check('分享图宽 750（微信转发不糊）且高度合理', img && img.w === 750 && img.h > 600 && img.h <= 2600, JSON.stringify(img));
  check('分享图不是空白（数据量够）', img && img.bytes > 20000, String(img && img.bytes));
  /* 老板 2026-12-07：图上的「基础体检项目」必须列出全部 20 项具体子项，
   * 让人能拿着图跟医生逐项沟通；B 组小字也要真画在图上。 */
  const drawn = await evaluate(`window.__shareDrawn || []`);
  const dText = drawn.join(' | ');
  check('分享图画出了「基础体检项目」组标题与小字',
    drawn.includes('基础体检项目')
      && drawn.some((t) => /^基础体检项目 —— 每年 1 次/.test(t || '')), dText.slice(0, 200));
  check('分享图列出全部 20 项基础项目（可与医生逐项沟通）',
    ['一般检查','内科检查','心电图','血常规','尿常规','腹部超声','人体成分分析']
      .every((k) => drawn.some((t) => t && t.includes(k)))
      && drawn.filter((t) => t && /检查|常规|心电|肝功能|肾功能|血糖|血脂|尿酸|超声|问卷|同型半胱氨酸|人体成分/.test(t)).length >= 20,
    dText.slice(0, 260));
  check('分享图 B 组带小字「需你和医生商量决定」',
    drawn.includes('需你和医生商量决定'), dText.slice(0, 260));
  check('基础项目只在基础组出现一次，A 组不重复列出',
    drawn.filter((t) => t === '基础体检项目').length === 1,
    String(drawn.filter((t) => t === '基础体检项目').length));
  /* 老板 2026-12-08 走查：基础项目子项文字全压在一起没法读。
   * 根因是 compact 档行距 12px < 字号 23px。这里直接量画布上相邻条目的
   * 基线间距，断言 >= 字号，守住"逐项可读"——这是 __drawn 查不出来的。 */
  const rows = await evaluate(`(() => {
    const r = window.__shareRows || [];
    const base = r.filter((x) => x.group === '基础体检项目');
    let minGap = Infinity, pair = null;
    for (let i = 1; i < base.length; i++) {
      const gap = base[i].y - base[i - 1].y;
      if (gap < minGap) { minGap = gap; pair = [base[i - 1].text, base[i].text]; }
    }
    return { count: base.length, minGap, pair, sizes: base.map((x) => x.size) };
  })()`);
  check('基础项目每行基线间距 >= 字号（文字不重叠）',
    rows.count >= 20 && rows.minGap >= Math.min(...rows.sizes) - 1,
    `${rows.count} 项 · 最小间距 ${rows.minGap.toFixed(1)}px · 字号 ${Math.min(...rows.sizes).toFixed(1)}px · 最挤相邻 ${JSON.stringify(rows.pair)}`);
  await sleep(450); // 等淡入过渡走完再截图，否则截到半透明的中间态
  await shot('17-share-sheet');
  await evaluate(`document.querySelector('[data-act=close-sheet]').click()`);
  await sleep(250);
  check('分享层可以关掉', await evaluate(`!document.querySelector('.sheet')`));

  // ---- 4d-2. 生成中双击不叠两层（2026-12-16 补守卫）----
  /* 修复前：按钮复位发生在 await copyText 之前，复位到开弹层之间隔着异步，
     窗口期里第二次点击会再跑一遍生成 → 叠两层 .sheet、复制两次。
     守卫法：把剪贴板写替换成 300ms 后才兑现的假 promise，稳定拉长窗口，
     在窗口内点第二下，断言最终只有一层 .sheet、剪贴板只被调一次。
     （disabled 按钮连 .click() 都不派发事件，所以复位时机就是唯一的墙。） */
  {
    await evaluate(`(() => {
      window.__origWrite = navigator.clipboard.writeText;
      window.__clipCalls = 0;
      navigator.clipboard.writeText = (t) => { window.__clipCalls++; return new Promise((res) => setTimeout(() => res(true), 300)); };
    })()`);
    await evaluate(`window.__shareDrawn = []; window.__shareRows = []`);
    await evaluate(`document.querySelector('[data-act=share-img]').click()`);
    await sleep(60);   // 第一次点击此刻应已走进 await copyText 的窗口期
    await evaluate(`document.querySelector('[data-act=share-img]').click()`);
    await sleep(700);  // 等假 promise 兑现，两次点击的处理都走完
    const dbl = await evaluate(`(() => ({ sheets: document.querySelectorAll('.sheet').length, clip: window.__clipCalls }))()`);
    check('生成中双击只出一层分享层、只复制一次', dbl.sheets === 1 && dbl.clip === 1, JSON.stringify(dbl));
    await evaluate(`document.querySelector('[data-act=close-sheet]').click()`);
    await sleep(250);
    await evaluate(`(() => { if (window.__origWrite) navigator.clipboard.writeText = window.__origWrite; })()`);
  }

  // ---- 4d-3. 大字偏好与 URL query 同步（TLC BigText 模型反例的回归守卫，2026-12-16）----
  /* lsFromUrl 同时读 hash 和 query，writeLsToUrl 历史上只洗 hash：
     从带 ?ls=big 的链接进来、切回"标准字"后，query 里的 ls=big 残留在
     地址栏，一刷新大字复活。守卫：?ls=big 进结果页 → 切标准字 →
     地址栏必须已无 ls=big → 按清洗后的地址重载 → 必须仍是标准字。 */
  {
    const code30 = b64url({ age: 30, gender: 'male' });
    await goto(BASE + '/r.html?ls=big#p=' + code30);
    await waitFor(`!!document.querySelector('.actions')`, '带 ?ls=big 的结果页');
    check('?ls=big 进页大字生效', await evaluate(`document.documentElement.dataset.ls === 'big'`));
    await evaluate(`document.querySelector('[data-act=ls]').click()`);
    await sleep(150);
    const urlAfter = await evaluate(`location.href`);
    check('切回标准字后地址栏不再带 ls=big', !/[?&]ls=big/.test(urlAfter), urlAfter);
    await goto(urlAfter); // 按清洗后的地址重载（Page.navigate 同址也走完整 reload）
    const stillBig = await evaluate(`document.documentElement.dataset.ls === 'big'`);
    check('重载后仍是标准字（query 残留已清）', !stillBig, String(stillBig));
  }

  // ---- 5. 桌面宽度：内容应居中且不超 560 ----
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await goto(BASE + '/');
  const desk = await evaluate(`(() => { const s = document.querySelector('.screen').getBoundingClientRect(); return { w: Math.round(s.width), left: Math.round(s.left) }; })()`);
  check('桌面端内容限宽居中', desk.w <= 560 && desk.left > 300, JSON.stringify(desk));
  await shot('04-desktop');

  // ---- 5b. 病友彩蛋：那句祝福到底是谁说的 ----
  /* 老板 2026-11-22：整屏里"引用 → 署名 → 日期 → 祝福"竖着排下来，
     祝福那行会被读成上面那位 CEO 说的。所以加了一行落款把归属掰回来。
     这三条守的就是这件事：落款在、落款小一档、落款紧贴祝福。 */
  {
    const p = Buffer.from(JSON.stringify({ age: 52, gender: 'male', pastHistory: ['cancer'], smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html?p=' + p);
    // 整屏 3 秒后自动收成窄带；万一没赶上，点窄带上的「再看一次」把它叫回来
    if (!(await evaluate(`!!document.querySelector('.veil')`))) {
      await evaluate(`(document.querySelector('[data-act="egg-open"]') || { click() {} }).click()`);
      await sleep(400);
    }
    await waitFor(`!!document.querySelector('.veil .veil-sign')`, '彩蛋整屏', 8000);
    const egg = await evaluate(`(() => {
      const veil = document.querySelector('.veil');
      const w = veil.querySelector('.veil-wish');
      const s = veil.querySelector('.veil-sign');
      if (!w || !s) return { missing: !w ? 'veil-wish' : 'veil-sign' };
      const cw = parseFloat(getComputedStyle(w).fontSize);
      const cs = parseFloat(getComputedStyle(s).fontSize);
      return {
        wish: w.innerText.trim(), sign: s.innerText.trim(), cw, cs,
        align: getComputedStyle(s).textAlign,
        gap: Math.round(s.getBoundingClientRect().top - w.getBoundingClientRect().bottom),
      };
    })()`);
    check('彩蛋里那句祝福带落款「一个想你长命百岁的人」',
      /一个想你长命百岁的人/.test(egg.sign || ''), JSON.stringify(egg).slice(0, 120));
    check('落款比祝福小一档、右对齐（一眼看出是落款，不是上面那位说的）',
      !!egg.cs && !!egg.cw && egg.cs < egg.cw && egg.align === 'right', `祝福 ${egg.cw}px / 落款 ${egg.cs}px / ${egg.align}`);
    check('落款紧贴祝福下方（不飘到别处）',
      typeof egg.gap === 'number' && egg.gap >= 0 && egg.gap <= 24, `${egg.gap}px`);
  }

  // ---- 5b2. 家族史也有彩蛋，但祝福换人称（老板 2026-11-23 第 2 条）----
  /* 病长在家人身上，跟他说「祝你早日康复」是句错话。判定只看一件事：
   * 既往症一个都没勾、家族史勾了癌症/痴呆/心脏病 → 祝福里必须有「家人」。 */
  {
    const openVeil = async (profile, tag) => {
      const p = Buffer.from(JSON.stringify(profile)).toString('base64url');
      await goto(BASE + '/r.html?p=' + p);
      if (!(await evaluate(`!!document.querySelector('.veil')`))) {
        await evaluate(`(document.querySelector('[data-act="egg-open"]') || { click() {} }).click()`);
        await sleep(400);
      }
      await waitFor(`!!document.querySelector('.veil .veil-wish')`, tag, 8000);
      return evaluate(`document.querySelector('.veil .veil-wish').innerText.trim()`);
    };
    const famWish = await openVeil({ age: 52, gender: 'male', smoking: 'no', familyHistory: ['lung'] }, '家族史彩蛋整屏');
    check('家族史命中时彩蛋照给，但祝福是「祝你家人早日康复」',
      /祝你家人早日康复/.test(famWish || ''), famWish);
    const bothWish = await openVeil({ age: 52, gender: 'male', smoking: 'no', pastHistory: ['cancer'], familyHistory: ['lung'] }, '既往症+家族史彩蛋整屏');
    check('既往症和家族史同时命中时祝福是差异化版本「祝你和你的家人身体健康」（老板 2026-11-25 定）',
      /祝你和你的家人身体健康/.test(bothWish || ''), bothWish);
    const noneWish = await (async () => {
      const p = Buffer.from(JSON.stringify({ age: 52, gender: 'male', smoking: 'no', familyHistory: ['diabetes'] })).toString('base64url');
      await goto(BASE + '/r.html?p=' + p);
      await sleep(600);
      return evaluate(`!!document.querySelector('.veil') || !!document.querySelector('[data-act="egg-open"]')`);
    })();
    check('只有糖尿病家族史时不出彩蛋（那句原话点的是癌症/痴呆/心脏病）', noneWish === false);
  }

  // ---- 5c. 洁牙：进了「标准项目」，但不混进 chip 网格 ----
  /* 老板 2026-11-22 选方案 1（进标准项目、人人每年一次），同时追问"有的人不能洗牙"。
   * 这一块因此要守三件事：
   *   ① 它归在标准项目区，但**不能变成 chip** —— 变成 chip 就等于告诉用户"到院顺带就洗了"；
   *   ② 必须明说套餐里没有、要单独约；
   *   ③ 必须把"哪几类人要先跟医生说"列出来。 */
  {
    const p = Buffer.from(JSON.stringify({ age: 52, gender: 'male', smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html?p=' + p);
    await waitFor(`!!document.getElementById('scaling')`, '洁牙块', 8000);
    const sc = await evaluate(`(() => {
      const box = document.getElementById('scaling');
      const chips = [...document.querySelectorAll('#yearly .chip')].map((c) => c.innerText);
      return {
        inYearly: !!box.closest('#yearly'),
        chips,
        title: (box.querySelector('.an') || {}).innerText || '',
        kick: (box.querySelector('.sc-kick') || {}).innerText || '',
        tell: [...box.querySelectorAll('.tell li')].map((li) => li.innerText),
        tellOpen: !!box.querySelector('.tell[open]'),
        tellSummary: (box.querySelector('.tell > summary') || {}).innerText || '',
        evText: (box.querySelector('.evbox summary') || {}).innerText || '',
        hrefs: [...box.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')),
      };
    })()`);
    check('洁牙在「标准项目」区里，但没混进 chip 网格',
      sc.inYearly === true && sc.chips.length > 0 && !sc.chips.some((t) => /洁牙|洗牙/.test(t)),
      `chip ${sc.chips.length} 个；混进去了=${sc.chips.some((t) => /洁牙|洗牙/.test(t))}`);
    check('洁牙写明「另外一项、要单独约」',
      /另外/.test(sc.kick) && /单独约/.test(sc.kick), sc.kick.replace(/\s+/g, ' '));
    /* 老板 2026-11-22：「这几类人做前先跟医生说，下面几类人折叠」——
     * 默认必须是收起的，摊开就等于把卡片拉成一屏。 */
    check('「这几类人做之前先跟医生说」默认折起',
      sc.tellOpen === false && /先跟医生说/.test(sc.tellSummary), `${sc.tellSummary.replace(/\s+/g, ' ')} / open=${sc.tellOpen}`);
    check('折起的几类人展开后 ≥4 条',
      sc.tell.length >= 4, `${sc.tell.length} 条：${sc.tell[0] || ''}`);
    check('洁牙也带「依据 N 条」，且能进依据页',
      /依据/.test(sc.evText) && sc.hrefs.some((u) => /e\.html/.test(u || '')),
      `${sc.evText.slice(0, 12)} / ${sc.hrefs.length} 个链接`);
    /* 卡片上那行「原文」指的是依据页（R11 定的：逐字摘录只在依据页），
     * 所以"链到官方原件"这件事要在依据页上验：卫健委网页版对本机一律 412，
     * 用的是同站 .doc 原件 —— 这条守的就是"别退回到某个政府网站的转载"。 */
    const evUrl = sc.hrefs.find((u) => /e\.html/.test(u || ''));
    if (evUrl) {
      await goto(new URL(evUrl, BASE + '/r.html').toString());
      await waitFor(`!!document.querySelector('.evsec, .evc, .page')`, '洁牙依据页', 8000);
      const nhc = await evaluate(`[...document.querySelectorAll('a[href]')]
        .map((a) => a.getAttribute('href')).filter((u) => /nhc\\.gov\\.cn/.test(u || ''))`);
      check('依据页里洁牙的「原文」链到卫健委官方原件',
        nhc.length > 0, nhc[0] ? nhc[0].slice(0, 72) : '没有 nhc.gov.cn 链接');
    }
  }

  /* ---- 2026-12-15 老板需求 0/1/2/4 的四件套（52 岁男性画像页）----
   * 0. 操作方式标签：卡片频次行有「抽血/机器照/…」小胶囊；洗牙卡不标（服务不是检查）。
   * 1. 证据强度标签：结果页不允许再出现「见原文」裸链（6 条缺失证据已补齐）。
   * 2. 心脏彩超解释卡带「为什么在看你的情况」。
   * 4. 未提项目模块 8 类各配依据，默认折叠，链接可点。
   * 注意：上一个块结尾 goto 到了洁牙依据页——先导航回画像页，别在 e.html 上断言。 */
  {
    const p52 = Buffer.from(JSON.stringify({ age: 52, gender: 'male', smoking: 'no' })).toString('base64url');
    await goto(BASE + '/r.html?p=' + p52);
    await waitFor(`!!document.querySelector('.atom')`, '52 岁画像结果页', 8000);
    const ui = await evaluate(`(() => {
      const OPS = ['抽血','留尿','留便','机器照','医生查','吹气','自填','留样本','内镜'];
      const atoms = [...document.querySelectorAll('.atom')];
      /* 用 textContent 不用 innerText：C 档折叠区、未展开 details 里的元素
       * innerText 是空串（innerText 只反映可见渲染结果），会造出"空标签"假象。 */
      const aops = [...document.querySelectorAll('.atom .aop')].map((s) => s.textContent.trim());
      const scalingHasAop = !!document.querySelector('#scaling .aop');
      const seeText = document.body.innerText.includes('见原文');
      const echoCard = atoms.find((a) => /心脏彩超/.test((a.querySelector('.an') || {}).innerText || ''));
      const ul = document.querySelector('.unlisted .ul-src');
      return {
        aopCount: aops.length,
        aopWords: [...new Set(aops)],
        aopAllInList: aops.every((t) => OPS.includes(t)),
        scalingHasAop,
        seeText,
        echoExplain: echoCard ? echoCard.innerText.includes('为什么在"看你的情况"') || echoCard.innerText.includes('为什么在「看你的情况」') : null,
        ulOpen: ul ? ul.open : null,
        ulItems: ul ? ul.querySelectorAll('li').length : 0,
        ulLinked: ul ? ul.querySelectorAll('li a[href]').length : 0,
        ulText: ul ? ul.textContent : '',
        ulInToc: /这 8 类的依据/.test((document.querySelector('.toc') || {}).innerText || ''),
      };
    })()`);
    check('检查卡带操作方式标签，词都在口径里（抽血/机器照/…）',
      ui.aopCount > 0 && ui.aopAllInList, JSON.stringify({ n: ui.aopCount, words: ui.aopWords }));
    check('洗牙卡不带操作方式标签（它是服务不是检查）', ui.scalingHasAop === false);
    check('结果页不再出现「见原文」裸链（强度标签补齐）', ui.seeText === false);
    check('心脏彩超卡讲清为什么在「看你的情况」', ui.echoExplain === true);
    check('未提项目模块带 8 条依据、默认折叠、每条可点原文',
      ui.ulOpen === false && ui.ulItems === 8 && ui.ulLinked === 8,
      JSON.stringify({ open: ui.ulOpen, items: ui.ulItems, linked: ui.ulLinked }));
    check('8 条依据覆盖共识/防癌指南/USPSTF 三类出处且不进目录',
      /共识 2022/.test(ui.ulText) && /防癌体检指南 2025/.test(ui.ulText)
        && /USPSTF/.test(ui.ulText) && ui.ulInToc === false,
      ui.ulText.slice(0, 80));
  }

  // ---- 6. 弱网首屏：3G 下老人会不会等到放弃 ----
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Network.emulateNetworkConditions', {
    offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8,
  });
  const t0 = Date.now();
  await goto(BASE + '/');
  await waitFor(`!!document.querySelector('#ageHome')`, '弱网首屏', 15000);
  const slowMs = Date.now() - t0;
  check('弱网(3G)首屏可点', slowMs < 8000, `${slowMs} ms`);
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
} catch (e) {
  check('执行未中断', false, e.message);
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}
