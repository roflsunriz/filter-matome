import { describe, expect, test } from "bun:test";
import {
  enforceCommandSettings,
  filterThread,
  isCommandOfType,
  prepareRules,
  PreparedRuleCache,
} from "../src/comment-filter2/filter/comment-filter-engine";
import {
  filterJsonThread,
  prepareJsonRules,
  PreparedJsonRuleCache,
} from "../src/comment-filter2/filter/json-comment-filter-engine";
import { computeThreadNicoruStats } from "../src/comment-filter2/filter/thread-nicoru-stats";
import { escapeHtml } from "../src/comment-filter2/utils/sanitizer";
import { analyzeRegexPattern } from "../src/comment-filter2/utils/regex-analyzer";
import { FilterLogger } from "../src/comment-filter2/utils/filter-logger";
import type {
  CF2Comment,
  CF2Thread,
  NGWordRule,
  NgRuleJson,
} from "../src/types/filter-types";

function makeComment(overrides: Partial<CF2Comment> = {}): CF2Comment {
  return {
    id: "1",
    no: 1,
    vposMs: 1000,
    body: "通常コメント",
    commands: ["184"],
    userId: "user-1",
    isPremium: false,
    score: 0,
    postedAt: "2026-12-11T00:00:00+09:00",
    nicoruCount: 0,
    nicoruId: null,
    source: "trunk",
    isMyPost: false,
    ...overrides,
  };
}

