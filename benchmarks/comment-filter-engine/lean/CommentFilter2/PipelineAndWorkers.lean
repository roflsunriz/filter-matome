/-
  サブシステム 2: Proxy / Worker / キャッシュ / ログパイプライン
  対象ファイル:
  - local/features/src/comment-filter2/proxy/data-interceptor.ts
  - local/features/src/comment-filter2/index.ts
  - local/features/src/comment-filter2/utils/filter-helper.ts
  - local/features/src/comment-filter2/filter/json-comment-filter.ts
  - local/features/src/comment-filter2/filter/comment-filter.ts
  - local/features/src/comment-filter2/filter/json-comment-filter-worker.ts
  - local/features/src/comment-filter2/filter/comment-filter-worker.ts
  - local/features/src/comment-filter2/filter/json-comment-filter-engine.ts (PreparedJsonRuleCache)

  機械的に検出するボトルネック:
  - B4: `data-interceptor.ts` → `DATA_UPDATED` → `index.ts` の二重フルフィルタリング
  - B5: Worker 毎回生成・破棄 + `filter-helper.ts` の毎回 IDB オープン + `PreparedJsonRuleCache` の毎回 JSON.stringify
  - B6: `captureLogEvents` 内の毎件 `FilterLogger.getVideoTitle()` (O(M) DOM クエリ)
-/

import CommentFilter2.CostModel

namespace CommentFilter2

/-! ## B4: Proxy → DATA_UPDATED → index.ts の二重フルフィルタリング -/

/-- API 応答 1 回分のパイプライン状態 -/
structure PipelineState where
  originalVersion : Nat
  filteredVersion : Nat
  filteredBody : Nat
  alreadyApplied : Bool
  deriving DecidableEq, Repr

/-- 現行パイプライン: Proxy が filter(v) を実行し、さらに DATA_UPDATED ハンドラが同じ v に再度 filter(v) を実行 -/
def pipelineRunCurrent (filterFn : Nat → Nat) (filterCost : Cost) (v : Nat) : Timed PipelineState :=
  let _first := filterFn v
  -- DATA_UPDATED 発火後、index.ts の processCommentData が再度 uiManager.applyFilter を実行
  let second := filterFn v
  { value := { originalVersion := v, filteredVersion := v, filteredBody := second, alreadyApplied := true }
    cost := filterCost + filterCost }

/-- 最適化パイプライン: Proxy が filter(v) 済みフラグを立て、DATA_UPDATED ハンドラは同一 version の再実行をスキップ -/
def pipelineRunOpt (filterFn : Nat → Nat) (filterCost : Cost) (v : Nat) : Timed PipelineState :=
  let first := filterFn v
  let st : PipelineState := { originalVersion := v, filteredVersion := v, filteredBody := first, alreadyApplied := true }
  -- DATA_UPDATED ハンドラは st.alreadyApplied && st.filteredVersion == st.originalVersion を検知してスキップ
  if st.alreadyApplied && st.filteredVersion == st.originalVersion then
    { value := st, cost := filterCost }
  else
    { value := { st with filteredBody := filterFn v }, cost := filterCost + filterCost }

/-- 定理 (B4 意味的同値性): 二重フィルタ除去後も最終状態は完全に一致する。 -/
theorem pipeline_dedup_eq_spec (filterFn : Nat → Nat) (filterCost : Cost) (v : Nat) :
    (pipelineRunOpt filterFn filterCost v).value =
    (pipelineRunCurrent filterFn filterCost v).value := by
  simp [pipelineRunOpt, pipelineRunCurrent]

/-- 定理 (B4 機械的コスト改善): 正のフィルタコストに対し、最適化版は現行版の厳密に半分となる。 -/
theorem pipeline_dedup_halves_cost (filterFn : Nat → Nat) (filterCost : Cost) (v : Nat)
    (hpos : 0 < filterCost.totalWeight) :
    (pipelineRunOpt filterFn filterCost v).cost.totalWeight <
    (pipelineRunCurrent filterFn filterCost v).cost.totalWeight := by
  simp only [pipelineRunOpt, pipelineRunCurrent, beq_self_eq_true, Bool.and_self, ↓reduceIte]
  rw [Cost.totalWeight_add]
  omega

/-! ## B5: Worker 毎回生成・破棄 / IDB 毎回オープン / PreparedJsonRuleCache の毎回 JSON.stringify -/

/-- 現行コスト: M 回の連続フィルタ呼び出し (同一ルール R 件、W ワーカー) -/
def workerAndCacheCostCurrent (invocations rules workers : Nat) : Cost :=
  { steps := invocations * rules
    allocs := invocations * (workers + 2)
    idbTxns := invocations * 2       -- 毎回 initialize + getSettings/getJsonRules
    workerSpawns := invocations * workers
    jsonSerializations := invocations * rules }

