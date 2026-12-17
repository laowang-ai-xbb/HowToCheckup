// SPDX-License-Identifier: MIT
// Copyright (c) 2026 老王AI瞎bb
// See LICENSE at the repository root.

/**
 * 问题流定义：一屏一题。
 *
 * 设计原则：
 * - 只有年龄和性别必答，其余都能「跳过/不确定」——不确定一律不触发高危条件，绝不因不确定而升档。
 * - 每个选项都用大白话，术语第一次出现必须解释（"包年"、"一级亲属"）。
 * - 依赖题：只有选了「是」才展开，避免一上来就一堆题。
 *
 * 词表（全站只有这三种"不知道"，一种说法只对应一个值，validate 会拦：
 * ------------------------------------------------------------------
 *   unknown   真的不知道 / 记不清 / 没查过      → 界面写「不确定」「记不清」「没查过」
 *   declined  知道，但不想说                    → 界面只写「不方便说」
 *   阴性值     明确没有                         → 界面写「不是」「都没有」
 *
 * 为什么必须分开：这两件事对结果的影响完全不同。「不确定」是可以补的（翻报告、
 * 问家人），补完之后清单会变；「不方便说」是你的权利，产品要做的是承认清单因此
 * 不完整，而不是假装它完整。合并成一个值，结果页就只能说一句含糊的"部分项目未包含"。
 */

/* 「是 / 不是」型题（吸烟、二手烟、职业粉尘、油烟这类）
 *
 * 这里装的是「不方便说」，<b>不是</b>「不确定」。老板 2026-11-20 拍板：
 * 你自己抽不抽烟、家里有没有人抽，不存在"不知道"，只有"不想说"。
 * 原来给「不确定」等于替他承认"我不知道自己抽不抽烟"，既荒谬，又会让
 * "不确定"和"不方便说"这两个完全不同的东西混成一个按钮。
 */
const YN = [
  { v: 'yes', l: '是' },
  { v: 'no', l: '不是' },
  { v: 'declined', l: '不方便说' },
];

/* 体型降级路径（方案 1）的四个选项。
 *
 * 老板 J10 的原话：「方案1中不要出现偏瘦、正常、偏胖、肥胖这些用词」。
 * 换成买衣服时真实会遇到的事 —— 它比"我算不算胖"好回答，也不会让人被一个词扎一下。
 * 只有选了「不方便说」才会走到这里，所以它不是第五道题，是一个退路。
 */
export const SHAPE_OPTIONS = [
  { v: 's', l: '衣服总是买最小码', sub: '或者常常买不到合身的' },
  { v: 'm', l: '和大多数人差不多', sub: '店里常见的码都能穿' },
  { v: 'l', l: '要往上买大一码', sub: '腰这里容易紧' },
  { v: 'xl', l: '要买大两三码', sub: '或者普通店里买不到' },
];

