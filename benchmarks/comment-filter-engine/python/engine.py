"""
comment-filter2 フルエンジン Python 3 実装
Lean 4 証明済み最適化 (スレッド単位 Nicoru 枝刈り・スパース候補駆動・
Nicoru 先行短絡・4-bit コマンド排他マスク・本文サニタイズ短絡) を完全実装。
"""

import json
import re
import struct
import sys
import time
from collections import deque

FNV_OFFSET = 14695981039346656037
FNV_PRIME = 1099511628211
FNV_MASK = 0xFFFFFFFFFFFFFFFF

CMD_MASK_SIZE = 1
CMD_MASK_FONT = 2
CMD_MASK_POS = 4
CMD_MASK_COL = 8

ALLOWED_COMMANDS = {
    **{c: CMD_MASK_SIZE for c in ("big", "medium", "small")},
    **{c: CMD_MASK_FONT for c in ("defont", "gothic", "mincho")},
    **{c: CMD_MASK_POS for c in ("ue", "naka", "shita")},
    **{
        c: CMD_MASK_COL
        for c in (
            "white", "red", "pink", "orange", "yellow", "green", "cyan", "blue", "purple", "black",
            "white2", "red2", "pink2", "orange2", "yellow2", "green2", "cyan2", "blue2", "purple2", "black2",
        )
    },
    **{
        c: 0
        for c in (
            "_live", "invisible", "full", "ender", "patissier", "ca", "184",
            "device:3ds", "device:wiiu", "device:psvita", "device:ps4", "device:ps5", "device:ps6",
            "device:xbox", "device:xbox360", "device:xboxone", "device:xboxseries",
            "device:nintendo", "device:nintendoswitch", "device:nintendoswitchlite",
            "device:nintendoswitcholed", "device:switch", "device:switch2",
        )
    },
}

HEX_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")


def fnv1a_update(h: int, data: bytes) -> int:
    for b in data:
        h = ((h ^ b) * FNV_PRIME) & FNV_MASK
    return h


def command_type_mask(cmd: str) -> int:
    if len(cmd) == 7 and cmd[0] == "#" and HEX_COLOR_RE.match(cmd):
        return CMD_MASK_COL
    return ALLOWED_COMMANDS.get(cmd.lower(), 0)


def sanitize_commands(cmds: list[str]) -> list[str]:
    out: list[str] = []
    used = 0
    for c in cmds:
        if len(c) == 7 and c[0] == "#":
            if HEX_COLOR_RE.match(c) and (used & CMD_MASK_COL) == 0:
                out.append(c)
                used |= CMD_MASK_COL
            continue
        bit = ALLOWED_COMMANDS.get(c.lower())
        if bit is None:
            continue
        if bit:
            if (used & bit) == 0:
                out.append(c)
                used |= bit
        else:
            out.append(c)
    return out


def apply_fork_commands(orig: list[str], forced: list[str], clear_existing: bool) -> list[str]:
    cur = [] if clear_existing else sanitize_commands(orig)
    if not forced:
        return cur
    for fc in forced:
        fmask = command_type_mask(fc)
        if fmask:
            cur = [c for c in cur if command_type_mask(c) != fmask]
        else:
            fl = fc.lower()
            cur = [c for c in cur if c.lower() != fl]
        cur.append(fc)
    return sanitize_commands(cur)


def sanitize_body(s: str) -> str:
    if "&" not in s and '"' not in s and "'" not in s:
        return s
    return s.replace("&", "&amp;").replace('"', "&quot;").replace("'", "&#x27;")


