/**
 * コメントフィルター高速化用の簡易インデックスユーティリティ。
 * 複数のリテラルパターンを一括検索できる Aho–Corasick 実装と
 * 正規表現が純粋なリテラルかどうかを判定するヘルパー関数を提供する。
 */

interface AhoCorasickNode {
  transitions: Map<number, number>;
  failure: number;
  outputs: number[];
}

class AhoCorasickMachine {
  private nodes: AhoCorasickNode[] = [];
  private built = false;

  constructor() {
    this.nodes.push(this.createNode());
  }

  private createNode(): AhoCorasickNode {
    return {
      transitions: new Map(),
      failure: 0,
      outputs: [],
    };
  }

  public add(pattern: string, outputId: number): void {
    if (this.built) {
      throw new Error("AhoCorasickMachine cannot add pattern after build().");
    }

    let nodeIndex = 0;
    for (let i = 0; i < pattern.length; i += 1) {
      const code = pattern.charCodeAt(i);
      const node = this.nodes[nodeIndex];
      const nextIndex = node.transitions.get(code);
      if (nextIndex !== undefined) {
        nodeIndex = nextIndex;
      } else {
        const newIndex = this.nodes.length;
        node.transitions.set(code, newIndex);
        this.nodes.push(this.createNode());
        nodeIndex = newIndex;
      }
    }

    this.nodes[nodeIndex].outputs.push(outputId);
  }

  public build(): void {
    if (this.built) {
      return;
    }

    const queue: number[] = [];
    let head = 0;

    // 1コード単位遷移を初期化
    for (const [, nextIndex] of this.nodes[0].transitions.entries()) {
      this.nodes[nextIndex].failure = 0;
      queue.push(nextIndex);
    }

    // BFS で failure link を張る
    while (head < queue.length) {
      const current = queue[head++];
      const currentNode = this.nodes[current];

      for (const [code, nextIndex] of currentNode.transitions.entries()) {
        queue.push(nextIndex);

        let failure = currentNode.failure;
        while (failure !== 0 && !this.nodes[failure].transitions.has(code)) {
          failure = this.nodes[failure].failure;
        }

        const fallback = this.nodes[failure].transitions.get(code);
        this.nodes[nextIndex].failure = fallback !== undefined ? fallback : 0;
        const failureOutputs =
          this.nodes[this.nodes[nextIndex].failure].outputs;
        if (failureOutputs.length > 0) {
          this.nodes[nextIndex].outputs.push(...failureOutputs);
        }
      }
    }

    this.built = true;
  }

  public searchForEach(
    text: string,
    onOutput: (outputId: number) => void,
  ): void {
    if (!this.built) {
      throw new Error("AhoCorasickMachine must call build() before search().");
    }

    const nodes = this.nodes;
    let nodeIndex = 0;

    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      let nextIndex = nodes[nodeIndex].transitions.get(code);
      while (nextIndex === undefined && nodeIndex !== 0) {
        nodeIndex = nodes[nodeIndex].failure;
        nextIndex = nodes[nodeIndex].transitions.get(code);
      }

      if (nextIndex !== undefined) {
        nodeIndex = nextIndex;
      }

      const outputs = nodes[nodeIndex].outputs;
      if (outputs.length > 0) {
        for (let j = 0; j < outputs.length; j += 1) {
          onOutput(outputs[j]);
        }
      }
    }
  }

  public search(text: string): number[] {
    const results: number[] = [];
    this.searchForEach(text, (outputId) => {
      results.push(outputId);
    });
    return results;
  }

  public hasPatterns(): boolean {
    return this.nodes.length > 1;
  }
}

interface PatternEntry {
  pattern: string;
  outputId: number;
}

/**
 * 大文字小文字を区別するパターンと区別しないパターンを別々のトライで管理する。
 * 返り値は重複排除済みのルールインデックスリスト。
 */
export class SubstringMatcher {
  private caseSensitivePatterns: PatternEntry[] = [];
  private caseSensitiveOutputs: number[][] = [];
  private caseSensitiveIds = new Map<string, number>();
  private caseSensitiveMachine: AhoCorasickMachine | null = null;

