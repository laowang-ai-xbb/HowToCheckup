// SPDX-License-Identifier: MIT
// Copyright (c) 2026 老王AI瞎bb
// See LICENSE at the repository root.

/**
 * 判定引擎（页面侧）
 *
 * 判定逻辑不在这里实现，直接从 scripts/lib/match.mjs 引入 —— 与校验器、
 * 统计脚本共用同一份代码。两份实现一旦漂移，就会出现"校验通过但线上判错"。
 */
import rulesJson from '../data/rules.json' with { type: 'json' };
import catalogJson from '../data/catalog.json' with { type: 'json' };
import vaccinesJson from '../data/vaccines.json' with { type: 'json' };
import { match, matchLeaf } from '../scripts/lib/match.mjs';
import { applySafety } from '../scripts/lib/safety.mjs';
import { bmiOf, bodyLevel } from './body.js';

export const rules = rulesJson.rules;
export const catalogById = new Map(catalogJson.items.map((i) => [i.id, i]));

/* 别名归一：FIT ≡ 便潜血这类"同一项两个名字"统一成一个 id。
 * evaluate（当前清单去重）和 upcoming（只报新面孔）都要用它，
 * 必须放模块层 —— 藏在 evaluate 里的话 upcoming 一引用就 ReferenceError，
 * 结果页整个渲染不出来（2026-11-24 修 Bug B 时踩过）。 */
const canon = (id) => catalogById.get(id)?.sameAs || id;
export const vaccineMeta = vaccinesJson;

/**
 * 按年龄性别筛出该考虑的疫苗。
 *
 * 刻意不按"风险因素"再筛：疫苗的适应证本来就是"到年龄就打"，
 * 加一堆条件只会让老人看不懂自己到底该不该打。
 * 真正需要个体化的是免疫状态（能不能用减毒活疫苗），那条交给接种门诊判断。
 */
export const vaccinesFor = (profile) => {
  const age = Number(profile.age) || 0;
  return vaccinesJson.vaccines.filter((v) => {
    if (age < v.ageMin || age > v.ageMax) return false;
    if (v.gender && v.gender !== profile.gender) return false;
    return true;
  });
};

/** 空画像：所有字段都有合法默认值，避免 undefined 参与比较。
 *
 * **默认值绝对不许等于任何一个选项的取值** —— 这是一条硬规矩，不是洁癖。
 * 单选题的"选中"是拿 `state.profile[key] === 选项值` 直接比的（src/main.js），
 * 所以默认值一旦撞上某个选项，那一屏一进来就有一个选项是青色的，看着像
 * "你已经答过了"。2026-11-23 老板就抓到了这个：「幽门螺杆菌查过吗」默认选中
 * 「没查过，或不记得」—— 而"没答"和"记不清"是两件事：前者该提示他补答，
 * 后者是他自己说的，不能替他认。
 *
 * 所以"未答"统一用空串（数值用 null），'unknown' 只保留一个意思：
 * 用户自己点了「不确定 / 记不清 / 没查过」。
 * scripts/lib/invariants.mjs 的 empty-profile-not-an-answer 会拦着不让它再撞上。
 */
export const emptyProfile = () => ({
  age: null,
  gender: null,
  pregnant: '',
  smoking: '',
  packYears: null,
  secondhand: '',
  alcohol: '',
  cookingOilFume: '',
  /* 体型（J10 方案 2）：
   *   bodyMode   bmi（填了身高体重）/ shape（选了「不方便说」→ 降级到方案 1）
   *              / unknown（选了「不确定」，结果页留回补入口）/ declined（连降级也不想选）
   * 这几个字段都**不参与 A/B/C 判定**，只影响结果页那句体型提示。
   * 判定细节全在 src/body.js，别在这里再写一份界值。 */
  bodyMode: 'bmi',
  bodyHeight: 0,
  bodyWeight: 0,
  bodyWaist: 0,
  bodyShape: '',
  weightLoss: '',
  occupationDust: '',
  occupationTypes: [],
  // P0/P1.0 临床事实：戒烟/暴露年限、症状与衰弱闸。
  // 默认值全部留空：空 = 没答过，'unknown' = 用户自己说不清，二者不能混。
  smokingQuitYears: '',
  secondhandYears: '',
  occupationYears: '',
  occupationAgents: [],
  symptomFlags: [],
  frailty: '',
  recentHospital: '',
  province: '',
  familyHistory: [],
  pastHistory: [],
  hpStatus: '',
  recentChecks: [],
  // 红旗症状（P0-1）：一题多选，急诊/门诊分流只出提示，不改 A/B/C 判定。
  // 'unknown'（说不清）也不触发任何警告——不知道不等于没有，卡片通用提示照常显示。
  redFlags: [],
  // 60 岁以上才问，只用于出「转诊卡」，不参与 A/B/C 判定
  fallHistory: '',
  gaitDifficulty: '',
  memoryConcern: '',
});

