import { CONSTANTS } from "@/comment-filter2/utils/constants";
import {
  sanitizeCommentBody,
  sanitizeCommentCommands,
} from "@/comment-filter2/utils/sanitizer";
import {
  CF2Comment,
  CF2Thread,
  Settings,
  CommandSettings,
} from "@/types/filter-types";
import { NgRuleJson, Action } from "@/types/filter-types";
import {
  SubstringMatcher,
  isPlainLiteralPattern,
} from "@/comment-filter2/filter/rule-indexer";
import {
  canUsePlainLiteralPrefilter,
  extractRequiredTokenBranches,
  selectRequiredTokenBranches,
  type RequiredTokenBranchCandidate,
} from "@/comment-filter2/filter/required-token-extractor";
import {
  computeThreadNicoruStats,
  doesNicoruConditionMatch,
  evaluateNicoruConditionNumeric,
  evaluateNicoruPossibility,
  normalizeNicoruCondition,
  toNumericValue,
  type NormalizedNicoruCond,
  type ThreadNicoruStats,
} from "@/comment-filter2/filter/thread-nicoru-stats";
import {
  chunkThreads,
  enforceCommandSettings,
} from "@/comment-filter2/filter/comment-filter-engine";

export interface PreparedJsonRule {
  rule: NgRuleJson;
  index: number;
  compiledRegex?: RegExp;
  isUserRule: boolean;
  hasCandidatePrefilter: boolean;
  literalMatchIsFinal: boolean;
  requiredToken?: string;
  normalizedNicoruCond?: NormalizedNicoruCond;
}

export interface PreparedJsonRuleSet {
  rules: PreparedJsonRule[];
  exemptionRules: PreparedJsonRule[];
  evaluationRules: PreparedJsonRule[];
  userIdRuleIndexes: Map<string, number[]>;
  substringMatcher: SubstringMatcher | null;
  needsLowercase: boolean;
}

export interface JsonThreadProcessingContext {
  nicoruStats: ThreadNicoruStats;
  nicoruIneligibleRuleIndexes: Set<number>;
  eligibleExemptionBitmap: Uint8Array;
  eligibleEvaluationBitmap: Uint8Array;
  activeUnindexedExemptions: PreparedJsonRule[];
  activeUnindexedEvaluations: PreparedJsonRule[];
  hasAnyEligibleExemption: boolean;
  hasAnyEligibleEvaluation: boolean;
  candidateMarks: Uint32Array;
  userRuleMarks: Uint32Array;
  markEpoch: number;
  hitIndexesScratch: number[];
}

export interface JsonRuleMatchEvent {
  comment: CF2Comment;
  rule: NgRuleJson;
  hidden: boolean;
}

export interface FilterJsonThreadArgs {
  thread: CF2Thread;
  preparedRules: PreparedJsonRuleSet;
  settings: Settings | null | undefined;
  regexCache: Map<string, RegExp>;
  collectLogs?: boolean;
}

export interface FilterJsonThreadResult {
  comments: CF2Comment[];
  logs: JsonRuleMatchEvent[];
}

type ForkType = "main" | "easy" | "owner";

export type { NormalizedNicoruCond };

