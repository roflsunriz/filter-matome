/-
  サブシステム 5 & 6: UI マネージャー & プレイヤー連携
  対象ファイル:
  - local/features/src/comment-filter2/components/ui-manager.ts
  - local/features/src/comment-filter2/components/ui-manager-core.ts
  - local/features/src/comment-filter2/components/ui-manager-interactions.ts
  - local/features/src/comment-filter2/integrations/video-player-bridge.ts
  - local/features/src/comment-filter2/integrations/official-player-bridge.ts
  - local/features/src/comment-filter2/integrations/official-comment-menu.ts
  - local/features/src/comment-filter2/integrations/context-menu-rules.ts

  機械的に検出するボトルネック:
  - B11: `ui-manager.ts` の `refreshRulesList` における 3 回配列走査 + R 個の個別イベントリスナー登録 + DOM escapeHtml
  - B12: `video-player-bridge.ts` の `MutationObserver` 全ノード継続走査 + 状態無関係な added/removed 両方探索
-/

import CommentFilter2.CostModel

namespace CommentFilter2

/-! ## B11: `ui-manager.ts` の `refreshRulesList` 1パス集計 & イベント委譲 -/

inductive UiRuleAction where
  | hide
  | replace
  | unspecified
  deriving DecidableEq, Repr

structure UiRuleSummary where
  enabled : Bool
  action : UiRuleAction
  deriving DecidableEq, Repr

structure UiRuleCounts where
  enabledCount : Nat := 0
  hideCount : Nat := 0
  replaceCount : Nat := 0
  deriving DecidableEq, Repr

/-- 現行実装: rules.filter を 3 回独立に走査 -/
def countUiRulesCurrent (rules : List UiRuleSummary) : UiRuleCounts :=
  { enabledCount := (rules.filter (fun r => r.enabled)).length
    hideCount := (rules.filter (fun r => r.enabled && r.action == .hide)).length
    replaceCount := (rules.filter (fun r => r.enabled && r.action == .replace)).length }

/-- 最適化版: 1 パス fold で全カウントを同時集計 -/
def countUiRulesOpt (rules : List UiRuleSummary) : UiRuleCounts :=
  rules.foldl (fun acc r =>
    if !r.enabled then acc
    else
      { enabledCount := acc.enabledCount + 1
        hideCount := acc.hideCount + (if r.action == .hide then 1 else 0)
        replaceCount := acc.replaceCount + (if r.action == .replace then 1 else 0) })
    {}

private theorem countUiRulesOpt_foldl (rules : List UiRuleSummary) (init : UiRuleCounts) :
    rules.foldl (fun acc r =>
      if !r.enabled then acc
      else
        { enabledCount := acc.enabledCount + 1
          hideCount := acc.hideCount + (if r.action == .hide then 1 else 0)
          replaceCount := acc.replaceCount + (if r.action == .replace then 1 else 0) })
      init
    =
    { enabledCount := init.enabledCount + (rules.filter (fun r => r.enabled)).length
      hideCount := init.hideCount + (rules.filter (fun r => r.enabled && r.action == .hide)).length
      replaceCount := init.replaceCount + (rules.filter (fun r => r.enabled && r.action == .replace)).length } := by
  induction rules generalizing init with
  | nil => simp
  | cons r rest ih =>
    simp only [List.foldl_cons, List.filter_cons]
    cases he : r.enabled with
    | false =>
      simp only [Bool.not_false, ↓reduceIte, Bool.false_and, Bool.false_eq_true]
      exact ih init
    | true =>
      simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte, Bool.true_and]
      rw [ih]
      cases ha : r.action <;> simp <;> omega

/-- 定理 (B11 意味的同値性): 1 パス集計は 3 回 filter と完全に一致する。 -/
theorem ui_rules_single_pass_eq (rules : List UiRuleSummary) :
    countUiRulesOpt rules = countUiRulesCurrent rules := by
  unfold countUiRulesOpt countUiRulesCurrent
  rw [countUiRulesOpt_foldl]
  simp

/-- コスト比較: R 個のルール描画時 (3回走査 + R個リスナー + R回DOMエスケープ vs 1回走査 + 1個委譲 + 純粋エスケープ) -/
def refreshRulesListCostCurrent (rules : Nat) : Cost :=
  { steps := 3 * rules
    allocs := rules + 3
    domOps := 3 * rules } -- R 個の addEventListener + 2*R の escapeHtml div 生成

def refreshRulesListCostOpt (rules : Nat) : Cost :=
  { steps := rules
    allocs := 1
    domOps := 1 }         -- コンテナ 1 箇所のイベント委譲のみ