  private caseInsensitivePatterns: PatternEntry[] = [];
  private caseInsensitiveOutputs: number[][] = [];
  private caseInsensitiveIds = new Map<string, number>();
  private caseInsensitiveMachine: AhoCorasickMachine | null = null;

  add(pattern: string, ruleIndex: number, caseSensitive: boolean): void {
    if (caseSensitive) {
      const existing = this.caseSensitiveIds.get(pattern);
      if (existing !== undefined) {
        this.caseSensitiveOutputs[existing].push(ruleIndex);
        return;
      }

      const outputId = this.caseSensitiveOutputs.length;
      this.caseSensitiveIds.set(pattern, outputId);
      this.caseSensitivePatterns.push({ pattern, outputId });
      this.caseSensitiveOutputs.push([ruleIndex]);
    } else {
      const normalized = pattern.toLowerCase();
      const existing = this.caseInsensitiveIds.get(normalized);
      if (existing !== undefined) {
        this.caseInsensitiveOutputs[existing].push(ruleIndex);
        return;
      }

      const outputId = this.caseInsensitiveOutputs.length;
      this.caseInsensitiveIds.set(normalized, outputId);
      this.caseInsensitivePatterns.push({ pattern: normalized, outputId });
      this.caseInsensitiveOutputs.push([ruleIndex]);
    }
  }

  build(): void {
    if (this.caseSensitivePatterns.length > 0) {
      this.caseSensitiveMachine = new AhoCorasickMachine();
      for (const { pattern, outputId } of this.caseSensitivePatterns) {
        this.caseSensitiveMachine.add(pattern, outputId);
      }
      this.caseSensitiveMachine.build();
    }

    if (this.caseInsensitivePatterns.length > 0) {
      this.caseInsensitiveMachine = new AhoCorasickMachine();
      for (const { pattern, outputId } of this.caseInsensitivePatterns) {
        this.caseInsensitiveMachine.add(pattern, outputId);
      }
      this.caseInsensitiveMachine.build();
    }
  }

  match(text: string, lowercaseText?: string): number[] {
    return Array.from(this.matchSet(text, lowercaseText));
  }

  matchSet(text: string, lowercaseText?: string): Set<number> {
    const resultSet = new Set<number>();
    this.matchInto(text, lowercaseText, (ruleIndex) => {
      resultSet.add(ruleIndex);
    });
    return resultSet;
  }

  matchInto(
    text: string,
    lowercaseText: string | undefined,
    onRuleIndex: (ruleIndex: number) => void,
  ): void {
    if (this.caseSensitiveMachine) {
      const outputs = this.caseSensitiveOutputs;
      this.caseSensitiveMachine.searchForEach(text, (outputId) => {
        const ruleIndexes = outputs[outputId];
        for (let i = 0; i < ruleIndexes.length; i += 1) {
          onRuleIndex(ruleIndexes[i]);
        }
      });
    }

    if (this.caseInsensitiveMachine) {
      const haystack = lowercaseText ?? text.toLowerCase();
      const outputs = this.caseInsensitiveOutputs;
      this.caseInsensitiveMachine.searchForEach(haystack, (outputId) => {
        const ruleIndexes = outputs[outputId];
        for (let i = 0; i < ruleIndexes.length; i += 1) {
          onRuleIndex(ruleIndexes[i]);
        }
      });
    }
  }

  hasPatterns(): boolean {
    return Boolean(
      (this.caseSensitiveMachine && this.caseSensitiveMachine.hasPatterns()) ||
      (this.caseInsensitiveMachine &&
        this.caseInsensitiveMachine.hasPatterns()),
    );
  }

  needsLowercaseText(): boolean {
    return this.caseInsensitiveMachine !== null;
  }
}

// 正規表現でメタ文字を含むかどうかを簡易的にチェックするための正規表現。
const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/;

/**
 * 正規表現パターンが純粋なリテラル（メタ文字を含まない）かを判定する。
 */
export function isPlainLiteralPattern(pattern: string): boolean {
  return !REGEX_META_CHARS.test(pattern);
}
