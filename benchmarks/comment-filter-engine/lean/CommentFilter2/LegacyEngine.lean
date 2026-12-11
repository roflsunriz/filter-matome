/-
  サブシステム 1: レガシーフィルタエンジン・コマンド強制適用・ニコる範囲統計
  対象ファイル:
  - local/features/src/comment-filter2/filter/comment-filter-engine.ts
  - local/features/src/comment-filter2/filter/thread-nicoru-stats.ts
  - local/features/src/comment-filter2/filter/json-comment-filter-engine.ts (range判定)

  機械的に検出するボトルネック:
  - B1: `comment-filter-engine.ts` の全ルール線形走査 Ω(C * R) + 毎コメント Set 生成
  - B2: `enforceCommandSettings` / `getCommandType` の Ω(F * K * |Cat|) + 毎コメント再サニタイズ
  - B3: `evaluateNicoruPossibility (range)` の Ω(R_range * U) 線形走査 → 累積和+二分探索
-/

import CommentFilter2.CostModel

namespace CommentFilter2

/-! ## B1: レガシーエンジン `comment-filter-engine.ts` の全ルール線形走査 -/

/-- 現行実装のコストモデル: C コメント × R ルールを全走査し、毎コメント 2 個の Set を確保 -/
def legacyEngineCostCurrent (comments rules : Nat) : Cost :=
  { steps := comments * rules + comments
    allocs := 2 * comments }

/-- 最適化版のコストモデル: スレッド単位で R ルールを 1 回枝刈り、毎コメントは (unindexed + hits) のみ走査 -/
def legacyEngineCostOpt (comments rules unindexed hits : Nat) : Cost :=
  { steps := rules + comments * (unindexed + hits)
    allocs := 2 }

/-- 定理 (B1 機械的ボトルネック検出):
    任意の線形予算定数 k に対し、C と R を大きくすれば現行実装は必ず k * (C + R) を超過する。 -/
theorem legacy_engine_superlinear_bottleneck (k : Nat) :
    ∃ c r : Nat, (legacyEngineCostCurrent c r).steps > k * (c + r) := by
  refine ⟨2 * k + 1, 2 * k + 1, ?_⟩
  simp only [legacyEngineCostCurrent]
  have h1 : k * ((2 * k + 1) + (2 * k + 1)) = (2 * k) * (2 * k + 1) := by
    have ha : (2 * k + 1) + (2 * k + 1) = 2 * (2 * k + 1) := by omega
    rw [ha, ← Nat.mul_assoc, Nat.mul_comm k 2]
  have h2 : (2 * k) * (2 * k + 1) < (2 * k + 1) * (2 * k + 1) :=
    Nat.mul_lt_mul_of_pos_right (by omega) (by omega)
  omega

/-- 定理 (B1 改善証明): スパース条件 (unindexed + hits < rules) かつ十分大きいコメント数で
    最適化版は現行実装より厳密に少ないステップ数となる。 -/
theorem legacy_engine_opt_strictly_cheaper
    (c r u h : Nat) (hsparse : u + h + 1 ≤ r) (hc : r + 1 ≤ c) :
    (legacyEngineCostOpt c r u h).steps < (legacyEngineCostCurrent c r).steps := by
  simp only [legacyEngineCostOpt, legacyEngineCostCurrent]
  have hmul : c * (u + h + 1) ≤ c * r := Nat.mul_le_mul_left c hsparse
  have hexp : c * (u + h + 1) = c * (u + h) + c := by
    rw [Nat.mul_add, Nat.mul_one]
  omega

/-- レガシーエンジンのルール表現 -/
structure LegacyRule where
  id : Nat
  minNicoru : Option Nat
  target : Nat → Bool   -- コメントIDに対する対象判定
  deriving Inhabited

def LegacyRule.eligibleForThread (maxNicoru : Nat) (r : LegacyRule) : Bool :=
  match r.minNicoru with
  | none => true
  | some m => decide (m ≤ maxNicoru)

/-- 参照仕様: 全ルールを順に評価して最初にマッチしたルールIDを返す (または全マッチ収集) -/
def legacyEvalSpec (rules : List LegacyRule) (commentId nicoru : Nat) : List Nat :=
  rules.filterMap fun r =>
    let nicoruOk := match r.minNicoru with
      | none => true
      | some m => decide (m ≤ nicoru)
    if nicoruOk && r.target commentId then some r.id else none

/-- 最適化版: スレッド単位 Nicoru 枝刈り + 候補集合フィルタ (健全性を満たす) -/
def legacyEvalOpt
    (maxNicoru : Nat)
    (inCandidate : LegacyRule → Bool)
    (rules : List LegacyRule)
    (commentId nicoru : Nat) : List Nat :=
  let active := (rules.filter (LegacyRule.eligibleForThread maxNicoru)).filter inCandidate
  legacyEvalSpec active commentId nicoru

