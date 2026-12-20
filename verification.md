# 検証手順

## 2026-12-20: TypeScript 7.1・Bun 1.5への移行

- `local/features`でBun 1.5.0とTypeScript 7.1.2を使い、native lint／format、3構成の型検査、293件のunit test、features build、依存監査を実行して成功した。
- TypeScript APIを使う全編先読み解析は`typescript/sync`・`typescript/ast`へ更新し、生成物の整形はBun formatterへ移行した。今回、実サイトの追加操作、Chromium E2E、NicoCache本体への配布・公開は実施していない。

## 2026-12-14: comment-filter2 最悪ケースベンチマーク & scriptc 評価・入出力一致検証

- `benchmarks/comment-filter-engine/benchmark.ts` の従来 Workload A / B を削除して最悪ケース（5,000コメント×1,000ルール：未索引選択正規表現500・Aho-Corasick偽陽性200・多段replace連鎖20・免除50・ユーザーID200・長文Unicode・4bitコマンド排他）へ一本化し、`vercel-labs/scriptc`（0.5.2、`--optimization speed` + Zig 0.17.1）を含む全 8 ランタイム（TS Bun 1.4.0 / TS Node v26.15.0 / TS scriptc 0.5.2 / C11 Clang 23.1.7 / Rust 1.99.1 Native / Rust WASM / Java 21 / Python 3.14.10）で実行した。全 8 ランタイムで `kept = 4185`、`digest = 65da2a81a66692bd` が完全一致し、フィルタ中央値は `ts-bun` `117.7416 ms`（最速）、`rust-native` `126.1306 ms`、`ts-node` `130.7031 ms` に対し `ts-scriptc` は `5,633.5102 ms`（47.85x 遅い）だったため、本番 `comment-filter2` 全体の単一 `scriptc` 化は不採用とした。
- `benchmarks/comment-filter-engine/verify-parity.ts`（`bun run verify:comment-filter-parity`）を追加し、エッジケース 5 種＋シード固定ランダム生成 50 種の計 55 ケースで `ts-bun (oracle)`・`ts-node`・`ts-scriptc` の出力件数および FNV-1a 64bit ダイジェストが 55/55 で完全一致することを確認した。
- `local/features` で `bun run lint`、`bun run format:check`、`bun run type-check`、`bun audit`（107 packages / 0 vulnerabilities）がすべて合格した。一時導入した `.sandbox-tmp/scriptc-tool` および `.sandbox-tmp/comment-filter-engine` を削除し、作業ツリー外残骸をクリーンナップした。

## #264 公開前検証（2026-12-12）

- 公式CDNの未変更原本を、Cookieなし・`--no-proxy-server`の専用headless Chromeからcaptureした。`PlayerSeekBar-BUwqAkN4.js`（2026-12-11T16:26:45.097Z、1,479,061 bytes、SHA-256 `00e260f00dc618cb7ab162e3b982eaa5dfae1e1264d7319727d5438094b58725`）には`FilterMatome` markerがないことを確認した。captureスクリプトにもmarker検出時は保存を中止してraw captureを取り直す保護を追加し、同じ匿名captureで成功した。
- `bun run sandbox:analyze-full-buffer`は公式7ビルド・9資産で全編先読みMatchが各1回、対象外638資産が0回、置換後構文成功を報告した。`bun run sandbox:analyze-playback-control`も同じ7ビルド・9資産で再生位置同期Matchが各1回、対象外638資産が0回だった。カンマ／セミコロンの連結差を元の構文のまま保持するfixtureも通過した。
- `bun run sandbox:analyze-comment-reload`は最新原本で`POST /v1/threads` action、同一storeの`fetchAdditionals`再利用、版付きAPI注入を確認した。`bun run sandbox:analyze-playback-rate`は公式media state、動画要素補正、公式速度UI、版付きブリッジ注入を確認した。コメント再取得は`var`／`let`／`const`と引用符差を、再生速度は後続の`isContinuous()`を含む同一controller境界を回帰fixtureで検証した。
- `local/features`で`bun run verify`がPrettier、ESLint、TypeScript、単体293件、Chromium E2E 94件、全体ビルド39ファイルまで成功した。対象のコメント再取得、全編先読み・再生位置同期、再生速度同期、CommonHeader API状態のChromium回帰37件も成功した。`python scripts/build-docs.py`と`mvn --batch-mode --quiet verify`も成功した。
- `bun audit`（107 packages）、`pip-audit -r requirements-docs.txt`、`cargo audit`（`comment-filter-engine/rust`・`comment-filter-core/rust`）はいずれも既知脆弱性0件だった。`bun outdated`はTypeScript 7.0.2だけを提示したが、`typescript-eslint` 8.75.0の公式peer dependencyが`>=4.8.4 <6.1.0`であるため、互換範囲の6.0.3を維持した。
- パッケージ版、READMEのlatestバッジ、原宿風Watch stylesheet URLを264へ同期した。匿名の通常CDP ChromeでNicoCache_nl経由の実API状態を確認しようとしたが、CommonHeaderは表示されても`features.js`／nlFilter APIが一切注入されない経路だったため、同検証は成功扱いにしていない。手動注入、コメント再取得、全編先読み、シークは実行していない。リリース利用後はNicoCache_nlの通常PAC・HTTPS経路で101・102番フィルターと`local/features`を揃え、Watchをハード再読み込みして確認する。

## #263 公開前検証（2026-12-11）

- Lean 4.36.0（`benchmarks/comment-filter-engine/lean/`）で `comment-filter2` 全 7 サブシステムのコストモデル・下界定理・同値性定理・実行可能監査器（`CostModel.lean`, `LegacyEngine.lean`, `PipelineAndWorkers.lean`, `UtilsAndStorage.lean`, `UIAndIntegrations.lean`, `BottleneckAudit.lean`, `Main.lean`）を構築し、`lake build`（32 jobs）がエラー 0・警告 0・`sorry` 0 で完了、`lake exe bottleneck-audit` が全 12 ボトルネック（`B1`〜`B12`）の検出と予算内改善を報告した。
- 機械検出した `B1`〜`B12` を本番 TypeScript へ適用し、回帰テスト `local/features/tests/comment-filter2-bottlenecks.test.ts` を追加した。またニコる条件・累積和範囲判定を `thread-nicoru-stats.ts` へ責務分離し、全ソースファイルが 1,000 行以下であることを確認した。
- `local/features` で `bun run format:check`・`bun run lint`・`bun run type-check`・`bun run test:unit`（54 files / 292 pass / 0 fail）・`bunx playwright test tests/comment-filter2.spec.ts`（14 passed）・`bun run benchmark:comment-filter`（中央値 0.53 ms / 71.7x）・`bun run build`（39 files）・`bun audit`（107 packages / 0 vulnerabilities）がすべて合格した。`bun outdated` は `typescript` 7.0.2 のみで、解析ツール対応範囲の 6.0.3 を維持した。
- パッケージ版、`README.md` の latest バッジ、原宿風 Watch CSS URL を 263 へ同期した。実利用プロフィール・NicoCache_nl 実経路での目視確認は未実施。

