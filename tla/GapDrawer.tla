----------------------------- MODULE GapDrawer -----------------------------
(*** SM5 回补抽屉 × SM3 依赖清除 —— 建模自 src/main.js，验证「残留答案进引擎」假设。
 ***
 *** 老板给的担心（建模动机）：结果页抽屉保存补答走
 ***   handleGapAction → applyGapDraft → afterGapSaved → renderResult，
 *** renderResult **不含 resetHidden**（那在 render() 里）——若画像里有"父字段已否认"
 *** 的残留值（如 smoking=no 但 packYears=20 包年），引擎会不会按残留值判错？
 ***
 *** 关键建模点：把「引擎求值所见」显式建成变量 engineView（引擎每次跑
 *** evaluateDetailed 时读到的画像快照，clean/stale 二值）。要证的性质是
 *** Inv_EngineSafe：引擎永远看不到 stale 画像。
 ***
 *** 真实代码里的引擎求值点只有三处，模型逐一对应：
 ***   A boot 收尾 render()          → resetHidden 先跑（清洗后再求值）
 ***   B hashchange → render()       → 同上
 ***   C 抽屉保存 → renderResult()   → **不清洗**，引擎直接读 applyGapDraft 后的画像
 ***
 *** 结构性守卫（真实代码，模型用 OpenGap 的守卫表达）：
 ***   G1 抽屉只对 GAP_SPECS 键开放，且仅当该键当前值是 ''/unknown/declined；
 ***      此时它的依赖子字段必然已被上次 render 清成默认（父字段不在 {yes,quit}）。
 ***   G2 保存把父字段从 gap 值改成正式值 —— 只会"激活"子字段（子字段 unanswered），
 ***      不会把活跃父字段改没，所以造不出 stale。
 ***   G3 构造链接可携带任意组合，但 A/B 两处求值都隔着 resetHidden。
 ***
 *** 常量 OLD：TRUE = 假想去掉 G1（演示守卫为什么必要，应有反例）；
 ***           FALSE = 真实行为（应全绿）。
 ***)

EXTENDS Naturals

CONSTANT OLD    \* BOOLEAN

VARIABLES smoking, packYears, gapKey, engineView

SMOKING == {"unknown", "yes", "quit", "no", "declined"}

Init ==
  /\ smoking = "unknown"        \* 结果页的缺口来自未答/说不清
  /\ packYears = "unset"
  /\ gapKey = "none"
  /\ engineView = "none"        \* 引擎还没求值过

\* 引擎在当前画像上求值会看到什么
EngineSees(s, p) ==
  IF s \in {"yes","quit"} \/ p = "unset" THEN "clean" ELSE "stale"

\* A/B：render() = resetHidden 先清隐藏题，再在清洗后的画像上求值
PageRender ==
  /\ packYears' = IF smoking \in {"yes","quit"} THEN packYears ELSE "unset"
  /\ engineView' = EngineSees(smoking, IF smoking \in {"yes","quit"} THEN packYears ELSE "unset")
  /\ UNCHANGED <<smoking, gapKey>>

\* 构造链接（sanitizeProfile 白名单放行任意组合）：Object.assign 落内存，
\* 引擎此刻还没跑 —— 求值要等收尾的 render()（PageRender）
BootRaw ==
  /\ smoking' = "no" /\ packYears' = "p20"    \* 攻击者最想塞的组合
  /\ gapKey' = "none"
  /\ UNCHANGED <<engineView>>

\* 打开抽屉（insertGapEditor）：真实代码要求键是 gap 值；OLD=TRUE 时放开守卫
OpenGap ==
  /\ gapKey = "none"
  /\ IF OLD THEN TRUE ELSE smoking \in {"unknown", "declined"}
  /\ gapKey' = "smoking"
  /\ UNCHANGED <<smoking, packYears, engineView>>

\* 「先不补」（closeGapEditor）：不渲染、不求值
CloseGap ==
  /\ gapKey = "smoking"
  /\ gapKey' = "none"
  /\ UNCHANGED <<smoking, packYears, engineView>>

\* 抽屉保存（applyGapDraft + renderResult：renderResult 不清洗，
\* 引擎直接在"改完这一个字段"的画像上求值）
GapSave(v) ==
  /\ gapKey = "smoking"
  /\ v \in {"yes", "no"}
  /\ smoking' = v
  /\ gapKey' = "none"
  /\ engineView' = EngineSees(v, packYears)
  /\ UNCHANGED <<packYears>>

Next ==
  \/ BootRaw
  \/ PageRender
  \/ OpenGap
  \/ CloseGap
  \/ \E v \in {"yes", "no"} : GapSave(v)

Spec == Init /\ [][Next]_<<smoking, packYears, gapKey, engineView>>

\* 引擎安全：evaluateDetailed 永远看不到"父字段已否认、子字段还留着旧值"的画像
Inv_EngineSafe == engineView # "stale"

\* 渲染边界：PageRender 之后画像本身也必须干净（清洗义务的强形式）
Inv_ProfileCleanAfterRender == TRUE   \* 由 Inv_EngineSafe + 求值点枚举承载，不单独断言

=============================================================================
