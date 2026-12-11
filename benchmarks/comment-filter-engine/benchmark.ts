import {
  filterJsonThread,
  prepareJsonRules,
} from "../../local/features/src/comment-filter2/filter/json-comment-filter-engine";
import {
  canUsePlainLiteralPrefilter,
  extractRequiredLiteralTokens,
  selectRequiredTokens,
  type RequiredTokenRuleCandidate,
} from "../../local/features/src/comment-filter2/filter/required-token-extractor";
import { isPlainLiteralPattern } from "../../local/features/src/comment-filter2/filter/rule-indexer";
import type {
  CF2Comment,
  CF2Thread,
  NgRuleJson,
  Settings,
} from "../../local/features/src/types/filter-types";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WARMUP = 10;
const ROUNDS = 30;
const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const FNV_MASK = 0xffffffffffffffffn;

interface BenchResult {
  lang: string;
  prepareMs: number;
  medianMs: number;
  averageMs: number;
  minMs: number;
  kept: number;
  digest: string;
}

interface WorkloadSpec {
  name: string;
  description: string;
  currentSmid: string;
  settings: Settings;
  rules: NgRuleJson[];
  thread: CF2Thread;
}

interface WasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  load_and_prepare: (ptr: number, len: number) => number;
  run_loaded: (computeDigest: number) => number;
  get_last_digest_lo: () => number;
  get_last_digest_hi: () => number;
}

const benchDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(benchDir, "..", "..");
const buildDir = join(repoRoot, ".sandbox-tmp", "comment-filter-engine");
const javaOutDir = join(buildDir, "java");
const rustTargetDir = join(buildDir, "rust-target");
const cExe = join(buildDir, "engine-c.exe");
const rustExe = join(rustTargetDir, "release", "engine-rs.exe");
const rustWasm = join(
  rustTargetDir,
  "wasm32-unknown-unknown",
  "release",
  "comment_filter_engine.wasm",
);
const nodeBundle = join(buildDir, "node-runner.mjs");

mkdirSync(javaOutDir, { recursive: true });
mkdirSync(rustTargetDir, { recursive: true });

function runCmd(cmd: string[], cwd = repoRoot): string {
  const res = Bun.spawnSync({
    cmd,
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `Command failed (${res.exitCode}): ${cmd.join(" ")}\n${res.stderr.toString()}`,
    );
  }
  return res.stdout.toString().trim();
}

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

