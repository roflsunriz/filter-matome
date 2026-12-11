# comment-filter2 Lean 4 形式化 & 多言語フルエンジンベンチマーク

## 目的

1. `comment-filter2` エンジン（`local/features/src/comment-filter2/filter/json-comment-filter-engine.ts`）のフィルタ評価・免除パス・ニコる条件・コマンド排他サニタイズを **Lean 4** で形式化する。
2. 無駄を徹底的に削ぐ最適化（スレッド単位 Nicoru 枝刈り・スパース候補駆動評価・Nicoru 先行短絡・4-bit コマンド排他マスク）と参照仕様の**完全同値性を `sorry` ゼロで機械証明**する。
3. 証明した最適化を本番 TypeScript エンジンへ反映したうえで、同一のフルエンジンを **TypeScript (Bun / Node.js)・C11・Rust (Native / WASM)・Java 21・Python 3** の全 7 ランタイムで実装し、2 種類の共通ワークロードで**出力完全一致（残存件数＋FNV-1a 64bit ダイジェスト）**と性能を比較する。

## Lean 4 形式化 (`lean/`)

- `CommentFilter2/Spec.lean`: 現行エンジンの参照仕様（免除パス・評価パス・ニコる条件・スレッド境界判定・コマンド排他重複除去）
- `CommentFilter2/Optimized.lean`: 最適化モデル（スレッド事前枝刈り・スパース候補駆動・Nicoru 先行短絡・4-bit マスク）
- `CommentFilter2/Equivalence.lean`: 全最適化の同値性証明（`sorry` ゼロ・警告ゼロ）
  - `exemptionPassOpt_eq_spec` / `evalPassOpt_eq_spec`: Nicoru 先行短絡評価の同値性
  - `exemptionPass_filter_eq` / `evalPassLoop_filter_eq`: スパース候補駆動評価（`unindexed ∪ candidates` のみ走査）の同値性
  - `exemptionPass_prune_eq` / `evalPassLoop_prune_eq`: スレッド単位 Nicoru 枝刈りの健全性
  - `filterCommentOpt_eq_spec`: 全最適化合成エンジンの主定理
  - `dedupCommandsFast_eq_spec`: 4-bit コマンド排他マスクの同値性

> [!NOTE]
> Lean 4 での証明過程において、`action = unspecified ∧ mode = include` でスレッド内 `canBeMet = false` のルールを評価パスから枝刈りすると `hasIncludeNicoruRule` フラグの意味が変わるエッジケースを検出した。`isRuleEligibleForEval` で `action = unspecified` を枝刈り対象外とすることで厳密な同値性を確保し、本番 TypeScript エンジンおよび全言語実装へ反映している。

## 実行方法

### Lean 4 証明検証

```powershell
cd benchmarks/comment-filter-engine/lean
lake build
```

### 全 7 ランタイムベンチマーク

前提: Bun、Node.js、Clang（LLVM）、Rust（`wasm32-unknown-unknown` 含む）、JDK 21、Python 3。

```powershell
cd local/features
bun run benchmark:comment-filter-engine
```

ビルド成果物と中間ワークロードファイルは Git 管理外の `.sandbox-tmp/comment-filter-engine/` へ出力される。

## 2026-12-11 実測結果

環境: AMD Ryzen 7 9800X3D、Bun 1.4.0、Node.js v26.15.0、Clang 23.1.7 (`-O3 -march=native`)、rustc 1.99.1、JDK 21、Python 3.14.10（ウォームアップ 10 回、計測 30 回の中央値）。

### Workload A: 標準ベンチ相当（2,000コメント × 1,000ルール、全不一致中心）

全 7 ランタイム出力一致: `kept = 2000`, `digest = 4e4759c40f924747`
（参考: 最適化前 TypeScript Bun は中央値 **8.77 ms**、必須トークン索引なしベースラインは **42.20 ms**）

| ランタイム | フィルタ中央値 | 最小値 | ルール準備 | 最適化前 TS (8.77 ms) 比 |
| --- | ---: | ---: | ---: | ---: |
| **C11 (Clang `-O3 -march=native`)** | **0.2413 ms** | 0.2407 ms | **1.1074 ms** | **36.3x** |
| **TypeScript (Bun 1.4.0、最適化後)** | **0.4533 ms** | 0.4150 ms | 7.2520 ms | **19.3x** |
| **Java 21 (HotSpot)** | **0.4684 ms** | 0.3728 ms | 14.7064 ms | **18.7x** |
| **Rust → WASM (Bun)** | **0.4756 ms** | 0.4728 ms | 142.5931 ms | **18.4x** |
| **Rust Native (`--release`)** | **0.6109 ms** | 0.6066 ms | 49.6746 ms | **14.4x** |
| **TypeScript (Node.js v26.15 V8)** | **0.7473 ms** | 0.5539 ms | 11.1604 ms | **11.7x** |
| **Python 3.14.10** | **3.3131 ms** | 3.2714 ms | 12.9384 ms | **2.6x** |

### Workload B: 現実的混合フル機能（5,000コメント × 990ルール）

免除・hide・replace 連鎖・選択正規表現 10 件・ユーザー ID ルール・コマンド強制上書き・本文サニタイズがすべて発火する負荷。
全 7 ランタイム出力一致: `kept = 3941`, `digest = 8a48db97f9b70300`

| ランタイム | フィルタ中央値 | 最小値 | ルール準備 | 最適化後 TS (Bun) 比 |
| --- | ---: | ---: | ---: | ---: |
| **Rust → WASM (Bun)** | **4.1802 ms** | 4.1268 ms | 172.0656 ms | **2.34x** |
| **Rust Native (`--release`)** | **4.8445 ms** | 4.7697 ms | 34.7934 ms | **2.02x** |
| **C11 (Clang `-O3 -march=native`)** | **5.5873 ms** | 5.3244 ms | **0.9550 ms** | **1.75x** |
| **Java 21 (HotSpot)** | **9.2436 ms** | 8.4786 ms | 14.2553 ms | **1.06x** |
| **TypeScript (Bun 1.4.0)** | **9.8012 ms** | 8.8970 ms | 4.8702 ms | 1.00x |
| **TypeScript (Node.js v26.15 V8)** | **10.6253 ms** | 9.8682 ms | 10.8924 ms | 0.92x |
| **Python 3.14.10** | **31.5447 ms** | 31.0702 ms | 14.5140 ms | 0.31x |
