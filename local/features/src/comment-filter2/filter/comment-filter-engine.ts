import { CONSTANTS } from "@/comment-filter2/utils/constants";
import {
  sanitizeCommentBody,
  sanitizeCommentCommands,
} from "@/comment-filter2/utils/sanitizer";
import {
  CF2Comment,
  CF2Thread,
  NGWordRule,
  Settings,
} from "@/types/filter-types";
import {
  SubstringMatcher,
  isPlainLiteralPattern,
} from "@/comment-filter2/filter/rule-indexer";
import {
  canUsePlainLiteralPrefilter,
  extractRequiredLiteralTokens,
  selectRequiredTokens,
  type RequiredTokenRuleCandidate,
} from "@/comment-filter2/filter/required-token-extractor";
import {
  computeThreadNicoruStats,
  ThreadNicoruStats,
} from "@/comment-filter2/filter/thread-nicoru-stats";

export type ForkType = "main" | "easy" | "owner";

export interface PreparedRule {
  rule: NGWordRule;
  index: number;
  compiledRegex?: RegExp;
  isUserIdRule: boolean;
  hasCandidatePrefilter: boolean;
  requiredToken?: string;
  minRequiredNicoru?: number;
}

export interface PreparedRuleSet {
  rules: PreparedRule[];
  userIdRuleIndexes: Map<string, number[]>;
  substringMatcher: SubstringMatcher | null;
  needsLowercase: boolean;
}

export interface ThreadProcessingContext {
  nicoruStats: ThreadNicoruStats;
  nicoruIneligibleRuleIndexes: Set<number>;
  eligibleRuleBitmap: Uint8Array;
  activeUnindexedRules: PreparedRule[];
  hasAnyEligibleRule: boolean;
  candidateMarks: Uint32Array;
  userRuleMarks: Uint32Array;
  markEpoch: number;
  hitIndexesScratch: number[];
}

export interface RuleMatchLogEvent {
  comment: CF2Comment;
  rule: NGWordRule;
  ruleType: "regex" | "userId";
  hidden: boolean;
}

export interface FilterThreadArgs {
  thread: CF2Thread;
  preparedRules: PreparedRuleSet;
  settings: Settings | null | undefined;
  regexCache: Map<string, RegExp>;
  debugMode?: boolean;
}

export interface FilterThreadResult {
  comments: CF2Comment[];
  logs: RuleMatchLogEvent[];
}

export const COMMAND_TYPES = {
  COLOR: "color",
  POSITION: "position",
  FONT: "font",
  SIZE: "size",
  SPECIAL: "special",
} as const;

export const COMMAND_CATEGORIES = {
  [COMMAND_TYPES.COLOR]: [
    "white",
    "red",
    "pink",
    "orange",
    "yellow",
    "green",
    "cyan",
    "blue",
    "purple",
    "black",
    "white2",
    "red2",
    "pink2",
    "orange2",
    "yellow2",
    "green2",
    "cyan2",
    "blue2",
    "purple2",
    "black2",
  ],
  [COMMAND_TYPES.POSITION]: ["ue", "naka", "shita"],
  [COMMAND_TYPES.FONT]: ["gothic", "mincho", "defont"],
  [COMMAND_TYPES.SIZE]: ["big", "medium", "small"],
  [COMMAND_TYPES.SPECIAL]: [
    "invisible",
    "full",
    "patissier",
    "_live",
    "ender",
    "ca",
    "184",
  ],
} as const;

const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

const COMMAND_TYPE_BY_NAME: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [type, commands] of Object.entries(COMMAND_CATEGORIES)) {
    for (const command of commands) {
      map.set(command, type);
    }
  }
  return map;
})();

