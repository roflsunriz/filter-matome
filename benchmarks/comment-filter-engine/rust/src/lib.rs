//! comment-filter2 フルエンジン Rust 実装 (Native & WASM 共用コア)
//! Lean 4 証明済み最適化 (スレッド単位 Nicoru 枝刈り・スパース候補駆動・
//! Nicoru 先行短絡・4-bit コマンド排他マスク・本文サニタイズ短絡) を完全実装。

use regex::{Regex, RegexBuilder};
use std::collections::HashMap;
use std::slice;
use std::sync::Mutex;

const FNV_OFFSET: u64 = 14695981039346656037;
const FNV_PRIME: u64 = 1099511628211;

#[inline]
fn fnv1a_update(mut h: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(FNV_PRIME);
    }
    h
}

/* ===== バイナリリーダ ===== */

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    fn u8(&mut self) -> u8 {
        let v = self.buf[self.pos];
        self.pos += 1;
        v
    }
    fn u32(&mut self) -> u32 {
        let v = u32::from_le_bytes(self.buf[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        v
    }
    fn i32(&mut self) -> i32 {
        let v = i32::from_le_bytes(self.buf[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        v
    }
    fn string(&mut self) -> String {
        let len = self.u32() as usize;
        let s = std::str::from_utf8(&self.buf[self.pos..self.pos + len])
            .unwrap()
            .to_owned();
        self.pos += len;
        s
    }
}

/* ===== DFA 化 Aho-Corasick ===== */

struct AcNode {
    next: [i32; 256],
    fail: i32,
    out_head: usize,
    out_count: usize,
}

pub struct AhoCorasick {
    nodes: Vec<AcNode>,
    outputs: Vec<usize>,
    pending_outputs: Vec<Vec<usize>>,
}

impl AhoCorasick {
    fn new() -> Self {
        Self {
            nodes: vec![AcNode {
                next: [-1; 256],
                fail: 0,
                out_head: 0,
                out_count: 0,
            }],
            outputs: Vec::new(),
            pending_outputs: vec![Vec::new()],
        }
    }

    fn add(&mut self, pat: &[u8], rule_idx: usize) {
        let mut cur = 0usize;
        for &b in pat {
            let nxt = self.nodes[cur].next[b as usize];
            if nxt >= 0 {
                cur = nxt as usize;
            } else {
                let id = self.nodes.len();
                self.nodes[cur].next[b as usize] = id as i32;
                self.nodes.push(AcNode {
                    next: [-1; 256],
                    fail: 0,
                    out_head: 0,
                    out_count: 0,
                });
                self.pending_outputs.push(Vec::new());
                cur = id;
            }
        }
        self.pending_outputs[cur].push(rule_idx);
    }

    fn build(&mut self) {
        let mut queue = std::collections::VecDeque::new();
        for b in 0..256 {
            let nxt = self.nodes[0].next[b];
            if nxt >= 0 {
                self.nodes[nxt as usize].fail = 0;
                queue.push_back(nxt as usize);
            } else {
                self.nodes[0].next[b] = 0;
            }
        }

        while let Some(cur) = queue.pop_front() {
            let fail = self.nodes[cur].fail as usize;
            let out_head = self.outputs.len();
            self.outputs.extend_from_slice(&self.pending_outputs[cur]);
            let f_head = self.nodes[fail].out_head;
            let f_cnt = self.nodes[fail].out_count;
            for i in 0..f_cnt {
                let v = self.outputs[f_head + i];
                self.outputs.push(v);
            }
            self.nodes[cur].out_head = out_head;
            self.nodes[cur].out_count = self.outputs.len() - out_head;

            for b in 0..256 {
                let nxt = self.nodes[cur].next[b];
                if nxt >= 0 {
                    let f_nxt = self.nodes[fail].next[b];
                    self.nodes[nxt as usize].fail = f_nxt;
                    queue.push_back(nxt as usize);
                } else {
                    self.nodes[cur].next[b] = self.nodes[fail].next[b];
                }
            }
        }
        self.pending_outputs.clear();
        self.pending_outputs.shrink_to_fit();
    }

    #[inline]
    fn search(
        &self,
        text: &[u8],
        marks: &mut [u32],
        epoch: u32,
        hits: &mut Vec<usize>,
    ) {
        if self.nodes.len() <= 1 {
            return;
        }
        let mut state = 0usize;
        for &b in text {
            state = self.nodes[state].next[b as usize] as usize;
            let cnt = self.nodes[state].out_count;
            if cnt > 0 {
                let head = self.nodes[state].out_head;
                for &ridx in &self.outputs[head..head + cnt] {
                    if marks[ridx] != epoch {
                        marks[ridx] = epoch;
                        hits.push(ridx);
                    }
                }
            }
        }
    }
}

/* ===== コマンド許可リスト・4-bit 排他マスク ===== */

const CMD_MASK_SIZE: u8 = 1;
const CMD_MASK_FONT: u8 = 2;
const CMD_MASK_POS: u8 = 4;
const CMD_MASK_COL: u8 = 8;

fn is_hex_color(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7 && b[0] == b'#' && b[1..].iter().all(|c| c.is_ascii_hexdigit())
}

fn classify_command(lower: &str) -> Option<u8> {
    match lower {
        "big" | "medium" | "small" => Some(CMD_MASK_SIZE),
        "defont" | "gothic" | "mincho" => Some(CMD_MASK_FONT),
        "ue" | "naka" | "shita" => Some(CMD_MASK_POS),
        "white" | "red" | "pink" | "orange" | "yellow" | "green" | "cyan" | "blue" | "purple"
        | "black" | "white2" | "red2" | "pink2" | "orange2" | "yellow2" | "green2" | "cyan2"
        | "blue2" | "purple2" | "black2" => Some(CMD_MASK_COL),
        "_live" | "invisible" | "full" | "ender" | "patissier" | "ca" | "184" | "device:3ds"
        | "device:wiiu" | "device:psvita" | "device:ps4" | "device:ps5" | "device:ps6"
        | "device:xbox" | "device:xbox360" | "device:xboxone" | "device:xboxseries"
        | "device:nintendo" | "device:nintendoswitch" | "device:nintendoswitchlite"
        | "device:nintendoswitcholed" | "device:switch" | "device:switch2" => Some(0),
        _ => None,
    }
}

fn command_type_mask(cmd: &str) -> u8 {
    if is_hex_color(cmd) {
        return CMD_MASK_COL;
    }
    let lower = cmd.to_ascii_lowercase();
    classify_command(&lower).unwrap_or(0)
}

fn sanitize_commands(cmds: &[String], out: &mut Vec<String>) {
    out.clear();
    let mut used_mask: u8 = 0;
    for cmd in cmds {
        if is_hex_color(cmd) {
            if (used_mask & CMD_MASK_COL) == 0 {
                out.push(cmd.clone());
                used_mask |= CMD_MASK_COL;
            }
            continue;
        }
        let lower = cmd.to_ascii_lowercase();
        if let Some(bit) = classify_command(&lower) {
            if bit != 0 {
                if (used_mask & bit) == 0 {
                    out.push(cmd.clone());
                    used_mask |= bit;
                }
            } else {
                out.push(cmd.clone());
            }
        }
    }
}

fn apply_fork_commands(
    orig: &[String],
    forced: &[String],
    clear_existing: bool,
    scratch: &mut Vec<String>,
    out: &mut Vec<String>,
) {
    scratch.clear();
    if !clear_existing {
        sanitize_commands(orig, scratch);
    }
    if forced.is_empty() {
        out.clear();
        out.extend(scratch.iter().cloned());
        return;
    }
    for fc in forced {
        let fmask = command_type_mask(fc);
        if fmask != 0 {
            scratch.retain(|c| command_type_mask(c) != fmask);
        } else {
            let fl = fc.to_ascii_lowercase();
            scratch.retain(|c| c.to_ascii_lowercase() != fl);
        }
        scratch.push(fc.clone());
    }
    sanitize_commands(scratch, out);
}

fn sanitize_body<'a>(s: &'a str) -> std::borrow::Cow<'a, str> {
    if !s.as_bytes().iter().any(|&b| b == b'&' || b == b'"' || b == b'\'') {
        return std::borrow::Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            _ => out.push(ch),
        }
    }
    std::borrow::Cow::Owned(out)
}

