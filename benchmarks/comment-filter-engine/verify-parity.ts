import {
  filterJsonThread,
  prepareJsonRules,
} from "../../local/features/src/comment-filter2/filter/json-comment-filter-engine";
import type {
  CF2Comment,
  CF2Thread,
  NgRuleJson,
  Settings,
} from "../../local/features/src/types/filter-types";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const FNV_MASK = 0xffffffffffffffffn;

interface ParityCase {
  name: string;
  currentSmid: string;
  settings: Settings;
  rules: NgRuleJson[];
  thread: CF2Thread;
}

interface RunnerOutput {
  lang: string;
  kept: number;
  digest: string;
}

const benchDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(benchDir, "..", "..");
const buildDir = join(repoRoot, ".sandbox-tmp", "comment-filter-engine");
const parityDir = join(buildDir, "parity");
const nodeBundle = join(buildDir, "node-runner.mjs");
const scriptcExe = join(buildDir, "engine-scriptc.exe");

mkdirSync(parityDir, { recursive: true });

function fnv1aUpdate(h: bigint, bytes: Uint8Array): bigint {
  for (let i = 0; i < bytes.length; i += 1) {
    h = ((h ^ BigInt(bytes[i])) * FNV_PRIME) & FNV_MASK;
  }
  return h;
}

function computeCommentsDigest(comments: readonly CF2Comment[]): string {
  const enc = new TextEncoder();
  let h = FNV_OFFSET;
  for (let i = 0; i < comments.length; i += 1) {
    const c = comments[i];
    h = fnv1aUpdate(h, enc.encode(`${c.id}|${c.body}`));
    for (let j = 0; j < c.commands.length; j += 1) {
      h = fnv1aUpdate(h, enc.encode(`,${c.commands[j]}`));
    }
    h = fnv1aUpdate(h, enc.encode("\n"));
  }
  return h.toString(16).padStart(16, "0");
}

function makeComment(
  idx: number,
  overrides: Partial<CF2Comment> = {},
): CF2Comment {
  return {
    id: String(idx),
    no: idx,
    vposMs: idx * 100,
    body: `テストコメント ${idx}`,
    commands: ["184", "medium", "white"],
    userId: `user-${idx % 10}`,
    isPremium: false,
    score: 0,
    postedAt: "2026-01-01T00:00:00.000Z",
    nicoruCount: 0,
    nicoruId: null,
    source: "main",
    isMyPost: false,
    ...overrides,
  };
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    debugMode: false,
    isEnabled: true,
    clearExistingCommands: false,
    commandSettings: { owner: [], main: [], easy: [], normal: [] },
    ...overrides,
  };
}

