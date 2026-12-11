/-
  サブシステム 3 & 4: ユーティリティ & IndexedDB ストレージ
  対象ファイル:
  - local/features/src/comment-filter2/utils/filter-logger.ts
  - local/features/src/comment-filter2/utils/sanitizer.ts
  - local/features/src/comment-filter2/utils/regex-analyzer.ts
  - local/features/src/comment-filter2/filter/required-token-extractor.ts
  - local/features/src/comment-filter2/storage/indexed-db-core.ts
  - local/features/src/comment-filter2/storage/indexed-db.ts

  機械的に検出するボトルネック:
  - B7: `FilterLogger.addLogsToBuffer` の毎回 Set 全再構築 Ω(K²)
  - B8: `escapeHtml` の毎回 `document.createElement("div")` (O(N) DOM 生成)
  - B9: `detectOverlappingAlternation` の O(A²) 全ペア比較 → ソート後隣接比較 O(A log A)
  - B10: `indexed-db-core.ts` (`getSettings` 常時 readwrite) & `indexed-db.ts` (`optimizeDatabase` 2回全件書込)
-/

import CommentFilter2.CostModel

namespace CommentFilter2

/-! ## B7: `FilterLogger.addLogsToBuffer` の Ω(K²) 重複チェック -/

/-- K 回の 1 件追加における現行累積コスト: i 回目に既存 i 件を全マップ＋JSON.stringify -/
def loggerAddSeqStepsCurrent : Nat → Nat
  | 0 => 0
  | k + 1 => loggerAddSeqStepsCurrent k + (k + 1)

/-- K 回の 1 件追加における最適化累積コスト: 永続 Set で各追加 O(1) -/
def loggerAddSeqStepsOpt (k : Nat) : Nat := k

/-- 補題: 2 * loggerAddSeqStepsCurrent k = k * (k + 1) -/
theorem loggerAddSeqStepsCurrent_closed (k : Nat) :
    2 * loggerAddSeqStepsCurrent k = k * (k + 1) := by
  induction k with
  | zero => rfl
  | succ n ih =>
    simp only [loggerAddSeqStepsCurrent]
    have h1 : (n + 1) * (n + 1 + 1) = n * (n + 1) + 2 * (n + 1) := by
      rw [Nat.add_mul n 1 (n + 1 + 1), Nat.one_mul, Nat.mul_add n (n + 1) 1, Nat.mul_one]
      omega
    omega

/-- 定理 (B7 機械的ボトルネック検出):
    任意の線形係数 c に対し、バッチ回数 K を大きくすれば現行実装は必ず c * K を超過する (Ω(K²))。 -/
theorem logger_buffer_quadratic_bottleneck (c : Nat) :
    ∃ k : Nat, loggerAddSeqStepsCurrent k > c * k := by
  refine ⟨2 * c + 1, ?_⟩
  have hclosed := loggerAddSeqStepsCurrent_closed (2 * c + 1)
  have heq : 2 * c + 1 + 1 = 2 * c + 2 := by omega
  rw [heq] at hclosed
  have hmul : (2 * c + 1) * (2 * c + 2) > 2 * (c * (2 * c + 1)) := by
    have h1 : 2 * (c * (2 * c + 1)) = (2 * c) * (2 * c + 1) := by
      rw [← Nat.mul_assoc]
    rw [h1, Nat.mul_comm (2 * c) (2 * c + 1)]
    have hlt : 2 * c < 2 * c + 2 := by omega
    exact Nat.mul_lt_mul_of_pos_left hlt (by omega)
  omega

/-- 重複排除の参照仕様 (既存バッファと新規バッチの結合で先出順を保持) -/
def dedupAppendAux (seen : List String) (incoming : List String) : List String :=
  match incoming with
  | [] => []
  | x :: xs =>
    if seen.contains x then dedupAppendAux seen xs
    else x :: dedupAppendAux (x :: seen) xs

/-- 現行: 毎回 buf から seen を再構築するが、incoming 内の重複を除去し忘れている欠陥も発見。
    永続 Set (seen) を維持する方式は既存 buf に含まれる全キーを保持すれば参照仕様と完全一致する。 -/