/* ===== データ型 ===== */

#[derive(Clone)]
pub struct NicoruCond {
    pub op: u8,
    pub mode: u8,
    pub value: i32,
    pub range_end: i32,
}

impl NicoruCond {
    #[inline]
    fn matches(&self, n: i32) -> bool {
        match self.op {
            0 => n == self.value,
            1 => n > self.value,
            2 => n < self.value,
            3 => n >= self.value,
            4 => n <= self.value,
            5 => n >= self.value && n <= self.range_end,
            _ => true,
        }
    }
    #[inline]
    fn eval(&self, n: i32) -> bool {
        let m = self.matches(n);
        if self.mode == 1 { m } else { !m }
    }
    fn can_be_met(&self, min_n: i32, max_n: i32) -> bool {
        match self.op {
            0 => min_n <= self.value && self.value <= max_n,
            1 => max_n > self.value,
            2 => min_n < self.value,
            3 => max_n >= self.value,
            4 => min_n <= self.value,
            5 => min_n <= self.range_end && self.value <= max_n,
            _ => true,
        }
    }
    fn can_be_unmet(&self, min_n: i32, max_n: i32) -> bool {
        match self.op {
            0 => true,
            1 => min_n <= self.value,
            2 => max_n >= self.value,
            3 => min_n < self.value,
            4 => max_n > self.value,
            5 => true,
            _ => true,
        }
    }
}