export const questions = [
  {
    key: 'age',
    kind: 'age',
    title: '你今年多大？',
    hint: '按周岁填。这决定了大部分项目的起始年龄。',
  },
  {
    key: 'gender',
    kind: 'single',
    title: '性别',
    hint: '乳腺、宫颈、前列腺相关的项目由它决定。',
    options: [
      { v: 'male', l: '男' },
      { v: 'female', l: '女' },
    ],
  },
  {
    /* 红旗症状（P0-1，老板 2026-11-25 定稿）：一道安全检查，插在性别之后。
     * 为什么前置：真有急诊症状的人，多答一题都是在耽误——放最后等于让人先花三分钟填完
     * 再告诉他"你该先去医院"，那三分钟本就不该花。
     * 为什么不改 A/B/C：这是安全分流，不是筛查判定。勾了只是弹提示/加横幅，
     * 清单照出、分档照旧——工具没有资格替医生下诊断。
     * tone=emergency 的三项当场弹 120；tone=clinic 的五项结果页挂横幅。
     * "说不清"走 unknownLabel（存 'unknown'）：拿不准的人有台阶，不触发任何警告，
     * 但卡片上原有的通用红旗提示照常显示——不知道不等于没有。 */
    key: 'redFlags',
    kind: 'multi',
    title: '这些情况，最近有没有？',
    optional: true,
    noneLabel: '这些都没有',
    unknownLabel: '说不清',
    redFlag: true,
    options: [
      { v: 'stroke', l: '突然脸歪、一边胳膊没劲或说话不清', tone: 'emergency' },
      { v: 'chest', l: '胸口像压了块石头，超过 15 分钟', tone: 'emergency' },
      { v: 'hemoptysis', l: '咳出一大口鲜血', tone: 'emergency' },
      { v: 'bloodInStool', l: '大便带血、发黑，或排便习惯变了超两周', tone: 'clinic' },
      { v: 'cough', l: '咳嗽超两周不好，或声音一直哑', tone: 'clinic' },
      { v: 'weightLoss', l: '没刻意减肥，体重却掉了 5% 以上', tone: 'clinic' },
      { v: 'bloodInUrine', l: '尿里带血', lFemale: '尿里带血；非经期或同房后出血', tone: 'clinic' },
      /* 2026-12-17 老板拍板：这句文案原本不分性别地带着「女性非经期或同房后出血」，
       * 男性用户读到"女性"两个字只会在跟他无关的半句上琢磨。改成渲染时按性别取字：
       * 男版只留「尿里带血」，女版补上非经期/同房后出血这条妇科红旗。选项值不变
       * （都是 bloodInUrine），engine.redFlagHits 的判定不受任何影响。 */
      { v: 'lump', l: '不痛的肿块越来越大，或吃东西哽噎', tone: 'clinic' },
    ],
  },
  {
    key: 'smoking',
    kind: 'single',
    title: '你吸烟吗？',
    hint: '包括现在吸和以前吸。这一项决定了要不要做肺癌筛查。',
    options: [
      { v: 'yes', l: '现在吸' },
      { v: 'quit', l: '以前吸，戒了' },
      { v: 'no', l: '不吸' },
      { v: 'declined', l: '不方便说' },
    ],
  },
  {
    key: 'packYears',
    kind: 'single',
    title: '大概吸了多少？',
    hint: '「包年」= 每天几包 × 吸了几年。每天 1 包吸 20 年 = 20 包年；每天 2 包吸 10 年 = 20 包年。戒了也要填：肺癌筛查看的是一辈子累计吸了多少。',
    showIf: (p) => p.smoking === 'yes' || p.smoking === 'quit',
    // 注意：这里的数值不是真实包年数，而是"跨没跨过 20 包年这条线"的档位标记。
    // 规则里统一写 packYears >= 20，所以标记取 20 / 10 / 0。
    // 若将来某条规则需要 30 包年，必须回来加档，否则那条规则永远不触发 ——
    // validate.mjs 的"阈值可达性"检查会拦住这种情况。
    options: [
      { v: 20, l: '20 包年以上', sub: '比如每天 1 包超过 20 年' },
      { v: 10, l: '不到 20 包年', sub: '比如每天 1 包不到 20 年' },
      { v: 0, l: '说不清', sub: '按不到 20 包年处理' },
    ],
  },
  {
    key: 'smokingQuitYears',
    kind: 'single',
    title: '戒了多久了？',
    hint: '2025 版肺癌筛查指南：戒烟 5 年以内还能继续筛查，超过 5 年建议停止。记不清就选最后一项，我们不会替你猜。',
    showIf: (p) => p.smoking === 'quit',
    options: [
      { v: 'lt5', l: '5 年以内', sub: '含刚好 5 年' },
      { v: 'ge5', l: '超过 5 年' },
      { v: 'unknown', l: '记不清' },
    ],
  },
  {
    key: 'secondhand',
    kind: 'single',
    title: '长期吸二手烟吗？',
    hint: '和家人同住、或同室办公，长期暴露在别人吸烟的环境里。',
    options: YN,
  },
  {
    key: 'secondhandYears',
    kind: 'single',
    title: '大概吸了多少年二手烟？',
    hint: '20 年以上是一个关键线；有肺癌家族史时 15 年就有意义。记不清就选最后一项。',
    showIf: (p) => p.secondhand === 'yes',
    options: [
      { v: 'ge20', l: '20 年以上' },
      { v: 'ge15', l: '15 到 20 年' },
      { v: 'lt15', l: '不到 15 年' },
      { v: 'unknown', l: '记不清' },
    ],
  },
  {
    key: 'alcohol',
    kind: 'single',
    title: '喝酒情况',
    hint: '按「一周几次」「一次到多少」估一下，不用精确。',
    /* 老板 2026-11-20：「经常喝、量不小」每个人理解不一样 —— 有人觉得一周一次就叫经常。
       改法：不问"算不算经常"（那是让他自己下判断），问"一周几次、一次到不到量"（那是回忆具体事实）。
       取值仍是 none / light / heavy，不动 rules.json 的映射。
       「重度饮酒」的临床口径（每天 ≥50g 纯酒精）由数据层留底，不给用户看 —— 见 data/inputs.schema.json。 */
    options: [
      { v: 'none', l: '基本不喝', sub: '一年也就几次' },
      { v: 'light', l: '一周一两次', sub: '一次一两瓶啤酒，或一两杯' },
      { v: 'heavy', l: '一周三四次以上', sub: '或一次喝到醉、喝到断片' },
      { v: 'declined', l: '不方便说' },
    ],
  },
  {
    key: 'occupationDust',
    kind: 'single',
    title: '工作环境里有粉尘、石棉、化工吗？',
    hint: '长期吸入这类物质会增加肺癌风险。',
    options: YN,
  },
  {
    key: 'occupationTypes',
    kind: 'multi',
    title: '具体是哪一类？',
    hint: '可多选',
    optional: true,
    showIf: (p) => p.occupationDust === 'yes',
    options: [
      { v: 'construction', l: '建筑、装修' },
      { v: 'mining', l: '矿山、隧道' },
      { v: 'chemical', l: '化工、印染、橡胶' },
      { v: 'welding', l: '焊接、金属加工' },
      { v: 'diesel', l: '柴油车、发动机尾气' },
      { v: 'other', l: '其他' },
    ],
  },
  {
    key: 'occupationAgents',
    kind: 'multi',
    title: '具体接触过下面这些吗？',
    hint: '2025 版肺癌筛查指南点名的职业致癌物。普通粉尘、抽烟的房间里有人吸烟，不算这里的"明确致癌物"。可多选；记不清就选最后一项。',
    optional: true,
    showIf: (p) => p.occupationDust === 'yes',
    noneLabel: '这些都没有',
    options: [
      { v: 'radon', l: '氡（矿井、地下室）' },
      { v: 'arsenic', l: '砷' },
      { v: 'beryllium', l: '铍' },
      { v: 'chromium', l: '铬及其化合物' },
      { v: 'asbestos', l: '石棉' },
      { v: 'chloromethyl', l: '氯甲醚' },
      { v: 'silica', l: '二氧化硅（石英砂）' },
      { v: 'coke', l: '焦炉逸散物' },
      { v: 'soot', l: '煤烟' },
      { v: 'other', l: '其他（说不清就算了）' },
    ],
  },
  {
    key: 'occupationYears',
    kind: 'single',
    title: '这类接触有多久了？',
    hint: '指南口径：明确致癌物累计 5 年以上；如果强度很高，1 年以上就算。',
    showIf: (p) => p.occupationDust === 'yes',
    options: [
      { v: 'ge5', l: '5 年以上' },
      { v: 'high1', l: '不到 5 年，但强度很高', sub: '比如天天接触、防护很差' },
      { v: 'lt5', l: '不到 5 年，强度一般' },
      { v: 'unknown', l: '记不清' },
    ],
  },
  {
    key: 'familyHistory',
    kind: 'multi',
    title: '父母、子女、亲兄弟姐妹里，有人得过这些病吗？',
    hint: '只算血缘最近的一圈亲属（一级亲属）。记不全就选最后一项，别硬选「都没有」。',
    optional: true,
    // 原来这个按钮写的是「都没有 / 不清楚」—— 把"明确没有"和"不知道"混成一个值，
    // 结果就是选了"不清楚"的人被当成"没有"，该提前 5–10 年开始的肠镜、乳腺项目一条都不出。
    noneLabel: '都没有',
    unknownLabel: '不确定，记不清',
    options: [
      { v: 'colorectal', l: '结直肠癌' },
      { v: 'stomach', l: '胃癌或食管癌' },
      { v: 'lung', l: '肺癌' },
      { v: 'liver', l: '肝癌' },
      { v: 'breast', l: '乳腺癌' },
      { v: 'ovarian', l: '卵巢癌' },
      { v: 'prostate', l: '前列腺癌' },
      { v: 'thyroid', l: '甲状腺癌' },
      /* 2026-11-21 老板定：家族史不止影响癌症，也影响血糖与血管的检查。
       * 只加有规则响应的两项 —— 高血压刻意不加：血压本来就在基础套餐里，
       * 加了也只是多勾一个不产生作用的选项（跟"阿尔茨海默病不进规则"同一条理由）。 */
      { v: 'diabetes', l: '糖尿病' },
      { v: 'prematureCvd', l: '心梗、脑卒中（男<55 岁 / 女<65 岁发病）' },
      /* 2026-11-23 老板拍板：65+ 且有痴呆家族史，结果页给一条折叠的风险提示。
       * 它是风险沟通，不是筛查项目：USPSTF 2020 对 ≥65 岁无症状人群认知筛查给 I 级，
       * 不因为家族史就变成"建议做认知筛查"，所以这值不进任何 A/B/C 规则。 */
      { v: 'dementia', l: '阿尔茨海默病 / 其他痴呆' },
    ],
  },
  {
    key: 'pastHistory',
    kind: 'multi',
    title: '你自己确诊过下面这些吗？',
    hint: '这几项会改变检查的重点：确诊过的病，查的是并发症，不是再筛一遍。',
    optional: true,
    noneLabel: '都没有',
    unknownLabel: '不确定，记不清',
    options: [
      { v: 'hbv', l: '乙肝或丙肝' },
      { v: 'cirrhosis', l: '肝硬化' },
      { v: 'chronicGastric', l: '慢性萎缩性胃炎、胃溃疡、胃息肉' },
      { v: 'chronicLung', l: '慢阻肺、肺纤维化' },
      { v: 'diabetes', l: '糖尿病' },
      { v: 'hypertension', l: '高血压' },
      { v: 'cvd', l: '心梗、脑卒中、冠心病' },
      /* 2026-11-20 老板点名的彩蛋触发项之一。原来问卷里根本没有"阿尔茨海默病"这个选项，
         彩蛋就永远不可能出现 —— 所以先把它加进来。
         注意：这一步只保证"选得出"，它对清单还没有影响（认知相关的评估项目与家族史扩展
         一起做，见对齐台 R1 / EGG 两条）。选得出但清单不变，是已知的、写在案上的欠账。 */
      { v: 'dementia', l: '阿尔茨海默病 / 其他痴呆' },
      { v: 'cancer', l: '癌症（任何部位）' },
      { v: 'thyroid', l: '甲状腺结节、甲减、甲亢' },
      /* 2026-11-26 老板点名四个细分项。都按"确诊过的病=查并发症/按分级随访，不是再筛一遍"处理，
       * 每项在 rules.json 有对应 follow 卡（ckd / intestinal-metaplasia / birads / lung-nodule）。 */
      { v: 'ckd', l: '慢性肾病' },
      { v: 'intestinalMetaplasia', l: '肠化生' },
      /* 2026-12-17 老板拍板：BI-RADS 是乳腺影像报告的分级系统，男性常规不做乳腺
       * 影像（男性乳腺癌不足全部病例的 1%，指南均不对常规男性推荐筛查），自然
       * 不存在这个诊断。genders 门控见文件底部的 visibleOptions。 */
      { v: 'birads', l: '乳腺 BI-RADS 分级异常（3 类及以上）', genders: ['female'] },
      { v: 'lungNodule', l: '肺结节' },
    ],
  },
  {
    key: 'hpStatus',
    kind: 'single',
    title: '幽门螺杆菌查过吗？',
    hint: '就是体检里那个「吹气试验」（碳 13 / 碳 14）。没查过就选最后一项。',
    options: [
      { v: 'positive', l: '查过，是阳性' },
      { v: 'negative', l: '查过，是阴性' },
      { v: 'unknown', l: '没查过，或不记得' },
    ],
  },
  {
    /* 既往检查史（P0-2 路 A + P1-10）。和上面那题一起回答"以前查过什么"。
     * 为什么做成一题多选、而不是每项追问具体年份：
     *   · 老人记不住"肠镜是 2022 年还是 2023 年"，问年份只会得到猜的数；
     *   · skipIfDoneWithin 要的只是"最近这个间隔内做没做"，一个勾就够；
     *   · 只问常做的六类，避免问卷膨胀。
     * 为什么选了也不改清单分档：见 inputs.schema.json 的 intentionalNoRule —— 
     * "做过"不等于"以后不用管"，是否跳过交给医生，产品只提示。 */
    key: 'recentChecks',
    kind: 'multi',
    title: '这几项检查，最近做过了吗？',
    /* 文案三条硬规矩（copy-lint 会守）：
     *   ① 不出现「按间隔」这类内部词 —— 那是 skipIfDoneWithin 的说法，用户没听过；
     *   ② 不选「它会让清单…」这种解释产品机制的句式 —— 用户答这题时还没见到清单；
     *   ③ 多选题只渲染 l，不渲染 sub（见 main.js 的 multi 分支）。时间窗口必须写进 l，
     *      否则写了也看不见 —— 这一版就是踩了这个坑才让「最近」变成一句空话。
     * 括号里的数字就是「最近」，不再另行解释；医学名词就地解释，别堆在提示里占半屏。 */
    hint: '注意选项标注的年限；拿不准就不选。',
    optional: true,
    noneLabel: '最近都没做过',
    unknownLabel: '记不清',
    options: [
      { v: 'colonoscopy', l: '肠镜 5 年内' },
      { v: 'gastroscopy', l: '胃镜 5 年内' },
      { v: 'ldct', l: '胸部低剂量 CT 1 年内' },
      /* 2026-12-17 老板拍板：乳腺和宫颈两项只给女性看。
       *   宫颈 —— 宫颈癌筛查对象是「有宫颈的人」（USPSTF 原文 individuals who
       *            have a cervix）；男性无宫颈，男性虽可感染 HPV，但没有任何指南
       *            推荐对常规男性人群做 HPV 筛查，摆出来只会误导。
       *   乳腺 —— 男性乳腺癌不足全部病例的 1%，USPSTF / ACS / CSCO 均不对常规
       *            男性推荐乳腺影像筛查；男性乳房问题由红旗题「不痛的肿块」覆盖。
       * 注意：家族史题（familyHistory）的乳腺癌/前列腺癌/卵巢癌选项【不】按性别
       * 过滤 —— 那题问的是亲属，女性用户的父亲兄弟照样可能得前列腺癌。
       * 「自己身体上的事」按性别过滤，「亲属身上的事」不过滤，这条边界别破。 */
      { v: 'breast', l: '乳腺超声 / X 光 1 年内', genders: ['female'] },
      { v: 'cervical', l: '宫颈刮片 / HPV 检测 3 年内', genders: ['female'] },
      { v: 'liver', l: '肝脏超声 + 抽血 半年内' },
    ],
  },
  {
    key: 'body',
    kind: 'body',
    title: '体型',
    /* 老板 J10 定的方案 2：以「算」为主。
     * 为什么不再让用户自选偏瘦/正常/偏胖/肥胖：那是在让他替医生下判断，
     * 而多数人往轻里选（"我算不算胖"本来就是最容易被自己骗过去的一道题）。
     * 改成回忆两个事实数字，档位由我们算。
     *
     * 两个逃生口（老板点名要的）：
     *   不确定   —— 记不清体重，回头能补；结果页留着补数据的入口。
     *   不方便说 —— 不愿意报体重，降级到方案 1（凭买衣服的感觉选一个），不是跳过。
     * 方案 1 的四个选项刻意只写衣服尺码，不出现偏瘦 / 正常 / 偏胖 / 肥胖 任何一个词。 */
    hint: 'BMI 就是体重除以身高的平方。填两个数我替你算。',
    /* 这一道题填的不是一个字段，是五个（身高、体重、腰围、走哪条路、降级档）。
     * 列在这里，validate 才知道这些字段"界面上填得了"，不会当成死角。 */
    fields: ['bodyMode', 'bodyHeight', 'bodyWeight', 'bodyWaist', 'bodyShape'],
    optional: true,
  },
  {
    key: 'weightLoss',
    kind: 'single',
    title: '近一年，体重掉了多少？',
    /* 只看一个切点：非计划性下降 5%。老人掉体重是最容易被漏掉的一句，
     * 而它同时指向两件事 —— 肌少症，和有没有别的病在消耗。 */
    hint: '没刻意减肥，体重却往下走。凭印象估一下就行，拿不准选最后一项。',
    showIf: (p) => Number(p.age) >= 65,
    options: [
      { v: 'none', l: '基本没变' },
      { v: 'lt5', l: '掉了一点，不到 5%', sub: '比如 60 公斤掉到 58 公斤' },
      { v: 'ge5', l: '掉了 5% 以上', sub: '比如 60 公斤掉到 57 公斤以下' },
      { v: 'unknown', l: '不确定' },
    ],
  },
  {
    key: 'cookingOilFume',
    kind: 'single',
    title: '经常炒菜、长期接触油烟吗？',
    optional: true,
    options: YN,
  },
  {
    key: 'pregnant',
    kind: 'single',
    title: '现在怀孕或正在备孕吗？',
    hint: '孕期和备孕期的检查路径不同，X 线、CT 等需要延期。',
    /* 老板 2026-11-23 拍板：WHO 的育龄妇女口径是 15–49 岁；ACOG 说 45 岁后自然怀孕
     * unlikely，但也明确绝经前仍可能怀孕。所以 50+ 不再常规问备孕题（78 岁女性还要答
     * 这道题显然不合场景），但不假装生理上绝对不可能 —— 结果页给 50+ 女性留一句
     * 「已怀孕/辅助生殖请走产科路径」的兜底提示。 */
    showIf: (p) => p.gender === 'female' && Number(p.age) <= 49,
    options: [
      { v: 'no', l: '没有' },
      { v: 'yes', l: '是' },
      { v: 'declined', l: '不方便说' },
    ],
  },

  /* ---- 60 岁以上的三问 ----
   *
   * 这三题对应的专业名字分别是「跌倒史」「计时起立行走（TUGT）」「认知筛查（AD8 / Mini-Cog）」。
   * 专业的名字一律不出现 —— 用户不需要知道量表叫什么，只需要回答生活里的事。
   *
   * 为什么不让用户自己做量表：
   *   TUGT 要秒表、一把固定高度的椅子、3 米直线；Mini-Cog 要当面念三个词、画钟。
   *   在手机上自测出来的数不可信，而我们又拿它去出建议，等于用假数据做真决策。
   *   所以产品只负责「问出来」，判断和评分交回给医生。
   *
   * 门控在 60 岁：低于 60 岁的人答这三题，阳性率很低，只会平白多三屏。
   */
  {
    key: 'fallHistory',
    kind: 'single',
    title: '最近一年，摔倒过吗？',
    hint: '不是绊一下，是真的摔倒了，或者差点摔、被人扶住。',
    showIf: (p) => Number(p.age) >= 60,
    options: [
      { v: 'no', l: '没有' },
      { v: 'yes', l: '摔倒过' },
      { v: 'unknown', l: '记不清' },
    ],
  },
  {
    key: 'gaitDifficulty',
    kind: 'single',
    title: '从椅子上站起来、走几步再坐下，要扶东西吗？',
    hint: '不用计时，按平时的情况说就行。',
    showIf: (p) => Number(p.age) >= 60,
    options: [
      { v: 'no', l: '不用扶' },
      { v: 'yes', l: '要扶' },
      { v: 'unknown', l: '说不清' },
    ],
  },
  {
    key: 'memoryConcern',
    kind: 'single',
    title: '家里人说过你记性变差吗？',
    hint: '比如忘了关火、忘了吃没吃药、刚说过的话又问一遍。',
    showIf: (p) => Number(p.age) >= 60,
    options: [
      { v: 'no', l: '没说过' },
      { v: 'yes', l: '说过' },
      { v: 'unknown', l: '不确定' },
    ],
  },

  /* ---- 筛查前提三问 ----
   * 指南的筛选对象都是"无症状、预期寿命够、能耐受后续检查治疗"的人。
   * 以前问卷不问这些，等于把本来该去门诊的人按"健康人筛查"清单对待 ——
   * 这不是少一项的问题，是整份清单用错了场景。只问生活中能答的事实，不下判断。 */
  {
    key: 'symptomFlags',
    kind: 'multi',
    title: '最近有没有下面这些不舒服？',
    hint: '筛查是给没有症状的人做的。有这些情况要先去门诊看，不要等体检。可多选。',
    showIf: (p) => Number(p.age) >= 50,
    optional: true,
    noneLabel: '这些都没有',
    options: [
      { v: 'cough2w', l: '咳嗽超过两周' },
      { v: 'hemoptysis', l: '痰里带血' },
      { v: 'chestPain', l: '胸痛、声音嘶哑' },
      { v: 'breathless', l: '走几步就喘得厉害' },
      { v: 'weightLoss', l: '没减肥却瘦了很多' },
    ],
  },
  {
    key: 'frailty',
    kind: 'single',
    title: '平时出门、上厕所这些，需要人帮忙吗？',
    hint: '筛查的获益要好几年才看得见。身体差一点的人，先让医生判断值不值，比多做几项检查重要。',
    showIf: (p) => Number(p.age) >= 70,
    options: [
      { v: 'no', l: '不用帮忙' },
      { v: 'yes', l: '需要人帮忙' },
      { v: 'unknown', l: '不确定' },
    ],
  },
  {
    key: 'recentHospital',
    kind: 'single',
    title: '最近一年住过院吗？',
    hint: '住院两次以上，说明身体状况最近变化比较大，筛查方案该由医生重新看一眼。',
    showIf: (p) => Number(p.age) >= 70,
    options: [
      { v: 'none', l: '没有' },
      { v: 'one', l: '住过一次' },
      { v: 'ge2', l: '两次或以上' },
      { v: 'unknown', l: '记不清' },
    ],
  },
];

