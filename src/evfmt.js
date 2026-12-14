// SPDX-License-Identifier: MIT
// Copyright (c) 2026 老王AI瞎bb
// See LICENSE at the repository root.

/**
 * 依据的排版口径（结果页折叠表 + 依据页卡片共用）。
 *
 * 为什么单独一个文件：同一份 `evidence[]` 要在三个地方出现 ——
 *   ① 结果页每张卡底部的「依据 N 条」折叠表（谁 / 文件 / 强度 / 原文）；
 *   ② 依据页的长卡片（机构 + 文件名 + 一句结论 + 原文摘录 + 链接）；
 *   ③ 依据分类标准的说明（标签词表）。
 * 三处的"谁"和"文件"必须切得一模一样，否则同一份依据在两页上写法不同，读者会以为不是一份。
 */

/** 出处字符串里带书名号的，把它拆成「机构 + 文件」两半 */
export const isDocTitle = (x) => /指南|共识|清单|方案|目录|标准|规范/.test(x);

/**
 * splitOrg：把 evidence.org 拆成 { who, doc }。
 *
 * 数据里有三种写法，都得认：
 *   ① 带书名号：`中华医学会消化病学分会《中国结直肠癌筛查指南》`
 *   ② 文件名直接写在 org 里、没有书名号：`SNMMI（…）Choosing Wisely 清单第 1 条`
 *   ③ 只有机构名：`USPSTF`
 * 第三种不能替它编一个文件名 —— 依据页上有原文链接，让他自己点。
 */
/**
 * 机构英文简写 → 中文全称（老板 2026-11-27 走查：所有英文简写旁都要附中文名）。
 * 放在渲染层而不是改 rules.json：结果页折叠表 / 依据页卡片 / 依据页页头三处共用
 * splitOrg，一处补名三处生效；改数据会连带动 fingerprint 和快照 hash，风险大得多。
 * 补的是纯文本，继承所在位置原有的字号/颜色，不新加样式 —— 和板块排版自然一致。
 */
export const ORG_CN = {
  USPSTF: '美国预防服务工作组',
};

const withCn = (who) => {
  const w = String(who || '').trim();
  return ORG_CN[w] ? `${ORG_CN[w]}（${w}）` : w;
};