pub struct RawRule {
    pub enabled: bool,
    pub kind: u8,
    pub pattern_or_uid: String,
    pub flags: String,
    pub required_token: String,
    pub literal_match_is_final: bool,
    pub action_type: u8,
    pub replacement: String,
    pub smid_matches: bool,
    pub nicoru: Option<NicoruCond>,
}

pub struct Comment {
    pub id: String,
    pub user_id: String,
    pub body: String,
    pub nicoru: i32,
    pub commands: Vec<String>,
}

pub struct Workload {
    pub clear_existing: bool,
    pub forced_commands: Vec<String>,
    pub rules: Vec<RawRule>,
    pub comments: Vec<Comment>,
}

pub struct PreparedRule {
    pub index: usize,
    pub regex: Option<Regex>,
    pub global: bool,
    pub is_user_rule: bool,
    pub has_prefilter: bool,
    pub literal_final: bool,
    pub action_type: u8,
    pub replacement: String,
    pub nicoru: Option<NicoruCond>,
}

pub struct PreparedEngine {
    pub rules: Vec<PreparedRule>,
    pub exemption_indexes: Vec<usize>,
    pub evaluation_indexes: Vec<usize>,
    pub user_id_map: HashMap<String, Vec<usize>>,
    pub ac_cs: AhoCorasick,
    pub ac_ci: AhoCorasick,
    pub needs_lower: bool,
    pub clear_existing: bool,
    pub forced_commands: Vec<String>,
}

pub struct RunScratch {
    elig_ex: Vec<u8>,
    elig_ev: Vec<u8>,
    unidx_ex: Vec<usize>,
    unidx_ev: Vec<usize>,
    cand_marks: Vec<u32>,
    user_marks: Vec<u32>,
    hits: Vec<usize>,
    epoch: u32,
    cmd_scratch: Vec<String>,
    cmd_out: Vec<String>,
}

impl RunScratch {
    pub fn new(rule_count: usize) -> Self {
        Self {
            elig_ex: vec![0; rule_count],
            elig_ev: vec![0; rule_count],
            unidx_ex: Vec::with_capacity(rule_count),
            unidx_ev: Vec::with_capacity(rule_count),
            cand_marks: vec![0; rule_count],
            user_marks: vec![0; rule_count],
            hits: Vec::with_capacity(64),
            epoch: 0,
            cmd_scratch: Vec::with_capacity(16),
            cmd_out: Vec::with_capacity(16),
        }
    }
}