export function prepareJsonRules(
  rules: NgRuleJson[],
  currentSmid: string | null,
  regexCache: Map<string, RegExp>,
): PreparedJsonRuleSet {
  const preparedRules: PreparedJsonRule[] = [];
  const exemptionRules: PreparedJsonRule[] = [];
  const evaluationRules: PreparedJsonRule[] = [];
  const userIdRuleIndexes = new Map<string, number[]>();
  const substringMatcher = new SubstringMatcher();
  const requiredTokenCandidates: RequiredTokenBranchCandidate[] = [];
  let hasCandidatePatterns = false;

  for (const rule of rules) {
    if (rule.enabled === false) {
      continue;
    }

    if (!checkSmidCondition(rule.smid, currentSmid)) {
      continue;
    }

    const index = preparedRules.length;
    const isUserRule = Boolean(rule.userId && rule.userId.length > 0);

    const preparedRule: PreparedJsonRule = {
      rule,
      index,
      compiledRegex: undefined,
      isUserRule,
      hasCandidatePrefilter: false,
      literalMatchIsFinal: false,
      normalizedNicoruCond: normalizeNicoruCondition(rule.nicoru_cond),
    };

    if (isUserRule && rule.userId) {
      const bucket = userIdRuleIndexes.get(rule.userId) ?? [];
      bucket.push(index);
      userIdRuleIndexes.set(rule.userId, bucket);
    }

    if (rule.pattern) {
      const flags = rule.flags || "gi";
      preparedRule.compiledRegex = getRegex(regexCache, rule.pattern, flags);

      if (
        isPlainLiteralPattern(rule.pattern) &&
        canUsePlainLiteralPrefilter(rule.pattern, flags)
      ) {
        const isCaseSensitive = !flags.includes("i");
        substringMatcher.add(rule.pattern, index, isCaseSensitive);
        preparedRule.hasCandidatePrefilter = true;
        preparedRule.literalMatchIsFinal = canUseLiteralMatchAsFinal(
          rule.pattern,
          flags,
        );
        hasCandidatePatterns = true;
      } else if (!isPlainLiteralPattern(rule.pattern)) {
        const branches = extractRequiredTokenBranches(rule.pattern, flags);
        if (branches.length > 0) {
          requiredTokenCandidates.push({
            ruleIndex: index,
            branches,
            caseSensitive: !flags.includes("i"),
          });
        }
      }
    }

    preparedRules.push(preparedRule);

    if (
      rule.action.type === "unspecified" &&
      preparedRule.normalizedNicoruCond
    ) {
      exemptionRules.push(preparedRule);
      if (preparedRule.normalizedNicoruCond.mode === "include") {
        evaluationRules.push(preparedRule);
      }
    } else if (rule.action.type !== "unspecified") {
      evaluationRules.push(preparedRule);
    }
  }

  const selectedRequiredTokens = selectRequiredTokenBranches(
    requiredTokenCandidates,
  );
  for (const candidate of requiredTokenCandidates) {
    const requiredTokens = selectedRequiredTokens.get(candidate.ruleIndex);
    if (requiredTokens === undefined || requiredTokens.length === 0) {
      continue;
    }
    const preparedRule = preparedRules[candidate.ruleIndex];
    preparedRule.hasCandidatePrefilter = true;
    preparedRule.requiredToken = requiredTokens[0];
    for (const token of requiredTokens) {
      substringMatcher.add(token, candidate.ruleIndex, candidate.caseSensitive);
    }
    hasCandidatePatterns = true;
  }

  if (hasCandidatePatterns) {
    substringMatcher.build();
  }

  return {
    rules: preparedRules,
    exemptionRules,
    evaluationRules,
    userIdRuleIndexes,
    substringMatcher: hasCandidatePatterns ? substringMatcher : null,
    needsLowercase: hasCandidatePatterns
      ? substringMatcher.needsLowercaseText()
      : false,
  };
}

export function filterJsonThread({
  thread,
  preparedRules,
  settings,
  regexCache,
  collectLogs = true,
}: FilterJsonThreadArgs): FilterJsonThreadResult {
  const logs: JsonRuleMatchEvent[] = [];
  const threadContext = buildJsonThreadContext(thread.comments, preparedRules);
  const commandPolicy = prepareForkCommandPolicy(thread.fork, settings);

  const comments: CF2Comment[] = [];
  const logCollector = collectLogs ? logs : null;
  const sourceComments = thread.comments;

  for (let i = 0; i < sourceComments.length; i += 1) {
    const processed = applyRulesToComment({
      originalComment: sourceComments[i],
      preparedRules,
      threadContext,
      commandPolicy,
      regexCache,
      logCollector,
    });
    if (processed !== null) {
      comments.push(processed);
    }
  }

  return {
    comments,
    logs,
  };
}

interface ApplyJsonRuleOptions {
  originalComment: CF2Comment;
  preparedRules: PreparedJsonRuleSet;
  threadContext: JsonThreadProcessingContext;
  commandPolicy: ForkCommandPolicy;
  regexCache: Map<string, RegExp>;
  logCollector: JsonRuleMatchEvent[] | null;
}