## #262 公開前検証（2026-12-11）

- Lean 4.36.0 (`benchmarks/comment-filter-engine/lean/`) で参照仕様 (`Spec.lean`)・最適化モデル (`Optimized.lean`)・同値性証明 (`Equivalence.lean`) を作成し、`lake build` が警告 0・エラー 0・`sorry` 0 で完了することを確認した。
- 証明済み最適化（スレッド単位 Nicoru 枝刈り・スパース候補駆動評価・Nicoru 先行短絡・UTF-16 コード単位 Aho-Corasick・4-bit コマンド排他マスク・本文サニタイズ短絡）に加え、選択パターン（例: `(?:foo|bar)`）の全分岐必須トークン展開および Web Worker の `PreparedJsonRuleCache` を本番 TypeScript エンジンへ適用した。
- `bun run benchmark:comment-filter-engine` で全 7 ランタイム（TypeScript Bun 1.4.0 / TypeScript Node.js v26.15.0 / C11 Clang 23.1.7 `-O3 -march=native` / Rust 1.99.1 Native / Rust WASM / Java 21 / Python 3.14.10）を実行し、Workload A（2,000件, digest `4e4759c40f924747`, TS Bun 中央値 0.4533 ms）および Workload B（3,941件, digest `8a48db97f9b70300`, TS Bun 中央値 9.8012 ms）のすべてで出力件数と FNV-1a 64bit ダイジェストが完全一致することを確認した。
- 依存関係（DOMPurify 3.5.1、fflate 0.8.4、hls.js 1.7.5、regexpp 4.12.4、Playwright 1.66.0、ESLint 10.16.0、Prettier 3.10.2、typescript-eslint 8.75.0、`@types/node` 26.6.12、`cross-spawn` / `minimatch` override）を更新し、`bun audit` は 107 パッケージで既知脆弱性 0 件を確認した。TypeScript は解析ツールの対応範囲にある 6.0.3 を維持した。
- `local/features` で `bun run verify`（Prettier・ESLint・TypeScript 型検査・単体 285 件・Chromium E2E 94 件・全体ビルド 39 ファイル）がすべて合格した。パッケージ版、`README.md` の latest バッジ、原宿風 Watch CSS URL を 262 へ同期した。実利用プロフィール・NicoCache_nl 実経路での目視確認は未実施。

## #261 公開前検証（2026-11-17）