pub fn parse_workload(buf: &[u8]) -> Workload {
    assert!(buf.len() >= 4 && &buf[0..4] == b"CF2W", "Bad magic");
    let mut rd = Reader::new(&buf[4..]);
    let current_smid = rd.string();
    let clear_existing = rd.u8() != 0;
    let forced_count = rd.u32();
    let mut raw_forced = Vec::with_capacity(forced_count as usize);
    for _ in 0..forced_count {
        raw_forced.push(rd.string());
    }
    let mut forced_commands = Vec::new();
    sanitize_commands(&raw_forced, &mut forced_commands);

    let rule_count = rd.u32();
    let mut rules = Vec::with_capacity(rule_count as usize);
    for _ in 0..rule_count {
        let enabled = rd.u8() != 0;
        let kind = rd.u8();
        let pattern_or_uid = rd.string();
        let flags = rd.string();
        let required_token = rd.string();
        let _is_plain_literal = rd.u8() != 0;
        let literal_match_is_final = rd.u8() != 0;
        let action_type = rd.u8();
        let replacement = rd.string();
        let smid_count = rd.u32();
        let mut smid_matches = false;
        for _ in 0..smid_count {
            let sm = rd.string();
            if sm == "ALL" || sm == current_smid {
                smid_matches = true;
            }
        }
        let has_nicoru = rd.u8() != 0;
        let nicoru = if has_nicoru {
            Some(NicoruCond {
                op: rd.u8(),
                mode: rd.u8(),
                value: rd.i32(),
                range_end: rd.i32(),
            })
        } else {
            None
        };
        rules.push(RawRule {
            enabled,
            kind,
            pattern_or_uid,
            flags,
            required_token,
            literal_match_is_final,
            action_type,
            replacement,
            smid_matches,
            nicoru,
        });
    }

    let comment_count = rd.u32();
    let mut comments = Vec::with_capacity(comment_count as usize);
    for _ in 0..comment_count {
        let id = rd.string();
        let user_id = rd.string();
        let body = rd.string();
        let nicoru = rd.i32();
        let cc = rd.u32();
        let mut commands = Vec::with_capacity(cc as usize);
        for _ in 0..cc {
            commands.push(rd.string());
        }
        comments.push(Comment {
            id,
            user_id,
            body,
            nicoru,
            commands,
        });
    }

    Workload {
        clear_existing,
        forced_commands,
        rules,
        comments,
    }
}

pub fn prepare_engine(w: &Workload) -> PreparedEngine {
    let mut rules = Vec::with_capacity(w.rules.len());
    let mut exemption_indexes = Vec::new();
    let mut evaluation_indexes = Vec::new();
    let mut user_id_map: HashMap<String, Vec<usize>> = HashMap::new();
    let mut ac_cs = AhoCorasick::new();
    let mut ac_ci = AhoCorasick::new();

    for r in &w.rules {
        if !r.enabled || !r.smid_matches {
            continue;
        }
        let idx = rules.len();
        let is_user_rule = r.kind == 1 && !r.pattern_or_uid.is_empty();
        let mut compiled = None;
        let mut has_prefilter = false;
        let mut literal_final = false;
        let global = r.flags.contains('g');

        if is_user_rule {
            user_id_map
                .entry(r.pattern_or_uid.clone())
                .or_default()
                .push(idx);
        } else if !r.pattern_or_uid.is_empty() {
            let ci = r.flags.contains('i');
            let multiline = r.flags.contains('m');
            let pat = if r.flags.contains('y') {
                format!("\\A(?:{})", r.pattern_or_uid)
            } else {
                r.pattern_or_uid.clone()
            };
            compiled = RegexBuilder::new(&pat)
                .case_insensitive(ci)
                .multi_line(multiline)
                .build()
                .ok();
            if !r.required_token.is_empty() {
                has_prefilter = true;
                literal_final = r.literal_match_is_final;
                if ci {
                    let lt = r.required_token.to_ascii_lowercase();
                    ac_ci.add(lt.as_bytes(), idx);
                } else {
                    ac_cs.add(r.required_token.as_bytes(), idx);
                }
            }
        }

        if r.action_type == 0 {
            if let Some(ref nc) = r.nicoru {
                exemption_indexes.push(idx);
                if nc.mode == 1 {
                    evaluation_indexes.push(idx);
                }
            }
        } else {
            evaluation_indexes.push(idx);
        }

        rules.push(PreparedRule {
            index: idx,
            regex: compiled,
            global,
            is_user_rule,
            has_prefilter,
            literal_final,
            action_type: r.action_type,
            replacement: r.replacement.clone(),
            nicoru: r.nicoru.clone(),
        });
    }

    ac_cs.build();
    ac_ci.build();
    let needs_lower = ac_ci.nodes.len() > 1;

    PreparedEngine {
        rules,
        exemption_indexes,
        evaluation_indexes,
        user_id_map,
        ac_cs,
        ac_ci,
        needs_lower,
        clear_existing: w.clear_existing,
        forced_commands: w.forced_commands.clone(),
    }
}