/** 根据当前已答内容，算出还要问哪些题 */
export const activeQuestions = (profile) =>
  questions.filter((q) => (q.showIf ? q.showIf(profile) : true));

/* ---- 选项级性别门控（2026-12-17 老板拍板） ----
 * 只服务一条边界：问「用户自己身体」的题（确诊过什么、做过什么检查），
 * 女性专属的选项不该出现在男性的屏幕上；问「亲属」的题（家族史）永远不过滤。
 * 门控是声明式的 genders 数组（['female'] / ['male']），不用函数式 showIf ——
 * 校验器要静态解析它（1.9 条：被 genders 排除的选项若有规则引用，
 * 那条规则的 when.gender 必须落在 genders 之内），函数式会让这道检查退化成运行时。 */

/** 一道题在当前 profile 下真正可见的选项（渲染与动作处理必须共用，别各算各的） */
export const visibleOptions = (q, profile) =>
  !q.options || !profile?.gender
    ? (q.options || [])
    : q.options.filter((o) => !o.genders || o.genders.includes(profile.gender));

/** 选项文案按性别取字：l 是默认版（男版/通用），lFemale 是女版。红旗题 bloodInUrine 用 */
export const optLabel = (o, profile) =>
  profile?.gender === 'female' && o.lFemale ? o.lFemale : o.l;