export const splitOrg = (org) => {
  const t = String(org || '').trim();
  if (!t) return { who: '—', doc: '' };
  const m = t.match(/^(.*?)《(.+?)》\s*$/);
  if (m) return { who: withCn(m[1].replace(/[，,、\s]+$/, '') || m[1]), doc: `《${m[2]}》` };
  if (isDocTitle(t)) {
    const m2 = t.match(/^([^（(]+)（([^）)]+)）\s*(.*)$/);
    // 机构名自带「英文简写（中文全称）」时（如 SNMMI（美国核医学与分子影像学会）Choosing Wisely），
    // 别把中文名切到文件名那一列去 —— who 里就已经是「中文+英文」的完整写法，doc 只留文件编号。
    if (m2 && /\b[A-Z]{2,}\b/.test(m2[1])) {
      const doc = m2[3].trim();
      return { who: `${m2[2]}（${m2[1].trim()}）`, doc: doc || t };
    }
    const head = t.split(/[（(]/)[0].trim();
    return { who: withCn(head !== t && !isDocTitle(head) ? head : '—'), doc: t };
  }
  return { who: withCn(t), doc: '' };
};

/** 证据强度 → 人话标签 + 药丸配色。没有 strength 但有 status=pending 的，标成待核实 */
export const ST = {
  strong: ['强推荐', 'st-strong'],
  conditional: ['个体化决定', 'st-cond'],
  against: ['不推荐', 'st-against'],
  insufficient: ['证据不足', 'st-ins'],
  /* 疫苗、老年综合评估这类出处没有 GRADE 评级，强度列写的是"文件性质"。
   * 这两个词不是我们打的分，页尾的分级标准里写清了区别。 */
  guide: ['官方指南', 'st-guide'],
  consensus: ['专家共识', 'st-guide'],
  /* 依据页「去哪一栏是怎么定的」用到的两种文件：它们都不是筛查证据，
   * 而是"机构该怎么建、流程该怎么走"的规范。标签写文件性质，不写推荐强弱，
   * 页尾的分级标准里各有一句说明 —— 不这样标，读者会把它当成"这项该做"。 */
  standard: ['团体标准', 'st-guide'],
  norm: ['工作规范', 'st-guide'],
};

export const stOf = (e) => {
  if (ST[e.strength]) return ST[e.strength];
  if (e.status === 'pending') return ['待核实', 'st-ins'];
  return ['见原文', 'st-ins'];
};

/** 依据的排序口径（老板 2026-12-14）：中国优先，其次时间最新优先。
 *
 * 两条排序键：
 *   ① 国别：国内来源（指南/共识/团体标准/卫健委文件）排前面，国外的排后面。
 *   ② 时间：同国别内年份新的排前面。
 * 稳定排序 —— 同国别同年保持 rules.json 里的原始顺序，避免每次渲染跳动。
 *
 * 为什么放在渲染层而不是改数据：evidence 的原始顺序是"写作顺序"（先摆主证据再摆对照），
 * 排序是"展示口径"，两件事不该耦合；而且结果页折叠表与依据页共用 liveEv，
 * 在这里排一次，两页同步，不会出现"这页中国在前、那页美国在前"。
 *
 * 国别怎么判：org 里含中文机构特征词即视为国内。国外来源（USPSTF、SNMMI、WHO、
 * Choosing Wisely 等）org 全是英文或已知外文缩写，不含这些词。 */
const CN_ORG = /中华医学会|中国医院协会|国家卫生健康委|国家卫健委|卫健委|中华预防医学会|中国营养学会|中华护理学会|全国|国家|学会|分会|委员会|医院|研究所|中心|大学|学院|共识|指南|规范|标准/;
/** 明确的国外机构：命中就一定不是国内。
 *  必须放在 CN_ORG 前面判断 —— 「美国癌症学会（ACS）」里带「学会」二字，
 *  只看中文特征词会把它误判成国内依据（2026-12-14 实测抓到）。 */
const INTL_ORG = /美国|英国|加拿大|澳大利亚|欧洲|国际|世界卫生组织|\b(USPSTF|WHO|SNMMI|NICE|ACR|ACOG|AHA|ACS|CDC|NIH|BMJ|Lancet|Choosing Wisely|Beers)\b/i;

const isCnOrg = (org) => {
  const t = String(org || '');
  if (INTL_ORG.test(t)) return false;
  return CN_ORG.test(t);
};

/** 年份 → 可比较的数字；没有年份的排最后（year 缺失不该压过有明确年份的） */
const yearNum = (e) => {
  const m = String(e && e.year || '').match(/(\d{4})/);
  return m ? Number(m[1]) : -Infinity;
};

/** 按「中国优先 → 时间最新优先」排序；稳定，不改原数组 */
export const sortEvidence = (list) => (list || [])
  .map((e, i) => ({ e, i, cn: isCnOrg(e.org) ? 1 : 0, y: yearNum(e) }))
  .sort((a, b) => (b.cn - a.cn) || (b.y - a.y) || (a.i - b.i))
  .map((x) => x.e);

/** 只算能给人看的依据；待核实的先不摆出来（它还没核过） */
export const liveEv = (rule) => sortEvidence((rule && rule.evidence ? rule.evidence : []).filter((e) => e.status !== 'pending'));
export const evCount = (rule) => liveEv(rule).length;

/** 折叠表的一行 */
export const evRows = (rule, href) => liveEv(rule).map((e) => {
  const { who, doc } = splitOrg(e.org);
  const [label, cls] = stOf(e);
  return { who, doc, year: e.year || '', label, cls, href: href || e.url || '', ext: !!e.url && !href };
});