function applyRulesToComment({
  originalComment,
  preparedRules,
  threadContext,
  commandPolicy,
  regexCache,
  logCollector,
}: ApplyJsonRuleOptions): CF2Comment | null {
  const processedComment: CF2Comment = { ...originalComment };
  processedComment.isPremium = true;
  processedComment.commands = normalizeCommands(processedComment.commands);

  const hasExemptionWork = threadContext.hasAnyEligibleExemption;
  const hasEvaluationWork = threadContext.hasAnyEligibleEvaluation;

  if (!hasExemptionWork && !hasEvaluationWork) {
    processedComment.commands = applyForkCommandSettings(
      processedComment.commands,
      commandPolicy,
    );
    return processedComment;
  }

  const numericNicoruCount = toNumericValue(originalComment.nicoruCount) ?? 0;

  // 世代カウンタ方式で O(1) クリア可能な候補ビット配列を更新
  const epoch = (threadContext.markEpoch += 1);
  const candidateMarks = threadContext.candidateMarks;
  const userRuleMarks = threadContext.userRuleMarks;
  const hitIndexes = threadContext.hitIndexesScratch;
  hitIndexes.length = 0;

  const userRuleIndexes = preparedRules.userIdRuleIndexes.get(
    originalComment.userId,
  );
  if (userRuleIndexes !== undefined) {
    for (let i = 0; i < userRuleIndexes.length; i += 1) {
      const ruleIdx = userRuleIndexes[i];
      userRuleMarks[ruleIdx] = epoch;
      if (candidateMarks[ruleIdx] !== epoch) {
        candidateMarks[ruleIdx] = epoch;
        hitIndexes.push(ruleIdx);
      }
    }
  }

  const matcher = preparedRules.substringMatcher;
  const originalBody = originalComment.body ?? "";
  if (matcher !== null) {
    const lowercaseBody = preparedRules.needsLowercase
      ? originalBody.toLowerCase()
      : undefined;
    matcher.matchInto(originalBody, lowercaseBody, (ruleIdx) => {
      if (candidateMarks[ruleIdx] !== epoch) {
        candidateMarks[ruleIdx] = epoch;
        hitIndexes.push(ruleIdx);
      }
    });
  }

  if (hitIndexes.length > 1) {
    hitIndexes.sort((a, b) => a - b);
  }

  const allRules = preparedRules.rules;

  // Pass 1: 免除パス (Lean 4 `exemptionPassOpt_eq_spec` / `exemptionPass_filter_eq` 証明済み)
  if (hasExemptionWork) {
    const unindexed = threadContext.activeUnindexedExemptions;
    const eligibleExemption = threadContext.eligibleExemptionBitmap;
    let u = 0;
    let h = 0;
    const uLen = unindexed.length;
    const hLen = hitIndexes.length;

    while (u < uLen || h < hLen) {
      let preparedRule: PreparedJsonRule;
      if (u < uLen && (h >= hLen || unindexed[u].index < hitIndexes[h])) {
        preparedRule = unindexed[u++];
      } else {
        const idx = hitIndexes[h++];
        if (eligibleExemption[idx] === 0) {
          continue;
        }
        preparedRule = allRules[idx];
      }

      const normalizedCond = preparedRule.normalizedNicoruCond;
      if (
        normalizedCond &&
        !doesNicoruConditionMatch(normalizedCond, numericNicoruCount)
      ) {
        continue;
      }

      if (
        !doesPreparedRuleTargetCommentFast(
          preparedRule,
          originalBody,
          userRuleMarks,
          candidateMarks,
          epoch,
          regexCache,
        )
      ) {
        continue;
      }

      if (preparedRule.rule.action.type === "unspecified" && normalizedCond) {
        collectRuleLog(logCollector, originalComment, preparedRule.rule, false);
        return processedComment;
      }
    }
  }

  // Pass 2: 評価パス (Lean 4 `evalPassLoopOpt_eq_spec` / `evalPassLoop_filter_eq` 証明済み)
  let ruleApplied = false;
  let shouldHideComment = false;
  let hasIncludeNicoruRule = false;
  let includeNicoruRuleMatched = false;

  if (hasEvaluationWork) {
    const unindexed = threadContext.activeUnindexedEvaluations;
    const eligibleEvaluation = threadContext.eligibleEvaluationBitmap;
    let u = 0;
    let h = 0;
    const uLen = unindexed.length;
    const hLen = hitIndexes.length;

    while (u < uLen || h < hLen) {
      let preparedRule: PreparedJsonRule;
      if (u < uLen && (h >= hLen || unindexed[u].index < hitIndexes[h])) {
        preparedRule = unindexed[u++];
      } else {
        const idx = hitIndexes[h++];
        if (eligibleEvaluation[idx] === 0) {
          continue;
        }
        preparedRule = allRules[idx];
      }

      const rule = preparedRule.rule;
      const normalizedCond = preparedRule.normalizedNicoruCond;

      if (rule.action.type === "unspecified") {
        if (normalizedCond && normalizedCond.mode === "include") {
          if (
            !doesPreparedRuleTargetCommentFast(
              preparedRule,
              originalBody,
              userRuleMarks,
              candidateMarks,
              epoch,
              regexCache,
            )
          ) {
            continue;
          }
          hasIncludeNicoruRule = true;
          if (doesNicoruConditionMatch(normalizedCond, numericNicoruCount)) {
            includeNicoruRuleMatched = true;
            collectRuleLog(logCollector, originalComment, rule, false);
          }
        }
        continue;
      }

      // hide / replace は O(1) の nicoru 条件を正規表現より先に短絡評価
      if (
        normalizedCond &&
        !evaluateNicoruConditionNumeric(normalizedCond, numericNicoruCount)
      ) {
        continue;
      }

      if (
        !doesPreparedRuleTargetCommentFast(
          preparedRule,
          originalBody,
          userRuleMarks,
          candidateMarks,
          epoch,
          regexCache,
        )
      ) {
        continue;
      }

      ruleApplied = true;

      const actionResult = executeAction(
        rule.action,
        processedComment.body,
        rule,
        preparedRule.compiledRegex ??
          getRegex(regexCache, rule.pattern ?? "", rule.flags || "gi"),
      );

      collectRuleLog(
        logCollector,
        originalComment,
        rule,
        actionResult.type === "hide",
      );

      if (actionResult.type === "hide") {
        shouldHideComment = true;
        break;
      }

      if (
        actionResult.type === "replace" &&
        actionResult.newText !== undefined
      ) {
        processedComment.body = actionResult.newText;
      }
    }
  }

  if (shouldHideComment) {
    return null;
  }

  const shouldApplyCommandSettings = hasIncludeNicoruRule
    ? includeNicoruRuleMatched
    : true;

  if (shouldApplyCommandSettings) {
    processedComment.commands = applyForkCommandSettings(
      processedComment.commands,
      commandPolicy,
    );
  }

  if (ruleApplied) {
    processedComment.body = sanitizeCommentBody(processedComment.body);
  }

  return processedComment;
}

