/-
  comment-filter2 エンジンの形式仕様 (Reference Semantics)
  `local/features/src/comment-filter2/filter/json-comment-filter-engine.ts` の
  フィルタ評価・ニコる条件・免除パス・評価パス・コマンド排他サニタイズを
  忠実にモデル化する。
-/

namespace CommentFilter2

inductive NicoruOp where
  | eq
  | gt
  | lt
  | ge
  | le
  | range
  deriving DecidableEq, Repr

inductive NicoruMode where
  | includeMode
  | excludeMode
  deriving DecidableEq, Repr

structure NicoruCond where
  op : NicoruOp
  mode : NicoruMode
  value : Int
  rangeEnd : Int := 0
  deriving DecidableEq, Repr

inductive Action where
  | unspecified
  | hide
  | replace (fn : String → String)

structure Comment where
  id : Nat
  userId : Nat
  body : String
  nicoru : Int
  commands : List String
  deriving DecidableEq, Repr

structure Rule where
  id : Nat
  target : Comment → Bool
  action : Action
  nicoruCond : Option NicoruCond

/-- 単一コメントの nicoruCount が NicoruCond の比較式を満たすか -/
def doesNicoruMatch (cond : NicoruCond) (n : Int) : Bool :=
  match cond.op with
  | .eq => decide (n = cond.value)
  | .gt => decide (n > cond.value)
  | .lt => decide (n < cond.value)
  | .ge => decide (n ≥ cond.value)
  | .le => decide (n ≤ cond.value)
  | .range => decide (cond.value ≤ n ∧ n ≤ cond.rangeEnd)

/-- 評価パスにおける nicoru 条件判定 (mode: include / exclude を反映) -/
def evalNicoruCond (oc : Option NicoruCond) (n : Int) : Bool :=
  match oc with
  | none => true
  | some cond =>
    let m := doesNicoruMatch cond n
    match cond.mode with
    | .includeMode => m
    | .excludeMode => !m

/-- スレッド内コメントの nicoru 下限・上限 -/
structure ThreadNicoruBounds where
  nonEmpty : Bool
  minNicoru : Int
  maxNicoru : Int
  deriving DecidableEq, Repr

/-- スレッド境界から条件が満たされ得るか (canBeMet) の安全側判定 -/
def canCondBeMet (cond : NicoruCond) (b : ThreadNicoruBounds) : Bool :=
  if !b.nonEmpty then
    false
  else
    match cond.op with
    | .eq => decide (b.minNicoru ≤ cond.value ∧ cond.value ≤ b.maxNicoru)
    | .gt => decide (b.maxNicoru > cond.value)
    | .lt => decide (b.minNicoru < cond.value)
    | .ge => decide (b.maxNicoru ≥ cond.value)
    | .le => decide (b.minNicoru ≤ cond.value)
    | .range => decide (b.minNicoru ≤ cond.rangeEnd ∧ cond.value ≤ b.maxNicoru)

/-- スレッド境界から条件が満たされないコメントが存在し得るか (canBeUnmet) の安全側判定 -/
def canCondBeUnmet (cond : NicoruCond) (b : ThreadNicoruBounds) : Bool :=
  if !b.nonEmpty then
    false
  else
    match cond.op with
    | .eq => true
    | .gt => decide (b.minNicoru ≤ cond.value)
    | .lt => decide (b.maxNicoru ≥ cond.value)
    | .ge => decide (b.minNicoru < cond.value)
    | .le => decide (b.maxNicoru > cond.value)
    | .range => true

/-- 評価パスでルールがスレッド内のいずれかのコメントに適用され得るか -/
def isRuleEligibleForEval (b : ThreadNicoruBounds) (r : Rule) : Bool :=
  match r.action, r.nicoruCond with
  | .unspecified, _ => true
  | _, none => true
  | _, some cond =>
    match cond.mode with
    | .includeMode => canCondBeMet cond b
    | .excludeMode => canCondBeUnmet cond b

