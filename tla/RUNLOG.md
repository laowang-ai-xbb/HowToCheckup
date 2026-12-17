# TLA+ 模型运行记录（RUNLOG）

任务来源：老板「找出代码库里所有的隐式状态机，为它建一个 TLA 模型，确保所有情况都被定义到了，用工具查漏洞」。
盘点层见 `docs/state-machines.md`（SM1–SM14、SM17–SM20）；本文是**穷举验证层**：每个模型的 TLC 运行结果、反例分析、以及建模中踩过的 TLC 坑。

- 工具：TLC2 Version 2026.12.16.022133（`tools/tla2tools.jar`，经镜像代理下载，sha 合法性以能通过 SANY 解析+完整穷举为准）
- 运行方式：`cd tla && java -cp ../tools/tla2tools.jar tlc2.TLC -workers 2 -config <cfg> <module>`
- 运行日期：2026-12-16

## 一、总表

| # | 模型 | 配置 | 覆盖状态机 | 不变量 | 结果 | 规模 |
|---|---|---|---|---|---|---|
| 1 | `QuizFlow.tla` | `QuizFlow.cfg` | SM1/2/3/4/6/7/13 | 7 个（TypeOK/HiddenDefaults/StepBounds/ExitArmed/EmergencyCtx/BodyClean/NoSilentDefault） | ✅ 全绿 | 10032 状态生成 / 2809 不同 / 深度 22 |
| 2 | `GapDrawer.tla` | `GapDrawer_False.cfg`（OLD=FALSE，真实行为） | SM5 × SM3 边界 | Inv_EngineSafe | ✅ 全绿 | 25 生成 / 8 不同 |
| 3 | `GapDrawer.tla` | `GapDrawer_True.cfg`（OLD=TRUE，假想无守卫） | 同上 | Inv_EngineSafe | ❌ 反例（**预期内**，证明守卫 G1 是承重墙） | 反例路径 BootRaw→OpenGap→GapSave |
| 4 | `BigText.tla` | `BigText_False.cfg`（FIXED=FALSE，现状） | SM8 | Inv_LsSync | ❌ 反例（**确认为真实 bug**，待修，见 §三） | 反例路径 Toggle 后 query 残留 |
| 5 | `BigText.tla` | `BigText_True.cfg`（FIXED=TRUE，修复假设） | SM8 | Inv_LsSync | ✅ 全绿（证明修复方向有效） | — |
| 6 | `WatchHealth.tla` | `WatchHealth.cfg` | SM17/18 | Inv_BaselineNeverLost / Inv_CountBounded | ✅ 全绿 | 196 不同状态 |
| 7 | `AutoDowngrade.tla` | `AutoDowngrade.cfg` | SM20 | Inv_OnlyDown / Inv_TestSafety（含幂等 Rerun） | ✅ 全绿 | 穷举完成 |

结论口径：**7 个配置 = 5 台机器**。反例 2 个：1 个是真实代码 bug（BigText query 残留，进任务 107 修复清单），1 个是对照实验（GapDrawer 无守卫假想，真实行为已证安全）。

## 二、逐模型说明

### 1. QuizFlow（旗舰：问卷全流程）

抽象口径（详见模型头注）：年龄固定 70；5 题链 `redFlags(multi) → smoking → packYears(依赖) → smokingQuitYears(依赖 quit) → body`；每个用户动作后跑一次 resetHidden（对应代码所有动作以 render() 收尾）；maxStep 不进模型（display-only，只控制回看按钮显隐，进模型只会把状态空间 ×6）。

验证要点（全部通过）：

- `Inv_HiddenDefaults`：隐藏题（packYears/sqy）画像值恒为默认值、touched 记号同步删除——**「吸烟改不吸后 20 包年残留」这条回归线被穷举证明不可达**；
- `Inv_StepBounds`：quiz 时当前题必存在、结果页时步进正好走完（不会停在"半步"状态）；
- `Inv_ExitArmed`：第 0 题二连退武装只在第 0 题存在；
- `Inv_EmergencyCtx`：急诊弹层只在红旗题且真勾了急诊项时出现；弹层打开时其他问卷动作全部不可达（遮罩语义）；
- `Inv_BodyClean`：unknown/declined 不留半截身高体重数字；
- `Inv_NoSilentDefault`：走到结果页的每道题都带用户痕迹，绝不残留"未答"假象（多选空+未碰 ⇒ 记 unknown，绝不默认"都没有"）。

关键建模决策：`Advance(ns)` 由调用方显式传"动作后的 smoking 值"，而不是在算子里写 `QSeq(smoking')`——原因见 §四坑 2。`PickSmoking` 内联了 resetHidden 的值清洗（`packYears' = IF v ∈ {yes,quit} THEN packYears ELSE "unset"` 等）：5 题模型里只有改吸烟会改变隐藏集，故值清洗收敛在此处建模，与真实代码逐 render 清洗语义等价。

### 2. GapDrawer（回补抽屉 × 引擎求值点）

验证命题：老板担心的「抽屉保存绕过 resetHidden，导致残留答案进判定」是否可达。

模型核心：显式建 `engineView` 变量（引擎求值所见快照），对应代码三个求值点——`PageRender`（resetHidden 先清再求值）、`BootRaw`（构造链接载荷落内存，引擎不跑）、`GapSave`（renderResult 不清洗直接求值）。