function buildEdgeCases(): ParityCase[] {
  return [
    {
      name: "edge-empty-thread-and-rules",
      currentSmid: "sm9",
      settings: makeSettings(),
      rules: [],
      thread: { id: "t-empty", fork: "main", commentCount: 0, comments: [] },
    },
    {
      name: "edge-disabled-and-smid-mismatch",
      currentSmid: "sm9",
      settings: makeSettings(),
      rules: [
        {
          enabled: false,
          pattern: "消える",
          flags: "g",
          action: { type: "hide" },
          smid: ["ALL"],
        },
        {
          pattern: "消える",
          flags: "g",
          action: { type: "hide" },
          smid: ["sm10"],
        },
      ],
      thread: {
        id: "t-smid",
        fork: "main",
        commentCount: 1,
        comments: [makeComment(1, { body: "消えるはずがない" })],
      },
    },
    {
      name: "edge-unspecified-include-nicoru-unmet",
      currentSmid: "sm9",
      settings: makeSettings({
        commandSettings: { owner: [], main: ["big"], easy: [], normal: [] },
      }),
      rules: [
        {
          pattern: "対象",
          flags: "gi",
          action: { type: "unspecified" },
          smid: ["ALL"],
          nicoru_cond: { op: ">=", value: 999, mode: "include" },
        },
      ],
      thread: {
        id: "t-unspec",
        fork: "main",
        commentCount: 2,
        comments: [
          makeComment(1, { body: "対象コメント", nicoruCount: 5 }),
          makeComment(2, { body: "通常コメント", nicoruCount: 5 }),
        ],
      },
    },
    {
      name: "edge-nicoru-all-ops-and-range",
      currentSmid: "sm9",
      settings: makeSettings(),
      rules: [
        {
          pattern: "op_eq",
          flags: "g",
          action: { type: "hide" },
          smid: ["ALL"],
          nicoru_cond: { op: "=", value: 5, mode: "include" },
        },
        {
          pattern: "op_gt",
          flags: "g",
          action: { type: "hide" },
          smid: ["ALL"],
          nicoru_cond: { op: ">", value: 5, mode: "include" },
        },
        {
          pattern: "op_lt",
          flags: "g",
          action: { type: "hide" },
          smid: ["ALL"],
          nicoru_cond: { op: "<", value: 5, mode: "include" },
        },
        {
          pattern: "op_range",
          flags: "g",
          action: { type: "hide" },
          smid: ["ALL"],
          nicoru_cond: { op: "range", value: [3, 7], mode: "exclude" },
        },
      ],
      thread: {
        id: "t-nicoru-ops",
        fork: "main",
        commentCount: 4,
        comments: [
          makeComment(1, { body: "op_eq", nicoruCount: 5 }),
          makeComment(2, { body: "op_gt", nicoruCount: 6 }),
          makeComment(3, { body: "op_lt", nicoruCount: 4 }),
          makeComment(4, { body: "op_range", nicoruCount: 5 }),
        ],
      },
    },
    {
      name: "edge-replace-chain-sanitize-unicode-and-commands",
      currentSmid: "sm9",
      settings: makeSettings({
        clearExistingCommands: false,
        commandSettings: {
          owner: [],
          main: ["small", "red", "shita", "mincho"],
          easy: [],
          normal: [],
        },
      }),
      rules: [
        {
          pattern: "foo",
          flags: "gi",
          action: { type: "replace", replacement: "bar" },
          smid: ["ALL"],
        },
        {
          pattern: "bar",
          flags: "g",
          action: { type: "replace", replacement: "<baz>" },
          smid: ["ALL"],
        },
      ],
      thread: {
        id: "t-replace",
        fork: "main",
        commentCount: 2,
        comments: [
          makeComment(1, {
            body: 'FOO "quote" & \'apos\' 😀✨',
            commands: ["184", "big", "blue", "ue", "gothic"],
          }),
          makeComment(2, {
            body: "保護FOO",
            commands: ["184"],
          }),
        ],
      },
    },
  ];
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function buildRandomCases(count: number, baseSeed = 20261214): ParityCase[] {
  const rand = createPrng(baseSeed);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];
  const tokens = ["alpha", "BETA", "テスト", "荒らし", "保護", "😀", "a&b", "123"];
  const cmds = ["184", "small", "medium", "big", "ue", "naka", "shita", "red", "blue", "white", "gothic", "mincho"];
  const ops = ["=", ">", "<", ">=", "<=", "range"] as const;
  const cases: ParityCase[] = [];

  for (let c = 0; c < count; c += 1) {
    const commentCount = 5 + Math.floor(rand() * 25);
    const ruleCount = 5 + Math.floor(rand() * 30);

    const comments: CF2Comment[] = [];
    for (let i = 0; i < commentCount; i += 1) {
      const words = [pick(tokens), pick(tokens), pick(tokens)].join(" ");
      const cmdCount = Math.floor(rand() * 5);
      const cCmds: string[] = [];
      for (let k = 0; k < cmdCount; k += 1) cCmds.push(pick(cmds));
      comments.push(
        makeComment(i, {
          body: `${words} #${i}`,
          userId: `u-${Math.floor(rand() * 8)}`,
          nicoruCount: Math.floor(rand() * 40),
          commands: cCmds,
        }),
      );
    }

    const rules: NgRuleJson[] = [];
    for (let r = 0; r < ruleCount; r += 1) {
      const isUser = rand() < 0.2;
      const actRoll = rand();
      const action: NgRuleJson["action"] =
        actRoll < 0.5
          ? { type: "hide" }
          : actRoll < 0.8
            ? { type: "replace", replacement: `[R${r}]` }
            : { type: "unspecified" };
      const hasNicoru = rand() < 0.35;
      const op = pick(ops);
      const v1 = Math.floor(rand() * 35);
      const v2 = Math.floor(rand() * 35);
      const nicoru_cond: NgRuleJson["nicoru_cond"] = hasNicoru
        ? op === "range"
          ? { op: "range", value: [Math.min(v1, v2), Math.max(v1, v2)], mode: rand() < 0.5 ? "include" : "exclude" }
          : { op, value: v1, mode: rand() < 0.5 ? "include" : "exclude" }
        : undefined;

      if (isUser) {
        rules.push({
          enabled: rand() > 0.1,
          userId: `u-${Math.floor(rand() * 8)}`,
          action,
          smid: ["ALL"],
          nicoru_cond,
        });
      } else {
        const t1 = pick(tokens);
        const t2 = pick(tokens);
        const pattern = rand() < 0.5 ? t1 : `(?:${t1}|${t2}).*`;
        rules.push({
          enabled: rand() > 0.1,
          pattern,
          flags: rand() < 0.5 ? "gi" : "g",
          action,
          smid: rand() < 0.9 ? ["ALL"] : ["sm999"],
          nicoru_cond,
        });
      }
    }

    cases.push({
      name: `fuzz-${c}`,
      currentSmid: "sm9",
      settings: makeSettings({
        clearExistingCommands: rand() < 0.2,
        commandSettings: {
          owner: [],
          main: rand() < 0.5 ? [pick(cmds), pick(cmds)] : [],
          easy: [],
          normal: [],
        },
      }),
      rules,
      thread: {
        id: `t-fuzz-${c}`,
        fork: "main",
        commentCount: comments.length,
        comments,
      },
    });
  }

  return cases;
}

