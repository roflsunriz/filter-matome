/-
  comment-filter2 最適化の完全同値性証明 (sorry ゼロ)
  すべての最適化（スレッド単位 Nicoru 枝刈り・スパース候補駆動・Nicoru 先行短絡・
  4-bit コマンド排他マスク）が参照仕様とビット単位で同一の結果を返すことを機械証明する。
-/

import CommentFilter2.Spec
import CommentFilter2.Optimized

namespace CommentFilter2

/-- コメントがスレッドの nicoru 境界内に収まっている述語 -/
def CommentInBounds (b : ThreadNicoruBounds) (c : Comment) : Prop :=
  b.nonEmpty = true ∧ b.minNicoru ≤ c.nicoru ∧ c.nicoru ≤ b.maxNicoru

/-- 候補索引の健全性: ルールがコメントに一致するなら必ず候補集合に含まれる (偽陰性ゼロ) -/
def CandidateIndexSound (inCandidateSet : Comment → Rule → Bool) (rules : List Rule) (c : Comment) : Prop :=
  ∀ r ∈ rules, r.target c = true → inCandidateSet c r = true

/-! ### 1. Nicoru 先行短絡評価の同値性 -/

theorem exemptionPassOpt_eq_spec (rules : List Rule) (c : Comment) :
    exemptionPassOpt rules c = exemptionPassSpec rules c := by
  induction rules with
  | nil => rfl
  | cons r rest ih =>
    simp only [exemptionPassOpt, exemptionPassSpec]
    cases hAct : r.action <;> cases hCond : r.nicoruCond <;> cases hTgt : r.target c <;> simp [ih]

theorem evalPassLoopOpt_eq_spec (rules : List Rule) (c : Comment) (st : EvalState) :
    evalPassLoopOpt rules c st = evalPassLoopSpec rules c st := by
  induction rules generalizing st with
  | nil => rfl
  | cons r rest ih =>
    simp only [evalPassLoopOpt, evalPassLoopSpec]
    cases hAct : r.action with
    | unspecified =>
      cases hCond : r.nicoruCond with
      | none =>
        cases hTgt : r.target c <;> simp [ih]
      | some cond =>
        cases hMode : cond.mode with
        | includeMode =>
          cases hTgt : r.target c <;> simp [hMode, ih]
        | excludeMode =>
          cases hTgt : r.target c <;> simp [hMode, ih]
    | hide =>
      cases hNic : evalNicoruCond r.nicoruCond c.nicoru <;> cases hTgt : r.target c <;> simp [ih]
    | replace fn =>
      cases hNic : evalNicoruCond r.nicoruCond c.nicoru <;> cases hTgt : r.target c <;> simp [ih]

theorem evalPassOpt_eq_spec (rules : List Rule) (c : Comment) :
    evalPassOpt rules c = evalPassSpec rules c :=
  evalPassLoopOpt_eq_spec rules c _

/-! ### 2. スパース候補駆動評価の同値性 -/