export function prepareRules(
  rules: NGWordRule[],
  currentSmid: string | null,
  regexCache: Map<string, RegExp>,
): PreparedRuleSet {
  const preparedRules: PreparedRule[] = [];
  const userIdRuleIndexes = new Map<string, number[]>();
  const substringMatcher = new SubstringMatcher();
  const requiredTokenCandidates: RequiredTokenRuleCandidate[] = [];
  let hasCandidatePatterns = false;

  for (const rule of rules) {
    if (!shouldApplyRule(rule, currentSmid)) {
      continue;
    }

    const index = preparedRules.length;
    const isValidUserRule = Boolean(rule.isUserIdRule && rule.userId);
    const preparedRule: PreparedRule = {
      rule,
      index,
      compiledRegex: undefined,
      isUserIdRule: isValidUserRule,
      hasCandidatePrefilter: false,
      minRequiredNicoru:
        typeof rule.nicoru === "number" ? rule.nicoru : undefined,
    };

    if (isValidUserRule && rule.userId) {
      const bucket = userIdRuleIndexes.get(rule.userId) ?? [];
      bucket.push(index);
      userIdRuleIndexes.set(rule.userId, bucket);
    }

    if (rule.regex) {
      const flags = rule.regexFlags || "gi";
      preparedRule.compiledRegex = getRegex(regexCache, rule.regex, flags);

      if (
        isPlainLiteralPattern(rule.regex) &&
        canUsePlainLiteralPrefilter(rule.regex, flags)
      ) {
        const isCaseSensitive = !flags.includes("i");
        substringMatcher.add(rule.regex, index, isCaseSensitive);
        preparedRule.hasCandidatePrefilter = true;
        hasCandidatePatterns = true;
      } else if (!isPlainLiteralPattern(rule.regex)) {
        const tokens = extractRequiredLiteralTokens(rule.regex, flags);
        if (tokens.length > 0) {
          requiredTokenCandidates.push({
            ruleIndex: index,
            tokens,
            caseSensitive: !flags.includes("i"),
          });
        }
      }
    }

    preparedRules.push(preparedRule);
  }

  const selectedRequiredTokens = selectRequiredTokens(requiredTokenCandidates);
  for (const candidate of requiredTokenCandidates) {
    const requiredToken = selectedRequiredTokens.get(candidate.ruleIndex);
    if (requiredToken === undefined) {
      continue;
    }
    const preparedRule = preparedRules[candidate.ruleIndex];
    preparedRule.hasCandidatePrefilter = true;
    preparedRule.requiredToken = requiredToken;
    substringMatcher.add(
      requiredToken,
      candidate.ruleIndex,
      candidate.caseSensitive,
    );
    hasCandidatePatterns = true;
  }

  if (hasCandidatePatterns) {
    substringMatcher.build();
  }

  return {
    rules: preparedRules,
    userIdRuleIndexes,
    substringMatcher: hasCandidatePatterns ? substringMatcher : null,
    needsLowercase: hasCandidatePatterns
      ? substringMatcher.needsLowercaseText()
      : false,
  };
}

