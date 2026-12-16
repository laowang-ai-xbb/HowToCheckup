----------------------------- MODULE QuizFlow -----------------------------
(*** 问卷主流程抽象 —— 对应 docs/state-machines.md 的 SM2/SM3/SM4/SM6/SM7/SM13。
 ***
 *** 抽象口径（2026-12-16，建模自 src/main.js + src/questions.js）：
 ***   · 年龄固定 70 岁：65+/70+ 门槛的题（weightLoss/frailty 等）恒可见，
 ***     与被抽掉的 plain 单选一样不参与被建模的机制，省状态；
 ***   · 问卷只留能区分机制的 5 题链：
 ***       redFlags(multi,redFlag) → smoking(single) → packYears(dep: yes/quit)
 ***       → smokingQuitYears(dep: quit) → body(kind=body)；
 ***   · 每个用户动作之后都跑一次 resetHidden —— 对应代码里所有动作都以 render() 收尾；
 ***   · 急诊弹层打开时遮罩挡住整屏，除 Esc 外的问卷点击不可达（AtQ 守卫）；
 ***   · review-next 与 next 同为"前进"，合并为 Advance；
 ***   · maxStep 不进模型：它只决定"回看时补一个下一步按钮"的显隐（display-only），
 ***     不出现在任何动作守卫与判定里；进模型只会把状态空间乘 6，无验证价值。
 ***
 *** 值域与 questions.js / emptyProfile 一一对应：
 ***   smoking  {"unset","yes","quit","no","declined"}（unset = 未答，默认值）
 ***   packYears{"unset","p20","p10","p0"}（真实选项 20/10/0）
 ***   sqy      {"unset","lt5","ge5","unknown"}
 ***   rf       {"blank","EM","unknown"}（blank=空数组，"碰过没有"靠 touched 区分）
 ***   bodyMode {"bmi","shape","unknown","declined"}（bmi = emptyProfile 默认）
 ***)

EXTENDS Naturals, Sequences

VARIABLES
  step, view,                     \* SM2 问卷步进 + SM1 视图
  smoking, packYears, sqy, rf,    \* 画像字段
  bodyMode, bodyShape, bodyNums,  \* SM4 体型机
  touched,                        \* SM13
  exitArmed, showEmergency        \* SM6 / SM7

SMOKING   == {"unset", "yes", "quit", "no", "declined"}
PACKV     == {"unset", "p20", "p10", "p0"}
SQYV      == {"unset", "lt5", "ge5", "unknown"}
RFV       == {"blank", "EM", "unknown"}
BODYMODES == {"bmi", "shape", "unknown", "declined"}
SHAPES    == {"", "s", "m", "l", "xl"}
NUMS      == {"empty", "filled"}
KEYS      == {"rf", "smoking", "packYears", "sqy", "body"}
VIEWS     == {"quiz", "result", "start"}

ActivePack == smoking \in {"yes", "quit"}
ActiveSQY  == smoking = "quit"

\* 当前激活题目序列（对应 activeQuestions(profile)，抽象后只含 5 题）
QSeq(s) == <<"rf", "smoking">>
           \o (IF s \in {"yes","quit"} THEN <<"packYears">> ELSE <<>>)
           \o (IF s = "quit" THEN <<"sqy">> ELSE <<>>)
           \o <<"body">>

CurKey == QSeq(smoking)[step + 1]

\* 问卷可点击的前提：在 quiz、急诊弹层没挡着、当前题存在且是 k
AtQ(k) == /\ view = "quiz"
          /\ ~showEmergency
          /\ step < Len(QSeq(smoking))
          /\ CurKey = k

Init ==
  /\ step = 0
  /\ view = "quiz"
  /\ smoking = "unset"
  /\ packYears = "unset"
  /\ sqy = "unset"
  /\ rf = "blank"
  /\ bodyMode = "bmi"
  /\ bodyShape = ""
  /\ bodyNums = "empty"
  /\ touched = {}
  /\ exitArmed = FALSE
  /\ showEmergency = FALSE

