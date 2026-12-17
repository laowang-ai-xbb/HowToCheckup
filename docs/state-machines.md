# 隐式状态机盘点（2026-12-16）

任务来源：老板「找出这个代码库里所有的隐式状态机，为它建一个 TLA 模型，确保所有情况都被定义到了」。
本文是盘点层：每台机器列**状态、动作、不变量、代码位置**。TLA+ 模型在 `tla/`，TLC 穷举结果见文末。

## A. 客户端 SPA（src/main.js 及其子模块）

### SM1 全局视图机 `state.view`
- **状态**：`start / quiz / result / broken`
- **动作**：
  - 启动判定（main.js 178–196）：快照 `#v=2&s=` → result(fromShare)；画像 `#p=` → result(fromShare 看有无 `m=1`)；`r.html` 无载荷 → broken；否则 start。
  - `submitAge`（start 且年龄性别合法）→ quiz；`renderQuiz` 里 `step >= qs.length` → result；第 0 题「上一题」武装后二连点 → start；`restart`（index）→ start /（r.html）`location.replace('./')`；`hashchange`（仅 r.html）→ result。
- **不变量**：
  - I1.1 `view=broken` 只出现在 `r.html`；
  - I1.2 `view=result` 时必有一份可用清单（快照或合法画像），否则仍是 broken；
  - I1.3 坏 hash 不换页（保留当前清单，不白屏）。

### SM2 问卷步进机 `state.step / maxStep / lastStep`
- **动作**：`next()`（step+1，maxStep 只增不减）、`back()`（step>0 时 -1）、`submitAge`（quiz 分支走 next）、`review-next`（回看推进）。
- **不变量**：
  - I2.1 `0 ≤ step ≤ maxStep ≤ qs.length`；
  - I2.2 `step ≥ activeQuestions().length` ⇒ 渲染结果页（不越界取题）；
  - I2.3 `lastStep` 只服务于「换题滚动/聚焦」，不参与判定。

### SM3 依赖题清除机 `resetHidden()`（main.js 2134）
- **语义**：每次 `render()` 先跑：不在 `activeQuestions()` 里的题，画像值清回 `emptyProfile` 默认，且从 `touched` 删除。
- **不变量**：I3.1 任何渲染完成后，隐藏题的画像值恒等于默认值（**不能带着已否认事实的残留答案**——踩过的坑：吸烟改「不吸」后 20 包年还留着）。
- **已知边界**：`afterGapSaved()` → `renderResult()` **不经过 render()**，本不变量在「结果页补答」路径上不被强制；当前靠规则数据自查兜底（`when` 里依赖字段必带父条件，2026-12-16 脚本核查 48/48 通过）。见 SM5。
- **正交机制（2026-12-17 选项级性别门控）**：`pruneInvisible()`（questions.js）清的是**隐藏选项**——`resetHidden` 只管「整题隐藏」（showIf），管不了「题在、某选项对该性别隐藏」的残留（先答女勾了宫颈刮片、再改男，题还 active，resetHidden 不会清这个勾）。挂点两处：首屏 `sex` 动作（不经过 render，必须就地清）与回看 `pick` 分支的 gender 题。

### SM4 体型模式机 `profile.bodyMode ∈ {bmi(默认), shape, unknown, declined}`
- **动作**（问卷）：`body-next`(BMI 合法)→bmi；`body-dunno`→unknown（数字清零）；`body-declined`→shape（降级换问法，留在本屏）；`body-bmi`→bmi（从 shape 回主路）；`body-skip`→declined（shape=''）；`shape` 选码→shape。
- **动作**（回补抽屉）：`gap-body-unknown/-shape/-bmi/-skip/-save`、`gap-shape` 同构。
- **不变量**：
  - I4.1 `bodyMode ∈ {unknown, declined}` ⇒ 身高/体重/腰围 = 0；
  - I4.2 `bodyMode=shape` 且用户选定 ⇒ `bodyShape ∈ {s,m,l,xl}`；
  - I4.3 `body-next`/`gap-body-save` 在 BMI 算不出时**必须停在原屏**（不静默跳过）。