class AhoCorasick:
    def __init__(self) -> None:
        self.trans: list[dict[str, int]] = [{}]
        self.fail: list[int] = [0]
        self.outputs: list[list[int]] = [[]]

    def add(self, pattern: str, rule_idx: int) -> None:
        cur = 0
        for ch in pattern:
            nxt = self.trans[cur].get(ch)
            if nxt is None:
                nxt = len(self.trans)
                self.trans[cur][ch] = nxt
                self.trans.append({})
                self.fail.append(0)
                self.outputs.append([])
            cur = nxt
        self.outputs[cur].append(rule_idx)

    def build(self) -> None:
        q: deque[int] = deque()
        for nxt in self.trans[0].values():
            self.fail[nxt] = 0
            q.append(nxt)
        while q:
            cur = q.popleft()
            f_cur = self.fail[cur]
            for ch, nxt in self.trans[cur].items():
                q.append(nxt)
                f = f_cur
                while f != 0 and ch not in self.trans[f]:
                    f = self.fail[f]
                fb = self.trans[f].get(ch, 0)
                self.fail[nxt] = fb
                if self.outputs[fb]:
                    self.outputs[nxt].extend(self.outputs[fb])

    def search_into(self, text: str, marks: list[int], epoch: int, hits: list[int]) -> None:
        if len(self.trans) <= 1:
            return
        trans = self.trans
        fail = self.fail
        outputs = self.outputs
        node = 0
        for ch in text:
            nxt = trans[node].get(ch)
            while nxt is None and node != 0:
                node = fail[node]
                nxt = trans[node].get(ch)
            if nxt is not None:
                node = nxt
            outs = outputs[node]
            if outs:
                for ridx in outs:
                    if marks[ridx] != epoch:
                        marks[ridx] = epoch
                        hits.append(ridx)


def does_nicoru_match(op: int, val: int, end: int, n: int) -> bool:
    if op == 0:
        return n == val
    if op == 1:
        return n > val
    if op == 2:
        return n < val
    if op == 3:
        return n >= val
    if op == 4:
        return n <= val
    if op == 5:
        return val <= n <= end
    return True


def can_cond_be_met(op: int, val: int, end: int, min_n: int, max_n: int) -> bool:
    if op == 0:
        return min_n <= val <= max_n
    if op == 1:
        return max_n > val
    if op == 2:
        return min_n < val
    if op == 3:
        return max_n >= val
    if op == 4:
        return min_n <= val
    if op == 5:
        return min_n <= end and val <= max_n
    return True


def can_cond_be_unmet(op: int, val: int, end: int, min_n: int, max_n: int) -> bool:
    if op == 0 or op == 5:
        return True
    if op == 1:
        return min_n <= val
    if op == 2:
        return max_n >= val
    if op == 3:
        return min_n < val
    if op == 4:
        return max_n > val
    return True