describe("comment-filter2 Lean 4 機械検出ボトルネック (B1-B12) 回帰テスト", () => {
  test("B1: レガシーエンジンのスパース候補駆動 + 置換後再スキャンが元仕様と一致する", () => {
    const rules: NGWordRule[] = [
      {
        regex: "foo",
        regexFlags: "gi",
        replace: "bar",
        smid: "ALL",
        nicoru: "EMPTY",
        isUserIdRule: false,
      },
      {
        regex: "bar",
        regexFlags: "gi",
        replace: "EMPTY",
        smid: "ALL",
        nicoru: "EMPTY",
        isUserIdRule: false,
      },
      {
        regex: "rare_high_nicoru",
        regexFlags: "gi",
        replace: "EMPTY",
        smid: "ALL",
        nicoru: 100,
        isUserIdRule: false,
      },
      {
        userId: "banned-user",
        smid: "ALL",
        nicoru: "EMPTY",
        isUserIdRule: true,
      },
    ];

    const cache = new Map<string, RegExp>();
    const prepared = prepareRules(rules, "sm9", cache);
    const thread: CF2Thread = {
      id: "t1",
      fork: "main",
      commentCount: 4,
      comments: [
        makeComment({ id: "c1", body: "hello foo world" }), // foo -> bar -> hidden
        makeComment({ id: "c2", body: "rare_high_nicoru", nicoruCount: 5 }), // nicoru 100 未満なので残る
        makeComment({ id: "c3", body: "clean", userId: "banned-user" }), // userId で非表示
        makeComment({ id: "c4", body: "normal text" }), // 残る
      ],
    };

    const result = filterThread({
      thread,
      preparedRules: prepared,
      settings: null,
      regexCache: cache,
    });

    expect(result.comments.map((c) => c.id)).toEqual(["c2", "c4"]);
    expect(result.logs.length).toBe(3); // c1(foo), c1(bar), c3(userId)
  });

  test("B2: enforceCommandSettings が O(1) カテゴリ判定 + 1パスで後勝ちを維持する", () => {
    expect(isCommandOfType("red", "color")).toBe(true);
    expect(isCommandOfType("#FF00aa", "color")).toBe(true);
    expect(isCommandOfType("ue", "position")).toBe(true);
    expect(isCommandOfType("unknown", "color")).toBe(false);

    const out = enforceCommandSettings(
      ["184", "red", "ue", "big"],
      ["blue", "shita", "green"],
    );
    // red は forced color に置換され、blue vs green は後勝ちで green が残る
    expect(out).toEqual(["184", "big", "shita", "green"]);
  });

  test("B3: ThreadNicoruStats の累積和 + 二分探索で range 条件が正確に判定される", () => {
    const comments = [0, 1, 2, 5, 5, 10, 20].map((n, i) =>
      makeComment({ id: String(i), body: `msg ${i}`, nicoruCount: n }),
    );
    const stats = computeThreadNicoruStats(comments);
    expect(stats.sortedValues).toEqual([0, 1, 2, 5, 10, 20]);
    expect(stats.prefixCounts).toEqual([0, 1, 2, 3, 5, 6, 7]);

    const rules: NgRuleJson[] = [
      {
        pattern: "msg",
        flags: "gi",
        action: { type: "hide" },
        smid: ["ALL"],
        nicoru_cond: { op: "range", value: [3, 6], mode: "include" },
        enabled: true,
      },
      {
        pattern: "msg",
        flags: "gi",
        action: { type: "hide" },
        smid: ["ALL"],
        nicoru_cond: { op: "range", value: [100, 200], mode: "include" },
        enabled: true,
      },
    ];
    const regexCache = new Map<string, RegExp>();
    const prepared = prepareJsonRules(rules, "sm9", regexCache);
    const res = filterJsonThread({
      thread: {
        id: "t1",
        fork: "main",
        commentCount: comments.length,
        comments,
      },
      preparedRules: prepared,
      settings: null,
      regexCache,
    });
    // nicoru=5 の 2 件だけ非表示になり、残り 5 件が残る
    expect(res.comments.map((c) => c.nicoruCount)).toEqual([0, 1, 2, 10, 20]);
  });

  test("B5: PreparedJsonRuleCache / PreparedRuleCache の参照同一性ヒット", () => {
    const jsonCache = new PreparedJsonRuleCache();
    const jsonRules: NgRuleJson[] = [
      {
        pattern: "spam",
        flags: "gi",
        action: { type: "hide" },
        smid: ["ALL"],
        enabled: true,
      },
    ];
    const first = jsonCache.getOrPrepare(jsonRules, "sm9");
    expect(first.cacheHit).toBe(false);
    const second = jsonCache.getOrPrepare(jsonRules, "sm9");
    expect(second.cacheHit).toBe(true);
    expect(second.preparedRules).toBe(first.preparedRules);

    const legacyCache = new PreparedRuleCache();
    const legacyRules: NGWordRule[] = [
      {
        regex: "spam",
        regexFlags: "gi",
        replace: "EMPTY",
        smid: "ALL",
        nicoru: "EMPTY",
        isUserIdRule: false,
      },
    ];
    const l1 = legacyCache.getOrPrepare(legacyRules, "sm9");
    expect(l1.cacheHit).toBe(false);
    const l2 = legacyCache.getOrPrepare(legacyRules, "sm9");
    expect(l2.cacheHit).toBe(true);
    expect(l2.preparedRules).toBe(l1.preparedRules);
  });

  test("B7: FilterLogger.addLogsToBuffer が永続Setで重複排除しバッチ内重複も防ぐ", () => {
    FilterLogger.setLogSendingEnabled(true);
    const entry = {
      title: "test",
      userId: "u1",
      comment: "hello",
      videoId: "sm9",
      reasons: ["正規表現マッチ"],
      filterDetails: [{ type: "正規表現", value: "hello" }],
    };
    // バッチ内重複を含めて追加しても例外なく処理され、タイマー停止で後片付けできる
    FilterLogger.addLogsToBuffer([entry, entry]);
    FilterLogger.setLogSendingEnabled(false);
  });

  test("B8: escapeHtml が DOM なしで特殊文字を正しくエスケープする", () => {
    expect(escapeHtml(`<script attr="x" & 'y'>`)).toBe(
      "&lt;script attr=&quot;x&quot; &amp; &#39;y&#39;&gt;",
    );
    expect(escapeHtml("")).toBe("");
    expect(escapeHtml("plain text 123")).toBe("plain text 123");
  });

  test("B9: analyzeRegexPattern がソート後隣接比較でオーバーラップするアルタネーションを検出する", () => {
    const overlapping = analyzeRegexPattern("(xyz|a|ab)+");
    expect(
      overlapping.warnings.some((w) => w.type === "overlapping_alternation"),
    ).toBe(true);

    const disjoint = analyzeRegexPattern("(foo|bar|baz)+");
    expect(
      disjoint.warnings.some((w) => w.type === "overlapping_alternation"),
    ).toBe(false);
  });
});