/** 老判定：只做规则匹配，不做临床安全后处理。
 *  保留它是为了回退与对照；页面和对外 API 一律走 evaluate()。 */
export const evaluateRaw = (profile) => {
  const buckets = { A: [], B: [], C: [] };
  for (const rule of rules) {
    if (!match(rule.when, profile)) continue;
    // 必须复制：规则是模块级共享对象，直接往上打 hidden/shownIds 会污染下一次判定
    buckets[rule.category].push({ ...rule });
  }
  const sortRuleRaw = (a, b) => (a.priority ?? 999) - (b.priority ?? 999);
  buckets.A.sort(sortRuleRaw);
  buckets.B.sort(sortRuleRaw);
  buckets.C.sort(sortRuleRaw);
  return buckets;
};

/**
 * 既往检查史 → 规则：哪条规则命中了"你最近做过这项"。
 *
 * 为什么按规则 id 精确列、不按 skipIfDoneWithin 的窗口数字反推：
 *   同样写 5 年，肠镜是 5 年一次、胃镜也是 5 年一次，但低剂量 CT 是 1 年、
 *   肝癌是半年 —— 用数字反推会把"半年内做过肝脏检查"误当成"1 年内做过 CT"。
 *   一行一条，读起来也一眼能对。
 *
 * 这里只**打标记**，不改 A/B/C 分档：填了"做过"不等于"以后不用管"，
 * 是否真的跳过由医生判断。产品负责提醒，不负责下结论。
 */
export const RECENT_CHECK_FIELDS = ['recentChecks'];
const RULE_TO_CHECK = {
  'colorectal-screening': 'colonoscopy',
  'lung-ldct-high-risk': 'ldct',
  'stomach-gastroscopy-high-risk': 'gastroscopy',
  'stomach-gastroscopy-average-risk': 'gastroscopy',
  'breast-cancer-screening': 'breast',
  'breast-cancer-screening-high-risk': 'breast',
  'cervical-cancer-screening': 'cervical',
  'liver-cancer-screening': 'liver',
};

/** 这条规则对应的检查，用户填了"最近做过"吗？ */
export const recentlyDone = (rule, profile) => {
  const key = RULE_TO_CHECK[rule.id];
  if (!key) return false;
  return Array.isArray(profile.recentChecks) && profile.recentChecks.includes(key);
};

/* ---------------- 红旗症状分流（P0-1） ----------------
 * 只做"提示去哪就医"，不改任何 A/B/C 判定，不下诊断。
 * 三档来源：急症（立刻 120）/ 门诊（尽快看医生）/ 无（含"说不清"，不触发任何警告）。 */
const EMERGENCY_FLAGS = ['stroke', 'chest', 'hemoptysis'];
const CLINIC_FLAGS = ['bloodInStool', 'cough', 'weightLoss', 'bloodInUrine', 'lump'];
/**
 * 统一症状表（P1 分级处理，2026-11-30）：
 * 就诊卡、分享文本、问卷弹层共用这份数据 —— 页面不再各写一份症状→科室/检查的映射。
 * 字段：
 *   dept  建议科室（症状与器官直接相关才写，否则空串=按急诊分诊/首诊全科）
 *   exam  相关检查说明（只写"这类症状通常查什么方向"，不是诊断，最终由医生定）
 *   tl    时限口径，出处只用国内权威文件：
 *         · 国家卫健委《急诊病人病情分级原则》：急诊四级，Ⅱ级 10 分钟内处置
 *         · 全国肿瘤防治办公室《十大常见肿瘤警告信号》
 *         · 《中国公民健康素养》第 19 条：出现这些症状应及时到医院就诊
 * 危害台账 H4：映射只写"方向"不写结论，卡片文案禁止出现"确诊/你得了"（copy-lint 把关）。
 */
