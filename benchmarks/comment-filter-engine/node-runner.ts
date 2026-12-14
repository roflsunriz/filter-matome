import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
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

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const FNV_MASK = 0xffffffffffffffffn;

function fnv1aUpdate(h: bigint, bytes: Uint8Array): bigint {
  for (let i = 0; i < bytes.length; i += 1) {
    h = ((h ^ BigInt(bytes[i])) * FNV_PRIME) & FNV_MASK;
  }
  return h;
}

function computeDigest(comments: readonly CF2Comment[]): string {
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

// scriptc 0.5.2 Windows リンカの scr_sym_* 欠落回避用参照（stdout を汚さない）
const _keepSymDesc = Symbol("scriptc").description;
if (_keepSymDesc === "__never__") {
  console.error(_keepSymDesc);
}

const [, , jsonPath, warmupArg, roundsArg, langArg] = process.argv;
const warmup = Number(warmupArg ?? 10);
const rounds = Number(roundsArg ?? 30);
const langName = langArg || "ts-node";

const spec = JSON.parse(readFileSync(jsonPath, "utf8")) as {
  currentSmid: string;
  settings: Settings;
  rules: NgRuleJson[];
  thread: CF2Thread;
};

const regexCache = new Map<string, RegExp>();
const tPrep = performance.now();
const prepared = prepareJsonRules(spec.rules, spec.currentSmid, regexCache);
const prepareMs = performance.now() - tPrep;

const durations: number[] = [];
let finalComments: CF2Comment[] = [];
for (let r = 0; r < warmup + rounds; r += 1) {
  const t0 = performance.now();
  const res = filterJsonThread({
    thread: spec.thread,
    preparedRules: prepared,
    settings: spec.settings,
    regexCache,
    collectLogs: false,
  });
  const elapsed = performance.now() - t0;
  if (r >= warmup) durations.push(elapsed);
  if (r === warmup + rounds - 1) finalComments = res.comments;
}

durations.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    lang: langName,
    prepareMs: Number(prepareMs.toFixed(4)),
    medianMs: Number(durations[Math.floor(durations.length / 2)].toFixed(4)),
    averageMs: Number(
      (durations.reduce((s, v) => s + v, 0) / durations.length).toFixed(4),
    ),
    minMs: Number(durations[0].toFixed(4)),
    kept: finalComments.length,
    digest: computeDigest(finalComments),
  }),
);