/** 性别是后改的：先选「女」勾了宫颈刮片、再回头改成「男」——旧勾会残留在
 * profile 里，制造「男性做过宫颈刮片」的幽灵记录。在 gender 被写入后调用一次，
 * 把当前性别下看不见的选项值清掉：multi 清成空数组（与「都没有」同语义），
 * single 直接删字段（回到未答态）。对没带 genders 的题什么都不做，幂等。 */
export const pruneInvisible = (profile) => {
  if (!profile?.gender) return profile;
  for (const q of questions) {
    if (!q.options?.some((o) => o.genders) || q.key === 'gender') continue;
    const vis = new Set(visibleOptions(q, profile).map((o) => String(o.v)));
    /* 「记不清/不确定」（'unknown'）是 unknownLabel 按钮写的合法出口值，
     * 不在 options 里 —— 不加进来会被当成看不见的选项误删。
     * （「不方便说」declined、「都没有」空数组都在 options/数组语义里，不用特判。） */
    if (q.unknownLabel) vis.add('unknown');
    if (Array.isArray(profile[q.key])) {
      profile[q.key] = profile[q.key].filter((v) => vis.has(String(v)));
    } else if (profile[q.key] != null && !vis.has(String(profile[q.key]))) {
      delete profile[q.key];
    }
  }
  return profile;
};