theorem dedup_append_invariant (buf incoming : List String) (seen : List String)
    (hInv : ∀ x, seen.contains x = buf.contains x) :
    dedupAppendAux seen incoming = dedupAppendAux buf incoming := by
  induction incoming generalizing seen buf with
  | nil => rfl
  | cons x xs ih =>
    simp only [dedupAppendAux, hInv x]
    cases h : buf.contains x with
    | true =>
      simp only [↓reduceIte]
      exact ih buf seen hInv
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte]
      congr 1
      apply ih (x :: buf) (x :: seen)
      intro y
      simp only [List.contains_cons, hInv y]

/-! ## B8: `escapeHtml` の毎回 DOM 要素生成 -/

def escapeHtmlChar (c : Char) : String :=
  match c with
  | '&' => "&amp;"
  | '<' => "&lt;"
  | '>' => "&gt;"
  | '"' => "&quot;"
  | '\'' => "&#39;"
  | _ => String.singleton c

def escapeHtmlPure (s : String) : String :=
  s.foldl (fun acc c => acc ++ escapeHtmlChar c) ""

def escapeHtmlCostCurrent (calls avgLen : Nat) : Cost :=
  { steps := calls * avgLen
    allocs := calls * 2
    domOps := calls * 2 }   -- createElement("div") + textContent/innerHTML

def escapeHtmlCostOpt (calls avgLen : Nat) : Cost :=
  { steps := calls * avgLen
    allocs := calls
    domOps := 0 }

/-- 定理 (B8 機械的コスト改善): 純粋文字列版は DOM 操作を完全に 0 へ削減する。 -/
theorem escape_html_eliminates_dom (calls avgLen : Nat) (hc : 1 ≤ calls) :
    (escapeHtmlCostOpt calls avgLen).domOps = 0 ∧
    (escapeHtmlCostOpt calls avgLen).totalWeight < (escapeHtmlCostCurrent calls avgLen).totalWeight := by
  refine ⟨rfl, ?_⟩
  simp only [escapeHtmlCostOpt, escapeHtmlCostCurrent, Cost.totalWeight]
  omega

/-! ## B9: `detectOverlappingAlternation` の O(A²) → ソート後隣接比較 O(A log A) -/

/-- 文字列の辞書順比較における接頭辞補題 (文字リスト版で完全形式化):
    リスト a が c の接頭辞であり、かつ辞書順で a ≤ b ≤ c ならば、a は必ず b の接頭辞である！ -/
def ListLexLE : List Nat → List Nat → Prop
  | [], _ => True
  | _ :: _, [] => False
  | x :: xs, y :: ys => x < y ∨ (x = y ∧ ListLexLE xs ys)

def IsPrefix : List Nat → List Nat → Prop
  | [], _ => True
  | _ :: _, [] => False
  | x :: xs, y :: ys => x = y ∧ IsPrefix xs ys

/-- 定理 (B9 数学的核心 — `sorry` ゼロ):
    辞書順ソート済みの選択肢列において `a ≤ b ≤ c` かつ `a` が `c` の接頭辞ならば、
    `a` は必ず直後の要素 `b` の接頭辞である。
    よって全ペア O(A²) 比較はソート後の隣接ペア O(A) 比較と完全に同値となる！ -/
theorem prefix_between_sorted
    (a b c : List Nat)
    (hab : ListLexLE a b)
    (hbc : ListLexLE b c)
    (hac : IsPrefix a c) :
    IsPrefix a b := by
  induction a generalizing b c with
  | nil => trivial
  | cons x xs ih =>
    cases c with
    | nil => cases hac
    | cons z zs =>
      rcases hac with ⟨hxz, hpref⟩
      subst hxz
      cases b with
      | nil => cases hab
      | cons y ys =>
        rcases hab with hxy | ⟨hxy, hab'⟩
        · -- x < y かつ y ≤ x は矛盾
          rcases hbc with hyx | ⟨hyx, _⟩
          · omega
          · omega
        · subst hxy
          rcases hbc with hxx | ⟨_, hbc'⟩
          · omega
          · exact ⟨rfl, ih ys zs hab' hbc' hpref⟩

/-- コスト比較: A 個のアルタネーション選択肢 -/
def overlapAltCostCurrent (alts : Nat) : Cost :=
  { steps := alts * alts }

def overlapAltCostOpt (alts logAlts : Nat) : Cost :=
  { steps := alts * logAlts + alts }

