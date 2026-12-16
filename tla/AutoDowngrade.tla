----------------------------- MODULE AutoDowngrade -----------------------------
(*** SM20 自动降级机 —— 建模自 scripts/auto-apply.mjs + lib/auto-decide.mjs 的铁律。
 ***
 *** 状态：一条依据的 status ∈ {verified, stale, pending}；
 ***       phase ∈ {idle, testing}（应用-测试两段，提交在 TestPass 里瞬时完成）；
 ***       wasStale BOOLEAN 粘滞位 —— "降级已提交生效"，用来把
 ***       "stale 永远不会变回 verified"（只降不升）表达成可检验的状态不变量。
 ***       注意它记在 TestPass（提交）而不是 Apply：TestFail 的回滚是合法动作，
 ***       未提交的降级恢复 verified 不算违反只降不升。
 ***
 *** 动作：
 ***   Apply     decide 出计划：只把 verified 降为 stale（I20.1），进入测试段
 ***   Rerun     幂等重跑：已非 verified，什么都不写（I20.3 的机器层）
 ***   TestPass  门禁全绿 → 提交，回到 idle（I20.4 的绿侧）
 ***   TestFail  门禁红了 → 整份回滚：回到 idle、证据回 verified（I20.4 的红侧）
 ***)

EXTENDS Naturals

VARIABLES ev, phase, wasStale

Init ==
  /\ ev = "verified"
  /\ phase = "idle"
  /\ wasStale = FALSE

Apply ==
  /\ phase = "idle"
  /\ ev = "verified"                 \* 只降不升：非 verified 一律跳过
  /\ ev' = "stale"
  /\ phase' = "testing"
  /\ wasStale' = wasStale            \* 还没提交，不算数 —— 粘滞位记在 TestPass

Rerun ==                              \* 重复跑同一条：不写任何字段
  /\ phase = "idle"
  /\ ev # "verified"
  /\ UNCHANGED <<ev, phase, wasStale>>

TestPass ==
  /\ phase = "testing"
  /\ phase' = "idle"
  /\ wasStale' = TRUE                 \* 降级已提交，从此这条依据只降不升
  /\ UNCHANGED <<ev>>

TestFail ==                           \* 门禁红 → 回滚：证据回 verified（合法，未提交过）
  /\ phase = "testing"
  /\ phase' = "idle"
  /\ ev' = "verified"
  /\ UNCHANGED <<wasStale>>

Next == Apply \/ Rerun \/ TestPass \/ TestFail

Spec == Init /\ [][Next]_<<ev, phase, wasStale>>

Inv_TypeOK ==
  /\ ev \in {"verified", "stale", "pending"}
  /\ phase \in {"idle", "testing"}
  /\ wasStale \in BOOLEAN

\* I20.1 只降不升：一旦 stale，永不再 verified
Inv_OnlyDown == wasStale => ev = "stale"

\* I20.4 门禁：testing 段里证据必须是刚降级的 stale（红了会回滚）
Inv_TestSafety == phase = "testing" => ev = "stale"

\* I20.3 幂等的机器层：idle + 非 verified 状态下，唯一可能的动作（Rerun）不改变任何东西
\* （由 Rerun 的 UNCHANGED 直接承载；上面的 wasStale 保证它没有别的出口）

=============================================================================