\* resetHidden（main.js）：touched 里隐藏题的记号删掉。smoking 永远可见，是清洗基准。
CleanT(t, s) ==
  LET t1 == IF s \in {"yes","quit"} THEN t ELSE t \ {"packYears"}
  IN  IF s = "quit" THEN t1 ELSE t1 \ {"sqy"}

\* 前进一步（next()：step+1、解除退出武装、走到尾就换结果页）
\* ns 由调用方显式传"本次动作后的 smoking 值"。不能在算子里写 QSeq(smoking')：
\* TLC 把算子参数按惰性表达式绑定，从算子体内部强制求值时已不在动作上下文，
\* 带撇变量解析不到（报 identifier smoking undefined）。调用方传 smoking
\* （不变的动作）或 v（PickSmoking 的新值），语义与 smoking' 完全等价。
Advance(ns) ==
  /\ step' = step + 1
  /\ view' = IF step + 1 >= Len(QSeq(ns)) THEN "result" ELSE "quiz"
  /\ exitArmed' = FALSE

\* ---- 红旗题（multi + redFlag）----

RFNone ==                                   \* 「这些都没有」：直接前进，不经急诊检查
  /\ AtQ("rf")
  /\ rf' = "blank"
  /\ touched' = CleanT(touched \cup {"rf"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, bodyMode, bodyShape, bodyNums, showEmergency>>

RFToggle ==                                 \* 勾/取消急诊项：原地重绘，不前进
  /\ AtQ("rf")
  /\ rf' = CASE rf = "blank"   -> "EM"
           [] rf = "EM"        -> "blank"
           [] rf = "unknown"   -> "EM"
  /\ touched' = CleanT(touched \cup {"rf"}, smoking)
  /\ UNCHANGED <<step, view, smoking, packYears, sqy,
                 bodyMode, bodyShape, bodyNums, exitArmed, showEmergency>>

RFDunno ==                                  \* 「说不清」：unknown + 前进
  /\ AtQ("rf")
  /\ rf' = "unknown"
  /\ touched' = CleanT(touched \cup {"rf"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, bodyMode, bodyShape, bodyNums, showEmergency>>

RFNext ==                                   \* 多选「下一步」：空白未碰 ⇒ 记 unknown；急诊命中先弹层不前进
  /\ AtQ("rf")
  /\ rf' = IF (rf = "blank" /\ "rf" \notin touched) THEN "unknown" ELSE rf
  /\ touched' = CleanT(touched \cup {"rf"}, smoking)
  /\ IF rf' = "EM"
       THEN /\ showEmergency' = TRUE
            /\ UNCHANGED <<step, view, exitArmed>>
       ELSE /\ Advance(smoking)
            /\ showEmergency' = showEmergency
  /\ UNCHANGED <<smoking, packYears, sqy, bodyMode, bodyShape, bodyNums>>

EmergencyContinue ==                        \* 弹层「继续填」：清层 + 前进
  /\ showEmergency
  /\ view = "quiz"
  /\ showEmergency' = FALSE
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, rf, bodyMode, bodyShape, bodyNums, touched>>

EscClose ==                                 \* Esc 只关层不推进（main.js keydown 处理）
  /\ showEmergency
  /\ showEmergency' = FALSE
  /\ UNCHANGED <<step, view, smoking, packYears, sqy, rf,
                 bodyMode, bodyShape, bodyNums, touched, exitArmed>>

\* ---- 单选 ----

PickSmoking(v) ==
  /\ AtQ("smoking") /\ v \in {"yes", "quit", "no", "declined"}
  /\ smoking' = v
  \* render() 收尾的 resetHidden：smoking 变更会改变隐藏集，被隐藏题的
  \* 画像值必须清回默认（main.js：吸烟改"不吸/不方便说"后 20 包年不得残留）。
  \* 5 题模型里只有本动作能改变隐藏集，故值清洗收敛在此处建模。
  /\ packYears' = IF v \in {"yes", "quit"} THEN packYears ELSE "unset"
  /\ sqy'       = IF v = "quit" THEN sqy ELSE "unset"
  /\ touched' = CleanT(touched \cup {"smoking"}, v)
  /\ Advance(v)
  /\ UNCHANGED <<rf, bodyMode, bodyShape, bodyNums, showEmergency>>

PickPack(v) ==
  /\ AtQ("packYears") /\ v \in {"p20", "p10", "p0"}
  /\ packYears' = v
  /\ touched' = CleanT(touched \cup {"packYears"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, sqy, rf, bodyMode, bodyShape, bodyNums, showEmergency>>

PickSQY(v) ==
  /\ AtQ("sqy") /\ v \in {"lt5", "ge5", "unknown"}
  /\ sqy' = v
  /\ touched' = CleanT(touched \cup {"sqy"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, rf, bodyMode, bodyShape, bodyNums, showEmergency>>

\* ---- 体型题（kind=body）----

BodyNext ==                                 \* BMI 算得出才放行（代码 bmiOf ≠ null）
  /\ AtQ("body") /\ bodyNums = "filled"
  /\ bodyMode' = "bmi"
  /\ touched' = CleanT(touched \cup {"body"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, rf, bodyShape, bodyNums, showEmergency>>

BodyDunno ==                                \* 「不确定」：可补，清半截数字
  /\ AtQ("body")
  /\ bodyMode' = "unknown" /\ bodyNums' = "empty" /\ bodyShape' = ""
  /\ touched' = CleanT(touched \cup {"body"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, rf, showEmergency>>

BodyDeclined ==                             \* 「不方便说」：降级换问法，留在本屏；不清 bodyShape（代码如此）
  /\ AtQ("body")
  /\ bodyMode' = "shape" /\ bodyNums' = "empty"
  /\ UNCHANGED <<step, view, smoking, packYears, sqy, rf,
                 bodyShape, touched, exitArmed, showEmergency>>

BodyBmi ==                                  \* 从 shape 回主路：留在本屏（数字已在降级时清零）
  /\ AtQ("body") /\ bodyMode = "shape"
  /\ bodyMode' = "bmi" /\ bodyNums' = "empty"
  /\ UNCHANGED <<step, view, smoking, packYears, sqy, rf,
                 bodyShape, touched, exitArmed, showEmergency>>

ShapePick(v) ==                             \* 方案 1 选尺码：前进
  /\ AtQ("body") /\ bodyMode = "shape" /\ v \in {"s", "m", "l", "xl"}
  /\ bodyShape' = v /\ bodyMode' = "shape"
  /\ touched' = CleanT(touched \cup {"body"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, rf, bodyNums, showEmergency>>

BodySkip ==                                 \* shape 里「这两个也不想选」：declined + 前进
  /\ AtQ("body") /\ bodyMode = "shape"
  /\ bodyMode' = "declined" /\ bodyShape' = ""
  /\ touched' = CleanT(touched \cup {"body"}, smoking)
  /\ Advance(smoking)
  /\ UNCHANGED <<smoking, packYears, sqy, rf, bodyNums, showEmergency>>

\* ---- 后退 / 回首页 / 重填 ----

BackStep ==
  /\ view = "quiz" /\ ~showEmergency
  /\ IF step > 0
       THEN /\ step' = step - 1
            /\ UNCHANGED <<exitArmed, view, smoking, packYears, sqy, rf,
                           bodyMode, bodyShape, bodyNums, touched, showEmergency>>
       ELSE IF exitArmed
            THEN /\ view' = "start" /\ exitArmed' = FALSE
                 /\ UNCHANGED <<step, smoking, packYears, sqy, rf,
                                bodyMode, bodyShape, bodyNums, touched, showEmergency>>
            ELSE /\ exitArmed' = TRUE
                 /\ UNCHANGED <<step, view, smoking, packYears, sqy, rf,
                                bodyMode, bodyShape, bodyNums, touched, showEmergency>>

Reenter ==                                  \* 首页「查看项目清单」：画像保留，touched 清空（代码如此）
  /\ view = "start"
  /\ step' = 0
  /\ touched' = CleanT({}, smoking)
  /\ exitArmed' = FALSE
  /\ view' = "quiz"
  /\ UNCHANGED <<smoking, packYears, sqy, rf, bodyMode, bodyShape, bodyNums, showEmergency>>

RestartResult ==                            \* 结果页「重新填一遍」（index.html 分支）：整份重置
  /\ view = "result"
  /\ view' = "quiz" /\ step' = 0
  /\ smoking' = "unset" /\ packYears' = "unset" /\ sqy' = "unset"
  /\ rf' = "blank"
  /\ bodyMode' = "bmi" /\ bodyShape' = "" /\ bodyNums' = "empty"
  /\ touched' = {}
  /\ exitArmed' = FALSE
  /\ showEmergency' = FALSE

Next ==
  \/ RFNone
  \/ RFToggle
  \/ RFDunno
  \/ RFNext
  \/ EmergencyContinue
  \/ EscClose
  \/ \E v \in {"yes", "quit", "no", "declined"} : PickSmoking(v)
  \/ \E v \in {"p20", "p10", "p0"}              : PickPack(v)
  \/ \E v \in {"lt5", "ge5", "unknown"}         : PickSQY(v)
  \/ BodyNext
  \/ BodyDunno
  \/ BodyDeclined
  \/ BodyBmi
  \/ \E v \in {"s", "m", "l", "xl"}             : ShapePick(v)
  \/ BodySkip
  \/ BackStep
  \/ Reenter
  \/ RestartResult

Spec == Init /\ [][Next]_<<step, view, smoking, packYears, sqy, rf,
                            bodyMode, bodyShape, bodyNums, touched,
                            exitArmed, showEmergency>>

\* ===================== 不变量 =====================

Inv_TypeOK ==
  /\ view \in VIEWS
  /\ smoking \in SMOKING /\ packYears \in PACKV /\ sqy \in SQYV /\ rf \in RFV
  /\ bodyMode \in BODYMODES /\ bodyShape \in SHAPES /\ bodyNums \in NUMS
  /\ touched \subseteq KEYS
  /\ step \in 0 .. 6
  /\ exitArmed \in BOOLEAN /\ showEmergency \in BOOLEAN

\* I3.1 隐藏题的画像值恒为默认值，touched 记号同步删除
Inv_HiddenDefaults ==
  /\ ActivePack \/ packYears = "unset"
  /\ ActiveSQY  \/ sqy = "unset"
  /\ ActivePack \/ "packYears" \notin touched
  /\ ActiveSQY  \/ "sqy" \notin touched

\* I2.x 步进界：quiz 时当前题必存在；结果页时步进正好走完
Inv_StepBounds ==
  /\ view = "quiz"   => step < Len(QSeq(smoking))
  /\ view = "result" => step = Len(QSeq(smoking))
  /\ step >= 0

\* I6.1 退出武装只在第 0 题有意义
Inv_ExitArmed == exitArmed => (step = 0 /\ view = "quiz")

\* I7.1 急诊弹层只在红旗题、且真的勾了急诊项时存在
Inv_EmergencyCtx ==
  showEmergency => (/\ view = "quiz"
                     /\ step < Len(QSeq(smoking))
                     /\ CurKey = "rf"
                     /\ rf = "EM")

\* I4.1 unknown/declined 不留半截数字
Inv_BodyClean == (bodyMode \in {"unknown", "declined"}) => bodyNums = "empty"

\* I13.1 走到结果页的红旗题绝不残留"未答"假象：
\* 要么明确都没有、要么说不清、要么勾了项 —— 全都带 touched 记号
Inv_NoSilentDefault ==
  view = "result" => (rf = "unknown" \/ rf = "EM" \/ "rf" \in touched)

=============================================================================