pub fn filter_thread(
    eng: &PreparedEngine,
    comments: &[Comment],
    sc: &mut RunScratch,
    compute_digest: bool,
) -> (u32, u64) {
    let mut min_n = i32::MAX;
    let mut max_n = i32::MIN;
    for c in comments {
        if c.nicoru < min_n { min_n = c.nicoru; }
        if c.nicoru > max_n { max_n = c.nicoru; }
    }
    if comments.is_empty() {
        min_n = 0;
        max_n = 0;
    }

    sc.elig_ex.fill(0);
    sc.elig_ev.fill(0);
    sc.unidx_ex.clear();
    sc.unidx_ev.clear();
    let mut has_any_ex = false;
    let mut has_any_ev = false;

    for &idx in &eng.exemption_indexes {
        let pr = &eng.rules[idx];
        if let Some(ref nc) = pr.nicoru {
            if !nc.can_be_met(min_n, max_n) {
                continue;
            }
        }
        sc.elig_ex[idx] = 1;
        has_any_ex = true;
        if !pr.is_user_rule && !pr.has_prefilter {
            sc.unidx_ex.push(idx);
        }
    }

    for &idx in &eng.evaluation_indexes {
        let pr = &eng.rules[idx];
        if pr.action_type != 0 {
            if let Some(ref nc) = pr.nicoru {
                let ok = if nc.mode == 1 {
                    nc.can_be_met(min_n, max_n)
                } else {
                    nc.can_be_unmet(min_n, max_n)
                };
                if !ok {
                    continue;
                }
            }
        }
        sc.elig_ev[idx] = 1;
        has_any_ev = true;
        if !pr.is_user_rule && !pr.has_prefilter {
            sc.unidx_ev.push(idx);
        }
    }

    let mut kept: u32 = 0;
    let mut digest: u64 = FNV_OFFSET;

    for cm in comments {
        if !has_any_ex && !has_any_ev {
            apply_fork_commands(
                &cm.commands,
                &eng.forced_commands,
                eng.clear_existing,
                &mut sc.cmd_scratch,
                &mut sc.cmd_out,
            );
            kept += 1;
            if compute_digest {
                digest = fnv1a_update(digest, cm.id.as_bytes());
                digest = fnv1a_update(digest, b"|");
                digest = fnv1a_update(digest, cm.body.as_bytes());
                for c in &sc.cmd_out {
                    digest = fnv1a_update(digest, b",");
                    digest = fnv1a_update(digest, c.as_bytes());
                }
                digest = fnv1a_update(digest, b"\n");
            }
            continue;
        }

        sc.epoch = sc.epoch.wrapping_add(1);
        let epoch = sc.epoch;
        sc.hits.clear();

        if let Some(uidxs) = eng.user_id_map.get(&cm.user_id) {
            for &ridx in uidxs {
                sc.user_marks[ridx] = epoch;
                if sc.cand_marks[ridx] != epoch {
                    sc.cand_marks[ridx] = epoch;
                    sc.hits.push(ridx);
                }
            }
        }
        eng.ac_cs
            .search(cm.body.as_bytes(), &mut sc.cand_marks, epoch, &mut sc.hits);
        if eng.needs_lower {
            let lower = cm.body.to_ascii_lowercase();
            eng.ac_ci
                .search(lower.as_bytes(), &mut sc.cand_marks, epoch, &mut sc.hits);
        }
        if sc.hits.len() > 1 {
            sc.hits.sort_unstable();
        }

        /* Pass 1: Exemption */
        let mut exempted = false;
        if has_any_ex && (!sc.unidx_ex.is_empty() || !sc.hits.is_empty()) {
            let (mut u, mut h) = (0usize, 0usize);
            while u < sc.unidx_ex.len() || h < sc.hits.len() {
                let ridx = if u < sc.unidx_ex.len()
                    && (h >= sc.hits.len() || sc.unidx_ex[u] < sc.hits[h])
                {
                    let v = sc.unidx_ex[u];
                    u += 1;
                    v
                } else {
                    let v = sc.hits[h];
                    h += 1;
                    if sc.elig_ex[v] == 0 {
                        continue;
                    }
                    v
                };
                let pr = &eng.rules[ridx];
                if let Some(ref nc) = pr.nicoru {
                    if !nc.matches(cm.nicoru) {
                        continue;
                    }
                } else {
                    continue;
                }
                let targeted = if pr.is_user_rule {
                    sc.user_marks[ridx] == epoch
                } else if pr.literal_final {
                    true
                } else if let Some(ref rx) = pr.regex {
                    rx.is_match(&cm.body)
                } else {
                    false
                };
                if targeted {
                    exempted = true;
                    break;
                }
            }
        }

        if exempted {
            kept += 1;
            if compute_digest {
                digest = fnv1a_update(digest, cm.id.as_bytes());
                digest = fnv1a_update(digest, b"|");
                digest = fnv1a_update(digest, cm.body.as_bytes());
                for c in &cm.commands {
                    digest = fnv1a_update(digest, b",");
                    digest = fnv1a_update(digest, c.as_bytes());
                }
                digest = fnv1a_update(digest, b"\n");
            }
            continue;
        }

        /* Pass 2: Evaluation */
        let mut cur_body: std::borrow::Cow<'_, str> = std::borrow::Cow::Borrowed(&cm.body);
        let mut rule_applied = false;
        let mut hidden = false;
        let mut has_include = false;
        let mut include_matched = false;

        if has_any_ev && (!sc.unidx_ev.is_empty() || !sc.hits.is_empty()) {
            let (mut u, mut h) = (0usize, 0usize);
            while u < sc.unidx_ev.len() || h < sc.hits.len() {
                let ridx = if u < sc.unidx_ev.len()
                    && (h >= sc.hits.len() || sc.unidx_ev[u] < sc.hits[h])
                {
                    let v = sc.unidx_ev[u];
                    u += 1;
                    v
                } else {
                    let v = sc.hits[h];
                    h += 1;
                    if sc.elig_ev[v] == 0 {
                        continue;
                    }
                    v
                };
                let pr = &eng.rules[ridx];
                if pr.action_type == 0 {
                    if let Some(ref nc) = pr.nicoru {
                        if nc.mode == 1 {
                            let targeted = if pr.is_user_rule {
                                sc.user_marks[ridx] == epoch
                            } else if pr.literal_final {
                                true
                            } else if let Some(ref rx) = pr.regex {
                                rx.is_match(&cm.body)
                            } else {
                                false
                            };
                            if targeted {
                                has_include = true;
                                if nc.matches(cm.nicoru) {
                                    include_matched = true;
                                }
                            }
                        }
                    }
                    continue;
                }

                if let Some(ref nc) = pr.nicoru {
                    if !nc.eval(cm.nicoru) {
                        continue;
                    }
                }

                let targeted = if pr.is_user_rule {
                    sc.user_marks[ridx] == epoch
                } else if pr.literal_final {
                    true
                } else if let Some(ref rx) = pr.regex {
                    rx.is_match(&cm.body)
                } else {
                    false
                };
                if !targeted {
                    continue;
                }

                rule_applied = true;
                if pr.action_type == 1 {
                    hidden = true;
                    break;
                } else if pr.action_type == 2 {
                    if let Some(ref rx) = pr.regex {
                        let replaced = if pr.global {
                            rx.replace_all(&cur_body, regex::NoExpand(&pr.replacement))
                                .into_owned()
                        } else {
                            rx.replace(&cur_body, regex::NoExpand(&pr.replacement))
                                .into_owned()
                        };
                        cur_body = std::borrow::Cow::Owned(replaced);
                    }
                }
            }
        }

        if hidden {
            continue;
        }

        let should_apply_cmd = if has_include { include_matched } else { true };
        if should_apply_cmd {
            apply_fork_commands(
                &cm.commands,
                &eng.forced_commands,
                eng.clear_existing,
                &mut sc.cmd_scratch,
                &mut sc.cmd_out,
            );
        }

        let final_body = if rule_applied {
            sanitize_body(&cur_body)
        } else {
            cur_body
        };

        kept += 1;
        if compute_digest {
            digest = fnv1a_update(digest, cm.id.as_bytes());
            digest = fnv1a_update(digest, b"|");
            digest = fnv1a_update(digest, final_body.as_bytes());
            let cmds_ref = if should_apply_cmd {
                &sc.cmd_out
            } else {
                &cm.commands
            };
            for c in cmds_ref {
                digest = fnv1a_update(digest, b",");
                digest = fnv1a_update(digest, c.as_bytes());
            }
            digest = fnv1a_update(digest, b"\n");
        }
    }

    (kept, digest)
}