export function filterThread({
  thread,
  preparedRules,
  settings,
  regexCache,
  debugMode,
}: FilterThreadArgs): FilterThreadResult {
  const logs: RuleMatchLogEvent[] = [];
  const threadContext = buildThreadProcessingContext(
    thread.comments,
    preparedRules,
  );
  const commandPolicy = prepareLegacyForkCommandPolicy(thread.fork, settings);

  const comments: CF2Comment[] = [];
  const sourceComments = thread.comments;
  for (let i = 0; i < sourceComments.length; i += 1) {
    const processed = applyRulesToComment({
      originalComment: sourceComments[i],
      preparedRules,
      threadContext,
      threadFork: thread.fork,
      commandPolicy,
      regexCache,
      debugMode: Boolean(debugMode),
      logCollector: logs,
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

export function addOrReplaceCommand(
  commands: string[],
  newCommand: string,
): string[] {
  if (!Array.isArray(commands)) {
    commands = [];
  }

  const commandType = getCommandType(newCommand);
  if (!commandType) {
    if (!commands.includes(newCommand)) {
      return [...commands, newCommand];
    }
    return commands;
  }

  const filteredCommands = commands.filter(
    (cmd) => !isCommandOfType(cmd, commandType),
  );
  return [...filteredCommands, newCommand];
}

export function addOrReplaceCommands(
  commands: string[],
  newCommands: string[],
): string[] {
  let result = commands;

  for (const newCommand of newCommands) {
    result = addOrReplaceCommand(result, newCommand);
  }

  return result;
}

export function enforceCommandSettings(
  existingCommands: string[],
  forcedCommands: readonly string[],
): string[] {
  if (forcedCommands.length === 0) {
    return existingCommands;
  }

  // Lean 4 `enforce_batch_opt_singleton_eq_spec` に基づく O(K + F) 1パス適用
  // 同一カテゴリ/同名コマンドが forcedCommands 内で重複する場合は後勝ちを保持
  const forcedTypes = new Set<string>();
  const forcedPlainLower = new Set<string>();
  const dedupedForcedReversed: string[] = [];

  for (let i = forcedCommands.length - 1; i >= 0; i -= 1) {
    const forcedCommand = forcedCommands[i];
    const commandType = getCommandType(forcedCommand);
    if (commandType !== null) {
      if (!forcedTypes.has(commandType)) {
        forcedTypes.add(commandType);
        dedupedForcedReversed.push(forcedCommand);
      }
    } else {
      const lowered = forcedCommand.toLowerCase();
      if (!forcedPlainLower.has(lowered)) {
        forcedPlainLower.add(lowered);
        dedupedForcedReversed.push(forcedCommand);
      }
    }
  }

  const merged: string[] = [];
  for (let i = 0; i < existingCommands.length; i += 1) {
    const existing = existingCommands[i];
    const existingType = getCommandType(existing);
    if (existingType !== null) {
      if (!forcedTypes.has(existingType)) {
        merged.push(existing);
      }
    } else if (!forcedPlainLower.has(existing.toLowerCase())) {
      merged.push(existing);
    }
  }

  for (let i = dedupedForcedReversed.length - 1; i >= 0; i -= 1) {
    merged.push(dedupedForcedReversed[i]);
  }

  return sanitizeCommentCommands(merged);
}

export function getCommandsOfType(
  commands: string[],
  commandType: string,
): string[] {
  return commands.filter((cmd) => isCommandOfType(cmd, commandType));
}

export function removeCommandsOfType(
  commands: string[],
  commandType: string,
): string[] {
  return commands.filter((cmd) => !isCommandOfType(cmd, commandType));
}

export function isCommandOfType(command: string, commandType: string): boolean {
  return getCommandType(command) === commandType;
}

export function normalizeCommands(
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

function buildThreadProcessingContext(
  comments: CF2Comment[],
  preparedRules: PreparedRuleSet,
): ThreadProcessingContext {
  const nicoruStats = computeThreadNicoruStats(comments);
  const nicoruIneligibleRuleIndexes = new Set<number>();
  const ruleCount = preparedRules.rules.length;
  const eligibleRuleBitmap = new Uint8Array(ruleCount);
  const activeUnindexedRules: PreparedRule[] = [];
  const hasMatcher = preparedRules.substringMatcher !== null;
  let hasAnyEligibleRule = false;

  for (const preparedRule of preparedRules.rules) {
    if (
      typeof preparedRule.minRequiredNicoru === "number" &&
      nicoruStats.maxNicoru < preparedRule.minRequiredNicoru
    ) {
      nicoruIneligibleRuleIndexes.add(preparedRule.index);
      continue;
    }

    eligibleRuleBitmap[preparedRule.index] = 1;
    hasAnyEligibleRule = true;

    const isIndexed =
      preparedRule.isUserIdRule ||
      (hasMatcher && preparedRule.hasCandidatePrefilter);
    if (!isIndexed) {
      activeUnindexedRules.push(preparedRule);
    }
  }

  return {
    nicoruStats,
    nicoruIneligibleRuleIndexes,
    eligibleRuleBitmap,
    activeUnindexedRules,
    hasAnyEligibleRule,
    candidateMarks: new Uint32Array(ruleCount),
    userRuleMarks: new Uint32Array(ruleCount),
    markEpoch: 0,
    hitIndexesScratch: [],
  };
}

interface LegacyForkCommandPolicy {
  forcedCommands: string[];
  clearExistingCommands: boolean;
}

function prepareLegacyForkCommandPolicy(
  threadFork: ForkType,
  settings: Settings | null | undefined,
): LegacyForkCommandPolicy {
  return {
    forcedCommands: getForcedCommandsForFork(threadFork, settings),
    clearExistingCommands: settings?.clearExistingCommands === true,
  };
}

interface ApplyRulesOptions {
  originalComment: CF2Comment;
  preparedRules: PreparedRuleSet;
  threadContext: ThreadProcessingContext;
  threadFork: ForkType;
  commandPolicy: LegacyForkCommandPolicy;
  regexCache: Map<string, RegExp>;
  debugMode: boolean;
  logCollector: RuleMatchLogEvent[];
}

function applyRulesToComment({
  originalComment,
  preparedRules,
  threadContext,
  threadFork,
  commandPolicy,
  regexCache,
  debugMode,
  logCollector,
}: ApplyRulesOptions): CF2Comment | null {
  const processedComment: CF2Comment = { ...originalComment };

  processedComment.isPremium = true;
  processedComment.commands = normalizeCommands(processedComment.commands);

  let shouldHideComment = false;
  let ruleApplied = false;
  let hasEmptyNicoruRule = false;

  if (threadContext.hasAnyEligibleRule) {
    const matcher = preparedRules.substringMatcher;
    const candidateMarks = threadContext.candidateMarks;
    const userRuleMarks = threadContext.userRuleMarks;
    const hitIndexes = threadContext.hitIndexesScratch;
    const eligibleBitmap = threadContext.eligibleRuleBitmap;
    const allRules = preparedRules.rules;

    const userRuleIndexes = preparedRules.userIdRuleIndexes.get(
      originalComment.userId,
    );

    const collectCandidates = (): number => {
      const epoch = (threadContext.markEpoch += 1);
      hitIndexes.length = 0;

      if (userRuleIndexes !== undefined) {
        for (let i = 0; i < userRuleIndexes.length; i += 1) {
          const ruleIdx = userRuleIndexes[i];
          userRuleMarks[ruleIdx] = epoch;
          if (
            eligibleBitmap[ruleIdx] !== 0 &&
            candidateMarks[ruleIdx] !== epoch
          ) {
            candidateMarks[ruleIdx] = epoch;
            hitIndexes.push(ruleIdx);
          }
        }
      }

      if (matcher !== null) {
        const currentBody = processedComment.body ?? "";
        const lowercaseBody = preparedRules.needsLowercase
          ? currentBody.toLowerCase()
          : undefined;
        matcher.matchInto(currentBody, lowercaseBody, (ruleIdx) => {
          if (
            eligibleBitmap[ruleIdx] !== 0 &&
            candidateMarks[ruleIdx] !== epoch
          ) {
            candidateMarks[ruleIdx] = epoch;
            hitIndexes.push(ruleIdx);
          }
        });
      }

      if (hitIndexes.length > 1) {
        hitIndexes.sort((a, b) => a - b);
      }

      return epoch;
    };

    let epoch = collectCandidates();
    const unindexed = threadContext.activeUnindexedRules;
    const uLen = unindexed.length;
    let u = 0;
    let h = 0;

    // Lean 4 `legacy_engine_opt_eq_spec` 証明済み: 未索引ルール ∪ 候補ヒットを元 index 昇順で 2 ポインタマージ走査
    while (u < uLen || h < hitIndexes.length) {
      let preparedRule: PreparedRule;
      if (
        u < uLen &&
        (h >= hitIndexes.length || unindexed[u].index < hitIndexes[h])
      ) {
        preparedRule = unindexed[u++];
      } else {
        preparedRule = allRules[hitIndexes[h++]];
      }

      const rule = preparedRule.rule;

      if (preparedRule.isUserIdRule) {
        if (userRuleMarks[preparedRule.index] !== epoch) {
          continue;
        }

        if (!checkNicoruRule(rule, originalComment.nicoruCount)) {
          continue;
        }

        if (!rule.userId || !checkUserIdRule(rule, originalComment.userId)) {
          continue;
        }

        ruleApplied = true;
        const isHidden = rule.nicoru === "EMPTY";
        logCollector.push({
          comment: originalComment,
          rule,
          ruleType: "userId",
          hidden: isHidden,
        });

        if (rule.nicoru === "EMPTY") {
          hasEmptyNicoruRule = true;
          shouldHideComment = true;
        }

        continue;
      }

      if (
        preparedRule.hasCandidatePrefilter &&
        candidateMarks[preparedRule.index] !== epoch
      ) {
        continue;
      }

      if (!checkNicoruRule(rule, originalComment.nicoruCount)) {
        continue;
      }

      if (!rule.regex) {
        continue;
      }

      const result = applyRegexRule(
        processedComment.body ?? "",
        rule,
        regexCache,
        preparedRule.compiledRegex,
      );

      if (!result.matched) {
        continue;
      }

      ruleApplied = true;
      logCollector.push({
        comment: originalComment,
        rule,
        ruleType: "regex",
        hidden: result.shouldHide,
      });

      if (result.shouldHide) {
        if (rule.nicoru === "EMPTY") {
          hasEmptyNicoruRule = true;
          shouldHideComment = true;
        }
      } else {
        processedComment.body = result.replacedText;
        if (rule.nicoru === "EMPTY") {
          hasEmptyNicoruRule = true;
        }
        if (matcher !== null) {
          const currentIndex = preparedRule.index;
          epoch = collectCandidates();
          // 既に走査済みの index 以下をスキップし、currentIndex より大きい最初の候補へ h を再配置
          let lo = 0;
          let hi = hitIndexes.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (hitIndexes[mid] <= currentIndex) {
              lo = mid + 1;
            } else {
              hi = mid;
            }
          }
          h = lo;
        }
      }
    }
  }

  if (shouldHideComment) {
    if (debugMode && Math.random() < 0.1) {
      // sampling log removed in engine context
    }

    return null;
  }

  if (
    threadFork === CONSTANTS.FORK_TYPES.EASY ||
    threadFork === CONSTANTS.FORK_TYPES.MAIN ||
    threadFork === CONSTANTS.FORK_TYPES.OWNER
  ) {
    if (!ruleApplied || hasEmptyNicoruRule) {
      processedComment.commands = applyForkCommandSettings(
        processedComment.commands,
        commandPolicy,
      );
    }
  }

  if (ruleApplied) {
    processedComment.body = sanitizeCommentBody(processedComment.body);
  }

  return processedComment;
}

function shouldApplyRule(
  rule: NGWordRule,
  currentSmid: string | null,
): boolean {
  if (rule.smid === CONSTANTS.RULE_DEFAULTS.ALL_SMID) {
    return true;
  }

  return rule.smid === currentSmid;
}

function checkNicoruRule(
  rule: NGWordRule,
  commentNicoruCount: number,
): boolean {
  if (rule.nicoru === "EMPTY") {
    return true;
  }

  if (typeof rule.nicoru === "number") {
    return commentNicoruCount >= rule.nicoru;
  }

  return false;
}

function checkUserIdRule(rule: NGWordRule, commentUserId: string): boolean {
  if (!rule.userId) {
    return false;
  }

  return rule.userId === commentUserId;
}

function applyRegexRule(
  text: string,
  rule: NGWordRule,
  cache: Map<string, RegExp>,
  compiledRegex?: RegExp,
): {
  matched: boolean;
  shouldHide: boolean;
  replacedText: string;
} {
  if (!rule.regex) {
    return {
      matched: false,
      shouldHide: false,
      replacedText: text,
    };
  }

  const regex =
    compiledRegex ?? getRegex(cache, rule.regex, rule.regexFlags || "gi");
  const matched = regex.test(text);

  if (!matched) {
    if (regex.global) {
      regex.lastIndex = 0;
    }

    return {
      matched: false,
      shouldHide: false,
      replacedText: text,
    };
  }

  if (regex.global) {
    regex.lastIndex = 0;
  }

  const shouldHide = rule.replace === CONSTANTS.RULE_DEFAULTS.EMPTY_REPLACE;
  const replacedText = shouldHide
    ? text
    : text.replace(regex, rule.replace || "");

  if (regex.global) {
    regex.lastIndex = 0;
  }

  return {
    matched: true,
    shouldHide,
    replacedText,
  };
}

function getRegex(
  cache: Map<string, RegExp>,
  pattern: string,
  flags: string = "gi",
): RegExp {
  const cacheKey = `${pattern}:::${flags}`;

  if (cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  const regex = new RegExp(pattern, flags);
  cache.set(cacheKey, regex);
  return regex;
}

function getCommandType(command: string): string | null {
  if (
    command.length === 7 &&
    command.charCodeAt(0) === 35 &&
    HEX_COLOR_REGEX.test(command)
  ) {
    return COMMAND_TYPES.COLOR;
  }

  return COMMAND_TYPE_BY_NAME.get(command.toLowerCase()) ?? null;
}

function applyForkCommandSettings(
  commands: string[],
  commandPolicy: LegacyForkCommandPolicy,
): string[] {
  const sanitizedCommands = sanitizeCommentCommands(commands);
  const existingCommands = commandPolicy.clearExistingCommands
    ? []
    : sanitizedCommands;
  return enforceCommandSettings(existingCommands, commandPolicy.forcedCommands);
}

function getForcedCommandsForFork(
  threadFork: ForkType,
  settings: Settings | null | undefined,
): string[] {
  const commandSettings = settings?.commandSettings;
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

export function chunkThreads(
  threads: CF2Thread[],
  chunkSize: number,
): CF2Thread[][] {
  if (chunkSize <= 0) {
    return [threads];
  }

  const result: CF2Thread[][] = [];
  for (let i = 0; i < threads.length; i += chunkSize) {
    result.push(threads.slice(i, i + chunkSize));
  }
  return result;
}

/**
 * Worker や繰り返し実行で rules / currentSmid が変わらない間の
 * prepareRules 再計算を避けるためのキャッシュ。
 */
export class PreparedRuleCache {
  private cachedRulesRef: NGWordRule[] | null = null;
  private cachedSignature: string | null = null;
  private cachedSmid: string | null = null;
  private cachedRegexCache: Map<string, RegExp> = new Map();
  private cachedPreparedRules: PreparedRuleSet | null = null;

  public getOrPrepare(
    rules: NGWordRule[],
    currentSmid: string | null,
  ): {
    preparedRules: PreparedRuleSet;
    regexCache: Map<string, RegExp>;
    cacheHit: boolean;
  } {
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
    const preparedRules = prepareRules(rules, currentSmid, regexCache);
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

  public clear(): void {
    this.cachedRulesRef = null;
    this.cachedSignature = null;
    this.cachedSmid = null;
    this.cachedRegexCache.clear();
    this.cachedPreparedRules = null;
  }
}