export const SYMPTOM_MAP = {
  stroke:      { ur: 'emergency', dept: '急诊（拨打 120）', exam: '头部影像由急诊当场安排', tl: '' },
  chest:       { ur: 'emergency', dept: '急诊（拨打 120）', exam: '心电图等由急诊当场安排', tl: '' },
  hemoptysis:  { ur: 'emergency', dept: '急诊（拨打 120）', exam: '稳定后由急诊/门诊安排胸部影像', tl: '' },
  bloodInStool:{ ur: 'clinic', dept: '消化内科', exam: '便潜血 / 肠镜', tl: '大便带血属《十大常见肿瘤警告信号》，应尽快就诊查明原因' },
  cough:       { ur: 'clinic', dept: '呼吸内科', exam: '胸部影像（X 光 / CT）', tl: '持续咳嗽或声哑属《十大常见肿瘤警告信号》，应尽快就诊查明原因' },
  weightLoss:  { ur: 'clinic', dept: '全科 / 内科', exam: '由接诊医生安排', tl: '不明原因消瘦属《十大常见肿瘤警告信号》，应尽快就诊查明原因' },
  bloodInUrine:{ ur: 'clinic', dept: '泌尿外科', exam: '尿液检查 + 泌尿系统超声', tl: '无痛性血尿属《十大常见肿瘤警告信号》，应尽快就诊查明原因' },
  lump:        { ur: 'clinic', dept: '先挂全科，按部位转专科', exam: '影像检查 / 胃镜（吞咽困难）', tl: '不消的肿块、吞咽哽噎均属《十大常见肿瘤警告信号》，应尽快就诊查明原因' },
};
/** 横幅上显示的短名——和问卷选项同源的大白话，不在多处另写一套。 */
export const RED_FLAG_LABEL = {
  stroke: '突然脸歪、一边胳膊没劲',
  chest: '胸口像压了块石头',
  hemoptysis: '咳出一大口鲜血',
  bloodInStool: '大便带血',
  cough: '咳嗽超两周不好',
  weightLoss: '体重下降',
  bloodInUrine: '尿里带血',
  lump: '不痛的肿块',
};

/**
 * 从画像算出红旗命中。返回 { emergency:[], clinic:[] }，元素是 { v, label }。
 * 两条边界（老板 2026-11-25 拍板）：
 *   ① "说不清"（redFlags==='unknown'）→ 两组都空，不弹、不挂横幅；
 *   ② 掉体重联动：65 岁以上在老的 weightLoss 题答过 ge5，视为这里也命中一次，
 *      但结果页顶部只出一条——两处命中合并去重（clinic 组里 v=weightLoss 只留一个）。
 */
export const redFlagHits = (profile) => {
  const picked = Array.isArray(profile.redFlags) ? profile.redFlags : [];
  const has = (v) => picked.includes(v)
    || (v === 'weightLoss' && Number(profile.age) >= 65 && profile.weightLoss === 'ge5');
  const pack = (list) => list.filter(has).map((v) => ({ v, label: RED_FLAG_LABEL[v] }));
  return { emergency: pack(EMERGENCY_FLAGS), clinic: pack(CLINIC_FLAGS) };
};

