----------------------------- MODULE WatchHealth -----------------------------
(*** SM17 源健康度计数器 + SM18 基线保真 —— 建模自 scripts/lib/watch-health.mjs
 *** 与 check-updates.mjs 的基线写入规则。
 ***
 *** 两个抽象源，每个源：
 ***   cnt ∈ 0..6  连续失败周数（0 = 无计数；成功或源删除即清零）
 ***   base ∈ {none, have} 目录雷达标题基线
 ***   had  BOOLEAN  "基线曾经建立过"（用于表达 once-have-never-lost）
 ***
 *** 动作（每周巡检一轮，逐源独立）：
 ***   Ok(i)     成功：计数清零，基线写"有"
 ***   Fail(i)   抓取失败：计数 +1，基线沿用旧值（失败的空快照绝不入库）
 ***   Trunc(i)  疑似截断：计数 +1，基线沿用旧值（本轮结果不可信）
 ***   Remove(i) 源从配置删除：计数清零，基线保持
 ***)

EXTENDS Naturals

VARIABLES c1, c2, b1, b2, h1, h2

BASE == {"none", "have"}

Min(a, b) == IF a < b THEN a ELSE b

Init == /\ c1 = 0 /\ c2 = 0
        /\ b1 = "none" /\ b2 = "none"
        /\ h1 = FALSE /\ h2 = FALSE

Fail(i) ==
  /\ i \in {1, 2}
  /\ c1' = IF i = 1 THEN Min(c1 + 1, 6) ELSE c1
  /\ c2' = IF i = 2 THEN Min(c2 + 1, 6) ELSE c2
  /\ b1' = b1
  /\ b2' = b2
  /\ h1' = h1
  /\ h2' = h2

Trunc(i) ==
  /\ i \in {1, 2}
  /\ c1' = IF i = 1 THEN Min(c1 + 1, 6) ELSE c1
  /\ c2' = IF i = 2 THEN Min(c2 + 1, 6) ELSE c2
  /\ b1' = b1
  /\ b2' = b2
  /\ h1' = h1
  /\ h2' = h2

Ok(i) ==
  /\ i \in {1, 2}
  /\ c1' = IF i = 1 THEN 0 ELSE c1
  /\ c2' = IF i = 2 THEN 0 ELSE c2
  /\ b1' = IF i = 1 THEN "have" ELSE b1
  /\ b2' = IF i = 2 THEN "have" ELSE b2
  /\ h1' = (h1 \/ (i = 1))
  /\ h2' = (h2 \/ (i = 2))

Remove(i) ==
  /\ i \in {1, 2}
  /\ c1' = IF i = 1 THEN 0 ELSE c1
  /\ c2' = IF i = 2 THEN 0 ELSE c2
  /\ b1' = b1
  /\ b2' = b2
  /\ h1' = h1
  /\ h2' = h2

Next == \E i \in {1, 2} :
          \/ Fail(i)
          \/ Trunc(i)
          \/ Ok(i)
          \/ Remove(i)

Spec == Init /\ [][Next]_<<c1, c2, b1, b2, h1, h2>>

Inv_TypeOK ==
  /\ c1 \in 0..6 /\ c2 \in 0..6
  /\ b1 \in BASE /\ b2 \in BASE
  /\ h1 \in BOOLEAN /\ h2 \in BOOLEAN

\* I18.1 基线 once-have-never-lost：一旦建立就绝不被失败/截断/删源清回 none
Inv_BaselineNeverLost ==
  /\ h1 => b1 = "have"
  /\ h2 => b2 = "have"

\* I17.1 计数有界（连续失败语义由动作定义承载：成功/删源即清零）
Inv_CountBounded == c1 <= 6 /\ c2 <= 6

=============================================================================