def parse_workload(data: bytes):
    assert data[:4] == b"CF2W", "Bad magic"
    pos = 4

    def rd_u8() -> int:
        nonlocal pos
        v = data[pos]
        pos += 1
        return v

    def rd_u32() -> int:
        nonlocal pos
        v = struct.unpack_from("<I", data, pos)[0]
        pos += 4
        return v

    def rd_i32() -> int:
        nonlocal pos
        v = struct.unpack_from("<i", data, pos)[0]
        pos += 4
        return v

    def rd_str() -> str:
        nonlocal pos
        n = rd_u32()
        s = data[pos : pos + n].decode("utf-8")
        pos += n
        return s

    current_smid = rd_str()
    clear_existing = rd_u8() != 0
    forced_count = rd_u32()
    forced_cmds = sanitize_commands([rd_str() for _ in range(forced_count)])

    rule_count = rd_u32()
    rules = []
    for _ in range(rule_count):
        enabled = rd_u8() != 0
        kind = rd_u8()
        pat = rd_str()
        flags = rd_str()
        req = rd_str()
        _is_plain = rd_u8()
        lit_final = rd_u8() != 0
        act = rd_u8()
        rep = rd_str()
        sc = rd_u32()
        smid_ok = False
        for _ in range(sc):
            sm = rd_str()
            if sm == "ALL" or sm == current_smid:
                smid_ok = True
        has_nic = rd_u8() != 0
        nic = None
        if has_nic:
            nic = (rd_u8(), rd_u8(), rd_i32(), rd_i32())
        rules.append((enabled, kind, pat, flags, req, lit_final, act, rep, smid_ok, nic))

    comment_count = rd_u32()
    comments = []
    for _ in range(comment_count):
        cid = rd_str()
        uid = rd_str()
        body = rd_str()
        nic = rd_i32()
        cc = rd_u32()
        cmds = [rd_str() for _ in range(cc)]
        comments.append((cid, uid, body, nic, cmds))

    return clear_existing, forced_cmds, rules, comments


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: python engine.py <workload.bin> [warmup] [rounds]", file=sys.stderr)
        sys.exit(1)
    warmup = int(sys.argv[2]) if len(sys.argv) >= 3 else 10
    rounds = int(sys.argv[3]) if len(sys.argv) >= 4 else 30

    with open(sys.argv[1], "rb") as f:
        clear_existing, forced_cmds, raw_rules, comments = parse_workload(f.read())

    t_prep = time.perf_counter()
    prep = []
    ex_list = []
    ev_list = []
    uid_map: dict[str, list[int]] = {}
    ac_cs = AhoCorasick()
    ac_ci = AhoCorasick()

    for enabled, kind, pat, flags, req, lit_final, act, rep, smid_ok, nic in raw_rules:
        if not enabled or not smid_ok:
            continue
        idx = len(prep)
        is_user = kind == 1 and len(pat) > 0
        rx = None
        has_pref = False
        is_lit_final = False
        is_global = "g" in flags
        is_sticky = "y" in flags
        if is_user:
            uid_map.setdefault(pat, []).append(idx)
        elif pat:
            rf = 0
            if "i" in flags:
                rf |= re.IGNORECASE
            if "m" in flags:
                rf |= re.MULTILINE
            rx = re.compile(pat, rf)
            if req:
                has_pref = True
                is_lit_final = lit_final
                if "i" in flags:
                    ac_ci.add(req.lower(), idx)
                else:
                    ac_cs.add(req, idx)
        if act == 0 and nic is not None:
            ex_list.append(idx)
            if nic[1] == 1:
                ev_list.append(idx)
        elif act != 0:
            ev_list.append(idx)
        prep.append((idx, rx, is_global, is_sticky, is_user, has_pref, is_lit_final, act, rep, nic))

    ac_cs.build()
    ac_ci.build()
    needs_lower = len(ac_ci.trans) > 1
    prep_ms = (time.perf_counter() - t_prep) * 1000.0

    n_rules = len(prep)
    cand_marks = [0] * n_rules
    user_marks = [0] * n_rules
    epoch = 0
    durations: list[float] = []
    final_kept = 0
    final_digest = 0

    for r_i in range(warmup + rounds):
        compute_digest = r_i == warmup + rounds - 1
        t0 = time.perf_counter()
        kept = 0
        digest = FNV_OFFSET

        if comments:
            min_n = min(c[3] for c in comments)
            max_n = max(c[3] for c in comments)
        else:
            min_n = max_n = 0

        elig_ex = [False] * n_rules
        elig_ev = [False] * n_rules
        unidx_ex: list[int] = []
        unidx_ev: list[int] = []
        has_any_ex = False
        has_any_ev = False

        for idx in ex_list:
            pr = prep[idx]
            nic = pr[9]
            if nic is not None and not can_cond_be_met(nic[0], nic[2], nic[3], min_n, max_n):
                continue
            elig_ex[idx] = True
            has_any_ex = True
            if not pr[4] and not pr[5]:
                unidx_ex.append(idx)

        for idx in ev_list:
            pr = prep[idx]
            nic = pr[9]
            if nic is not None and pr[7] != 0:
                ok = (
                    can_cond_be_met(nic[0], nic[2], nic[3], min_n, max_n)
                    if nic[1] == 1
                    else can_cond_be_unmet(nic[0], nic[2], nic[3], min_n, max_n)
                )
                if not ok:
                    continue
            elig_ev[idx] = True
            has_any_ev = True
            if not pr[4] and not pr[5]:
                unidx_ev.append(idx)

        for cid, uid, body, nic_cnt, cmds in comments:
            if not has_any_ex and not has_any_ev:
                out_cmds = apply_fork_commands(cmds, forced_cmds, clear_existing)
                kept += 1
                if compute_digest:
                    digest = fnv1a_update(digest, f"{cid}|{body}".encode("utf-8"))
                    for c in out_cmds:
                        digest = fnv1a_update(digest, f",{c}".encode("utf-8"))
                    digest = fnv1a_update(digest, b"\n")
                continue

            epoch += 1
            hits: list[int] = []
            uidxs = uid_map.get(uid)
            if uidxs:
                for ridx in uidxs:
                    user_marks[ridx] = epoch
                    if cand_marks[ridx] != epoch:
                        cand_marks[ridx] = epoch
                        hits.append(ridx)
            ac_cs.search_into(body, cand_marks, epoch, hits)
            if needs_lower:
                ac_ci.search_into(body.lower(), cand_marks, epoch, hits)
            if len(hits) > 1:
                hits.sort()

            exempted = False
            if has_any_ex and (unidx_ex or hits):
                u = h = 0
                ulen, hlen = len(unidx_ex), len(hits)
                while u < ulen or h < hlen:
                    if u < ulen and (h >= hlen or unidx_ex[u] < hits[h]):
                        ridx = unidx_ex[u]
                        u += 1
                    else:
                        ridx = hits[h]
                        h += 1
                        if not elig_ex[ridx]:
                            continue
                    _, rx, _, is_sticky, is_user, _, is_lit_final, _, _, nic = prep[ridx]
                    if nic is None or not does_nicoru_match(nic[0], nic[2], nic[3], nic_cnt):
                        continue
                    if is_user:
                        targeted = user_marks[ridx] == epoch
                    elif is_lit_final:
                        targeted = True
                    elif rx is not None:
                        targeted = bool(rx.match(body) if is_sticky else rx.search(body))
                    else:
                        targeted = False
                    if targeted:
                        exempted = True
                        break

            if exempted:
                kept += 1
                if compute_digest:
                    digest = fnv1a_update(digest, f"{cid}|{body}".encode("utf-8"))
                    for c in cmds:
                        digest = fnv1a_update(digest, f",{c}".encode("utf-8"))
                    digest = fnv1a_update(digest, b"\n")
                continue

            cur_body = body
            rule_applied = False
            hidden = False
            has_include = False
            include_matched = False

            if has_any_ev and (unidx_ev or hits):
                u = h = 0
                ulen, hlen = len(unidx_ev), len(hits)
                while u < ulen or h < hlen:
                    if u < ulen and (h >= hlen or unidx_ev[u] < hits[h]):
                        ridx = unidx_ev[u]
                        u += 1
                    else:
                        ridx = hits[h]
                        h += 1
                        if not elig_ev[ridx]:
                            continue
                    _, rx, is_global, is_sticky, is_user, _, is_lit_final, act, rep, nic = prep[ridx]
                    if act == 0:
                        if nic is not None and nic[1] == 1:
                            if is_user:
                                targeted = user_marks[ridx] == epoch
                            elif is_lit_final:
                                targeted = True
                            elif rx is not None:
                                targeted = bool(rx.match(body) if is_sticky else rx.search(body))
                            else:
                                targeted = False
                            if targeted:
                                has_include = True
                                if does_nicoru_match(nic[0], nic[2], nic[3], nic_cnt):
                                    include_matched = True
                        continue

                    if nic is not None:
                        m = does_nicoru_match(nic[0], nic[2], nic[3], nic_cnt)
                        if not (m if nic[1] == 1 else not m):
                            continue

                    if is_user:
                        targeted = user_marks[ridx] == epoch
                    elif is_lit_final:
                        targeted = True
                    elif rx is not None:
                        targeted = bool(rx.match(body) if is_sticky else rx.search(body))
                    else:
                        targeted = False
                    if not targeted:
                        continue

                    rule_applied = True
                    if act == 1:
                        hidden = True
                        break
                    elif act == 2 and rx is not None:
                        cur_body = rx.sub(lambda _: rep, cur_body, count=0 if is_global else 1)

            if hidden:
                continue

            should_apply_cmd = (not has_include) or include_matched
            out_cmds = apply_fork_commands(cmds, forced_cmds, clear_existing) if should_apply_cmd else cmds
            if rule_applied:
                cur_body = sanitize_body(cur_body)

            kept += 1
            if compute_digest:
                digest = fnv1a_update(digest, f"{cid}|{cur_body}".encode("utf-8"))
                for c in out_cmds:
                    digest = fnv1a_update(digest, f",{c}".encode("utf-8"))
                digest = fnv1a_update(digest, b"\n")

        elapsed = (time.perf_counter() - t0) * 1000.0
        if r_i >= warmup:
            durations.append(elapsed)
        if compute_digest:
            final_kept = kept
            final_digest = digest

    durations.sort()
    print(
        json.dumps(
            {
                "lang": "python",
                "prepareMs": round(prep_ms, 4),
                "medianMs": round(durations[rounds // 2], 4),
                "averageMs": round(sum(durations) / rounds, 4),
                "minMs": round(durations[0], 4),
                "kept": final_kept,
                "digest": f"{final_digest:016x}",
            }
        )
    )


if __name__ == "__main__":
    main()