theorem overlap_alt_quadratic_bottleneck (k : Nat) :
    ∃ a : Nat, (overlapAltCostCurrent a).steps > k * a := by
  refine ⟨k + 1, ?_⟩
  simp only [overlapAltCostCurrent]
  have h : k * (k + 1) < (k + 1) * (k + 1) :=
    Nat.mul_lt_mul_of_pos_right (by omega) (by omega)
  exact h

/-! ## B10: IndexedDB の冗長トランザクション (`getSettings` & `optimizeDatabase`) -/

/-- `optimizeDatabase` の現行コスト: 重複除去後に全件保存(1回目)、さらに無効除去後に全件保存(2回目) -/
def idbOptimizeCostCurrent (rules : Nat) : Cost :=
  { steps := 2 * rules
    idbTxns := 4 }  -- get + save + save + recordMigration

/-- `optimizeDatabase` の最適化コスト: 1 パスで重複・無効の両方を除去し、変更時のみ 1 回保存 -/
def idbOptimizeCostOpt (rules : Nat) : Cost :=
  { steps := rules
    idbTxns := 3 }  -- get + save(1回) + recordMigration

/-- 定理 (B10 意味的同値性): 重複除去の後に有効性フィルタを行う結果は、
    有効性チェックと重複チェックを1パスで同時に行う結果と完全に一致する。 -/
def dedupThenFilter {α : Type} [BEq α] (valid : α → Bool) (xs : List α) : List α :=
  let rec dedup (seen : List α) : List α → List α
    | [] => []
    | x :: rest => if seen.contains x then dedup seen rest else x :: dedup (x :: seen) rest
  (dedup [] xs).filter valid

def singlePassOptimize {α : Type} [BEq α] (valid : α → Bool) (xs : List α) : List α :=
  let rec go (seen : List α) : List α → List α
    | [] => []
    | x :: rest =>
      if !valid x then go seen rest
      else if seen.contains x then go seen rest
      else x :: go (x :: seen) rest
  go [] xs

private theorem singlePassOptimize_eq_aux
    {α : Type} [BEq α] [LawfulBEq α]
    (valid : α → Bool) (seen1 seen2 xs : List α)
    (hEquiv : ∀ x, valid x = true → seen1.contains x = seen2.contains x) :
    singlePassOptimize.go valid seen1 xs = (dedupThenFilter.dedup seen2 xs).filter valid := by
  induction xs generalizing seen1 seen2 with
  | nil => rfl
  | cons x rest ih =>
    simp only [singlePassOptimize.go, dedupThenFilter.dedup]
    cases hv : valid x with
    | false =>
      simp only [Bool.not_false, ↓reduceIte]
      cases hs2 : seen2.contains x with
      | true => exact ih seen1 seen2 hEquiv
      | false =>
        simp only [List.filter_cons, hv, Bool.false_eq_true, ↓reduceIte]
        apply ih seen1 (x :: seen2)
        intro y hy
        have hne : (y == x) = false := by
          cases heq : (y == x) with
          | false => rfl
          | true =>
            have hyx : y = x := beq_iff_eq.mp heq
            subst hyx; rw [hv] at hy; contradiction
        rw [List.contains_cons, hne, Bool.false_or]
        exact hEquiv y hy
    | true =>
      simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
      rw [hEquiv x hv]
      cases hs2 : seen2.contains x with
      | true =>
        simp only [↓reduceIte]
        exact ih seen1 seen2 hEquiv
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte, List.filter_cons, hv]
        congr 1
        apply ih (x :: seen1) (x :: seen2)
        intro y hy
        rw [List.contains_cons, List.contains_cons, hEquiv y hy]

theorem idb_optimize_single_pass_eq
    {α : Type} [BEq α] [LawfulBEq α] (valid : α → Bool) (xs : List α) :
    singlePassOptimize valid xs = dedupThenFilter valid xs := by
  unfold singlePassOptimize dedupThenFilter
  exact singlePassOptimize_eq_aux valid [] [] xs (fun _ _ => rfl)

theorem idb_optimize_strictly_cheaper (rules : Nat) (hr : 1 ≤ rules) :
    (idbOptimizeCostOpt rules).totalWeight < (idbOptimizeCostCurrent rules).totalWeight := by
  simp only [idbOptimizeCostOpt, idbOptimizeCostCurrent, Cost.totalWeight]
  omega

end CommentFilter2