- **OLD=FALSE（真实行为）全绿**：真实代码里抽屉只对 gap 值开放（守卫 G1：`smoking ∈ {unknown, declined}` 才能开抽屉），而 gap 值状态下 packYears 必为默认 → 引擎在任何求值点都看不到 stale 画像。**"残留答案进引擎"被证明不可达，无需改 afterGapSaved。**
- **OLD=TRUE（假想去掉守卫）反例**：BootRaw→OpenGap(无守卫)→GapSave("no") 违例——证明守卫 G1 是承重墙，动它之前必须先补清洗。

### 3. BigText（大字模式 URL 同步）

不变量 `Inv_LsSync == big = (hashLs \/ queryLs)`（括号必须，见 §四坑 4）。

- **FIXED=FALSE 反例（真实 bug）**：`writeLsToUrl` 只写 hash 不清 query——用户从带 `?ls=big` 的 URL 进入后切回"标准字"，query 里的 `ls=big` 残留，刷新页面大字模式复活。仓库内无代码生成 query 形态（纯手工输入/转发路径），但**真实存在且用户可踩**。→ 任务 107 修复项 ②。
- **FIXED=TRUE 全绿**：`writeLsToUrl` 同时清 query 后，同步性质成立——修复方向已验证。

### 4. WatchHealth（巡检失败计数器 + 基线保真）

动作 Fail/Trunc（计数+1、基线不动）/Ok（清零、基线落位）/Remove（清零）。验证：

- `Inv_BaselineNeverLost`：基线一旦建立（h 置位）永不回退到"无"——失败/截断沿用旧基线，绝不入库空快照；
- `Inv_CountBounded`：失败计数有界，成功/删除清零。

全绿。196 个不同状态穷举。

### 5. AutoDowngrade（自动应用只降不升）

状态机：`Apply`（仅 verified→stale，进 testing）、`Rerun`（非 verified 原地不动=幂等）、`TestPass`（提交生效，置粘滞位）、`TestFail`（回滚 verified，合法动作）。

关键建模：转移级性质「只降不升」不能用不变量里的撇号变量表达（TLC 禁止，见 §四坑 3），改用**粘滞位 wasStale**（记在 TestPass 而非 Apply——TestFail 回滚未提交的降级不算违规）。全绿：只降不升 + 幂等 + 门禁三性质同时成立。

## 三、反例 → 修复清单（任务 107 输入）

| 反例 | 判定 | 修复动作 |
|---|---|---|
| BigText FIXED=FALSE 违例 | **真实代码 bug** | `writeLsToUrl` 同时清 `location.search` 的 `ls=`；`tests/browser-check.mjs` 加断言（`/?ls=big` 打开 → 切标准字 → reload → 仍标准字） |
| GapDrawer OLD=TRUE 违例 | 对照实验，非 bug | 无需改代码；在 SM5 文档标注"守卫 G1 承重，改动前先补清洗" |

另有模型之外确认的问题（人工读码 + 静态扫描发现）：

1. **share-img 双层窗口**：`btn.disabled=false` 复位与 `showImageSheet` 之间隔着 `await copyText`（main.js），窗口期双击叠两层 sheet 并复制两次 —— ✅ 已修（2026-12-16），并补真浏览器守卫；
2. **`ageConfirmed` 恒 false 死状态**：5 处只写不读（早期"年龄确认步骤"遗留）—— ✅ 已清理（2026-12-16 静态扫描轮）；
3. **scrollhint 监听器摘不掉**：`removeEventListener('scroll', off)` 传的是 `off` 自己，注册的却是另一个匿名函数，引用不同永远摘不掉（views13.js，sessionStorage 守卫使泄漏量级为每会话 1 个）—— ✅ 已修（2026-12-16 静态扫描轮，改具名引用）。
4. **问卷选项未分人群**：男性也看到宫颈刮片/乳腺超声/BI-RADS（老板 2026-12-17 拍板分人群展示）—— ✅ 已修：选项级 `genders` 门控 + `pruneInvisible` 脏值清理（改性别后旧勾清掉，防「男性做过宫颈刮片」幽灵档案）+ validate 1.9 规则前提检查 + birads-followup 补 gender；UI 断言 8 条（291/291）、单测 12 条（54/54）。注意与 SM3 `resetHidden` 正交：resetHidden 清**隐藏题**，prune 清**隐藏选项**，两者不互替。

## 四、TLC 坑与对策（换机器重跑前必读）

1. **这版 TLC 不支持 `-constant` CLI**：常量必须写进 cfg 文件（`CONSTANT OLD = FALSE`），配合 `-config` 运行。
2. **带撇变量不能作为算子参数**：`QSeq(smoking')` 会报 `identifier smoking is either undefined or not an operator`——TLC 把算子参数按惰性表达式绑定，从算子体内部强制求值时已不在动作上下文，撇号变量解析失败。对策：算子收参数，调用方显式传值（`Advance(ns)`，调用方传 `smoking` 或 `v`）。
3. **INVARIANT 里禁止撇号变量**：转移级性质（如"只降不升"）用粘滞位模式表达（wasStale 记在提交动作 TestPass，不记在 Apply——TestFail 回滚是合法动作）。
4. **TLA+ 优先级：`=` 高于 `\/`**：`big = hashLs \/ queryLs` 会被解析成 `(big = hashLs) \/ queryLs` 导致变量失约束或恒真，必须写 `big = (hashLs \/ queryLs)`。
5. **反例先分「代码 bug」vs「模型失真」**：本轮建模过程中 TLC 共抓出 6 次模型自身的错误（WatchHealth 优先级、AutoDowngrade 两处、BigText 优先级、GapDrawer 三次重写、QuizFlow 参数化），全部修正后反例才可信。反例 = 模型保真确认后的反例才有资格进修复清单。