/-- 最適化コスト: 共有ストレージ + 再利用ワーカープール + 参照同一性キャッシュ -/
def workerAndCacheCostOpt (invocations rules workers : Nat) : Cost :=
  { steps := rules + invocations     -- 初回準備 + 参照比較 O(1)
    allocs := workers + 2
    idbTxns := 1 + invocations       -- 初回 initialize のみ (接続再利用)
    workerSpawns := workers          -- プール初回生成のみ
    jsonSerializations := 0 }        -- 同一参照時は JSON.stringify 不要

/-- 定理 (B5 機械的ボトルネック検出):
    連続呼び出し M 回に対し、現行実装の workerSpawns は M * W となり、
    定数プール上限 W を M ≥ 2 で常に超過する。 -/
theorem worker_respawn_bottleneck (m r w : Nat) (hm : 2 ≤ m) (hw : 1 ≤ w) :
    (workerAndCacheCostCurrent m r w).workerSpawns >
    (workerAndCacheCostOpt m r w).workerSpawns := by
  simp only [workerAndCacheCostCurrent, workerAndCacheCostOpt]
  have h1 : 2 * w ≤ m * w := Nat.mul_le_mul_right w hm
  omega

/-- 定理 (B5 参照同一性キャッシュの健全性):
    ルール列が変化せず SMID も同一であれば、キャッシュされた準備結果の再利用は
    再計算結果と常に完全に一致する。 -/
theorem ref_cache_sound
    {Rule Prepared : Type}
    (prepare : List Rule → Option String → Prepared)
    (cachedRules newRules : List Rule)
    (cachedSmid newSmid : Option String)
    (hRules : newRules = cachedRules)
    (hSmid : newSmid = cachedSmid) :
    prepare newRules newSmid = prepare cachedRules cachedSmid := by
  subst hRules
  subst hSmid
  rfl

/-! ## B6: `captureLogEvents` 内の毎件 DOM クエリ (`FilterLogger.getVideoTitle`) -/

/-- 現行: M 件のマッチログそれぞれで getVideoTitle() (4 セレクタ DOM クエリ) を呼ぶ -/
def captureLogsCurrent (getTitle : Unit → String) (events : List Nat) : Timed (List (String × Nat)) :=
  let rec go : List Nat → Timed (List (String × Nat))
    | [] => { value := [], cost := Cost.zero }
    | e :: rest =>
      let title := getTitle ()
      let r := go rest
      { value := (title, e) :: r.value
        cost := { steps := 1, domOps := 4 } + r.cost }
  go events

/-- 最適化: ループ前に 1 回だけ getTitle() を呼び、全イベントで使い回す -/
def captureLogsOpt (getTitle : Unit → String) (events : List Nat) : Timed (List (String × Nat)) :=
  match events with
  | [] => { value := [], cost := Cost.zero }
  | _ =>
    let title := getTitle ()
    let mapped := events.map (fun e => (title, e))
    { value := mapped
      cost := { steps := events.length, domOps := 4 } }

private theorem captureLogsCurrent_go_value (getTitle : Unit → String) (events : List Nat) :
    (captureLogsCurrent.go getTitle events).value = events.map (fun e => (getTitle (), e)) := by
  induction events with
  | nil => rfl
  | cons e rest ih =>
    simp [captureLogsCurrent.go, ih]

private theorem captureLogsCurrent_go_domOps (getTitle : Unit → String) (events : List Nat) :
    (captureLogsCurrent.go getTitle events).cost.domOps = 4 * events.length := by
  induction events with
  | nil => simp [captureLogsCurrent.go, Cost.zero]
  | cons e rest ih =>
    change 4 + (captureLogsCurrent.go getTitle rest).cost.domOps = 4 * (rest.length + 1)
    rw [ih]
    omega

/-- 定理 (B6 意味的同値性): ループ外へタイトル取得を巻き上げても出力ログ配列は完全に一致する。 -/
theorem capture_logs_hoist_eq_spec (getTitle : Unit → String) (events : List Nat) :
    (captureLogsOpt getTitle events).value = (captureLogsCurrent getTitle events).value := by
  unfold captureLogsOpt captureLogsCurrent
  rw [captureLogsCurrent_go_value]
  cases events with
  | nil => rfl
  | cons e rest => rfl

/-- 定理 (B6 機械的コスト改善): イベントが 2 件以上あるとき、DOM クエリ回数が 4*M から 4 へ厳密減少する。 -/
theorem capture_logs_hoist_reduces_dom (getTitle : Unit → String) (events : List Nat)
    (hlen : 2 ≤ events.length) :
    (captureLogsOpt getTitle events).cost.domOps <
    (captureLogsCurrent getTitle events).cost.domOps := by
  unfold captureLogsOpt captureLogsCurrent
  rw [captureLogsCurrent_go_domOps]
  cases events with
  | nil => simp at hlen
  | cons e rest =>
    simp only [List.length_cons] at hlen ⊢
    omega

end CommentFilter2