/-- 免除パスでルールがスレッド内のいずれかのコメントを免除し得るか -/
def isRuleEligibleForExemption (b : ThreadNicoruBounds) (r : Rule) : Bool :=
  match r.action, r.nicoruCond with
  | .unspecified, some cond => canCondBeMet cond b
  | _, _ => false

/-- Pass 1 (参照仕様): 免除パス -/
def exemptionPassSpec (rules : List Rule) (c : Comment) : Bool :=
  match rules with
  | [] => false
  | r :: rest =>
    if r.target c then
      match r.action, r.nicoruCond with
      | .unspecified, some cond =>
        if doesNicoruMatch cond c.nicoru then true
        else exemptionPassSpec rest c
      | _, _ => exemptionPassSpec rest c
    else
      exemptionPassSpec rest c

/-- Pass 2 の状態: (現在本文, ruleApplied, hasIncludeNicoruRule, includeNicoruRuleMatched) -/
structure EvalState where
  body : String
  ruleApplied : Bool
  hasInclude : Bool
  includeMatched : Bool
  deriving DecidableEq, Repr

/-- Pass 2 (参照仕様): 評価パス本体 -/
def evalPassLoopSpec (rules : List Rule) (c : Comment) (st : EvalState) : Option EvalState :=
  match rules with
  | [] => some st
  | r :: rest =>
    if !r.target c then
      evalPassLoopSpec rest c st
    else
      match r.action with
      | .unspecified =>
        match r.nicoruCond with
        | some cond =>
          match cond.mode with
          | .includeMode =>
            let matched := doesNicoruMatch cond c.nicoru
            let st' := { st with
              hasInclude := true
              includeMatched := st.includeMatched || matched
            }
            evalPassLoopSpec rest c st'
          | .excludeMode => evalPassLoopSpec rest c st
        | none => evalPassLoopSpec rest c st
      | .hide =>
        if evalNicoruCond r.nicoruCond c.nicoru then
          none
        else
          evalPassLoopSpec rest c st
      | .replace fn =>
        if evalNicoruCond r.nicoruCond c.nicoru then
          let st' := { st with
            body := fn st.body
            ruleApplied := true
          }
          evalPassLoopSpec rest c st'
        else
          evalPassLoopSpec rest c st

def evalPassSpec (rules : List Rule) (c : Comment) : Option EvalState :=
  evalPassLoopSpec rules c {
    body := c.body
    ruleApplied := false
    hasInclude := false
    includeMatched := false
  }

/-- コメント単位のフィルタ参照仕様 -/
def filterCommentSpec
    (exemptionRules evaluationRules : List Rule)
    (applyCommands : List String → List String)
    (sanitizeBody : String → String)
    (c : Comment) : Option Comment :=
  if exemptionPassSpec exemptionRules c then
    some c
  else
    match evalPassSpec evaluationRules c with
    | none => none
    | some st =>
      let shouldApplyCmd := if st.hasInclude then st.includeMatched else true
      let cmds := if shouldApplyCmd then applyCommands c.commands else c.commands
      let body := if st.ruleApplied then sanitizeBody st.body else st.body
      some { c with body := body, commands := cmds }

/-- コマンド排他カテゴリ -/
inductive CmdCategory where
  | size
  | font
  | position
  | color
  | other
  deriving DecidableEq, Repr

/-- 排他コマンド重複除去の参照仕様 (使用済みカテゴリリストで管理) -/
def dedupCommandsSpecAux
    (catOf : String → CmdCategory)
    (used : List CmdCategory)
    (cmds : List String) : List String :=
  match cmds with
  | [] => []
  | cmd :: rest =>
    match catOf cmd with
    | .other => cmd :: dedupCommandsSpecAux catOf used rest
    | cat =>
      if used.contains cat then
        dedupCommandsSpecAux catOf used rest
      else
        cmd :: dedupCommandsSpecAux catOf (cat :: used) rest

def dedupCommandsSpec (catOf : String → CmdCategory) (cmds : List String) : List String :=
  dedupCommandsSpecAux catOf [] cmds

end CommentFilter2
