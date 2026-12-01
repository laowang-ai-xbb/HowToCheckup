# 用户口语 → 画像字段对照表

**只翻译，不推断。** 用户没说的字段留空（不填 `unknown`——那是"用户自己点了不确定"，不是"没答"）。
所有字段的合法取值来自 `data/inputs.schema.json`，本表是它的口语版。改字段取值必须先改 schema、同步本表。

## 必填

| 用户说的 | 字段 | 值 |
|---|---|---|
| 52 岁 / 我妈 70 了 | `age` | `52`（数字，周岁；18–100） |
| 男 / 女 | `gender` | `"male"` / `"female"` |

只有年龄是硬必填。性别没说就留空，但提醒一句"性别会影响几项推荐，方便说吗"。

## 风险因素

| 用户说的 | 字段 | 值 |
|---|---|---|
| 抽烟 / 吸烟 / 一天一包 | `smoking` | `"yes"` |
| 戒了 / 以前抽现在不抽 | `smoking` | `"quit"` |
| 不抽烟 | `smoking` | `"no"` |
| 不方便说 | `smoking` | `"declined"`（**不许再追问**） |
| 抽了 20 多年、每天一包（≈20 包年） | `packYears` | `20` |
| 家人抽烟，我天天被动吸 | `secondhand` | `"yes"` |
| 不喝酒 / 偶尔喝 / 常喝且量大 | `alcohol` | `"none"` / `"light"` / `"heavy"` |
| 天天炒菜、厨房油烟大 | `cookingOilFume` | `"yes"` |
| 长期在工地 / 矿山 / 化工厂 / 焊接 / 柴油机 | `occupationDust` | `"yes"` + `occupationTypes` 填对应值 |
| 女性，正在怀孕或备孕 | `pregnant` | `"yes"`（50 岁以上不问这题） |

## 体型

| 用户说的 | 字段 | 值 |
|---|---|---|
| 身高 170、体重 70 | `bodyHeight` `bodyWeight` `bodyMode` | `170` `70` `"bmi"` |
| 腰围 95 | `bodyWaist` | `95` |
| 不方便说身材 | `bodyMode` | `"shape"`，`bodyShape` 可填 `s/m/l/xl` |
| 不确定身高体重 | `bodyMode` | `"unknown"` |
| 近一年掉了 5 公斤以上 | `weightLoss` | `"ge5"` |

体型字段**不参与 A/B/C 判定**，只影响结果页那句提示。别为了它卡住用户。

## 病史与家族史

| 用户说的 | 字段 | 值 |
|---|---|---|
| 父母/子女/兄弟姐妹有肠癌 | `familyHistory` | `["colorectal"]` |
| 有糖尿病家族史 | `familyHistory` | `["diabetes"]` |
| 家人有阿尔茨海默 | `familyHistory` | `["dementia"]`（只触发提示，**不进清单**） |
| 我有乙肝 / 肝硬化 / 糖尿病 / 高血压 / 冠心病 / 癌症 | `pastHistory` | `["hbv"]` / `["cirrhosis"]` / `["diabetes"]` / `["hypertension"]` / `["cvd"]` / `["cancer"]` |
| 幽门螺杆菌阳性 / 阴性 / 没查过 | `hpStatus` | `"positive"` / `"negative"` / `"unknown"` |

`familyHistory` 全部合法值：`colorectal breast lung liver stomach thyroid prostate ovarian diabetes prematureCvd dementia`。
`pastHistory` 全部合法值：`hbv cirrhosis diabetes hypertension cvd cancer dementia thyroid chronicGastric chronicLung`。
数组里不认识的说法**丢掉并告诉用户**，不要硬塞近似值。

## 老年评估（65+ 才问）

| 用户说的 | 字段 | 值 |
|---|---|---|
| 一年摔过跤 | `fallHistory` | `"yes"` |
| 起身走路要人扶 | `gaitDifficulty` | `"yes"` |
| 家里人说记性变差 | `memoryConcern` | `"yes"` |

## 分享链接还原

用户贴 `#p=` 链接时：

```bash
node -e "const p=new URL('完整链接').hash.match(/p=([^&]+)/)[1]; console.log(Buffer.from(p,'base64url').toString())"
```

解出来的 JSON 直接就是画像，不需要再翻译。若还带 `#a=<ruleId>`，说明用户想看那条规则的依据——定位到对应规则再做取证。

## 三个容易踩的坑

1. `unknown` ≠ 没答。`unknown` 是用户主动说"不确定/记不清"，`declined` 是"不方便说"，字段留空才是没答。三者后果不同。
2. 数值字段越界（年龄 <18 或 >100、身高 <80 或 >230）视为没填，不硬算。
3. `packYears` 界面只收档位 `0 / 10 / 20`，不收真实包年数——规则统一按 ≥20 判。用户说"30 包年"就存 `20`，别存 30。
