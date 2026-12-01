---
name: howtocheckup-skill
description: 按年龄、性别和风险因素生成循证体检清单，分「建议做 / 看你的情况 / 不用做」三档，每条附指南依据，可现场联网核对原文。当用户问自己或家人该做什么体检、体检套餐怎么选、某个检查项目该不该做、怎么看体检清单、或贴来长命百岁体检项目指南（HowToCheckup）的分享链接（含 #p= 画像）时使用。本 skill 只做判定和解释，不提供诊断。
agent_created: true
---

# 体检清单判定（howtocheckup-skill）

## 这个 skill 是什么

把「长命百岁体检项目指南」（HowToCheckup）的判定能力装进对话：用户说自己的情况，输出一份和网页**同源同结果**的体检清单，并按 agent 的能力现场核对依据原文——比网页更及时。

**核心铁律：判定只由 `scripts/screen.mjs` 做。不许自己推演"该做什么检查"，不许改规则里的一句话。**

## 什么时候用

- 「我 52 岁男，抽烟，该做什么体检」
- 「我妈 70 岁，有糖尿病，体检要做哪些」
- 「PET-CT 有必要做吗」「肿瘤标志物套餐该不该查」
- 用户贴来 `#p=eyJ...` 的分享链接，要还原那份清单
- 用户要核对某条结论的依据出处

不用在：解读具体体检报告数值、判断症状、推荐医院或医生、任何带诊断意味的请求——这些明确说"不做，请找医生"（见 `references/redlines.md`）。

## 怎么工作（四步）

### 第一步：把用户的话翻译成画像 JSON

读 `references/fields.md` 拿到字段对照表。**只翻译，不推断**：用户没说的字段就留空，绝不替他填。必填只有 `age`（数字）和 `gender`。

用户贴了 `#p=` 链接时，用 node 解 base64url 还原画像：

```bash
node -e "const p=new URL('粘贴的完整链接').hash.match(/p=([^&]+)/)[1]; console.log(Buffer.from(p,'base64url').toString())"
```

画像字段不齐时，先问用户补齐关键项（年龄、性别必问；吸烟、家族史、既往病史按需要问），**一次最多问两三个**，别像问卷一样连珠炮。用户说"不方便说"就留空，不追问。

### 第二步：跑判定（唯一判定入口）

把画像 JSON 写成临时文件（或内联传），跑：

```bash
node scripts/screen.mjs --profile-file <画像文件> --json > result.json
```

这一步的输出是**权威判定**，一个字都不许改。`--json` 给机器读（下一步取证用），不带 `--json` 给人读（已经是排好版的 Markdown，末尾自带署名和免责）。

### 第三步：现场取证核对（这是比网页强的地方）

对本次命中的规则，现场重抓依据原文、逐字核对引文：

```bash
node scripts/verify.mjs --result result.json --out degraded.json
```

- 核过的来源、命中几条引文、哪些降级，脚本会打在 stderr 和 stdout。
- 用户没要求看依据、或明确说"不用查那么细"时，可跳过这步，直接用第二步结果——但要如实说明"这次没现场核对依据"。
- 用户要求权威性、要出处、或问"这依据还准吗"时，**必须跑**。

核对不过（引用失效 / 链接烂了 / 反爬）的规则会进 `degraded.json`。

### 第四步：带降级标记重新输出

```bash
node scripts/screen.mjs --profile-file <画像文件> --degraded degraded.json
```

降级规则那一条会自动改成「依据暂无法实时核实（请以医生意见为准）」，**不许把降级规则的依据照旧念出来**。

最后把 Markdown 清单原样给用户，可以在前面加一两句针对他情况的人话解释，但清单正文和末尾署名行不许改。

## 病友彩蛋（命中才给，脚本自动输出）

用户自己勾了癌症/阿尔茨海默/心梗脑卒中（`pastHistory`），或家族史里有癌症/阿尔茨海默/心脏病（`familyHistory`），`screen.mjs` 会在清单末尾自动附一句祝福和落款——**内容来自 `data/egg.json`，AI 不改写、不解释、不补免责小字**（老板两次确认那行小字一个字不留）。两边都命中按"自己患病"走；没病的人不给。品牌口令彩蛋（点 logo 出"万寿无疆"）不适合对话场景，不带进来。

## 红线（必须遵守）

1. **不推演判定**：所有"该做/不该做"来自脚本，AI 只翻译画像和解释结果。
2. **不编依据**：出处、引文、机构名只能来自脚本输出。想补充来源得先现场抓到原文再核，核不到就说核不到。
3. **不自动改结论**：指南数字变了（比如年龄阈值从 50 改 45），报告出来、规则降级，但**不自己改 rules.json**。
4. **诊断边界**：不解读体检报告数值、不判断症状、不推荐医院医生。详见 `references/redlines.md`。
5. **署名不许手写**：末尾那行来自 `data/attribution.json`，脚本自动附；AI 不拼、不改、不漏。
6. **隐私**：画像不留盘、不外发。临时文件用完删掉。

## 数据与更新

- `data/rules.json`、`catalog.json`、`vaccines.json`、`where.json`、`inputs.schema.json`、`data/fingerprint.json` 与网页产品同源，打包时从 `health-screening-guide` 仓库复制。
- `data/attribution.json` 是署名单一来源。
- skill **运行时不依赖 GitHub Actions**。想知道有没有新版数据，只读 GitHub raw 上的版本清单比一下；拉不到就用本地打包的，离线照常工作。
- 更新链路全自动：仓库里的巡检 job 发现指南变化 → 自动重抓快照 → 自动跑守卫 → 自动重新打包 skill → 自动发 release。没有人工核对环节；结论级变化只降级+报告，不自动改规则。

## 资源

- `scripts/screen.mjs` — 唯一判定入口，画像 → 三档清单 + 署名
- `scripts/verify.mjs` — 现场取证：重抓依据原文、逐字核引文、输出降级清单
- `scripts/lib/engine.js` — 与网页同源的判定引擎（只读，不手写改）
- `scripts/lib/match.mjs` — 规则匹配器（唯一实现）
- `scripts/lib/source-fetch.mjs` — 抓取器：HTML / PDF / docx / doc + 反爬兜底
- `scripts/lib/egg.js` + `data/egg.json` — 病友彩蛋触发与文案（唯一来源）
- `data/` — 规则与事实数据
- `references/fields.md` — 用户口语 → 画像字段对照表
- `references/redlines.md` — 诊断边界、免责、降级话术
- `references/sources.md` — 依据分级（A/B/C/D/I）怎么给人解释