function runExternal(bin: string, args: string[]): RunnerOutput {
  const res = Bun.spawnSync({
    cmd: [bin, ...args],
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `Parity runner failed (${bin}): ${res.stderr.toString()}`,
    );
  }
  return JSON.parse(res.stdout.toString().trim()) as RunnerOutput;
}

function runOracle(c: ParityCase): RunnerOutput {
  const regexCache = new Map<string, RegExp>();
  const prepared = prepareJsonRules(c.rules, c.currentSmid, regexCache);
  const res = filterJsonThread({
    thread: c.thread,
    preparedRules: prepared,
    settings: c.settings,
    regexCache,
    collectLogs: false,
  });
  return {
    lang: "ts-bun",
    kept: res.comments.length,
    digest: computeCommentsDigest(res.comments),
  };
}

const hasNodeBundle = existsSync(nodeBundle);
const hasScriptcExe = existsSync(scriptcExe);
if (!hasNodeBundle || !hasScriptcExe) {
  throw new Error(
    `Missing built runners in ${buildDir}. Run 'bun run benchmark:comment-filter-engine' first.`,
  );
}

const cases = [...buildEdgeCases(), ...buildRandomCases(50)];
let passed = 0;

for (const c of cases) {
  const jsonPath = join(parityDir, `${c.name}.json`);
  writeFileSync(jsonPath, JSON.stringify(c));

  const oracle = runOracle(c);
  const nodeOut = runExternal("node", [nodeBundle, jsonPath, "0", "1", "ts-node"]);
  const scriptcOut = runExternal(scriptcExe, [jsonPath, "0", "1", "ts-scriptc"]);

  for (const actual of [nodeOut, scriptcOut]) {
    if (actual.kept !== oracle.kept || actual.digest !== oracle.digest) {
      throw new Error(
        `PARITY MISMATCH in ${c.name} (${actual.lang}): got kept=${actual.kept} digest=${actual.digest}, expected kept=${oracle.kept} digest=${oracle.digest}. Input: ${jsonPath}`,
      );
    }
  }
  passed += 1;
}

console.log(
  JSON.stringify(
    {
      status: "ok",
      totalCases: cases.length,
      passed,
      runnersVerified: ["ts-bun (oracle)", "ts-node", "ts-scriptc"],
    },
    null,
    2,
  ),
);