theorem exemptionPass_filter_eq
    (rules : List Rule) (c : Comment) (keep : Rule → Bool)
    (hsound : ∀ r ∈ rules, r.target c = true → keep r = true) :
    exemptionPassSpec (rules.filter keep) c = exemptionPassSpec rules c := by
  induction rules with
  | nil => rfl
  | cons r rest ih =>
    have ih' := ih (fun x hx => hsound x (List.mem_cons_of_mem r hx))
    simp only [List.filter]
    cases hKeep : keep r with
    | true =>
      simp only [exemptionPassSpec]
      cases hTgt : r.target c with
      | false => exact ih'
      | true =>
        cases r.action <;> cases r.nicoruCond <;> simp [ih']
    | false =>
      have hTgtFalse : r.target c = false := by
        cases hTgt : r.target c with
        | false => rfl
        | true =>
          have := hsound r List.mem_cons_self hTgt
          rw [this] at hKeep
          contradiction
      simp only [exemptionPassSpec, hTgtFalse, Bool.false_eq_true, ↓reduceIte]
      exact ih'

theorem evalPassLoop_filter_eq
    (rules : List Rule) (c : Comment) (st : EvalState) (keep : Rule → Bool)
    (hsound : ∀ r ∈ rules, r.target c = true → keep r = true) :
    evalPassLoopSpec (rules.filter keep) c st = evalPassLoopSpec rules c st := by
  induction rules generalizing st with
  | nil => rfl
  | cons r rest ih =>
    have ih' : ∀ s, evalPassLoopSpec (rest.filter keep) c s = evalPassLoopSpec rest c s :=
      fun s => ih s (fun x hx => hsound x (List.mem_cons_of_mem r hx))
    simp only [List.filter]
    cases hKeep : keep r with
    | true =>
      simp only [evalPassLoopSpec]
      cases hTgt : r.target c with
      | false => exact ih' st
      | true =>
        simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
        cases r.action with
        | unspecified =>
          dsimp only
          cases r.nicoruCond with
          | none => exact ih' st
          | some cond =>
            dsimp only
            cases cond.mode with
            | includeMode => exact ih' _
            | excludeMode => exact ih' st
        | hide =>
          dsimp only
          cases evalNicoruCond r.nicoruCond c.nicoru <;> simp [ih']
        | replace fn =>
          dsimp only
          cases evalNicoruCond r.nicoruCond c.nicoru <;> simp [ih']
    | false =>
      have hTgtFalse : r.target c = false := by
        cases hTgt : r.target c with
        | false => rfl
        | true =>
          have := hsound r List.mem_cons_self hTgt
          rw [this] at hKeep
          contradiction
      simp only [evalPassLoopSpec, hTgtFalse, Bool.not_false, ↓reduceIte]
      exact ih' st

/-! ### 3. スレッド単位 Nicoru 枝刈りの健全性 -/

theorem canCondBeMet_sound
    (cond : NicoruCond) (b : ThreadNicoruBounds) (c : Comment)
    (hb : CommentInBounds b c)
    (hm : doesNicoruMatch cond c.nicoru = true) :
    canCondBeMet cond b = true := by
  rcases hb with ⟨hne, hmin, hmax⟩
  simp only [canCondBeMet, hne, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
  cases hOp : cond.op <;> simp only [doesNicoruMatch, hOp, decide_eq_true_eq] at hm <;>
    simp only [decide_eq_true_eq] <;> omega

theorem canCondBeUnmet_sound
    (cond : NicoruCond) (b : ThreadNicoruBounds) (c : Comment)
    (hb : CommentInBounds b c)
    (hm : doesNicoruMatch cond c.nicoru = false) :
    canCondBeUnmet cond b = true := by
  rcases hb with ⟨hne, hmin, hmax⟩
  simp only [canCondBeUnmet, hne, Bool.not_true, Bool.false_eq_true, ↓reduceIte]
  cases hOp : cond.op <;> simp only [doesNicoruMatch, hOp, decide_eq_false_iff_not] at hm
  · rfl
  · simp only [decide_eq_true_eq]; omega
  · simp only [decide_eq_true_eq]; omega
  · simp only [decide_eq_true_eq]; omega
  · simp only [decide_eq_true_eq]; omega
  · rfl

theorem exemptionPass_prune_eq
    (b : ThreadNicoruBounds) (rules : List Rule) (c : Comment)
    (hb : CommentInBounds b c) :
    exemptionPassSpec (rules.filter (isRuleEligibleForExemption b)) c = exemptionPassSpec rules c := by
  induction rules with
  | nil => rfl
  | cons r rest ih =>
    simp only [List.filter]
    cases hElig : isRuleEligibleForExemption b r with
    | true =>
      simp only [exemptionPassSpec]
      cases r.target c with
      | false => exact ih
      | true =>
        cases r.action <;> cases r.nicoruCond <;> simp [ih]
    | false =>
      simp only [exemptionPassSpec]
      cases r.target c with
      | false => exact ih
      | true =>
        cases hAct : r.action with
        | hide => exact ih
        | replace _ => exact ih
        | unspecified =>
          cases hCond : r.nicoruCond with
          | none => exact ih
          | some cond =>
            simp only [isRuleEligibleForExemption, hAct, hCond] at hElig
            have hMatchFalse : doesNicoruMatch cond c.nicoru = false := by
              cases hm : doesNicoruMatch cond c.nicoru with
              | false => rfl
              | true =>
                have := canCondBeMet_sound cond b c hb hm
                rw [this] at hElig
                contradiction
            simp [hMatchFalse, ih]

theorem evalPassLoop_prune_eq
    (b : ThreadNicoruBounds) (rules : List Rule) (c : Comment) (st : EvalState)
    (hb : CommentInBounds b c) :
    evalPassLoopSpec (rules.filter (isRuleEligibleForEval b)) c st = evalPassLoopSpec rules c st := by
  induction rules generalizing st with
  | nil => rfl
  | cons r rest ih =>
    simp only [List.filter]
    cases hElig : isRuleEligibleForEval b r with
    | true =>
      simp only [evalPassLoopSpec]
      cases r.target c with
      | false => exact ih st
      | true =>
        simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
        cases r.action with
        | unspecified =>
          dsimp only
          cases r.nicoruCond with
          | none => exact ih st
          | some cond =>
            dsimp only
            cases cond.mode with
            | includeMode => exact ih _
            | excludeMode => exact ih st
        | hide =>
          dsimp only
          cases evalNicoruCond r.nicoruCond c.nicoru <;> simp [ih]
        | replace fn =>
          dsimp only
          cases evalNicoruCond r.nicoruCond c.nicoru <;> simp [ih]
    | false =>
      cases hAct : r.action with
      | unspecified =>
        simp [isRuleEligibleForEval, hAct] at hElig
      | hide =>
        have hNicFalse : evalNicoruCond r.nicoruCond c.nicoru = false := by
          cases hCond : r.nicoruCond with
          | none =>
            simp [isRuleEligibleForEval, hAct, hCond] at hElig
          | some cond =>
            simp only [isRuleEligibleForEval, hAct, hCond] at hElig
            simp only [evalNicoruCond]
            cases hMode : cond.mode with
            | includeMode =>
              simp only [hMode] at hElig
              cases hm : doesNicoruMatch cond c.nicoru with
              | false => rfl
              | true =>
                have := canCondBeMet_sound cond b c hb hm
                rw [this] at hElig
                contradiction
            | excludeMode =>
              simp only [hMode] at hElig
              cases hm : doesNicoruMatch cond c.nicoru with
              | true => rfl
              | false =>
                have := canCondBeUnmet_sound cond b c hb hm
                rw [this] at hElig
                contradiction
        simp only [evalPassLoopSpec]
        cases r.target c with
        | false => exact ih st
        | true =>
          simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte, hAct, hNicFalse]
          exact ih st
      | replace fn =>
        have hNicFalse : evalNicoruCond r.nicoruCond c.nicoru = false := by
          cases hCond : r.nicoruCond with
          | none =>
            simp [isRuleEligibleForEval, hAct, hCond] at hElig
          | some cond =>
            simp only [isRuleEligibleForEval, hAct, hCond] at hElig
            simp only [evalNicoruCond]
            cases hMode : cond.mode with
            | includeMode =>
              simp only [hMode] at hElig
              cases hm : doesNicoruMatch cond c.nicoru with
              | false => rfl
              | true =>
                have := canCondBeMet_sound cond b c hb hm
                rw [this] at hElig
                contradiction
            | excludeMode =>
              simp only [hMode] at hElig
              cases hm : doesNicoruMatch cond c.nicoru with
              | true => rfl
              | false =>
                have := canCondBeUnmet_sound cond b c hb hm
                rw [this] at hElig
                contradiction
        simp only [evalPassLoopSpec]
        cases r.target c with
        | false => exact ih st
        | true =>
          simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte, hAct, hNicFalse]
          exact ih st

/-! ### 4. 主定理: 全最適化を合成したエンジンと参照仕様の完全同値性 -/

theorem filterCommentOpt_eq_spec
    (bounds : ThreadNicoruBounds)
    (exemptionRules evaluationRules : List Rule)
    (inCandidateSet : Comment → Rule → Bool)
    (applyCommands : List String → List String)
    (sanitizeBody : String → String)
    (c : Comment)
    (hb : CommentInBounds bounds c)
    (hExSound : CandidateIndexSound inCandidateSet exemptionRules c)
    (hEvSound : CandidateIndexSound inCandidateSet evaluationRules c) :
    filterCommentOpt bounds exemptionRules evaluationRules inCandidateSet applyCommands sanitizeBody c
      = filterCommentSpec exemptionRules evaluationRules applyCommands sanitizeBody c := by
  unfold filterCommentOpt filterCommentSpec
  dsimp only
  have hEx :
      exemptionPassOpt
        ((exemptionRules.filter (isRuleEligibleForExemption bounds)).filter (inCandidateSet c)) c
      = exemptionPassSpec exemptionRules c := by
    rw [exemptionPassOpt_eq_spec]
    rw [exemptionPass_filter_eq]
    · exact exemptionPass_prune_eq bounds exemptionRules c hb
    · intro r hr hTgt
      exact hExSound r (List.mem_filter.mp hr).1 hTgt
  have hEv :
      evalPassOpt
        ((evaluationRules.filter (isRuleEligibleForEval bounds)).filter (inCandidateSet c)) c
      = evalPassSpec evaluationRules c := by
    rw [evalPassOpt_eq_spec]
    unfold evalPassSpec
    rw [evalPassLoop_filter_eq]
    · exact evalPassLoop_prune_eq bounds evaluationRules c _ hb
    · intro r hr hTgt
      exact hEvSound r (List.mem_filter.mp hr).1 hTgt
  rw [hEx, hEv]
  rfl

/-! ### 5. 4-bit コマンド排他マスクの同値性 -/

def MaskMatchesList (mask : CmdMask) (used : List CmdCategory) : Prop :=
  ∀ cat : CmdCategory, cat ≠ .other → mask.has cat = used.contains cat

theorem maskMatchesList_set
    (mask : CmdMask) (used : List CmdCategory) (cat : CmdCategory)
    (h : MaskMatchesList mask used) :
    MaskMatchesList (mask.set cat) (cat :: used) := by
  intro c hc
  have hPrev := h c hc
  cases cat <;> cases c <;> simp_all [CmdMask.set, CmdMask.has]

theorem dedupCommandsFastAux_eq_spec
    (catOf : String → CmdCategory)
    (mask : CmdMask)
    (used : List CmdCategory)
    (cmds : List String)
    (h : MaskMatchesList mask used) :
    dedupCommandsFastAux catOf mask cmds = dedupCommandsSpecAux catOf used cmds := by
  induction cmds generalizing mask used with
  | nil => rfl
  | cons cmd rest ih =>
    simp only [dedupCommandsFastAux, dedupCommandsSpecAux]
    cases hCat : catOf cmd with
    | other =>
      dsimp only
      exact congrArg (cmd :: ·) (ih mask used h)
    | size =>
      dsimp only
      have hm := h .size (by decide)
      rw [hm]
      cases used.contains .size with
      | true => exact ih mask used h
      | false =>
        exact congrArg (cmd :: ·) (ih (mask.set .size) (.size :: used) (maskMatchesList_set mask used .size h))
    | font =>
      dsimp only
      have hm := h .font (by decide)
      rw [hm]
      cases used.contains .font with
      | true => exact ih mask used h
      | false =>
        exact congrArg (cmd :: ·) (ih (mask.set .font) (.font :: used) (maskMatchesList_set mask used .font h))
    | position =>
      dsimp only
      have hm := h .position (by decide)
      rw [hm]
      cases used.contains .position with
      | true => exact ih mask used h
      | false =>
        exact congrArg (cmd :: ·) (ih (mask.set .position) (.position :: used) (maskMatchesList_set mask used .position h))
    | color =>
      dsimp only
      have hm := h .color (by decide)
      rw [hm]
      cases used.contains .color with
      | true => exact ih mask used h
      | false =>
        exact congrArg (cmd :: ·) (ih (mask.set .color) (.color :: used) (maskMatchesList_set mask used .color h))

theorem dedupCommandsFast_eq_spec (catOf : String → CmdCategory) (cmds : List String) :
    dedupCommandsFast catOf cmds = dedupCommandsSpec catOf cmds := by
  apply dedupCommandsFastAux_eq_spec
  intro cat _
  cases cat <;> rfl

end CommentFilter2
