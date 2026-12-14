# comment-filter2 Lean 4 形式化 & 多言語フルエンジンベンチマーク

## 目的

1. `comment-filter2` エンジン（`local/features/src/comment-filter2/filter/json-comment-filter-engine.ts`）のフィルタ評価・免除パス・ニコる条件・コマンド排他サニタイズを **Lean 4** で形式化する。
2. 無駄を徹底的に削ぐ最適化（スレッド単位 Nicoru 枝刈り・スパース候補駆動評価・Nicoru 先行短絡・4-bit コマンド排他マスク）と参照仕様の**完全同値性を `sorry` ゼロで機械証明**する。
3. 証明した最適化を本番 TypeScript エンジンへ反映したうえで、同一のフルエンジンを **TypeScript (Bun / Node.js / `scriptc`)・C11・Rust (Native / WASM)・Java 21・Python 3** の全 8 ランタイムで実装し、**最悪ケースワークロード**で出力完全一致（残存件数＋FNV-1a 64bit ダイジェスト）と性能を比較する。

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

### 最悪ケースベンチマーク（全 8 ランタイム）

前提: Bun、Node.js、`scriptc`（Windows では `zig` 必須）、Clang（LLVM）、Rust（`wasm32-unknown-unknown` 含む）、JDK 21、Python 3。

```powershell
cd local/features
bun run benchmark:comment-filter-engine
```

ビルド成果物と中間ワークロードファイルは Git 管理外の `.sandbox-tmp/comment-filter-engine/` へ出力される。

### 入出力一致検証（Differential Verification）

エッジケース 5 種＋シード固定ランダム生成 50 種の計 55 ケースで、正本 TS (`ts-bun`)・`ts-node`・`ts-scriptc` の出力件数および FNV-1a 64bit ダイジェスト完全一致を検証する（事前に `benchmark:comment-filter-engine` でランナーをビルドしておく）。

```powershell
cd local/features
bun run verify:comment-filter-parity
```

## 2026-12-14 最悪ケース実測結果

環境: AMD Ryzen 7 9800X3D、Bun 1.4.0、Node.js v26.15.0、`scriptc` 0.5.2 (`--optimization speed` + Zig 0.17.1)、Clang 23.1.7 (`-O3 -march=native`)、rustc 1.99.1、JDK 21、Python 3.14.10（ウォームアップ 10 回、計測 30 回の中央値）。

### 最悪ケース（5,000コメント × 1,000ルール）

未索引選択正規表現 500 件＋Aho-Corasick 偽陽性集中 200 件＋多段 `replace` 連鎖 20 件＋免除 50 件（`include` 枝刈り不可含む）＋ユーザー ID 200 件＋長文 Unicode 絵文字混在＋4-bit コマンド排他。

全 8 ランタイム出力一致: `kept = 4185`, `digest = 65da2a81a66692bd`

| ランタイム | フィルタ中央値 | 最小値 | ルール準備 | `ts-bun` 比 |
| --- | ---: | ---: | ---: | ---: |
| **TypeScript (Bun 1.4.0)** | **117.7416 ms** | 114.1699 ms | **6.1752 ms** | **1.00x** |
| **Rust Native (`--release`)** | **126.1306 ms** | 110.5385 ms | 65.2318 ms | 1.07x |
| **TypeScript (Node.js v26.15 V8)** | **130.7031 ms** | 128.4122 ms | 11.3426 ms | 1.11x |
| **Rust → WASM (Bun)** | **265.6483 ms** | 215.1485 ms | 282.1331 ms | 2.26x |
| **Python 3.14.10** | **1,655.1787 ms** | 1641.3376 ms | 21.1136 ms | 14.06x |
| **C11 (Clang `-O3 -march=native`)** | **1,819.8256 ms** | 1667.2688 ms | **0.7623 ms** | 15.46x |
| **Java 21 (HotSpot)** | **3,397.4903 ms** | 3286.2422 ms | 18.5624 ms | 28.86x |
| **TypeScript (`scriptc` 0.5.2)** | **5,633.5102 ms** | 5578.5160 ms | 46.6574 ms | 47.85x |