/-- 定理 (B11 機械的コスト改善): ルールが 1 件以上あれば最適化版が厳密に高速かつ DOM 操作 O(1)。 -/
theorem ui_refresh_opt_strictly_cheaper (rules : Nat) (hr : 1 ≤ rules) :
    (refreshRulesListCostOpt rules).domOps = 1 ∧
    (refreshRulesListCostOpt rules).totalWeight < (refreshRulesListCostCurrent rules).totalWeight := by
  refine ⟨rfl, ?_⟩
  simp only [refreshRulesListCostOpt, refreshRulesListCostCurrent, Cost.totalWeight]
  omega

/-! ## B12: `video-player-bridge.ts` の MutationObserver 状態依存枝刈り & 早期終了 -/

/-- DOM 変更レコード: added / removed それぞれに `#video-element` が含まれるか -/
structure MutationEvent where
  hasVideoAdded : Bool
  hasVideoRemoved : Bool
  deriving DecidableEq, Repr

/-- 現行: detected の状態に関わらず added と removed の両方をチェックして DOM 確認要否を判定 -/
def shouldCheckCurrent (events : List MutationEvent) : Bool :=
  events.any (fun e => e.hasVideoAdded || e.hasVideoRemoved)

/-- 最適化: 未検出時は added のみ、検出済み時は removed のみを確認し、最初にヒットした時点で即 break -/
def shouldCheckOpt (detected : Bool) (events : List MutationEvent) : Bool :=
  if detected then
    events.any (fun e => e.hasVideoRemoved)
  else
    events.any (fun e => e.hasVideoAdded)

/-- DOM に `#video-element` が存在するかどうかの遷移モデル -/
def nextDetectedState (detected : Bool) (domNowHasVideo : Bool) (checked : Bool) : Bool :=
  if checked then domNowHasVideo else detected

/-- 定理 (B12 意味的同値性):
    Mutation が健全である（未検出状態から `#video-element` が出現したなら必ず `added` に含まれ、
    検出済み状態から消失したなら必ず `removed` に含まれる）とき、
    状態依存枝刈り (`shouldCheckOpt`) による次状態は全検査 (`shouldCheckCurrent`) と完全に一致する。 -/
theorem observer_state_pruning_eq_spec
    (detected domNowHasVideo : Bool)
    (events : List MutationEvent)
    (hAppear : detected = false → domNowHasVideo = true →
      events.any (fun e => e.hasVideoAdded) = true)
    (hDisappear : detected = true → domNowHasVideo = false →
      events.any (fun e => e.hasVideoRemoved) = true) :
    nextDetectedState detected domNowHasVideo (shouldCheckOpt detected events) =
    nextDetectedState detected domNowHasVideo (shouldCheckCurrent events) := by
  unfold nextDetectedState shouldCheckOpt shouldCheckCurrent
  cases detected with
  | false =>
    cases domNowHasVideo with
    | false => simp
    | true =>
      have h := hAppear rfl rfl
      have hcur : events.any (fun e => e.hasVideoAdded || e.hasVideoRemoved) = true := by
        rw [List.any_eq_true] at h ⊢
        rcases h with ⟨e, he, hadd⟩
        exact ⟨e, he, by simp [hadd]⟩
      simp [h, hcur]
  | true =>
    cases domNowHasVideo with
    | true => simp
    | false =>
      have h := hDisappear rfl rfl
      have hcur : events.any (fun e => e.hasVideoAdded || e.hasVideoRemoved) = true := by
        rw [List.any_eq_true] at h ⊢
        rcases h with ⟨e, he, hrem⟩
        exact ⟨e, he, by simp [hrem]⟩
      simp [h, hcur]

/-- コスト比較: 1 バッチで M 件の追加/削除ノードがあるときの `querySelector` 回数 -/
def observerCostCurrent (addedNodes removedNodes : Nat) : Cost :=
  { steps := addedNodes + removedNodes
    domOps := addedNodes + removedNodes }

def observerCostOpt (detected : Bool) (addedNodes removedNodes : Nat) : Cost :=
  let scanned := if detected then removedNodes else addedNodes
  { steps := scanned
    domOps := scanned }

/-- 定理 (B12 機械的コスト改善): 不要側のノードが 1 件以上あれば厳密に DOM クエリを削減する。 -/
theorem observer_pruning_reduces_dom (added removed : Nat) (hadd : 1 ≤ added) (hrem : 1 ≤ removed) :
    (observerCostOpt true added removed).domOps < (observerCostCurrent added removed).domOps ∧
    (observerCostOpt false added removed).domOps < (observerCostCurrent added removed).domOps := by
  simp only [observerCostOpt, observerCostCurrent, ↓reduceIte, Bool.false_eq_true]
  omega

end CommentFilter2