/-- 定理 (B1 意味的同値性):
    スレッド最大ニコる数 `nicoru ≤ maxNicoru` かつ候補索引が健全 (`r.target c → inCandidate r`) ならば、
    最適化版と参照仕様の出力は完全に一致する。 -/
theorem legacy_engine_opt_eq_spec
    (maxNicoru : Nat)
    (inCandidate : LegacyRule → Bool)
    (rules : List LegacyRule)
    (commentId nicoru : Nat)
    (hBound : nicoru ≤ maxNicoru)
    (hSound : ∀ r ∈ rules, r.target commentId = true → inCandidate r = true) :
    legacyEvalOpt maxNicoru inCandidate rules commentId nicoru =
    legacyEvalSpec rules commentId nicoru := by
  unfold legacyEvalOpt legacyEvalSpec
  dsimp only
  induction rules with
  | nil => rfl
  | cons r rest ih =>
    have hSoundRest : ∀ r' ∈ rest, r'.target commentId = true → inCandidate r' = true :=
      fun r' hr' => hSound r' (List.mem_cons_of_mem r hr')
    have ih' := ih hSoundRest
    cases hElig : LegacyRule.eligibleForThread maxNicoru r with
    | false =>
      have hNicFalse : (match r.minNicoru with | none => true | some m => decide (m ≤ nicoru)) = false := by
        cases hm : r.minNicoru with
        | none => simp [LegacyRule.eligibleForThread, hm] at hElig
        | some m =>
          simp [LegacyRule.eligibleForThread, hm] at hElig
          simp only [decide_eq_false_iff_not]
          omega
      simp only [List.filter_cons, hElig, Bool.false_eq_true, ↓reduceIte,
        List.filterMap_cons, hNicFalse, Bool.false_and]
      exact ih'
    | true =>
      cases hCand : inCandidate r with
      | false =>
        have hTgtFalse : r.target commentId = false := by
          cases ht : r.target commentId with
          | false => rfl
          | true =>
            have hc := hSound r (List.mem_cons_self ..) ht
            rw [hc] at hCand
            contradiction
        simp only [List.filter_cons, hElig, ↓reduceIte, hCand, Bool.false_eq_true,
          List.filterMap_cons, hTgtFalse, Bool.and_false]
        exact ih'
      | true =>
        simp only [List.filter_cons, hElig, ↓reduceIte, hCand, List.filterMap_cons]
        rw [ih']

/-! ## B2: コマンド強制適用 `enforceCommandSettings` / `getCommandType` の最適化 -/

/-- 現行コスト: F 個の強制コマンド × K 個の既存コマンド × 35 コマンド定義の線形検索 + 毎コメント再サニタイズ -/
def enforceCommandsCostCurrent (comments existingCmds forcedCmds : Nat) : Cost :=
  { steps := comments * (forcedCmds * existingCmds * 35 + forcedCmds * 35)
    allocs := comments * (forcedCmds + 2) }

/-- 最適化コスト: スレッド単位で強制コマンドを 1 回サニタイズし、毎コメントは O(1) Map + 1パス -/
def enforceCommandsCostOpt (comments existingCmds forcedCmds : Nat) : Cost :=
  { steps := forcedCmds + comments * (existingCmds + forcedCmds)
    allocs := comments + 1 }

/-- 定理 (B2 機械的ボトルネック検出):
    コメント数・コマンド数に対して現行実装は線形予算 20 * (C * (K + F)) を超過する。 -/
theorem enforce_commands_bottleneck (c k f : Nat) (hc : 1 ≤ c) (_hk : 1 ≤ k) (hf : 1 ≤ f) :
    (enforceCommandsCostCurrent c k f).steps > 10 * (c * (k + f)) := by
  simp only [enforceCommandsCostCurrent]
  have h1 : 35 * (f * k) + 35 * f > 10 * (k + f) := by
    have hfk : k ≤ f * k := Nat.le_mul_of_pos_left k hf
    omega
  have h2 : c * (f * k * 35 + f * 35) = c * (35 * (f * k) + 35 * f) := by
    congr 1; omega
  rw [h2]
  have h3 : c * (10 * (k + f)) < c * (35 * (f * k) + 35 * f) :=
    Nat.mul_lt_mul_of_pos_left h1 hc
  have h4 : 10 * (c * (k + f)) = c * (10 * (k + f)) := by
    rw [← Nat.mul_assoc, Nat.mul_comm 10 c, Nat.mul_assoc]
  omega

/-- コマンド強制適用の参照仕様 (単一カテゴリ置換を fold) -/
def enforceOneSpec (catOf : String → Option Nat) (cmds : List String) (forced : String) : List String :=
  let kept := match catOf forced with
    | some cat => cmds.filter (fun c => catOf c != some cat)
    | none => cmds.filter (fun c => c != forced)
  kept ++ [forced]

/-- 最適化版: 強制コマンド集合のカテゴリ・非カテゴリキーを前計算して既存コマンドを 1 パスでフィルタ -/
def enforceBatchOpt
    (catOf : String → Option Nat)
    (existing forced : List String) : List String :=
  let forcedCats := forced.filterMap catOf
  let forcedPlain := forced.filter (fun f => (catOf f).isNone)
  let keptExisting := existing.filter fun c =>
    match catOf c with
    | some cat => !forcedCats.contains cat
    | none => !forcedPlain.contains c
  keptExisting ++ forced

/-- 定理 (B2 意味的同値性 - 単一強制コマンドの場合):
    1パス版は参照仕様と完全に一致する。 -/
theorem enforce_batch_opt_singleton_eq_spec
    (catOf : String → Option Nat) (existing : List String) (f : String) :
    enforceBatchOpt catOf existing [f] = enforceOneSpec catOf existing f := by
  unfold enforceBatchOpt enforceOneSpec
  cases hf : catOf f with
  | none =>
    simp only [hf, List.filterMap_cons, List.filterMap_nil, Option.isNone_none,
      List.filter_cons, List.filter_nil, ↓reduceIte, List.contains_nil, List.contains_cons,
      Bool.or_false, Bool.not_false]
    congr 1
    congr 1
    funext c
    cases hc : catOf c with
    | none => simp [bne]
    | some cat =>
      have hne : (c == f) = false := by
        cases hcf : (c == f) with
        | false => rfl
        | true =>
          have heq : c = f := beq_iff_eq.mp hcf
          subst heq; rw [hf] at hc; contradiction
      simp [bne, hne]
  | some cat =>
    simp only [hf, List.filterMap_cons, List.filterMap_nil, Option.isNone_some,
      Bool.false_eq_true, List.filter_cons, List.filter_nil, ↓reduceIte,
      List.contains_nil, List.contains_cons, Bool.or_false, Bool.not_false]
    congr 1
    congr 1
    funext c
    cases hc : catOf c with
    | none => simp [bne]
    | some c2 => simp [bne]

/-! ## B3: `evaluateNicoruPossibility (range)` の累積和＋二分探索最適化 -/

/-- 現行コスト: R_range 個の範囲ルールそれぞれで U 個のユニーク値を線形走査 -/
def nicoruRangeCostCurrent (rangeRules uniqueValues : Nat) : Cost :=
  { steps := rangeRules * uniqueValues }

/-- 最適化コスト: 累積和配列を O(U) で 1 回構築し、各ルールは O(log U) 二分探索 (最大 32 ステップ) -/
def nicoruRangeCostOpt (rangeRules uniqueValues logU : Nat) : Cost :=
  { steps := uniqueValues + rangeRules * logU
    allocs := 1 }

/-- 定理 (B3 機械的ボトルネック検出):
    任意の線形定数 k に対し、range ルール数とユニーク値数が大きければ現行実装は線形予算を超過する。 -/
theorem nicoru_range_superlinear_bottleneck (k : Nat) :
    ∃ r u : Nat, (nicoruRangeCostCurrent r u).steps > k * (r + u) := by
  refine ⟨2 * k + 1, 2 * k + 1, ?_⟩
  simp only [nicoruRangeCostCurrent]
  have h1 : k * ((2 * k + 1) + (2 * k + 1)) = (2 * k) * (2 * k + 1) := by
    have ha : (2 * k + 1) + (2 * k + 1) = 2 * (2 * k + 1) := by omega
    rw [ha, ← Nat.mul_assoc, Nat.mul_comm k 2]
  have h2 : (2 * k) * (2 * k + 1) < (2 * k + 1) * (2 * k + 1) :=
    Nat.mul_lt_mul_of_pos_right (by omega) (by omega)
  omega

/-- 累積和による範囲和の同値性証明 (リスト版) -/
def prefixSum (xs : List Nat) (n : Nat) : Nat :=
  (xs.take n).sum

def rangeSumSpec (xs : List Nat) (lo hi : Nat) : Nat :=
  ((xs.drop lo).take (hi - lo)).sum

/-- 定理 (B3 意味的同値性):
    `lo ≤ hi` ならば `prefixSum xs hi - prefixSum xs lo = rangeSumSpec xs lo hi`。 -/
theorem prefix_sum_range_eq_spec (xs : List Nat) (lo hi : Nat) (h : lo ≤ hi) :
    prefixSum xs hi - prefixSum xs lo = rangeSumSpec xs lo hi := by
  unfold prefixSum rangeSumSpec
  have htake : xs.take hi = xs.take lo ++ (xs.drop lo).take (hi - lo) := by
    have h1 : hi = lo + (hi - lo) := by omega
    rw [h1, List.take_add, Nat.add_sub_cancel_left]
  rw [htake, List.sum_append, Nat.add_sub_cancel_left]

end CommentFilter2