function doesPreparedRuleTargetCommentFast(
  preparedRule: PreparedJsonRule,
  originalBody: string,
  userRuleMarks: Uint32Array,
  candidateMarks: Uint32Array,
  epoch: number,
  regexCache: Map<string, RegExp>,
): boolean {
  if (preparedRule.isUserRule) {
    return userRuleMarks[preparedRule.index] === epoch;
  }

  const rule = preparedRule.rule;
  if (!rule.pattern) {
    return false;
  }

  if (
    preparedRule.hasCandidatePrefilter &&
    candidateMarks[preparedRule.index] !== epoch
  ) {
    return false;
  }

  if (preparedRule.literalMatchIsFinal) {
    return true;
  }

  const reusableRegex =
    preparedRule.compiledRegex ??
    getRegex(regexCache, rule.pattern, rule.flags || "gi");
  resetRegexLastIndex(reusableRegex);

  const matched = reusableRegex.test(originalBody);
  resetRegexLastIndex(reusableRegex);

  return matched;
}

function buildJsonThreadContext(
  comments: CF2Comment[],
  preparedRules: PreparedJsonRuleSet,
): JsonThreadProcessingContext {
  const nicoruStats = computeThreadNicoruStats(comments);
  const nicoruIneligibleRuleIndexes = new Set<number>();
  const ruleCount = preparedRules.rules.length;
  const eligibleExemptionBitmap = new Uint8Array(ruleCount);
  const eligibleEvaluationBitmap = new Uint8Array(ruleCount);
  const activeUnindexedExemptions: PreparedJsonRule[] = [];
  const activeUnindexedEvaluations: PreparedJsonRule[] = [];
  const hasMatcher = preparedRules.substringMatcher !== null;
  let hasAnyEligibleExemption = false;
  let hasAnyEligibleEvaluation = false;

  for (const preparedRule of preparedRules.exemptionRules) {
    const normalized = preparedRule.normalizedNicoruCond;
    if (!normalized) {
      continue;
    }
    const { canBeMet } = evaluateNicoruPossibility(normalized, nicoruStats);
    if (!canBeMet) {
      nicoruIneligibleRuleIndexes.add(preparedRule.index);
      continue;
    }
    eligibleExemptionBitmap[preparedRule.index] = 1;
    hasAnyEligibleExemption = true;
    const isIndexed =
      preparedRule.isUserRule ||
      (hasMatcher && preparedRule.hasCandidatePrefilter);
    if (!isIndexed) {
      activeUnindexedExemptions.push(preparedRule);
    }
  }

  for (const preparedRule of preparedRules.evaluationRules) {
    const normalized = preparedRule.normalizedNicoruCond;
    const isUnspecified = preparedRule.rule.action.type === "unspecified";
    if (normalized && !isUnspecified) {
      const { canBeMet, canBeUnmet } = evaluateNicoruPossibility(
        normalized,
        nicoruStats,
      );
      const shouldInclude =
        normalized.mode === "include" ? canBeMet : canBeUnmet;
      if (!shouldInclude) {
        nicoruIneligibleRuleIndexes.add(preparedRule.index);
        continue;
      }
    }
    eligibleEvaluationBitmap[preparedRule.index] = 1;
    hasAnyEligibleEvaluation = true;
    const isIndexed =
      preparedRule.isUserRule ||
      (hasMatcher && preparedRule.hasCandidatePrefilter);
    if (!isIndexed) {
      activeUnindexedEvaluations.push(preparedRule);
    }
  }

  return {
    nicoruStats,
    nicoruIneligibleRuleIndexes,
    eligibleExemptionBitmap,
    eligibleEvaluationBitmap,
    activeUnindexedExemptions,
    activeUnindexedEvaluations,
    hasAnyEligibleExemption,
    hasAnyEligibleEvaluation,
    candidateMarks: new Uint32Array(ruleCount),
    userRuleMarks: new Uint32Array(ruleCount),
    markEpoch: 0,
    hitIndexesScratch: [],
  };
}