### SM5 回补抽屉机 `gapKey / gapDraft / gapPanelOpen`
- **动作**：`goto`→insertGapEditor（先 closeGapEditor 再置新值）；`gap-close`→双 null；保存类动作→`applyGapDraft`（写画像+touched）→`afterGapSaved`（双 null、panelOpen=true、renderResult；`.gaps` 消失则 panelOpen 复位 false）；`hashchange`→三项全清。
- **不变量**：
  - I5.1 `gapDraft ≠ null ⇔ gapKey ≠ null`；
  - I5.2 保存后清单就地重算，不回问卷、不碰 step；
  - I5.3 草稿写回画像只有「点保存类动作」一条路，「先不补」不留半截答案；
  - I5.4 ⚠ 已知隐式依赖：保存改变父字段（如 smoking yes→no）时**不跑 resetHidden**，子字段残留至下一次全量 render；判定安全完全依赖规则数据自查（见 SM3 边界 + `tla/QuizFlow.tla` 结论）。

### SM6 退出武装机 `state.exitArmed`
- **动作**：第 0 题 `back`：未武装→武装（出提示），已武装→回 start 并解除；`next()` 解除；`hashchange` 清除。
- **不变量**：I6.1 `exitArmed ⇒ step=0`；I6.2 任何前进动作都解除武装。

### SM7 急诊弹层机 `state.showEmergency`
- **动作**：红旗题 `multi-next` 且急诊命中且未弹→true；`emergency-continue`→false 并 next；Esc→false 并重绘。
- **不变量**：I7.1 `showEmergency ⇒ 当前红旗题勾选中含急诊项`；I7.2 只弹一次（由「继续填」/Esc 清）；I7.3 弹层期间选项被遮罩挡住，唯一出口是 120 / 继续填 / Esc。

### SM8 大字模式与 URL 同步 `state.bigText`
- **动作**：`ls` 切换→`applyLs`（html data-ls）+`writeLsToUrl`（hash 重写）+重绘；启动时 `lsFromUrl`（hash 与 query 都认）。
- **不变量**：
  - I8.1 切换后 hash 含 `ls=big ⇔ bigText=true`；
  - I8.2 重写 hash 必须原样保留 `p= / s= / v= / m=1` 等清单参数（弄丢 p 清单即空）；
  - I8.3 分享链接不传染大字偏好（buildDefaultShareUrl 清 hash）。
- **已知瑕疵（非判定类）**：`lsFromUrl` 兼容 query 形态，但 `writeLsToUrl` 只写 hash——若 `?ls=big` 从 query 进来，切换「标准字」后 query 里的 `ls=big` 不清，刷新会回到大字。见 `tla/BigText.tla` 反例与修复。

### SM9 快照/画像来源机 `snapshot / snapshotRaw / fromShare / eggSeen`
- **动作**：启动与 hashchange 各有一套（快照优先于画像）。
- **不变量**：
  - I9.1 `snapshot ≠ null ⇒ fromShare=true`（自己的清单走 `m=1`，不会带快照）；
  - I9.2 从快照切到画像必须清 `snapshot/snapshotRaw`（否则 renderResult 仍走按 ID 还原分支）；
  - I9.3 快照模式不显示彩蛋/补答入口/体型卡（原始答案不存在，硬显是撒谎）；
  - I9.4 画像直入且 `m=1` ⇒ fromShare=false 且 eggSeen=true（自己重载不再弹彩蛋）。

### SM10 品牌彩蛋梯 `logoTaps / logoMark`（2381ms 定时器）
- **动作**：`logo` 点击 taps+1 → 梯子第 i 级文案；第 4 击复位；定时器到点复位。
- **不变量**：I10.1 `logoMark = ladder[taps-1]` 或 taps=0 时为品牌名；I10.2 定时器竞争下不会跳级（clearTimeout 在每次点击先执行）。

### SM11 模态层机（分享图 sheet / 彩蛋 veil / 急诊 mask）
- **动作**：各 opening 按钮；关闭路径：完成按钮 / 遮罩点击 / Esc / 彩蛋 3 秒定时器。
- **不变量**：
  - I11.1 veil 同屏至多一个（showEgg 前查 `.veil`）；
  - I11.2 Esc 能关掉一切模态层（键盘用户不被困）；
  - I11.3 ✅ `share-img` 复位窗口已修（2026-12-16）：按钮复位挪到 `await copyText` 之后、与浮层弹出同一同步帧；真浏览器守卫「生成中双击只出一层分享层、只复制一次」。

