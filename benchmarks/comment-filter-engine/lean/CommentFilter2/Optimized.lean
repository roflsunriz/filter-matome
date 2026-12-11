/-
  comment-filter2 エンジンの高速化モデル (Optimized Semantics)
  Lean 4 で参照仕様との完全同値性を証明したうえで、
  TypeScript / C / Rust / Java / Python の各実装へそのまま落とす設計書となる。
-/

import CommentFilter2.Spec

namespace CommentFilter2

/-- 最適化 1: 免除パスで O(1) の nicoru 判定を正規表現/対象判定より先に短絡評価 -/
def exemptionPassOpt (rules : List Rule) (c : Comment) : Bool :=
  match rules with
  | [] => false
  | r :: rest =>
    match r.action, r.nicoruCond with
    | .unspecified, some cond =>
      if doesNicoruMatch cond c.nicoru then
        if r.target c then true else exemptionPassOpt rest c
      else
        exemptionPassOpt rest c
    | _, _ => exemptionPassOpt rest c

/-- 最適化 2: 評価パスで hide / replace ルールは nicoru 判定を target より先に短絡評価 -/
def evalPassLoopOpt (rules : List Rule) (c : Comment) (st : EvalState) : Option EvalState :=
  match rules with
  | [] => some st
  | r :: rest =>
    match r.action with
    | .unspecified =>
      match r.nicoruCond with
      | some cond =>
        match cond.mode with
        | .includeMode =>
          if !r.target c then
            evalPassLoopOpt rest c st
          else
            let matched := doesNicoruMatch cond c.nicoru
            let st' := { st with
              hasInclude := true
              includeMatched := st.includeMatched || matched
            }
            evalPassLoopOpt rest c st'
        | .excludeMode => evalPassLoopOpt rest c st
      | none => evalPassLoopOpt rest c st
    | .hide =>
      if !evalNicoruCond r.nicoruCond c.nicoru then
        evalPassLoopOpt rest c st
      else if !r.target c then
        evalPassLoopOpt rest c st
      else
        none
    | .replace fn =>
      if !evalNicoruCond r.nicoruCond c.nicoru then
        evalPassLoopOpt rest c st
      else if !r.target c then
        evalPassLoopOpt rest c st
      else
        let st' := { st with
          body := fn st.body
          ruleApplied := true
        }
        evalPassLoopOpt rest c st'

def evalPassOpt (rules : List Rule) (c : Comment) : Option EvalState :=
  evalPassLoopOpt rules c {
    body := c.body
    ruleApplied := false
    hasInclude := false
    includeMatched := false
  }

/--
  最適化 3 + 4:
  - スレッド単位の Nicoru 事前枝刈り (毎コメントの ineligible Set 参照を撤廃)
  - スパース候補駆動 (Aho-Corasick / userId 索引ヒット ∪ 未索引ルールのみを元順序で走査)
  - Nicoru 先行短絡評価
-/
def filterCommentOpt
    (bounds : ThreadNicoruBounds)
    (exemptionRules evaluationRules : List Rule)
    (inCandidateSet : Comment → Rule → Bool)
    (applyCommands : List String → List String)
    (sanitizeBody : String → String)
    (c : Comment) : Option Comment :=
  let activeExemptions :=
    (exemptionRules.filter (isRuleEligibleForExemption bounds)).filter (inCandidateSet c)
  if exemptionPassOpt activeExemptions c then
    some c
  else
    let activeEvaluations :=
      (evaluationRules.filter (isRuleEligibleForEval bounds)).filter (inCandidateSet c)
    match evalPassOpt activeEvaluations c with
    | none => none
    | some st =>
      let shouldApplyCmd := if st.hasInclude then st.includeMatched else true
      let cmds := if shouldApplyCmd then applyCommands c.commands else c.commands
      let body := if st.ruleApplied then sanitizeBody st.body else st.body
      some { c with body := body, commands := cmds }

/-- 最適化 5: コマンド排他カテゴリを 4-bit 構造体 (実装では uint8_t ビットマスク) で O(1) 管理 -/
structure CmdMask where
  hasSize : Bool := false
  hasFont : Bool := false
  hasPos : Bool := false
  hasColor : Bool := false
  deriving DecidableEq, Repr

def CmdMask.has (m : CmdMask) (cat : CmdCategory) : Bool :=
  match cat with
  | .size => m.hasSize
  | .font => m.hasFont
  | .position => m.hasPos
  | .color => m.hasColor
  | .other => false

def CmdMask.set (m : CmdMask) (cat : CmdCategory) : CmdMask :=
  match cat with
  | .size => { m with hasSize := true }
  | .font => { m with hasFont := true }
  | .position => { m with hasPos := true }
  | .color => { m with hasColor := true }
  | .other => m

def dedupCommandsFastAux
    (catOf : String → CmdCategory)
    (mask : CmdMask)
    (cmds : List String) : List String :=
  match cmds with
  | [] => []
  | cmd :: rest =>
    match catOf cmd with
    | .other => cmd :: dedupCommandsFastAux catOf mask rest
    | cat =>
      if mask.has cat then
        dedupCommandsFastAux catOf mask rest
      else
        cmd :: dedupCommandsFastAux catOf (mask.set cat) rest

def dedupCommandsFast (catOf : String → CmdCategory) (cmds : List String) : List String :=
  dedupCommandsFastAux catOf {} cmds

end CommentFilter2
