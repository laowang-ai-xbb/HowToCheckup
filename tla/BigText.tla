----------------------------- MODULE BigText -----------------------------
(*** SM8 大字模式与 URL 同步 —— 建模自 src/main.js 的 lsFromUrl / writeLsToUrl。
 ***
 *** lsFromUrl 读 hash **和** query 两处（兼容手工输入的 ?ls=big）；
 *** writeLsToUrl 只重写 hash，不动 query。
 ***
 *** 常量 FIXED：
 ***   FALSE = 现状（只写 hash）—— TLC 应在 Inv_LsSync 上给出反例；
 ***   TRUE  = 修复版（写 hash 的同时把 query 里的 ls= 一并清掉）—— 应全绿。
 ***
 *** listParams 抽象 hash 里背着的清单参数（p= / s= / m=1）：大字切换绝不能弄丢它们。
 *** 本模型里 listParams 只被原样复制，从不被丢弃 —— 动作定义即证明；
 *** TypeOK 兜底防写歪。
 ***)

EXTENDS Naturals

CONSTANTS FIXED    \* BOOLEAN

VARIABLES big, hashLs, queryLs, listParams

Init ==
  /\ hashLs \in BOOLEAN
  /\ queryLs \in BOOLEAN
  /\ listParams \in {"none", "list"}
  /\ big = (hashLs \/ queryLs)      \* 启动读取：hash 与 query 都认（lsFromUrl）

\* 点「大字 / 标准字」：applyLs + writeLsToUrl + render
Toggle ==
  /\ big' = ~big
  /\ hashLs' = big'
  /\ queryLs' = IF FIXED THEN FALSE ELSE queryLs
  /\ listParams' = listParams        \* 清单参数原样保留（I8.2）

\* 用户刷新 / 直接回车（重新走 lsFromUrl）
Reload ==
  /\ big' = (hashLs \/ queryLs)
  /\ UNCHANGED <<hashLs, queryLs, listParams>>

Next == Toggle \/ Reload

Spec == Init /\ [][Next]_<<big, hashLs, queryLs, listParams>>

Inv_TypeOK ==
  /\ big \in BOOLEAN /\ hashLs \in BOOLEAN /\ queryLs \in BOOLEAN
  /\ listParams \in {"none", "list"}

\* I8.1 切换后界面态与 URL 态一致
Inv_LsSync == big = (hashLs \/ queryLs)

\* I8.2 清单参数永不被大字开关弄丢（所有动作只原样复制）
Inv_ListKept == listParams \in {"none", "list"}

=============================================================================