- 前回タグ`#260`以降の全コミットと実差分を確認し、Mylist2のヘルプアイコン修正とREADME本文復元をCHANGELOGへ記載した。package版、READMEバッジ、原宿風Watchの2か所のCSS URLを261へ同期した。
- DOMPurify 3.4.18、regexpp 4.12.3、Playwright 1.65.1、ESLint 10.15.0、Prettier 3.10.1、typescript-eslint 8.73.0、Zensical 0.1.1へ更新した。新しいPrettierで差分となった2か所は改行だけを整えた。TypeScript 7.0.2はpeerDependenciesの対応範囲外のため6.0.3を維持し、`bun outdated`の残りはこの1件だけだった。Maven依存・明示版付きプラグインとRust regexに更新候補はなかった。
- `bun install --frozen-lockfile`はlockfile変更なし。`bun run verify`は書式、lint、型検査、単体282件、Chromium E2E 94件、39ファイルのビルドに成功した。`mvn --batch-mode --quiet verify`は33件・失敗0件とJAR生成、`python scripts/build-docs.py`はZensical 0.1.1で成功した。
- 更新後の`bun audit`（107パッケージ）、`pip-audit -r requirements-docs.txt`、`cargo audit`、公開前のGitHub Dependabot alertは既知脆弱性0件。実利用プロフィールでのMylist2の再確認は前項の未検証事項として維持する。
- 公開コミット`675cde12f90fff791a4b1b0eda27ec0cfd2fc61f`の[CI](https://github.com/roflsunriz/filter-matome/actions/runs/44090407770)と[Docs](https://github.com/roflsunriz/filter-matome/actions/runs/44090407822)が成功後、同じコミットへ`#261`を付けてプッシュした。[Release](https://github.com/roflsunriz/filter-matome/actions/runs/44090792793)も成功し、[正式リリース](https://github.com/roflsunriz/filter-matome/releases/tag/%23261)として公開された。CIではJava拡張の実行検査とLinux・macOS・Windowsのtoolbox検証も成功した。
- 公開済み`filter-matome-261.7z`（2,232,896バイト）をダウンロードし、SHA-256 `135a9838c8e69502b72ce4c8ad34bc15b8a50102e3157a6f371158539d2f9433`がGitHubのasset digestと一致した。7-Zip整合性検査、必要なHTML・bootstrap・遅延entry・Service Worker・Java拡張・JARの存在、版261とCHANGELOG本文の収録を確認した。同梱JARのプラグイン4件と隔離data rootでの自己診断も成功した。
- ダウンロードしたアーカイブ内のHTML・JavaScriptを一時サーバーから隔離Chromiumへ配信し、手動JavaScript注入なしで起動した。1280px・375pxで画像が読み込まれ、SVG本文が依存パッケージの`outlined/help_outline.svg`と一致した。Service Worker制御下の通常再読み込み後も画像読み込み成功、`[material-icons]`警告0件だった。実利用プロフィール・NicoCache_nlのPAC／HTTPS経路は未検証のままとする。

## 2026-11-17: Mylist2のヘルプアイコン

- 修正前に`bun test tests/common-material-icons.test.ts`で、静的HTMLが参照する`help_outline`が共通mapに存在せず失敗することを確認した。依存パッケージ内の既存SVGをimportし、mapへ登録した後は3件すべて合格した。共通定数と`src/`配下の全静的HTMLの`data-icon`を検査する。
- `bunx playwright test tests/mylist2.spec.ts`は9件合格。初期化時の`[material-icons]`警告が0件で、1280px・375pxともヘルプ画像の`src`と`naturalWidth > 0`を確認した。
- `bun run verify`は書式検査、ESLint、型検査、全単体テスト、Chromium E2E 94件、39ファイルの全体ビルドに成功した。`python scripts/build-docs.py`も成功し、`bun audit`は107パッケージで既知脆弱性0件だった。依存関係は変更していない。
- ビルド済み`dist/`を一時ローカルサーバーで配信し、隔離したheadless ChromiumからHTML内のbootstrapと動的importでMylist2を起動した。手動JavaScript注入なしで1280px・375pxの画像読み込みを確認し、Service Worker有効・通常キャッシュでの再読み込み後も画像読み込み成功、アイコン警告0件だった。既存のプロフィール・IndexedDBは使用していない。
- 報告者の実利用ブラウザー／プロフィール、NicoCache_nlのPAC・HTTPS経由では未検証。今回の確認はローカル生成物と隔離Chromiumの範囲に限る。再確認は`local/features`で上記単体・Mylist2テストと`bun run verify`を実行する。復旧時は以前のソースから全体ビルドし、`dist/`一式を揃える。

## 2026-11-10: README本文と配布情報の整備

- Git履歴の移動前後と現在のREADMEを比較し、移動案内・競合マーカー・新たなコードフェンス不整合が残っていないことを確認した。復元で追加された相対リンクの参照先とアンカーを確認した。
- 今回は文書と配布メタデータの変更で、アプリ本体のビルド・端末への適用・新規リリースは実施していない。

## #260 movie-fetcherの配信用Cookie（2026-10-31）

#259では`www.nicovideo.jp`から専用ホストへ開始要求を移したため、`HttpOnly`の配信用Cookieが開始要求へ付かなくなっていた。報告された3動画について、匿名で取得した配信URLを拡張と同じヘッダーで直接要求すると、Cookieなしは3件とも403、Cookieありは3件とも200だった。予約用の認証情報更新も専用ホスト宛ての`credentials: omit`によりCookieを受け取れなかった。匿名のaccess-rights応答は新しい`domand_bid`を発行した。

修正版はCookieをブラウザーが送れる同一オリジンの限定POSTで受け取り、Origin・必須ヘッダー・メソッドを検証する。予約側は認証情報を従来どおり暗号化して保存し、access-rights応答が配信用Cookieを新たに発行した場合はドメイン・パス・値を検証して取得処理へ渡す。署名URLとCookie値をログやAPI応答へ出さない。

公開版NicoCache_nl v1.9.8のWindows ZIPを公式ReleaseのSHA-256と照合し、利用者の設定・証明書・キャッシュから独立した環境で検証した。匿名Chromeで実際の検索ページとnlFilterを通して表示された`sm46979587`のボタンを押し、Watch・access-rights・開始要求が成功、442/442件・348,722,147バイトの取得と完成キャッシュの実在を確認した。予約実行した`sm9`も114/114件・28,361,055バイト、完成履歴と完成キャッシュを確認した。`sm46984082`と`sm46981064`は実ページに検証用カードを追加し、それぞれ子playlistと断片の取得開始を確認した後、意図的に中止した。

Firefox 159でも独立したブラウザーと一時プロファイルに検証用CAだけを信頼させ、通常のTLS検証を有効にしたまま検索ページから`sm46981064`の取得開始と断片5件を確認し、中止した。既存FirefoxプロファイルやOS証明書ストアは変更していない。

Java実行テストは、ソースから再コンパイルしたクラスと配布用classの双方で、同一オリジン限定POSTの受理、別Origin・必須ヘッダー欠落・不正メソッドの拒否、Cookieの暗号化、配信Cookieのドメイン検証を確認する。CIでも、SHA-256で検証したv1.9.8の本体JARを使って実行する。Chromium回帰テストは、実際のCookie送信と専用ホストへの非送信、一覧の開始・中止・予約画面の操作を検証する。報告者の実利用プロファイルとログイン状態では検証できていない。

公開前にPrettier、ESLint、TypeScript型検査、単体280件、Chromium E2E 93件、Java実行テスト、nlFilter Lab 35件、Maven 33件、隔離したfeatures全体ビルド39ファイル、Zensical 0.0.74の文書ビルドを確認した。`bun audit`、`pip-audit`、`cargo audit`、GitHub Dependabot alertは既知脆弱性0件。TypeScript 7はtypescript-eslint 8.72.1の対応範囲外のため6.0.3を維持した。配布アーカイブの事前組立てでは拡張class、features、matome-toolbox JAR、整合性検査とJAR自己診断を確認した。

## #259 Mylist2の二重ダイアログ（2026-10-25）

動画移動後などに完了ダイアログがほぼ同時に2件生成されると、従来は両方の処理が`document.querySelector`と重複IDで先頭の要素を取得し、後から表示されたダイアログのボタンへイベントが付かない状態を再現した。動的に生成するアラート、確認、移動先選択、インポート／エクスポート、汎用選択、一括API設定を、各呼び出しが生成したルート要素とその配下だけで管理するよう変更した。

Chromium回帰テストでは完了ダイアログを同時に2件表示し、2件目のOKで1件だけが閉じ、残った1件目のOKで残存0件になることを確認した。既存のマイリスト作成・検索・ソート・動画詳細・一括操作も含む`mylist2.spec.ts`は8件合格した。`bun run verify`はPrettier、ESLint、型検査、単体280件、Chromium E2E 93件、39ファイルの全体ビルドを通過した。`python scripts/build-docs.py`も問題なく完了した。

公開前に版番号、READMEのlatestバッジ、104番フィルターとモジュール側の原宿風Watch stylesheet URLを259へ同期した。`bun install --frozen-lockfile`はlockfile変更なし、`mvn --batch-mode --quiet verify`はmatome-toolbox 33件とJAR生成に成功した。Zensical 0.0.72で文書を再ビルドし、`bun audit`は106パッケージ、`pip-audit -r requirements-docs.txt`とGitHub Dependabot alertは既知脆弱性0件だった。`bun outdated`で残るTypeScript 7.0.2は既知のtypescript-eslint・sandbox解析API非互換のため6.0.3を維持した。

## #258 原宿風WatchとWatch V4の変更追従（2026-10-22）

2026-10-22に保存した実Watchページソースを、値を出力せずキー・型・文字列長だけで確認した。`server-response.data.response`直下は従来の`video`・`owner`・`comment`ではなく`$watchV4`と`pcweb`であり、実データは`$watchV4.data.video.description`、`comment.nvComment`、`metadata.jsonLd.owner`へ移動していた。投稿者は`id`・`type`・`name`・`description`・`iconUrl`を持つ。描画後DOMを保存した別資料では`server-response`が除去され、Harajuku説明欄がempty、投稿者欄が0件の一方、公式の投稿者リンクは残る状態も確認した。

修正版は共通層でWatch V4を既存内部形式へ正規化し、動画、コメント、タグ、投稿者、チャンネル、サムネイルURLを各機能へ渡す。投稿者名は正規化後の`owner.name`を正本、`owner.nickname`を旧形式の互換として扱う。ユーザーIDとアイコンURLがそろう場合だけ投稿者欄を生成し、チャンネル型は`channel.name`へ分岐する。

添付された実ページソースの`server-response`全体を正規化関数へ入力し、動画IDが文字列、説明文77文字、投稿者IDが文字列、投稿者名9文字、アイコンあり、コメントserverあり、threadKeyが文字列、タグ10件、互換thumbnail URLありになることを値非表示で確認した。投稿者名は互換`nickname`にも同じ値が入る。fixtureだけでなく実測応答で変換経路が成立している。

添付の描画後DOMへ実`server-response`を戻し、`common.ts`とビルド済みHarajukuモジュールを製品と同じ順で接続した。投稿者欄1件、投稿者名9文字、プロフィールリンクとアイコンあり、説明欄1件・ready・本文65文字、Harajuku chrome 1件を確認した。

追加報告の`TypeError: can't access property "nvComment", e.comment is undefined`は、旧パスの`comment`へ`common.ts`が直接アクセスしたことで説明できる。Watch V4正規化後の`comment.nvComment`を使い、コメント情報がない異常応答でも例外を出さずコメント取得だけを利用不可として返す。実測構造を匿名値で再現した単体テストにより、ユーザー投稿、チャンネル投稿、旧Watch互換、未知応答の拒否を確認する。

リポジトリ全体を横断監査し、HTML埋め込みを読むcommon・Harajuku・Movie Info・Mylist2・watch-history、直接Watch APIを読むmovie-fetcher・video-info、`NicoCache_nl.watch.apiData`を読む動画ID・タイトル・タグ・スレッド経路、JavaのSmartFetcher・Series Alerts、画質・会員状態sandbox、型とAPI資料を確認した。TypeScriptは共通正規化、Javaは`ExtUtil.selectWatchData`へ集約した。旧direct、旧`response`、V4 direct、V4 `response`の4形とV4 seriesをJava実行テストで確認した。

`ExtUtil.java`はメンテナー指示に基づき改変禁止の記述を削除し、CP932からUTF-8へ移行した。NicoCache_nl本体JARをclasspathにしてExtUtil、SmartFetcher、Series Alerts、nlMovieFetcherを同時コンパイルし、生成物が同名4クラスだけで追加inner/helper classがないことを確認した。追跡中classはExtUtil・SmartFetcher・Series Alertsを更新し、`javap`で3クラスのrevision 26102201と`ExtUtil.selectWatchData`の公開を確認した。

直接`/api/watch/v3`と`v3_guest`の2026-10-22実応答は添付資料に含まれず未確認である。旧形式とV4形式の両fixtureをmovie-fetcher・video-info・Java共通選択へ通しており、どちらでも処理できるが、移行済みとは断定しない。

公開前の全体検証では`bun run verify`がformat、lint、型検査、単体280件、Chromium E2E 92件、39ファイルのビルドを通過した。`python scripts/build-docs.py`、`mvn --batch-mode --quiet verify`、`bun install --frozen-lockfile`も成功した。Mavenは最初の並列実行で隔離updaterのETag再利用検査が1回失敗したが、同テスト単独と全33件の再実行は成功した。`bun audit`は106パッケージ、`pip-audit -r requirements-docs.txt`はZensical 0.0.71を含む文書依存で既知の脆弱性0件だった。`bun outdated`で残るTypeScript 7.0.2は既知のtypescript-eslint・sandbox解析API非互換のため6.0.3を維持した。

実ページソースと描画後DOMは添付保存物で確認したが、NicoCache_nlの通常キャッシュ・Service Worker経路、実利用ブラウザーへ修正版を導入した状態、チャンネル投稿動画は未検証として残る。公開前に`how-to-update.md`の実ページ手順で確認する。

## #257 原宿風WatchのSPA再入場（2026-10-19）

Issue #26の条件を、公式Watch相当のDOMを使うChromium fixtureで再現した。修正前は、SPA再初期化中の後続要求が`isReinitializing`で破棄される経路と、非Watchで`destroy()`された原宿風モジュールの同一instanceがWatchへ戻ってもactiveへ復帰しない経路があった。

再初期化要求を処理中も保留し、現在の処理完了後に最新DOMでもう一度実行するよう変更した。原宿風モジュールは遷移ごとに旧Observer、ResizeObserver、再試行timer、CommonHeader位置、追加DOM、layout変数を破棄して再構築する。動画メタデータ取得には世代番号を持たせ、古い遷移の非同期結果を新しい動画へ反映しない。モジュール初期化中に対象ページを離れた場合は、ModuleManagerへ古いinstanceを登録しない。

回帰テストでは`/watch/sm9`から`/ranking`へSPA離脱し、原宿DOMとactive属性が消えることを確認した。その後、同じinstanceで`/watch/sm10`へ再入場し、active属性、原宿chrome、更新後の説明文、投稿者名が1件ずつ復帰することを確認した。通常幅・狭幅、長短の説明、全画面、共通パネル、テーマ、背景優先、破棄の既存検査も同じテストで維持した。

公開前検証は次のとおり。

| 検証 | 結果 |
| --- | --- |
| `bun run verify` | format、ESLint、型検査、単体267件、Chromium E2E 92件、39ファイルのbuildが合格 |
| 原宿風の対象テスト | lifecycle、CSS契約、release workflow、SPA共通監視、1000行上限が合格 |
| `mvn --batch-mode verify` | matome-toolbox 33件、JAR生成が合格 |
| `python scripts/build-docs.py` | Zensical 0.0.69のstrict buildが合格 |
| 依存監査 | `bun audit`は106パッケージ、`pip-audit -r requirements-docs.txt`、GitHub Dependabot alertはいずれも既知脆弱性0件 |
| 更新確認 | DOMPurify 3.4.17、Playwright 1.64.1、ESLint 10.13.0、typescript-eslint 8.71.2へ更新。TypeScript 7.0.2は既知の非互換のため6.0.3を維持 |

package版、READMEのlatestバッジ、104番フィルターとモジュール側のstylesheet URLを257へ同期した。実利用FirefoxプロフィールとNicoCache_nl経由の公開Watchでの手動SPA操作はローカル自動検証に含めず、公開後の通常利用経路で追加確認する。fixtureだけの合格を実プロフィール確認済みとは扱わない。

## 2026-10-19: CI高速化

- 変更したGitHub Actionsをactionlint 1.7.12で検査し、エラー0件を確認した。
- GitHub上の未解決Dependabot更新PRと依存脆弱性アラートがともに0件であることを確認した。

## Zensical 文書移行（2026-09-27）

`python -m pip install -r requirements-docs.txt` 後、`python scripts/build-docs.py` を実行する。`DOCS_BUILD_DATE` を設定した場合は `.mkdocs-build/site/index.html` など全ページの先頭に更新日時が入り、未設定時は入らないことを確認する。`docs/` の原本は変更されない。Pages デプロイ後は公開ページと Actions の結果を確認する。

2026-09-27 のローカル検証では Zensical 0.0.65 の strict ビルドが成功し、Markdown 5 ページに対応する HTML 5 ページと 404 ページを生成した。`DOCS_BUILD_DATE` 設定時の先頭表示を確認した。`mvn --batch-mode --quiet verify` と `pip-audit -r requirements-docs.txt` も成功した。Pages 実配信は未検証。

## #256 原宿風Watch共通パネル（2026-09-27）

Chrome CDP 9222でNicoCache_nl経由の公開Watch `sm9` を開いた。修正前は公式ギフトパネルにインライン`position: fixed; left: 225px; top: -628px`が設定され、旧CSSの通常宣言より優先されていた。ページスクロール600pxでパネルのY座標が-628から-28へ移動することを再現した。生成済みCSSを再ビルドしても旧URLの読込済みstylesheetには旧規則が残ったため、104番とモジュールのURLを`?v=256`へ同期した。

修正版は通常のWatch再読み込みから`/local/features/dist/watch-harajuku.css?v=256`を読み、原宿モジュールがactiveであることを確認した。ギフト・動画プレーヤー設定・タグ編集を実際のボタンから開き、スクロール前後の矩形をCDPで測定した。

| 画面 | パネルの矩形 | スクロール後 | 内容 |
| --- | --- | --- | --- |
| 1280×720 | x=857, y=48, 幅384, 高さ607 | 同じ矩形 | 設定は807pxの内容を550pxの内部スクロール領域に収容 |
| 784×505 | x=433, y=48, 幅320, 高さ449 | 同じ矩形 | 設定は814pxの内容を392pxの内部スクロール領域に収容 |
| 390×650 | x=43, y=48, 幅320, 高さ594 | 同じ矩形 | 設定は814pxの内容を537pxの内部スクロール領域に収容 |

タグ編集も各画面で同じ固定座標と内部スクロールを確認した。NG設定とマイリスト追加は匿名Watchの操作導線から開けなかったため、実ページでの確認は残る。両者を含む5種類の共通セレクターは`mlink-video-controller-lifecycle.spec.ts`のDOM回帰テストで通常幅・狭幅、スクロール前後、全画面の設定除外を確認する。単独の`roflsunriz/harajuku`についてはUserCSSとUserScriptをCDPで一時適用し、784×505でギフト・設定・タグ編集の座標がスクロール前後で同一と確認した。管理拡張での常用プロファイルは未確認。

隔離検証用`bun run sandbox:verify-harajuku-css`は公式ES Moduleの一件が`ERR_SSL_PROTOCOL_ERROR`で読めず、公式Watchの初期化前に停止した。通常CDPタブでの実配信測定とChromium回帰テストを代替とし、この失敗を成功扱いしない。再現時はTLS経路を確認したうえで同スクリプトを再実行する。

`bun run verify`はformat、lint、型チェック、全単体テスト、Chromium E2E 92件、39ファイルの全体ビルドを通過した。`mkdocs build --strict`と`bun install --frozen-lockfile`も成功し、`bun audit`は106パッケージで脆弱性0件。Playwright 1.63.0への更新直後は対応するChromiumがなくE2Eが起動前に失敗したため、公式の`playwright install chromium`を実行して全体検証をやり直した。TypeScript 7.0.2はtypescript-eslint 8.70.1とsandboxのTypeScript解析APIに非互換だったため6.0.2へ戻した。`bun outdated`で残る更新候補はTypeScript 7だけ。

## #255の公開前確認（2026-09-13）

最新公開版`#254`からの5コミットと実差分を確認し、全編先読み・A-Bリピート・公式時計同期・画質ID照合・操作パネル・文書の変更をCHANGELOGの`#255`節へ整理した。package.jsonの版番号とREADMEのlatestバッジは255へ同期し、CONTRIBUTINGの配布形式を実際の7zアーカイブと公開手順へ訂正した。

`bun install --frozen-lockfile`は依存変更なし、`bun audit`は100パッケージ・脆弱性0件。format、lint、型チェック、全単体267件、Chromium E2E92件、39ファイルの全体ビルド、MkDocs strictが合格した。Windowsでは前節と同じ理由で、testのみ`bun --bun run test`を使った。実Firefoxの検証結果と既存キャッシュを使った範囲は次節を参照する。

公開はmainのCI・Docs成功後に検証済みコミットへ新規タグ`#255`を付ける。Releaseワークフロー完了後、公開タグ・CHANGELOG抜粋・配布物の必須ファイルとSHA-256を照合する。既存タグの付け替えはしない。

## 全編先読みの容量制限・A-Bの公式時計ずれ（2026-09-13）

報告条件は`sm45650421`、360p/192k、Firefox。前回は短い公開動画の要素時刻だけを確認し、公式の独立した時計と容量を超える取得を検証できていなかった。

全編先読みはAPI v2の取得計画を使い、両playlistを先に取得してから同時2要求以内で応答をストリーム消費する方式へ変更した。再生用バッファーの上限と読込位置を変更せず、同じ品質のNicoCache_nl完成キャッシュを確認して100%とする。A-Bと通常のシーク・再生/停止は、API v1の公式mediaへ接続し、シーク開始→確定と保留位置の表示を維持する。

| 検証 | 結果 |
| --- | --- |
| 全体単体テスト | 267件合格。192MiB相当のストリーム消費、取得中止、別品質の完成除外、実寸法と品質IDの不一致、品質接尾辞、公式時計の下限、非同期シーク、プレビュー除外を含む |
| 全体Chromium E2E | 92件合格 |
| 認証状態のないFirefox E2E | 22件合格。A-B・時刻入力・終端・再接続・ローカル再生・先読み・API表示・狭幅/RTL |
| 世代比較 | 6ビルド・8資産で両APIのMatchが各1回、対象外526資産で0回。構文・HLS計画・公式時計の参照関係を確認 |
| 公開動画sm9の実配信 | 360p/128kの完成キャッシュ100%、100秒で一時停止維持、公式時計と要素時刻がともに100秒へ戻ること、両APIの自動activeを確認 |
| A-Bの細かい観測 | 50ms間隔100点を測定。95点は確定済みで時刻差0.3秒以内、5点は公式のシーク保留中。保留位置はAであり1秒以内に確定し、停止後も両時計が揃うことを確認 |
| 指定動画・実利用Firefox | ユーザーが起動したFirefox 155.0.1の実プロフィール、sm45650421、360p/192kで確認。485.625秒・48,860,107 bytesの完成キャッシュを100%表示し、100秒・一時停止を維持。再生用バッファーは`[0,282]`で全編保持を要求しない。全6 APIが自動active |
| 指定動画のA-B | 100～101秒を50ms間隔400点、120.5～123.5秒を200点測定。合計22回の折り返し。確定済み571点の最大時計差は0.161秒未満で蓄積なし、区間外0件。前者の保留シークは最大104msで確定。現在位置設定・一時停止維持・解除・クリア・通常10秒戻しも確認 |

シーク中は公式の表示が先に保留位置Aへ変わり、旧フレームが短時間残る。これを確定後の時計ずれと混同しないよう、実測スクリプトは`seeking`を記録し、保留時間・Aへの確定・確定後の差を検査する。元の不具合である「シークしていないのに公式時計が旧位置に残る」状態は、この検査でも失敗する。

旧操作を再現した実測では、要素を100秒へ戻しても公式時計が約231秒に残った。公式の確定だけを呼ぶ方法も途中のtickで戻り得たため、開始→確定の順序と公式getterの既定の保留位置を利用する形に直した。詳細は`local/features/src/sandbox/playback-control-bridge.md`と`full-buffer-bridge.md`を参照する。

実プロフィールでの追加検証により、360p配信でも実際の映像は354pxであり、`height`を品質名にした実装が完成キャッシュを見落として99%で失敗することを再現した。NicoCache_nlの`DomandCVIEntry`とplaylist判定に合わせ、公式品質IDから映像の品質部を取り出す。`-lowest/-low/-mid`を保持し、音声の`-hr`も処理する。修正前に354p対360pで失敗するテストを確認し、修正後に全体テストと6ビルドの解析が合格した。APIは同じv2の返却値修正であり、CommonHeaderの版・必須メソッド・副作用のないプローブ契約は維持し、関連単体・E2Eと実ページの自動activeを再確認した。

Firefoxでは同じ公式資産URLでも`script`の旧本文（decodedBodySize: 1,401,434 bytes）が残り、`fetch(cache: reload)`だけが新本文（1,401,561 bytes）を取得した。通常・強制再読み込みと同じプロフィールでの再起動では更新されなかったため、検証タブの`cacheDisabled`を一時的に有効にして再取得した。その後`false`へ戻して通常再読み込みし、実APIの`videoMode: 360p`と上記の機能を測定した。Service Workerの制御はなく、手動のAPI差し替え・features注入・認証情報の抽出はしていない。再取得だけの成功を通常配信の成功として扱わない。

指定品質は検証開始時点で既に完成キャッシュがあったため、既存キャッシュを削除して未取得状態を作る試験はしていない。修正前の実機では取得計画のストリーム消費後に品質不一致で99%となる経路を確認し、容量を超える取得・中止・未完成からの100%判定は192MiBの単体とブラウザーfixtureで検証した。

format、lint、型チェック、全体ビルド（39ファイル）、MkDocs strictが合格。匿名の実ページから更新した操作画像は維持し、実プロフィールの画面画像や認証情報を文書へ持ち込まない。再生用バッファー保持とNicoCache_nlの取得完了を説明で区別し、API版・操作・更新・復旧の文書を同期した。

```powershell
cd local/features
bun run format
bun run lint
bun run type-check
bun --bun run test
bun run build
bun run sandbox:analyze-full-buffer
bun run sandbox:analyze-playback-control
bun scripts/sandbox/verify-current-playback-tools.ts --cdp=http://127.0.0.1:9237 --samples=100 --interval=50
bun scripts/sandbox/verify-current-api-status-menu.ts --cdp=http://127.0.0.1:9237
```

WindowsのPlaywright実行ファイルshim停止は前回と同じため、同じpackage.json定義を`bun --bun run test`で実行した。Firefox E2Eのブラウザー生成は新規・未認証プロフィールを使い、Windowsのプロセス制約を避けて昇格実行した。実プロフィールは、ユーザーによる起動通知を受けて許可されたFirefoxへ接続し、専用タブで検証した。既存Chromeの認証状態を使う以前の試行は自動承認審査に拒否されたため実行せず、今回も利用していない。

最終の通常再読み込みでも360p/192kと全6 APIのactiveを維持し、A/B空欄・リピートOFF・進捗0へリセットされた。1366×683の実画面でパネル全体が画面内に収まることもDOMで確認した。検証タブを閉じ、ユーザー指定ランチャーで検証用Firefoxを終了した。一時設定の復元と`Fix-FirefoxHomePrefs.ps1`の実行完了、Firefoxプロセス0件・デバッグ状態ファイル削除を確認した。

## mlinkの全編先読み・A-Bリピート（2026-09-12）

再生タブに2機能を追加した。101番の全編先読みAPIとCommonHeaderの自動検査を同時に接続し、A-Bリピートは標準の動画要素へ接続する。設定はこの動画の間だけ保持し、SPA・再接続・破棄で解除する。

| 検証対象 | 結果 |
| --- | --- |
| 公式HLSの世代比較 | 6ビルド・8資産でMatch各1回、対象外526資産で0回、置換後構文合格。同一URLの変更済みコピーは別世代に数えず、HLS session本文は5種類 |
| API・進捗・時刻の単体確認を含む全単体テスト | 260件合格 |
| 既存機能を含むChromium E2E | 91件合格 |
| Firefox 153.0の再生操作・APIメニューE2E | 21件合格。利用者の通常プロフィールを使わない分離環境 |
| 実Chrome 153.0.8010.36 / NicoCache_nl | 途中再生230秒から、100秒・一時停止を保って全編100%。100～101秒の反復、解除、全5 APIの自動active、通常再読み込みでのリセットを確認 |
| 実Firefox 153.0 / NicoCache_nl | 全編`[0, 320.086433]`、100秒・一時停止維持、100～101秒の反復、全編先読みAPIの自動activeを確認 |
| 実ページのサイズ | 360×800、800×600、600×360、1920×1080でパネルとクリア操作が画面内。日本語・英語・RTLの入力/ボタン幅はE2Eでも確認 |

format、lint、型チェック、全体ビルド、`mkdocs build --strict`が合格。`docs/resources/mlink-playback-tools.png`は匿名の実Watchから撮影し、説明・両方の時刻・操作ボタンが切れないことを目視した。操作説明、更新・復旧、API契約文書を同時に更新した。

Material for MkDocsの2.0非互換性の予告も[公式案内](https://squidfunk.github.io/mkdocs-material/blog/2026/02/18/mkdocs-2.0/)と照合した。現行の`requirements-docs.txt`は既に`mkdocs>=1.6,<2.0`を指定し、CIも同じ定義を使うため、2.0への自動更新は防止済み。警告を抑制する設定は追加していない。

```powershell
cd local/features
bun run format
bun run lint
bun run type-check
bun run test
bun run build
bun run sandbox:analyze-full-buffer
bun run sandbox:verify-playback-tools
bun run sandbox:verify-api-status-menu
```

この端末のBun 1.4.0では、通常の`bun run test`が単体テスト完了後のPlaywright実行ファイルshimで進まなかったため停止し、`bun --bun run test`で同じpackage.json定義の全単体・全E2Eを完走した。テストの除外・期待値の緩和は行っていない。FirefoxはWindows sandbox内でページ生成に失敗したため、分離ブラウザーの同じ21テストを昇格実行して合格した。

容量超過と致命的ネットワークエラーはフェイクHLSで検証し、物理メモリー不足を実機で意図的に発生させる試験は実施していない。会員固有の有料/PPV動画と利用者のFirefoxプロフィールは未検証。通常の認可・画質・プロキシー設定を変更せず、公開動画での実配信と境界テストを組み合わせた。原本とcaptureの区別、取得時刻・ハッシュ・現行CDN照合は`local/features/src/sandbox/full-buffer-bridge.md`に記録した。

開始・完了時の文書確認で不足していた`CODE_OF_CONDUCT.md`、`SECURITY.md`、`SUPPORT.md`を整備し、CONTRIBUTINGのBun固定値をpackage.jsonへの参照へ修正した。既存の同等文書がないことと、文書内の相対リンク先の存在を確認した。

## 公式資産APIの変更契約

2026-09-06。ローカル`AGENTS.md`へ、sandboxの最低3世代と各変種による汎化検証、
CommonHeaderのAPIタブと自動プローブの追加・編集・削除を同期する必須契約を追加した。
既存のsandbox契約文書、`api-status-menu.ts`、API状態メニューの単体・E2Eテスト、
`how-to-update.md`と照合し、通知更新の`refresh()`を自動プローブから呼ばない制約も維持した。
`git diff --check`で差分を確認し、`local/features`の`bun audit`は100パッケージ・脆弱性0件。
今回は規約と記録だけの変更で、実装・依存関係・配信物は変更しないため、アプリの全体ビルドとブラウザー検証は実行していない。

## お知らせの一括既読と表示更新

2026-09-05。100番の通知表示更新APIを通し、一括既読後にパネルを開いたまま公式一覧を再取得する。
API一覧には通知表示更新を加え、プローブから`refresh()`を呼ばない。

```powershell
cd local/features
bun test tests/common-notification-read-all.test.ts tests/common-notification-refresh.test.ts
bunx playwright test tests/common-notification-read-all.spec.ts tests/common-api-status-menu.spec.ts
bun scripts/sandbox/verify-notification-refresh.ts --cdp=http://127.0.0.1:9222
bun run verify
```

世代比較は既存sandboxの3.12.0・3.13.0を基点に3.11.0を加え、PC/responsive計6資産でMatchが各1回、その他470資産で0回。
全6資産の置換後構文とChromeの公式DOMで、全成功・部分失敗・処理中のパネル閉鎖を検証した。
全成功と成功分だけが700/白から400/灰へ変わり、パネルは維持される。閉じたパネルは復活しない。
詳細なURL・ハッシュ・世代ごとの関数名・境界の根拠は
`local/features/src/sandbox/common-header-notification-read-all.md`に記録した。

実際のNicoCache_nl配信もPC/responsiveともAPI挿入済みを確認した。
ビルド後の匿名の`https://www.nicovideo.jp/video_top`でも、通常のキャッシュ経路・手動コード注入なしで、
API版1、`refresh`関数、API一覧の通知表示更新が`active`へ自動反映されることを確認した。
通常のキャッシュを更新するため、利用開始時に一度ページを`Ctrl+F5`で再読み込みする。
利用者のFirefoxプロフィールと実通知への書き込みは未検証。匿名fixtureから実サービスへのPUTは行わない。

2026-09-05の全体検証はformat、lint、型チェック、単体249件、Playwright 82件、全体ビルドが合格。
`mkdocs build --strict`も合格した。

同日の#254公開前検査では`bun audit`で検出した開発用の`@humanfs/node`を0.16.8へ更新し、
再検査は100パッケージ・脆弱性0件となった。直接依存は増やさず、必要な間接依存だけを更新した。

## CommonHeader API状態メニューの挿入順

公式CommonHeaderのReactルート生成前にfilter-matomeメニューを追加せず、生成後はログイン・
非ログインとも`NicoCache → filter-matome → アカウント`の順で表示されることを確認します。

```powershell
cd local/features
bunx playwright test tests/common-api-status-menu.spec.ts
bun run verify
```

Playwrightでは、空の`#CommonHeader`だけが存在する状態でAPI状態メニューとstyleが作成されず、
公式ルートを後から追加するとメニューが`document.body`へ固定配置されることを確認します。
非ログインfixtureでは会員登録URLの直後にあるアカウントプレースホルダーを基準にします。
480pxのfixtureでは公式アカウント項目を画面外へ移動し、NicoCacheとfilter-matomeの順序を保って
両メニューがビューポート内へクランプされることを確認します。

実ページではブラウザーキャッシュとService Workerを迂回してトップ、静画、生放送、チャンネル、
大百科、実況、Nアニメ、ブロマガ、コモンズ、NicoFT、ニコニコQ、ニコニ貢献、ニコニ立体、
ニュース、ニコニコ広場をハード再読み込みします。ページへJavaScriptを手動評価せず、
`features.js`と`05_nicocache_menu.js`の自動読込、公式`.nico-CommonHeaderRoot`、両メニューの
`account`配置、ログイン・非ログイン時の座標順をそれぞれ確認します。

2026-08-31にはログイン済みChromeでトップと動画トップを分けた16URLを測定し、両script、
両メニュー、`NicoCache → filter-matome`の座標順を確認しました。公式PC・responsiveに加え、
実況の旧36pxヘッダー、NicoFT、広場の独自44pxヘッダーを800pxでも画面内に収めます。
トップは通常のキャッシュ・Service Worker経路で維持し、公式アカウント要素の計算済み
`margin-left`が`0px`、旧予約属性が0件であることを確認します。公式右側flex列の全可視要素を
DOM順に測り、通知群、NicoCache、filter-matome、アカウントが隣接して重ならないこと、空の
`#CommonHeader`が併存しても別ホストの公式ルートへ両メニューが生成されることを確認します。

## ドキュメント画面画像

匿名の一時ChromeセッションからGitHubの公開ページ、現行の実ページ、ビルド済みSPAを撮影します。

```powershell
cd local/features
bun run docs:capture
cd ../..
mkdocs build --strict
```

`docs/resources/`と`cover-images/`の生成画像を目視し、GitHubのIssue導線、comment-filter2、mlink-video-controller、背景画像設定、watch-history、mylist2、movie-info、movie-fetcher、video-player、CommonHeaderが現在の画面構成と一致することを確認します。注釈画像は赤い枠・矢印・ラベルが対象要素を指し、矢印の線と先端が対象枠の内側へ入らず、ラベル同士や操作対象と読めない状態で重なっていないことも確認します。あわせて、ユーザー名、アイコン、Cookie、秘密情報、ローカルキャッシュパスなど、匿名サンプル以外の情報が写っていないことを確認します。

## Harajuku・CommonHeaderの全画面表示

対象は、原宿風Watchを有効にした公式Watchページの動画プレーヤー設定パネルと、CommonHeaderのfilter-matome API状態メニューです。

```powershell
cd local/features
bun test tests/harajuku-style-contract.test.ts tests/common-api-status-menu.test.ts
bunx playwright test tests/common-api-status-menu.spec.ts tests/mlink-video-controller-lifecycle.spec.ts
bun run verify
```

Playwrightでは、公式Watchと同じ`data-styling-name="fullscreen-target"`がビューポート全面の`position: fixed`へ切り替わる状態を再現します。全画面中は動画プレーヤー設定パネルに`data-filter-matome-harajuku-style-exempt="fullscreen-settings"`が付き、API状態メニューが閉じて非表示になることを確認します。全画面解除後は除外属性が消え、API状態メニューが`NicoCache → filter-matome → アカウント`の配置へ戻ることも確認します。

実ページで確認する場合は、原宿風Watchを有効にして動画プレーヤーを全画面表示し、設定ボタンから公式パネルを開きます。設定パネルが公式の全画面用配置・寸法を保ち、filter-matome API状態メニューが表示されないことを確認します。全画面を解除した後は、設定パネルとAPI状態メニューが通常表示へ戻ることを確認します。

問題が再発した場合は、公式Watchの`fullscreen-target`と`watch-floating-panel`の安定属性、全画面時の矩形・`position`、公式バンドルの変更をCookieなしの隔離captureで再確認します。表示文言やハッシュ付きclass名を代替セレクターに使わず、確認できたDOM契約と回帰テストを先に更新します。

## Dependabot 自動処理（2026-09-23）

詳細は [findings.md](findings.md#verification-1) に移しました。

## 2026-10-05: GitHub受付・READMEの整備（公開前）

- 比較元: `d338910358f9d808952fe3b5def209b56c272de1`（`main`）。
- 受付フォーム 2 件のYAML構造、重複キー・ID、入力型、選択肢、予約ファイル名を一括検査し、エラー0件。
- 既存の固有質問・入力例・必須条件を原文と照合。READMEのリンク・画像・コマンド・条件を確認し、裏付けがある誤記だけを訂正した。
- 既存のCI、Dependabot、labeler、ライセンスのファイル内容は比較元から変更していない。
- 製品のビルド・インストール・実機操作、GitHub上のフォーム表示、公開後CIは今回の静的検証に含めない。公開後に実際の受付表示と必要ラベルの適用を確認する。

## 2026-10-16: findings.mdへの知見分離

- 目的: 共通指針に合わせ、AGENTSの行動指示と利用者向けREADMEから、開発内部の実現手段・例外の条件・再利用する調査知見をfindings.mdへ分離した。移動した本文の条件・確認日・未検証の留保を保持した。
- 元文書との本文照合、Markdownの相対リンク・見出しアンカーの検査、git diff --checkを実施し、新たなリンク不整合と空白エラーは0件。AGENTSの一般的な指示は内容を保って再編し、findings全文必読・禁止と承認条件を確認した。
- GitHubの既存Dependabot警告を読み取り、Open PRも確認した（作業開始時Open PR 0件、Open警告 0件）。GitHubの警告なしを全依存の安全保証や実機動作の検証とは扱わない。
- 追跡中のrequirementsファイルをpip-auditで検査し、いずれも既知の脆弱性0件だった。固定されたツールと依存範囲を変更していない。
- ローカルbun auditは既存brace-expansion 5.0.9のDoS脆弱性を検出した。既存overrideを5.0.12へ上げる最小修復とその品質検証は、文書分離とは別の修復として記録する。文書を分離したことを監査成功の理由にしない。
- 文書移動と参照整理では製品の実行時ロジックを変更していない。実機書換え、認証操作、外部サービスへの投稿・署名・リリースは実施せず、これらの動作が再検証済みであるとは扱わない。

## 2026-10-16: brace-expansionの依存監査修復

- push前のbun auditが既存override 5.0.9にGHSA-qhr7-859c-m2p7、GHSA-6j4f-fj2g-mc7p、GHSA-q2hr-2g5m-vwhrを検出したため、既存overrideだけを5.0.12へ更新してbun install --ignore-scriptsからlockfileを再生成した。依存設定2行・lock4行の差分で、製品ソースは変更していない。
- 修復後のbun auditは106パッケージで既知の脆弱性0件。bun run verifyはformat・lint・型検査・単体267件・Playwright92件・39ファイルのbuildがすべて成功した。最初の書式検査でpackage.jsonが失敗したため、既存Prettierで整形してから全体を再検証した。
- ブラウザテストは既存のfixtureによる検証であり、実利用プロファイルやNicoCache_nlの設定・データを変更していない。

## 2026-10-20: Dependabot 月末一括処理

- `.github/dependabot.yml` は毎月28日00:00、`.github/workflows/dependabot-automation.yml` は同日18:00（いずれも `Asia/Tokyo`）に設定した。呼び出し先は検証済み共通 workflow の固定 SHA とし、現在の head SHA、Dependabot の資格状態、全 PR チェック成功を merge 前に再確認する。
- YAML 構文、変更差分、空白エラーをローカルで検査した。実際の月末 schedule と Dependabot PR の merge 経路は、次回の毎月28日実行で確認する。

## 2026-10-22: 利用者向け操作画像の追加

- Playwrightの匿名一時ChromeからGitHubの公開リポジトリ、Issue一覧、サインイン画面を開き、`Issues`、`Search issues`、`New issue`、サインイン欄のDOM矩形を基準に赤い枠・矢印・日本語ラベルを生成した。3枚を目視し、矢印の線と先端が対象枠の外側で止まること、指示先、文字の可読性、個人情報・認証情報が含まれないことを確認した。Issueの作成・編集・送信は行っていない。
- NicoCache_nl経由のmylist2は、匿名の一時IndexedDBへ作成したマイリストを使い、初回作成欄と設定ボタン、動画ID欄、追加ボタン、エクスポート位置を示す2枚を生成した。矢印を対象枠の外側へ移し、注釈の重なりを修正後に目視した。動画情報APIが`OFFLINE`を返したため、動画追加後の従来画像は更新していない。
- ユーザー説明では、ニコニコ動画がPHP脆弱性対応の緊急メンテナンス中だった。実測でも検索ページがHTTP 503、動画情報取得が`OFFLINE`となったため、CommonHeader、Watch上のcomment-filter2・mlink-video-controller・背景画像設定、movie-info、movie-fetcher、watch-history、video-playerの再撮影は未実施である。既存画像を成功扱いで上書きせず、サービス復旧後に`bun run docs:capture`を再実行する。

## 2026-10-22: push前の依存更新

- `bun audit`は106パッケージで既知の脆弱性0件だった。`bun outdated`で互換範囲に残っていたtypescript-eslint 8.72.0へ更新し、再監査で脆弱性0件、互換範囲の更新残り0件を確認した。TypeScript 7.0.2は現在の`typescript`指定範囲に入らず、`bun outdated`の更新候補は6.0.3のままである。
- 更新後の`bun run verify`でPrettier、ESLint、型検査、単体267件、Playwright 92件、39ファイルのビルドが成功した。`python scripts/build-docs.py`の厳格ビルドと`git diff --check`も成功した。