/**
 * 就诊卡 payload（P1 分级处理，2026-11-30）。
 *
 * 是什么：结果页顶部那张"先说正事"的卡片的数据。四种变体，按闸门优先级取其一：
 *   exit   超龄/低龄退出（>100 或 <18；首页已拦，这里兜底老分享链接）
 *   assess 衰弱/住院（筛查前提不满足 → 老年科当面评估）
 *   em     急诊红旗（当场 120；无"等门诊"提示 —— 危害台账 H5）
 *   clinic 门诊红旗（尽快就诊 + 科室/检查方向 + 恶化信号）
 * 没有触发时返回 null（正常筛查清单，无卡）。
 *
 * 为什么在这算而不在 main.js 拼：分享文本（"发给家人"）、打印稿、结果页
 * 三处共用同一份卡数据，在引擎层出一次，三处就不会漂移。
 *
 * invariants（tests/safety-unit.mjs 钉死）：
 *   ① 闸门优先级 exit > assess > em > clinic，任何旗组合只返回一张卡；
 *   ② 用户勾过的每个症状都出现在 rows 里（合并去重，不丢线索）；
 *   ③ em 变体的 note 不含"等门诊"。
 */
export const visitCard = (profile, gate, hits) => {
  const h = hits || redFlagHits(profile);
  const em = h.emergency || [];
  const cl = h.clinic || [];
  const g = gate || {};
  const age = Number(profile.age) || 0;

  if (g.ageOutOfScope) {
    return {
      kind: 'exit',
      head: '仙人，这个工具不能服务你，你体检建议直接咨询医生。祝你万岁万岁。',
      note: '年龄填错了可以回去改。这份清单按 18–100 岁成年人设计，年龄在范围外时，常规筛查建议要由医生按实际情况给。',
      rows: [],
      net: '',
    };
  }
  if (g.frailDowngrade) {
    const syms = [...em, ...cl];
    return {
      kind: 'assess',
      head: '先让医生当面看看你。筛查的好处要几年后才看得见，你现在的身体状况，清单不能替医生下这个结论。',
      rows: [
        { k: '建议', v: '老年科当面评估（老年综合评估）' },
        { k: '带上', v: '出院小结 / 正在吃的药 / 现有体检报告' },
        ...(syms.length ? [{ k: '同时', v: `你还勾了 ${syms.map((s) => s.label).join('、')}——就诊时一并告诉医生` }] : []),
      ],
      net: NET_TEXT,
    };
  }
  if (em.length) {
    return {
      kind: 'em',
      head: '第一件事：拨打 120。你勾了需要急诊的情况，先救命，体检和门诊都不着急。',
      rows: [
        { k: '现在', v: `拨打 120（${em.map((s) => s.label).join('、')}）` },
        ...(cl.length ? [{ k: '同时', v: `${cl.map((s) => s.label).join('、')}——稳定后也要尽快门诊，别拖着` }] : []),
        { k: '带上', v: '现有的体检 / 检查报告、正在吃的药（拍照也行）' },
      ],
      net: '', // 急诊场景没有"等门诊的这几天"（老板 2026-11-29 抓的 demo bug，不许线上复现）
    };
  }
  if (cl.length) {
    const depts = [...new Set(cl.map((s) => SYMPTOM_MAP[s.v]?.dept).filter(Boolean))];
    return {
      kind: 'clinic',
      head: '先别按体检清单来。你勾了不舒服的情况——这时候要做的是门诊查清楚原因，以医生意见为准，下面的筛查排期这次全部缓办。',
      rows: [
        { k: '建议挂', v: depts.join('、') || '全科' },
        ...cl.map((s) => ({ k: s.label, v: `${SYMPTOM_MAP[s.v]?.exam || '由接诊医生安排'} · ${SYMPTOM_MAP[s.v]?.tl || '尽快就诊'}` })),
        { k: '带上', v: '现有的体检 / 检查报告、正在吃的药（拍照也行）、症状从什么时候开始的' },
        { k: '问医生', v: '这个情况要不要马上处理？需要做哪些检查？最可能是什么方向？' },
      ],
      net: NET_TEXT,
    };
  }
  return null;
};

/** 就诊卡里的恶化信号（"注意"行）。出处：全国肿瘤防治办警告信号 + 卫健委急诊分级。
 *  em 变体不显示（急诊都打了 120，没有"等门诊"可言）。 */
export const NET_TEXT = '等门诊的这几天里，如果出现：大口呕血或便血量大、发高烧、剧烈腹痛、呼吸困难加重——不要等，直接急诊。';