/* ===== WASM エクスポート ===== */

struct WasmState {
    workload: Option<Workload>,
    engine: Option<PreparedEngine>,
    scratch: Option<RunScratch>,
    last_kept: u32,
    last_digest: u64,
}

static WASM_STATE: Mutex<WasmState> = Mutex::new(WasmState {
    workload: None,
    engine: None,
    scratch: None,
    last_kept: 0,
    last_digest: 0,
});

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let boxed = vec![0u8; len].into_boxed_slice();
    Box::into_raw(boxed) as *mut u8
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        let s = std::ptr::slice_from_raw_parts_mut(ptr, len);
        drop(Box::from_raw(s));
    }
}

#[no_mangle]
pub unsafe extern "C" fn load_and_prepare(ptr: *const u8, len: usize) -> u32 {
    let bytes = slice::from_raw_parts(ptr, len);
    let w = parse_workload(bytes);
    let eng = prepare_engine(&w);
    let sc = RunScratch::new(eng.rules.len());
    let comment_cnt = w.comments.len() as u32;
    let mut st = WASM_STATE.lock().unwrap();
    st.workload = Some(w);
    st.engine = Some(eng);
    st.scratch = Some(sc);
    comment_cnt
}

#[no_mangle]
pub extern "C" fn run_loaded(compute_digest: u32) -> u32 {
    let mut st = WASM_STATE.lock().unwrap();
    let WasmState {
        workload,
        engine,
        scratch,
        last_kept,
        last_digest,
    } = &mut *st;
    let w = workload.as_ref().unwrap();
    let eng = engine.as_ref().unwrap();
    let sc = scratch.as_mut().unwrap();
    let (kept, digest) = filter_thread(eng, &w.comments, sc, compute_digest != 0);
    *last_kept = kept;
    *last_digest = digest;
    kept
}

#[no_mangle]
pub extern "C" fn get_last_digest_lo() -> u32 {
    (WASM_STATE.lock().unwrap().last_digest & 0xFFFF_FFFF) as u32
}

#[no_mangle]
pub extern "C" fn get_last_digest_hi() -> u32 {
    (WASM_STATE.lock().unwrap().last_digest >> 32) as u32
}