function checkSmidCondition(
  smids: string[],
  currentSmid: string | null,
): boolean {
  if (smids.includes("ALL")) {
    return true;
  }

  return currentSmid ? smids.includes(currentSmid) : false;
}

function executeAction(
  action: Action,
  text: string,
  rule: NgRuleJson,
  compiledRegex: RegExp,
): { type: "hide" | "replace" | "none"; newText?: string } {
  if (action.type === "hide") {
    return { type: "hide" };
  }

  if (action.type === "replace" && rule.pattern) {
    const regex = compiledRegex;
    resetRegexLastIndex(regex);
    const newText = text.replace(regex, action.replacement);
    resetRegexLastIndex(regex);
    return { type: "replace", newText };
  }

  return { type: "none" };
}

function applyForkCommandSettings(
  commands: string[],
  commandPolicy: ForkCommandPolicy,
): string[] {
  const sanitizedCommands = sanitizeCommentCommands(commands);
  const existingCommands = commandPolicy.clearExistingCommands
    ? []
    : sanitizedCommands;
  return enforceCommandSettings(existingCommands, commandPolicy.forcedCommands);
}

interface ForkCommandPolicy {
  forcedCommands: string[];
  clearExistingCommands: boolean;
}

function prepareForkCommandPolicy(
  threadFork: ForkType,
  settings: Settings | null | undefined,
): ForkCommandPolicy {
  return {
    forcedCommands: getForcedCommandsForFork(
      threadFork,
      settings?.commandSettings ?? null,
    ),
    clearExistingCommands: settings?.clearExistingCommands === true,
  };
}