/**
 * B 档「看你的情况」的展示排序（老板 2026-12-07：按优先级和相关性高低排）。
 *
 * 只排展示顺序，绝不改判定：规则是否命中、进不进清单，全由 match() 决定，
 * 这里只在已经命中的 B 桶内部重新排队。A/C 桶完全不动。
 *
 * 两条排序键：
 *   ① 优先级：规则显式 priority（数值小在前）。当前 B 档都没写，按 0 处理。
 *   ② 相关性：数这条规则的 when 里有多少个"具体个人条件"真的命中了当前用户 ——
 *      familyHistory / pastHistory / hpStatus / smoking / pregnant / 职业暴露 等，
 *      每个命中 +10。ageMin / ageMax / gender / none 不计分：它们是宽泛门槛，
 *      人人都沾边，拿来排序等于没排。
 *   ③ 同分时保持 rules.json 里的原始顺序（稳定排序，避免每次渲染跳动）。
 */
const SPECIFIC_FIELDS = new Set([
  'familyHistory', 'pastHistory', 'hpStatus', 'smoking', 'pregnant',
  'occupationDust', 'occupationTypes', 'occupationAgents', 'occupationYears',
  'secondhand', 'secondhandYears', 'smokingQuitYears', 'packYears',
]);
/** 递归数 when 里命中的具体条件个数；只往下钻 any / all，none 是排除门槛不算相关度 */
const specificity = (when, profile) => {
  let n = 0;
  for (const [k, v] of Object.entries(when || {})) {
    if (k === 'any' || k === 'all') { n += v.reduce((s, c) => s + specificity(c, profile), 0); continue; }
    if (k === 'none' || k === 'ageMin' || k === 'ageMax' || k === 'gender') continue;
    if (SPECIFIC_FIELDS.has(k) && matchLeaf(k, v, profile)) n += 1;
  }
  return n;
};
const sortBForDisplay = (list, profile) => {
  /* relevance（2026-12-15 老板定稿，问题 3 方案 B）：BMI 偏低时甲功卡在 B 档提前。
   * 只动展示顺序：加分发生在 match() 之后、已命中的 B 桶内部；
   * derivedFlags 复用 body.js 的界值，不新造标准。 */
  const derived = derivedFlags(profile);
  const relevanceScore = (r) => (r.relevance || [])
    .reduce((s, rel) => s + (derived[rel.derived] ? rel.weight : 0), 0);
  return list
    .map((r, i) => ({ r, i, score: specificity(r.when, profile) + relevanceScore(r) }))
    .sort((a, b) => (a.r.priority ?? 0) - (b.r.priority ?? 0)
      || b.score - a.score || a.i - b.i)
    .map((x) => x.r);
};

/**
 * 派生标记：从原始答案算出来、供展示层（nudge 提示 / B 档排序）用的布尔值。
 * 判定（match）永远不读它 —— 体型是计算值，不能让"算出来的结论"反过来改判定集合。
 * 当前只有 bmiLow（体重偏低）；新加派生必须同步登记 scripts/validate.mjs 的白名单。
 */
export const derivedFlags = (profile) => {
  const bmi = bmiOf(profile?.bodyHeight, profile?.bodyWeight);
  if (bmi === null) return {};
  return bodyLevel(bmi, profile?.age).level === 'low' ? { bmiLow: true } : {};
};

/** 跑一遍规则：规则匹配 + 展示归一 + 最近做过标记，不做临床安全后处理。
 *  对外入口 evaluate() 在此之上再套 applySafety。 */