function createWorkloadA(): WorkloadSpec {
  const comments: CF2Comment[] = Array.from({ length: 2000 }, (_, i) => ({
    id: String(i),
    no: i,
    vposMs: i * 10,
    body: `通常コメント ${i} テスト本文です`,
    commands: ["184", "medium", "white"],
    userId: `comment-user-${i % 100}`,
    isPremium: false,
    score: 0,
    postedAt: "2026-01-01T00:00:00.000Z",
    nicoruCount: i % 10,
    nicoruId: null,
    source: "main",
    isMyPost: false,
  }));

  const rules: NgRuleJson[] = [];
  for (let i = 0; i < 20; i += 1) {
    rules.push({
      pattern: `保護語${i}.*末尾`,
      flags: "gi",
      action: { type: "unspecified" },
      smid: ["ALL"],
      nicoru_cond: { op: ">=", value: 100, mode: "exclude" },
    });
  }
  for (let i = 0; i < 700; i += 1) {
    rules.push({
      pattern: `未出現語${i}.*末尾`,
      flags: "gi",
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }
  for (let i = 0; i < 250; i += 1) {
    rules.push({
      pattern: `literal-never-${i}`,
      flags: "gi",
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }
  for (let i = 0; i < 30; i += 1) {
    rules.push({
      userId: `blocked-user-${i}`,
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }

  return {
    name: "workload-a-standard",
    description: "標準ベンチ相当 (2,000コメント × 1,000ルール、全不一致中心)",
    currentSmid: "sm9",
    settings: {
      debugMode: false,
      isEnabled: true,
      clearExistingCommands: false,
      commandSettings: { owner: [], main: [], easy: [], normal: [] },
    },
    rules,
    thread: {
      id: "bench-a",
      fork: "main",
      commentCount: comments.length,
      comments,
    },
  };
}

function createWorkloadB(): WorkloadSpec {
  const comments: CF2Comment[] = Array.from({ length: 5000 }, (_, i) => {
    let body = `通常コメント ${i} テスト本文です`;
    let userId = `comment-user-${i % 200}`;
    let nicoruCount = i % 15;
    if (i % 33 === 0) {
      body = `保護語1 とても良いコメント ${i} 末尾`;
      nicoruCount = 50;
    } else if (i % 7 === 0) {
      body = `NG荒らし${i % 10} 迷惑テキスト ${i} 末尾`;
    } else if (i % 11 === 0) {
      body = `置換対象A "${i}" & 'テスト' 置換対象B`;
    } else if (i % 19 === 0) {
      body = `これは spamword 付きのコメント ${i}`;
    } else if (i % 23 === 0) {
      userId = `blocked-user-${i % 10}`;
    }
    return {
      id: String(i),
      no: i,
      vposMs: i * 10,
      body,
      commands: ["184", "small", "red", "ue", "full"],
      userId,
      isPremium: false,
      score: 0,
      postedAt: "2026-01-01T00:00:00.000Z",
      nicoruCount,
      nicoruId: null,
      source: "main",
      isMyPost: false,
    };
  });

  const rules: NgRuleJson[] = [];
  // 免除ルール 20件 (うち 1件が実際に発火)
  for (let i = 0; i < 20; i += 1) {
    rules.push({
      pattern: `保護語${i}.*末尾`,
      flags: "gi",
      action: { type: "unspecified" },
      smid: ["ALL"],
      nicoru_cond: { op: ">=", value: 30, mode: "exclude" },
    });
  }
  // 実際に発火する hide 正規表現 10件 + 発火しない正規表現 660件
  for (let i = 0; i < 10; i += 1) {
    rules.push({
      pattern: `NG荒らし${i}.*末尾`,
      flags: "gi",
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }
  // 置換連鎖ルール (replace -> replace -> sanitize)
  rules.push({
    pattern: "置換対象A",
    flags: "g",
    action: { type: "replace", replacement: "[伏字1]" },
    smid: ["ALL"],
  });
  rules.push({
    pattern: "置換対象B",
    flags: "g",
    action: { type: "replace", replacement: "[伏字2]" },
    smid: ["ALL"],
  });
  // 未索引正規表現 (必須トークン抽出不可の選択パターン) 10件
  for (let i = 0; i < 10; i += 1) {
    rules.push({
      pattern: i === 0 ? "(?:spamword|trollword)" : `(?:unidxA${i}|unidxB${i})`,
      flags: "gi",
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }
  for (let i = 0; i < 668; i += 1) {
    rules.push({
      pattern: `未出現語${i}.*末尾`,
      flags: "gi",
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }
  // リテラル 250件
  for (let i = 0; i < 250; i += 1) {
    rules.push({
      pattern: `literal-never-${i}`,
      flags: "gi",
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }
  // ユーザーID 30件
  for (let i = 0; i < 30; i += 1) {
    rules.push({
      userId: `blocked-user-${i}`,
      action: { type: "hide" },
      smid: ["ALL"],
    });
  }

  return {
    name: "workload-b-mixed",
    description:
      "現実的混合フル機能 (5,000コメント × 1,000ルール、免除・hide・replace連鎖・未索引正規表現・コマンド強制・本文サニタイズ発火)",
    currentSmid: "sm9",
    settings: {
      debugMode: false,
      isEnabled: true,
      clearExistingCommands: false,
      commandSettings: {
        owner: [],
        main: ["big", "blue"],
        easy: [],
        normal: [],
      },
    },
    rules,
    thread: {
      id: "bench-b",
      fork: "main",
      commentCount: comments.length,
      comments,
    },
  };
}

function encodeWorkload(spec: WorkloadSpec): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const pushU8 = (v: number) => chunks.push(new Uint8Array([v & 0xff]));
  const pushU32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    chunks.push(b);
  };
  const pushI32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v | 0, true);
    chunks.push(b);
  };
  const pushStr = (s: string) => {
    const b = enc.encode(s);
    pushU32(b.byteLength);
    chunks.push(b);
  };

  // TS の required-token-extractor で全言語共通の必須トークンを決定
  const reqCandidates: RequiredTokenRuleCandidate[] = [];
  spec.rules.forEach((r, idx) => {
    if (!r.userId && r.pattern) {
      const flags = r.flags || "gi";
      if (!isPlainLiteralPattern(r.pattern)) {
        const tokens = extractRequiredLiteralTokens(r.pattern, flags);
        if (tokens.length > 0) {
          reqCandidates.push({
            ruleIndex: idx,
            tokens,
            caseSensitive: !flags.includes("i"),
          });
        }
      }
    }
  });
  const selectedTokens = selectRequiredTokens(reqCandidates);

  chunks.push(enc.encode("CF2W"));
  pushStr(spec.currentSmid);
  pushU8(spec.settings.clearExistingCommands ? 1 : 0);
  const forced = spec.settings.commandSettings.main;
  pushU32(forced.length);
  for (const fc of forced) pushStr(fc);

  pushU32(spec.rules.length);
  const opMap: Record<string, number> = {
    "=": 0,
    ">": 1,
    "<": 2,
    ">=": 3,
    "<=": 4,
    range: 5,
  };
  spec.rules.forEach((r, idx) => {
    pushU8(r.enabled === false ? 0 : 1);
    const isUser = Boolean(r.userId && r.userId.length > 0);
    pushU8(isUser ? 1 : 0);
    pushStr(isUser ? (r.userId ?? "") : (r.pattern ?? ""));
    const flags = r.flags || "gi";
    pushStr(flags);

    let reqToken = "";
    let isPlain = false;
    let litFinal = false;
    if (!isUser && r.pattern) {
      if (
        isPlainLiteralPattern(r.pattern) &&
        canUsePlainLiteralPrefilter(r.pattern, flags)
      ) {
        reqToken = r.pattern;
        isPlain = true;
        litFinal = !flags.includes("y");
      } else {
        reqToken = selectedTokens.get(idx) ?? "";
      }
    }
    pushStr(reqToken);
    pushU8(isPlain ? 1 : 0);
    pushU8(litFinal ? 1 : 0);

    const actType =
      r.action.type === "hide" ? 1 : r.action.type === "replace" ? 2 : 0;
    pushU8(actType);
    pushStr(r.action.type === "replace" ? r.action.replacement : "");

    pushU32(r.smid.length);
    for (const sm of r.smid) pushStr(sm);

    if (r.nicoru_cond) {
      pushU8(1);
      pushU8(opMap[r.nicoru_cond.op] ?? 0);
      pushU8(r.nicoru_cond.mode === "include" ? 1 : 0);
      if (Array.isArray(r.nicoru_cond.value)) {
        pushI32(Math.min(r.nicoru_cond.value[0], r.nicoru_cond.value[1]));
        pushI32(Math.max(r.nicoru_cond.value[0], r.nicoru_cond.value[1]));
      } else {
        pushI32(r.nicoru_cond.value);
        pushI32(0);
      }
    } else {
      pushU8(0);
    }
  });

  pushU32(spec.thread.comments.length);
  for (const c of spec.thread.comments) {
    pushStr(c.id);
    pushStr(c.userId);
    pushStr(c.body);
    pushI32(c.nicoruCount);
    pushU32(c.commands.length);
    for (const cmd of c.commands) pushStr(cmd);
  }

  const total = chunks.reduce((s, b) => s + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of chunks) {
    out.set(b, off);
    off += b.byteLength;
  }
  return out;
}

function benchTsBun(spec: WorkloadSpec): BenchResult {
  const regexCache = new Map<string, RegExp>();
  const tPrep = performance.now();
  const prepared = prepareJsonRules(spec.rules, spec.currentSmid, regexCache);
  const prepareMs = performance.now() - tPrep;

  const durations: number[] = [];
  let finalComments: CF2Comment[] = [];
  for (let r = 0; r < WARMUP + ROUNDS; r += 1) {
    const t0 = performance.now();
    const res = filterJsonThread({
      thread: spec.thread,
      preparedRules: prepared,
      settings: spec.settings,
      regexCache,
      collectLogs: false,
    });
    const elapsed = performance.now() - t0;
    if (r >= WARMUP) durations.push(elapsed);
    if (r === WARMUP + ROUNDS - 1) finalComments = res.comments;
  }
  durations.sort((a, b) => a - b);
  return {
    lang: "ts-bun",
    prepareMs: Number(prepareMs.toFixed(4)),
    medianMs: Number(durations[Math.floor(durations.length / 2)].toFixed(4)),
    averageMs: Number(
      (durations.reduce((s, v) => s + v, 0) / durations.length).toFixed(4),
    ),
    minMs: Number(durations[0].toFixed(4)),
    kept: finalComments.length,
    digest: computeCommentsDigest(finalComments),
  };
}

async function benchRustWasm(
  wasmBytes: ArrayBuffer,
  payload: Uint8Array,
): Promise<BenchResult> {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const wasm = instance.exports as WasmExports;
  const ptr = wasm.alloc(payload.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, payload.byteLength).set(payload);
  const tPrep = performance.now();
  wasm.load_and_prepare(ptr, payload.byteLength);
  const prepareMs = performance.now() - tPrep;
  wasm.dealloc(ptr, payload.byteLength);

  const durations: number[] = [];
  let kept = 0;
  for (let r = 0; r < WARMUP + ROUNDS; r += 1) {
    const computeDigest = r === WARMUP + ROUNDS - 1 ? 1 : 0;
    const t0 = performance.now();
    kept = wasm.run_loaded(computeDigest);
    const elapsed = performance.now() - t0;
    if (r >= WARMUP) durations.push(elapsed);
  }
  const lo = BigInt(wasm.get_last_digest_lo() >>> 0);
  const hi = BigInt(wasm.get_last_digest_hi() >>> 0);
  const digest = ((hi << 32n) | lo).toString(16).padStart(16, "0");
  durations.sort((a, b) => a - b);
  return {
    lang: "rust-wasm",
    prepareMs: Number(prepareMs.toFixed(4)),
    medianMs: Number(durations[Math.floor(durations.length / 2)].toFixed(4)),
    averageMs: Number(
      (durations.reduce((s, v) => s + v, 0) / durations.length).toFixed(4),
    ),
    minMs: Number(durations[0].toFixed(4)),
    kept,
    digest,
  };
}

// ===== ビルドフェーズ =====
console.error("Building C11, Rust (Native + WASM), Java 21, Node.js bundle...");
runCmd([
  "C:\\Program Files\\LLVM\\bin\\clang.exe",
  "-O3",
  "-march=native",
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-o",
  cExe,
  join(benchDir, "c", "engine.c"),
]);
runCmd([
  "cargo",
  "build",
  "--release",
  "--bin",
  "engine-rs",
  "--manifest-path",
  join(benchDir, "rust", "Cargo.toml"),
  "--target-dir",
  rustTargetDir,
]);
runCmd([
  "rustup",
  "run",
  "stable",
  "cargo",
  "build",
  "--release",
  "--lib",
  "--target",
  "wasm32-unknown-unknown",
  "--manifest-path",
  join(benchDir, "rust", "Cargo.toml"),
  "--target-dir",
  rustTargetDir,
]);
runCmd(["javac", "-d", javaOutDir, join(benchDir, "java", "Engine.java")]);
runCmd([
  "bun",
  "build",
  join(benchDir, "node-runner.ts"),
  "--target=node",
  "--outfile",
  nodeBundle,
]);

const wasmBytes = await Bun.file(rustWasm).arrayBuffer();
const workloads = [createWorkloadA(), createWorkloadB()];
const report: Record<string, unknown> = {
  environment: {
    cpu: cpus()[0]?.model ?? "unknown",
    bun: Bun.version,
    node: runCmd(["node", "-v"]),
    clang: "23.1.7 (-O3 -march=native)",
    rust: runCmd(["rustc", "--version"]),
    java: runCmd(["java", "-version"]) || "JDK 21",
    python: runCmd(["python", "--version"]),
    warmup: WARMUP,
    rounds: ROUNDS,
  },
  workloads: {},
};

for (const spec of workloads) {
  const payload = encodeWorkload(spec);
  const binPath = join(buildDir, `${spec.name}.bin`);
  const jsonPath = join(buildDir, `${spec.name}.json`);
  writeFileSync(binPath, payload);
  writeFileSync(jsonPath, JSON.stringify(spec));

  const results: BenchResult[] = [];
  results.push(benchTsBun(spec));
  results.push(
    JSON.parse(
      runCmd(["node", nodeBundle, jsonPath, String(WARMUP), String(ROUNDS)]),
    ) as BenchResult,
  );
  results.push(
    JSON.parse(
      runCmd([cExe, binPath, String(WARMUP), String(ROUNDS)]),
    ) as BenchResult,
  );
  results.push(
    JSON.parse(
      runCmd([rustExe, binPath, String(WARMUP), String(ROUNDS)]),
    ) as BenchResult,
  );
  results.push(await benchRustWasm(wasmBytes, payload));
  results.push(
    JSON.parse(
      runCmd([
        "java",
        "-cp",
        javaOutDir,
        "Engine",
        binPath,
        String(WARMUP),
        String(ROUNDS),
      ]),
    ) as BenchResult,
  );
  results.push(
    JSON.parse(
      runCmd([
        "python",
        join(benchDir, "python", "engine.py"),
        binPath,
        String(WARMUP),
        String(ROUNDS),
      ]),
    ) as BenchResult,
  );

  // 全言語の出力件数・FNV-1a 64bit ダイジェストが 100% 一致することを検証
  const ref = results[0];
  for (const r of results) {
    if (r.kept !== ref.kept || r.digest !== ref.digest) {
      throw new Error(
        `Output mismatch in ${spec.name}: ${r.lang} got kept=${r.kept} digest=${r.digest}, expected kept=${ref.kept} digest=${ref.digest}`,
      );
    }
  }

  (report.workloads as Record<string, unknown>)[spec.name] = {
    description: spec.description,
    comments: spec.thread.comments.length,
    rules: spec.rules.length,
    verifiedKept: ref.kept,
    verifiedDigest: ref.digest,
    results,
  };
}

console.log(JSON.stringify(report, null, 2));