### SM12 打印数据 `state.printData`
- **不变量**：I12.1 renderResult 每次重算，print 点击用的是**屏幕上这份**清单的数据（不重跑引擎，两处永不打架）；I12.2 printData 为空时退回 window.print（防御直入）。

### SM13 touched 集合 `state.touched`
- **语义**：区分「没答过」与「明确选了都没有」。
- **不变量**：I13.1 多选题 `下一步` 时空数组且未 touched 且题面有 unknownLabel ⇒ 记 'unknown'（绝不默认「都没有」）；I13.2 隐藏题的 touched 必随 resetHidden 删除。

### SM14 其余瞬时状态（不成机，列出备查）
- `hintTimer`（650ms 边输边判去抖）、`ledeTimer`（首页轮播，停止条件：碰输入框/滚过/减少动效/页签隐藏）、`topTick`（回到顶部 rAF 节流）、分享图按钮忙态、`ageConfirmed`（✅ 已清理，2026-12-16：5 处只写不读，随静态扫描一并删除）。

## B. 服务端巡检自动化（scripts/）

### SM17 源健康度计数器（watch-health.mjs，持久化 `_watch-failures.json`）
- **动作**：成功→删计数；失败/截断→+1；源从配置移除→删计数。
- **不变量**：I17.1 计数只反映**连续**失败（成功即清零）；I17.2 `longUnreachable = {id: count ≥ 3}`。

### SM18 目录雷达基线（`_watch-baseline.json`）
- **不变量**：I18.1 失败/截断的源沿用旧基线（失败的空快照绝不入库——否则站点恢复时一次性误报几十条「新指南」，2026-11-24 修过的根因）；I18.2 全失败不写基线文件；I18.3 截断判定：新正文 < 基线一半且基线 > 500 字符。

### SM19 心跳机（heartbeat.mjs + `heartbeat-last.json`）
- **不变量**：I19.1 本次 workflow 能跑到末尾 = 活着，`lastOkAt` 只前进；I19.2 >14 天无成功记录→开/追加 issue；I19.3 上游没写 fresh 时用兜底时间，不让心跳写档失败拖垮巡检。

### SM20 自动降级机（auto-apply.mjs + auto-decide.mjs）
- **铁律（不变量）**：
  - I20.1 **只降不升**：`status` 只能 verified→stale（已非 verified 一律跳过）；
  - I20.2 白名单：只写 `status / reviewNote / checkedAt` 三个字段；
  - I20.3 幂等：同一条同理由重复跑不产生新改动；
  - I20.4 门禁：`test:logic` 不过整份回滚，绝不留红仓库；
  - I20.5 队列（broken-sources / radar-queue）只追加、按键去重。

## C. TLA+ 模型与 TLC 结果（tla/）

TLC 穷举已全部跑完（7 个配置 = 5 台机器，2026-12-16，工具版本与环境见 RUNLOG）：

| 模型 | 覆盖 | TLC 结论 |
|---|---|---|
| `QuizFlow.tla` | SM1/2/3/4/6/7/13（问卷全流程+依赖清除+体型+武装+急诊） | ✅ 7 个不变量全绿（2809 状态穷举）；含「隐藏题画像残留」回归线不可达证明 |
| `GapDrawer.tla` | SM5 与 SM3 的边界（引擎求值点） | ✅ 真实行为全绿——「抽屉保存把残留答案送进引擎」**已证不可达**，无需改 afterGapSaved；对照实验（去守卫）反例证明守卫 G1 是承重墙 |
| `BigText.tla` | SM8（hash 保真） | ❌ 现状反例：`writeLsToUrl` 不清 query 残留 `?ls=big`（真实 bug，任务 107 修）；FIXED=TRUE 全绿证明修复方向 |
| `WatchHealth.tla` | SM17/18（计数器+基线） | ✅ 全绿：基线建立后永不丢失、失败计数有界 |
| `AutoDowngrade.tla` | SM20（只降不升+幂等） | ✅ 全绿：只降不升、幂等、门禁三性质同时成立 |

反例→修复清单、逐模型分析与 TLC 坑位（换机器重跑必读）见 `tla/RUNLOG.md`。