const evaluateBase = (profile) => {
  const buckets = { A: [], B: [], C: [] };
  for (const rule of rules) {
    if (!match(rule.when, profile)) continue;
    // 必须复制：rules 是模块级共享对象。下面要往规则上打 recentlyDone /
    // shownIds / mergedInto / hidden 这些"本次判定"的标记，直接改原对象会污染
    // 下一次判定（和另一份画像）。evaluateRaw 一直复制，这里以前漏了。
    const copy = { ...rule, recentlyDone: recentlyDone(rule, profile) };
    buckets[copy.category].push(copy);
  }
  const sortRule = (a, b) => (a.priority ?? 999) - (b.priority ?? 999);
  buckets.A.sort(sortRule);
  buckets.C.sort(sortRule);
  /* B 档按「优先级 + 与本人在答案的相关度」排（老板 2026-12-07），
   * 只重排展示顺序；判定集合完全不变。 */
  buckets.B = sortBForDisplay(buckets.B, profile);

  /* ---- 同一个检查项只出现一次 ----
   * 老板 2026-11-21 的话：「还有没有其他检查项会出现类似的问题，全面排查并解决。」
   *
   * 根因不在规则，在"规则 → 项目"是一对多：基础套餐里有便潜血和腹部超声，
   * 结直肠筛查和肝癌筛查里也有同一个 id。规则本身都成立，但渲染是"按规则出卡"，
   * 于是同一项在不同卡里各说一遍，用户以为要做两次。
   *
   * 所以判定归判定（规则各自命中，不动），**展示归一**在这里：
   *   · sameAs：别名（FIT ≡ 便潜血）→ 归到同一个 id 上；
   *   · 按 A → B → C 顺序认领，priority 小的先占（推荐做的先占，避免同项既"该做"又"不必做"）；
   *   · rule.shownIds = 这条规则实际要展示的项目；空了的整张卡不渲染。
   * 别把这项合并写进规则里 —— 规则一改，理由和依据就跟着乱。
   */
  const claimed = new Map(); // 规范 id → 认领它的规则 id
  for (const key of ['A', 'B', 'C']) {
    for (const rule of buckets[key]) {
      const shown = [];
      const merged = [];
      const local = new Set();   // 同一条规则里也可能自己撞（结肠镜规则同时列了 fit 和 stool-ob）
      for (const id of rule.catalogIds || []) {
        const c = canon(id);
        if (local.has(c)) { merged.push(c); continue; }
        if (claimed.has(c) && claimed.get(c) !== rule.id) { merged.push(c); continue; }
        local.add(c);
        claimed.set(c, rule.id);
        shown.push(id);
      }
      rule.shownIds = shown;
      rule.mergedInto = merged;
      // 一条规则的项目全被上游认领完了 → 这张卡没有新信息，不渲染（但规则本身仍算命中）
      rule.hidden = (rule.catalogIds || []).length > 0 && shown.length === 0;
    }
  }
  return buckets;
};

/**
 * 对外唯一判定入口：老规则匹配 + 临床安全后处理。
 *
 * 后处理做三件事（详见 scripts/lib/safety.mjs）：
 *   ① C 档"不推荐"先抑制 A/B 里的同一项目；
 *   ② 肺癌 LDCT 按 2025 版严格口径重判，年限不清就标"算不出来"；
 *   ③ 症状 / 衰弱 / 年龄超范围三道闸，不符合筛查前提的先不下结论。
 * 想临时回退，把这里改回 `return evaluateRaw(profile)` 即可，其余链路不用动。
 */
export const evaluate = (profile) => {
  const [buckets] = applySafety(profile, evaluateBase(profile), {
    canon: (id) => catalogById.get(id)?.sameAs || id,
  });
  return buckets;
};

/** 带诊断信息的判定：结果页用它显示三态标签、回补入口与分歧提示 */
export const evaluateDetailed = (profile) => applySafety(
  profile,
  evaluateBase(profile),
  { canon: (id) => catalogById.get(id)?.sameAs || id },
);

/** 规则对应的项目名（一条规则可能覆盖多个项目）
 *  只用 shownIds：被合并掉的项目不在这里重复出现。 */
export const itemNames = (rule) =>
  (rule.shownIds ?? rule.catalogIds ?? []).map((id) => catalogById.get(id)?.name).filter(Boolean);

/**
 * 一条规则对外展示的统一短名。
 *
 * 为什么放在数据层而不是各个页面里各写一次替换：
 *   同一条规则会被结果页卡片、复制文字、分享图、打印稿四处用到。
 *   以前"基础体检项目（每年一次的基础套餐）""肿瘤标志物套餐（体检常规组合）"
 *   在复制文字和图片里冒出来，就是因为各处的兜底逻辑不一样 —— 一处认 rule.name，
 *   一处认 catalog.name，改了一个漏三个。现在短名写在规则上，所有出口只认这一个函数。
 *
 * 没有 displayName 的规则保持原逻辑，不为这两条改全局数据。
 */