function collectRuleLog(
  logCollector: JsonRuleMatchEvent[] | null,
  comment: CF2Comment,
  rule: NgRuleJson,
  hidden: boolean,
): void {
  logCollector?.push({ comment, rule, hidden });
}

function canUseLiteralMatchAsFinal(pattern: string, flags: string): boolean {
  if (flags.includes("y")) {
    return false;
  }

  return canUsePlainLiteralPrefilter(pattern, flags);
}

function resetRegexLastIndex(regex: RegExp): void {
  if (regex.global || regex.sticky) {
    regex.lastIndex = 0;
  }
}

function getForcedCommandsForFork(
  threadFork: ForkType,
  commandSettings: CommandSettings | null,
): string[] {
  if (!commandSettings) {
    return [];
  }

  let configuredCommands: readonly string[];

  switch (threadFork) {
    case CONSTANTS.FORK_TYPES.OWNER:
      configuredCommands = commandSettings.owner;
      break;
    case CONSTANTS.FORK_TYPES.MAIN:
      configuredCommands = commandSettings.main;
      break;
    case CONSTANTS.FORK_TYPES.EASY:
      configuredCommands = commandSettings.easy;
      break;
    default:
      configuredCommands = [];
      break;
  }

  return sanitizeCommentCommands([...configuredCommands]);
}

function normalizeCommands(
  commands: string | string[] | null | undefined,
): string[] {
  if (!commands) {
    return [];
  }

  if (Array.isArray(commands)) {
    return commands
      .filter((cmd) => cmd !== null && cmd !== undefined && cmd !== "")
      .map((cmd) => String(cmd).trim())
      .filter((cmd) => cmd.length > 0);
  }

  if (typeof commands === "string") {
    return commands
      .trim()
      .split(/\s+/)
      .filter((cmd) => cmd.length > 0);
  }

  return [];
}

function getRegex(
  cache: Map<string, RegExp>,
  pattern: string,
  flags: string,
): RegExp {
  const cacheKey = `${pattern}:::${flags}`;

  if (cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  const regex = new RegExp(pattern, flags);
  cache.set(cacheKey, regex);
  return regex;
}

export { chunkThreads };

/**
 * Worker や繰り返し実行で rules / currentSmid が変わらない間の
 * prepareJsonRules 再計算を避けるためのキャッシュ。
 */
export class PreparedJsonRuleCache {
  private cachedRulesRef: NgRuleJson[] | null = null;
  private cachedSignature: string | null = null;
  private cachedSmid: string | null = null;
  private cachedRegexCache: Map<string, RegExp> = new Map();
  private cachedPreparedRules: PreparedJsonRuleSet | null = null;

  public getOrPrepare(
    rules: NgRuleJson[],
    currentSmid: string | null,
  ): {
    preparedRules: PreparedJsonRuleSet;
    regexCache: Map<string, RegExp>;
    cacheHit: boolean;
  } {
    // Lean 4 `ref_cache_sound`: 同一配列参照かつ SMID 一致時は JSON.stringify を省略し O(1) ヒット
    if (
      this.cachedPreparedRules !== null &&
      this.cachedRulesRef === rules &&
      this.cachedSmid === currentSmid
    ) {
      return {
        preparedRules: this.cachedPreparedRules,
        regexCache: this.cachedRegexCache,
        cacheHit: true,
      };
    }

    const signature = JSON.stringify(rules);
    if (
      this.cachedPreparedRules !== null &&
      this.cachedSignature === signature &&
      this.cachedSmid === currentSmid
    ) {
      this.cachedRulesRef = rules;
      return {
        preparedRules: this.cachedPreparedRules,
        regexCache: this.cachedRegexCache,
        cacheHit: true,
      };
    }

    const regexCache = new Map<string, RegExp>();
    const preparedRules = prepareJsonRules(rules, currentSmid, regexCache);
    this.cachedRulesRef = rules;
    this.cachedSignature = signature;
    this.cachedSmid = currentSmid;
    this.cachedRegexCache = regexCache;
    this.cachedPreparedRules = preparedRules;

    return {
      preparedRules,
      regexCache,
      cacheHit: false,
    };
  }
}