export const ruleLabel = (rule) => {
  if (!rule) return '';
  if (rule.displayName) return rule.displayName;
  const names = itemNames(rule);
  const joined = names.join('、');
  return names.length > 3 || joined.length > 30 ? (rule.name || '') : (joined || rule.name || '');
};

/**
 * 「二选一」提示（不改判定，不隐藏）。
 *
 * 便潜血/FIT 和肠镜查的是同一件事，四五十岁的人不该两个都做。
 * 但我**没有**把其中一条藏掉：藏掉便潜血会让基础套餐少一项；藏掉肠镜更糟 ——
 * 那是灵敏度和获益都更高的一条，藏它等于把人往差的那条路上推。
 * 所以做法是两条都留着，各带一句"和另一个二选一"。
 */
export const mutexNotes = (buckets) => {
  const present = [];
  for (const key of ['A', 'B', 'C']) {
    for (const rule of buckets[key]) {
      if (rule.hidden) continue;
      for (const id of rule.shownIds || []) {
        const it = catalogById.get(id);
        if (it?.exclusiveGroup) present.push({ id, name: it.name, group: it.exclusiveGroup, rule });
      }
    }
  }
  const out = new Map();
  for (const x of present) {
    const others = present.filter((y) => y.group === x.group && y.id !== x.id && y.rule.id !== x.rule.id);
    if (!others.length) continue;
    out.set(x.rule.id, `和「${others.map((o) => o.name).join('」「')}」二选一，不用都做`);
  }
  return out;
};

/**
 * "再过 N 年该加什么"。
 *
 * 不能用 rule.when.ageMin 直接算：很多规则的年龄写在嵌套条件里
 * （肠镜是 any[all[ageMin 45], all[家族史 + ageMin 40]]，PSA 同理），
 * 顶层没有 ageMin，直接读会让最重要的几条预告永远消失。
 *
 * 正解是"把年龄推到 N 年后重新判一次"，命中即说明到那年真的会加。
 * 这既不需要解析嵌套，也不会把"45 岁起且幽门螺杆菌阳性"预告给一个阴性的 44 岁用户。
 */
export const upcoming = (profile, buckets) => {
  if (!profile.age) return [];
  const already = new Set(buckets.A.map((r) => r.id).concat(buckets.B.map((r) => r.id)));
  /* 「再过几年」只报新面孔。
   * 2026-11-24 老板走查：44 岁的预告里出现「便潜血」，可它就在今年的基础套餐里——
   * 同一项既在"今年要做"又在"过两年要加"，用户会以为自己漏了什么。
   * 所以把当前清单里真实在展示的项目（规范化后）收进来，预告规则先滤掉这些老面孔，
   * 只剩新项目的才预告；一张卡里也只说新加的那几项（肠镜后面不再挂着便潜血）。
   * 只认 A/B（真正在让人做的事），不算 C——「不必做」卡里的项目不该挡住将来的推荐。 */
  const presentIds = new Set();
  for (const key of ['A', 'B']) {
    for (const r of buckets[key]) {
      if (r.hidden) continue;
      for (const id of r.shownIds || []) presentIds.add(canon(id));
    }
  }
  const out = [];
  for (const source of rules) {
    if (source.category !== 'A' || already.has(source.id)) continue;
    for (let gap = 1; gap <= 5; gap++) {
      const age = profile.age + gap;
      if (age > 100) break;
      if (match(source.when, { ...profile, age })) {
        const fresh = (source.catalogIds || []).filter((id) => !presentIds.has(canon(id)));
        if ((source.catalogIds || []).length > 0 && fresh.length === 0) break;
        // 预告卡只展示新加的项目，但绝不能改写模块级规则对象 ——
        // 以前 rule.shownIds = fresh 会永久改掉 rules，下一次 evaluate()
        // 的 shownIds 起点就被这次预告带偏。复制一份再改。
        const rule = { ...source };
        rule.shownIds = fresh;
        out.push({ rule, gap });
        break;
      }
    }
  }
  return out.sort((a, b) => a.gap - b.gap);
};
