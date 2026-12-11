/*
 * comment-filter2 フルエンジン C11 実装 (外部依存ゼロ)
 * Lean 4 証明済み最適化 (スレッド単位 Nicoru 枝刈り・スパース候補駆動・
 * Nicoru 先行短絡・4-bit コマンド排他マスク・本文サニタイズ短絡) を完全実装。
 */

#define _CRT_SECURE_NO_WARNINGS
#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static double now_ms(void) {
    static LARGE_INTEGER freq;
    static int init = 0;
    if (!init) {
        QueryPerformanceFrequency(&freq);
        init = 1;
    }
    LARGE_INTEGER counter;
    QueryPerformanceCounter(&counter);
    return (double)counter.QuadPart * 1000.0 / (double)freq.QuadPart;
}
#else
#include <time.h>
static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}
#endif

/* ===== 基本文字列・バッファ ===== */

typedef struct {
    char *data;
    uint32_t len;
} Str;

typedef struct {
    const uint8_t *buf;
    size_t len;
    size_t pos;
} Reader;

static uint8_t rd_u8(Reader *r) {
    return r->buf[r->pos++];
}

static uint32_t rd_u32(Reader *r) {
    uint32_t v;
    memcpy(&v, r->buf + r->pos, 4);
    r->pos += 4;
    return v;
}

static int32_t rd_i32(Reader *r) {
    int32_t v;
    memcpy(&v, r->buf + r->pos, 4);
    r->pos += 4;
    return v;
}

static Str rd_str(Reader *r) {
    uint32_t n = rd_u32(r);
    char *s = (char *)malloc((size_t)n + 1);
    if (n > 0) memcpy(s, r->buf + r->pos, n);
    s[n] = '\0';
    r->pos += n;
    Str res = {s, n};
    return res;
}

static uint64_t fnv1a_update(uint64_t h, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint64_t)p[i];
        h *= 1099511628211ULL;
    }
    return h;
}

static void ascii_tolower_copy(const char *src, uint32_t len, char *dst) {
    for (uint32_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)src[i];
        dst[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : (char)c;
    }
    dst[len] = '\0';
}

/* ===== 軽量正規表現エンジン (UTF-8 / リテラル・.*・選択|・グループ・文字クラス・^$・i/g/y対応) ===== */

typedef enum {
    RX_LIT,
    RX_DOT,
    RX_CLASS,
    RX_DIGIT,
    RX_SPACE,
    RX_WORD,
    RX_BOL,
    RX_EOL,
    RX_SPLIT,
    RX_JMP,
    RX_MATCH
} RxOp;

typedef struct {
    RxOp op;
    uint8_t byte_val;
    uint8_t negated;
    uint8_t bitmap[32]; /* 256-bit ASCII/byte class */
    int32_t out1;
    int32_t out2;
} RxInst;

typedef struct {
    RxInst *code;
    int32_t len;
    int32_t cap;
    int case_insensitive;
    int global;
    int sticky;
    int multiline;
} Regex;

static int32_t rx_emit(Regex *rx, RxInst inst) {
    if (rx->len >= rx->cap) {
        rx->cap = rx->cap ? rx->cap * 2 : 64;
        rx->code = (RxInst *)realloc(rx->code, (size_t)rx->cap * sizeof(RxInst));
    }
    rx->code[rx->len] = inst;
    return rx->len++;
}

typedef struct {
    const char *p;
    size_t pos;
    size_t len;
    Regex *rx;
} RxParser;

static void rx_parse_alt(RxParser *ps);

static void bm_set(uint8_t bm[32], uint8_t b, int ci) {
    bm[b >> 3] |= (uint8_t)(1u << (b & 7));
    if (ci) {
        if (b >= 'A' && b <= 'Z') {
            uint8_t lb = (uint8_t)(b + 32);
            bm[lb >> 3] |= (uint8_t)(1u << (lb & 7));
        } else if (b >= 'a' && b <= 'z') {
            uint8_t ub = (uint8_t)(b - 32);
            bm[ub >> 3] |= (uint8_t)(1u << (ub & 7));
        }
    }
}

static void rx_parse_atom(RxParser *ps) {
    char c = ps->p[ps->pos];
    if (c == '(') {
        ps->pos++;
        if (ps->pos + 1 < ps->len && ps->p[ps->pos] == '?' && ps->p[ps->pos + 1] == ':') {
            ps->pos += 2;
        }
        rx_parse_alt(ps);
        if (ps->pos < ps->len && ps->p[ps->pos] == ')') ps->pos++;
    } else if (c == '[') {
        ps->pos++;
        RxInst inst;
        memset(&inst, 0, sizeof(inst));
        inst.op = RX_CLASS;
        if (ps->pos < ps->len && ps->p[ps->pos] == '^') {
            inst.negated = 1;
            ps->pos++;
        }
        while (ps->pos < ps->len && ps->p[ps->pos] != ']') {
            uint8_t a = (uint8_t)ps->p[ps->pos++];
            if (a == '\\' && ps->pos < ps->len) a = (uint8_t)ps->p[ps->pos++];
            if (ps->pos + 1 < ps->len && ps->p[ps->pos] == '-' && ps->p[ps->pos + 1] != ']') {
                ps->pos++;
                uint8_t b = (uint8_t)ps->p[ps->pos++];
                if (b == '\\' && ps->pos < ps->len) b = (uint8_t)ps->p[ps->pos++];
                for (int v = a; v <= b; v++) bm_set(inst.bitmap, (uint8_t)v, ps->rx->case_insensitive);
            } else {
                bm_set(inst.bitmap, a, ps->rx->case_insensitive);
            }
        }
        if (ps->pos < ps->len && ps->p[ps->pos] == ']') ps->pos++;
        rx_emit(ps->rx, inst);
    } else if (c == '.') {
        ps->pos++;
        RxInst inst = {RX_DOT, 0, 0, {0}, 0, 0};
        rx_emit(ps->rx, inst);
    } else if (c == '^') {
        ps->pos++;
        RxInst inst = {RX_BOL, 0, 0, {0}, 0, 0};
        rx_emit(ps->rx, inst);
    } else if (c == '$') {
        ps->pos++;
        RxInst inst = {RX_EOL, 0, 0, {0}, 0, 0};
        rx_emit(ps->rx, inst);
    } else if (c == '\\' && ps->pos + 1 < ps->len) {
        ps->pos++;
        char e = ps->p[ps->pos++];
        RxInst inst;
        memset(&inst, 0, sizeof(inst));
        if (e == 'd') inst.op = RX_DIGIT;
        else if (e == 's') inst.op = RX_SPACE;
        else if (e == 'w') inst.op = RX_WORD;
        else {
            inst.op = RX_LIT;
            inst.byte_val = (uint8_t)(ps->rx->case_insensitive && e >= 'A' && e <= 'Z' ? e + 32 : e);
        }
        rx_emit(ps->rx, inst);
    } else {
        ps->pos++;
        RxInst inst;
        memset(&inst, 0, sizeof(inst));
        inst.op = RX_LIT;
        unsigned char uc = (unsigned char)c;
        inst.byte_val = (uint8_t)(ps->rx->case_insensitive && uc >= 'A' && uc <= 'Z' ? uc + 32 : uc);
        rx_emit(ps->rx, inst);
    }
}

static void rx_parse_seq(RxParser *ps) {
    while (ps->pos < ps->len && ps->p[ps->pos] != '|' && ps->p[ps->pos] != ')') {
        int32_t atom_start = ps->rx->len;
        rx_parse_atom(ps);
        int32_t atom_end = ps->rx->len;
        if (ps->pos < ps->len && (ps->p[ps->pos] == '*' || ps->p[ps->pos] == '+' || ps->p[ps->pos] == '?')) {
            char q = ps->p[ps->pos++];
            int lazy = 0;
            if (ps->pos < ps->len && ps->p[ps->pos] == '?') {
                lazy = 1;
                ps->pos++;
            }
            if (q == '*') {
                /* shift atom right by 1 to insert SPLIT at atom_start */
                int32_t atom_len = atom_end - atom_start;
                RxInst dummy = {RX_JMP, 0, 0, {0}, 0, 0};
                rx_emit(ps->rx, dummy);
                memmove(&ps->rx->code[atom_start + 1], &ps->rx->code[atom_start], (size_t)atom_len * sizeof(RxInst));
                /* adjust internal jumps */
                for (int32_t i = atom_start + 1; i <= atom_end; i++) {
                    if (ps->rx->code[i].op == RX_SPLIT || ps->rx->code[i].op == RX_JMP) {
                        ps->rx->code[i].out1 += 1;
                        if (ps->rx->code[i].op == RX_SPLIT) ps->rx->code[i].out2 += 1;
                    }
                }
                RxInst jmp = {RX_JMP, 0, 0, {0}, atom_start, 0};
                int32_t after = rx_emit(ps->rx, jmp) + 1;
                RxInst split = {RX_SPLIT, 0, 0, {0}, lazy ? after : atom_start + 1, lazy ? atom_start + 1 : after};
                ps->rx->code[atom_start] = split;
            } else if (q == '+') {
                int32_t after = ps->rx->len + 1;
                RxInst split = {RX_SPLIT, 0, 0, {0}, lazy ? after : atom_start, lazy ? atom_start : after};
                rx_emit(ps->rx, split);
            } else if (q == '?') {
                int32_t atom_len = atom_end - atom_start;
                RxInst dummy = {RX_JMP, 0, 0, {0}, 0, 0};
                rx_emit(ps->rx, dummy);
                memmove(&ps->rx->code[atom_start + 1], &ps->rx->code[atom_start], (size_t)atom_len * sizeof(RxInst));
                for (int32_t i = atom_start + 1; i <= atom_end; i++) {
                    if (ps->rx->code[i].op == RX_SPLIT || ps->rx->code[i].op == RX_JMP) {
                        ps->rx->code[i].out1 += 1;
                        if (ps->rx->code[i].op == RX_SPLIT) ps->rx->code[i].out2 += 1;
                    }
                }
                int32_t after = atom_end + 1;
                RxInst split = {RX_SPLIT, 0, 0, {0}, lazy ? after : atom_start + 1, lazy ? atom_start + 1 : after};
                ps->rx->code[atom_start] = split;
            }
        }
    }
}

static void rx_parse_alt(RxParser *ps) {
    int32_t start = ps->rx->len;
    rx_parse_seq(ps);
    while (ps->pos < ps->len && ps->p[ps->pos] == '|') {
        ps->pos++;
        int32_t lhs_end = ps->rx->len;
        int32_t lhs_len = lhs_end - start;
        RxInst dummy = {RX_JMP, 0, 0, {0}, 0, 0};
        rx_emit(ps->rx, dummy);
        memmove(&ps->rx->code[start + 1], &ps->rx->code[start], (size_t)lhs_len * sizeof(RxInst));
        for (int32_t i = start + 1; i <= lhs_end; i++) {
            if (ps->rx->code[i].op == RX_SPLIT || ps->rx->code[i].op == RX_JMP) {
                ps->rx->code[i].out1 += 1;
                if (ps->rx->code[i].op == RX_SPLIT) ps->rx->code[i].out2 += 1;
            }
        }
        int32_t jmp_pos = rx_emit(ps->rx, dummy);
        int32_t rhs_start = ps->rx->len;
        rx_parse_seq(ps);
        int32_t end_pos = ps->rx->len;
        RxInst split = {RX_SPLIT, 0, 0, {0}, start + 1, rhs_start};
        ps->rx->code[start] = split;
        ps->rx->code[jmp_pos].op = RX_JMP;
        ps->rx->code[jmp_pos].out1 = end_pos;
    }
}

static void rx_compile(Regex *rx, const char *pattern, uint32_t plen, const char *flags) {
    memset(rx, 0, sizeof(*rx));
    for (const char *f = flags; *f; f++) {
        if (*f == 'i') rx->case_insensitive = 1;
        else if (*f == 'g') rx->global = 1;
        else if (*f == 'y') rx->sticky = 1;
        else if (*f == 'm') rx->multiline = 1;
    }
    RxParser ps = {pattern, 0, plen, rx};
    rx_parse_alt(&ps);
    RxInst m = {RX_MATCH, 0, 0, {0}, 0, 0};
    rx_emit(rx, m);
}

static int rx_exec_at(const Regex *rx, const char *s, size_t slen, size_t pc, size_t sp, size_t *out_end, int depth) {
    if (depth > 4096) return 0;
    for (;;) {
        const RxInst *inst = &rx->code[pc];
        switch (inst->op) {
            case RX_MATCH:
                *out_end = sp;
                return 1;
            case RX_JMP:
                pc = (size_t)inst->out1;
                break;
            case RX_SPLIT:
                if (rx_exec_at(rx, s, slen, (size_t)inst->out1, sp, out_end, depth + 1)) return 1;
                pc = (size_t)inst->out2;
                break;
            case RX_BOL:
                if (sp == 0 || (rx->multiline && s[sp - 1] == '\n')) {
                    pc++;
                    break;
                }
                return 0;
            case RX_EOL:
                if (sp == slen || (rx->multiline && s[sp] == '\n')) {
                    pc++;
                    break;
                }
                return 0;
            case RX_LIT: {
                if (sp >= slen) return 0;
                unsigned char c = (unsigned char)s[sp];
                if (rx->case_insensitive && c >= 'A' && c <= 'Z') c += 32;
                if (c != inst->byte_val) return 0;
                sp++;
                pc++;
                break;
            }
            case RX_DOT: {
                if (sp >= slen || s[sp] == '\n' || s[sp] == '\r') return 0;
                /* UTF-8 multi-byte codepoint skip */
                unsigned char c = (unsigned char)s[sp];
                size_t step = 1;
                if ((c & 0xE0) == 0xC0) step = 2;
                else if ((c & 0xF0) == 0xE0) step = 3;
                else if ((c & 0xF8) == 0xF0) step = 4;
                if (sp + step > slen) step = 1;
                sp += step;
                pc++;
                break;
            }
            case RX_CLASS: {
                if (sp >= slen) return 0;
                unsigned char c = (unsigned char)s[sp];
                int hit = (inst->bitmap[c >> 3] >> (c & 7)) & 1;
                if (inst->negated) hit = !hit;
                if (!hit) return 0;
                sp++;
                pc++;
                break;
            }
            case RX_DIGIT:
                if (sp >= slen || s[sp] < '0' || s[sp] > '9') return 0;
                sp++;
                pc++;
                break;
            case RX_SPACE:
                if (sp >= slen || !(s[sp] == ' ' || s[sp] == '\t' || s[sp] == '\n' || s[sp] == '\r')) return 0;
                sp++;
                pc++;
                break;
            case RX_WORD: {
                if (sp >= slen) return 0;
                unsigned char c = (unsigned char)s[sp];
                if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_')) return 0;
                sp++;
                pc++;
                break;
            }
        }
    }
}

static int rx_find(const Regex *rx, const char *s, size_t slen, size_t start_pos, size_t *mstart, size_t *mend) {
    if (rx->sticky) {
        size_t end = 0;
        if (rx_exec_at(rx, s, slen, 0, start_pos, &end, 0)) {
            *mstart = start_pos;
            *mend = end;
            return 1;
        }
        return 0;
    }
    for (size_t i = start_pos; i <= slen; ) {
        size_t end = 0;
        if (rx_exec_at(rx, s, slen, 0, i, &end, 0)) {
            *mstart = i;
            *mend = end;
            return 1;
        }
        if (i == slen) break;
        unsigned char c = (unsigned char)s[i];
        size_t step = 1;
        if ((c & 0xE0) == 0xC0) step = 2;
        else if ((c & 0xF0) == 0xE0) step = 3;
        else if ((c & 0xF8) == 0xF0) step = 4;
        if (i + step > slen) step = 1;
        i += step;
    }
    return 0;
}

static int rx_test(const Regex *rx, const char *s, size_t slen) {
    size_t ms, me;
    return rx_find(rx, s, slen, 0, &ms, &me);
}

static char *rx_replace(const Regex *rx, const char *s, size_t slen, const char *rep, size_t rlen, size_t *out_len) {
    size_t cap = slen + rlen * 2 + 32;
    char *out = (char *)malloc(cap);
    size_t olen = 0;
    size_t pos = 0;
    while (pos <= slen) {
        size_t ms, me;
        if (!rx_find(rx, s, slen, pos, &ms, &me)) {
            size_t rem = slen - pos;
            if (olen + rem + 1 > cap) { cap = (olen + rem + 1) * 2; out = (char *)realloc(out, cap); }
            memcpy(out + olen, s + pos, rem);
            olen += rem;
            break;
        }
        size_t pre = ms - pos;
        if (olen + pre + rlen + 1 > cap) { cap = (olen + pre + rlen + 1) * 2; out = (char *)realloc(out, cap); }
        if (pre > 0) memcpy(out + olen, s + pos, pre);
        olen += pre;
        if (rlen > 0) memcpy(out + olen, rep, rlen);
        olen += rlen;
        if (!rx->global) {
            size_t rem = slen - me;
            if (olen + rem + 1 > cap) { cap = (olen + rem + 1) * 2; out = (char *)realloc(out, cap); }
            memcpy(out + olen, s + me, rem);
            olen += rem;
            break;
        }
        if (me == pos) {
            if (pos < slen) {
                if (olen + 2 > cap) { cap *= 2; out = (char *)realloc(out, cap); }
                out[olen++] = s[pos++];
            } else {
                break;
            }
        } else {
            pos = me;
        }
    }
    out[olen] = '\0';
    *out_len = olen;
    return out;
}

/* ===== Aho-Corasick オートマトン (バイト単位フラット配列遷移) ===== */

typedef struct {
    int32_t next[256];
    int32_t fail;
    int32_t out_head;
    int32_t out_count;
} AcNode;

typedef struct {
    AcNode *nodes;
    int32_t node_count;
    int32_t node_cap;
    int32_t *outputs;
    int32_t out_count;
    int32_t out_cap;
    /* 構築中用リンク配列 */
    int32_t *pat_rules;
    int32_t *pat_next;
    int32_t pat_count;
    int32_t pat_cap;
    int32_t *node_pat_head;
} AhoCorasick;

static int32_t ac_new_node(AhoCorasick *ac) {
    if (ac->node_count >= ac->node_cap) {
        ac->node_cap = ac->node_cap ? ac->node_cap * 2 : 256;
        ac->nodes = (AcNode *)realloc(ac->nodes, (size_t)ac->node_cap * sizeof(AcNode));
        ac->node_pat_head = (int32_t *)realloc(ac->node_pat_head, (size_t)ac->node_cap * sizeof(int32_t));
    }
    int32_t id = ac->node_count++;
    memset(ac->nodes[id].next, -1, sizeof(ac->nodes[id].next));
    ac->nodes[id].fail = 0;
    ac->nodes[id].out_head = 0;
    ac->nodes[id].out_count = 0;
    ac->node_pat_head[id] = -1;
    return id;
}

static void ac_init(AhoCorasick *ac) {
    memset(ac, 0, sizeof(*ac));
    ac_new_node(ac);
}

static void ac_add(AhoCorasick *ac, const uint8_t *pat, uint32_t len, int32_t rule_idx) {
    int32_t cur = 0;
    for (uint32_t i = 0; i < len; i++) {
        uint8_t b = pat[i];
        int32_t nxt = ac->nodes[cur].next[b];
        if (nxt < 0) {
            nxt = ac_new_node(ac);
            ac->nodes[cur].next[b] = nxt;
        }
        cur = nxt;
    }
    if (ac->pat_count >= ac->pat_cap) {
        ac->pat_cap = ac->pat_cap ? ac->pat_cap * 2 : 256;
        ac->pat_rules = (int32_t *)realloc(ac->pat_rules, (size_t)ac->pat_cap * sizeof(int32_t));
        ac->pat_next = (int32_t *)realloc(ac->pat_next, (size_t)ac->pat_cap * sizeof(int32_t));
    }
    int32_t p = ac->pat_count++;
    ac->pat_rules[p] = rule_idx;
    ac->pat_next[p] = ac->node_pat_head[cur];
    ac->node_pat_head[cur] = p;
}

static void ac_push_out(AhoCorasick *ac, int32_t rule_idx) {
    if (ac->out_count >= ac->out_cap) {
        ac->out_cap = ac->out_cap ? ac->out_cap * 2 : 256;
        ac->outputs = (int32_t *)realloc(ac->outputs, (size_t)ac->out_cap * sizeof(int32_t));
    }
    ac->outputs[ac->out_count++] = rule_idx;
}

static void ac_build(AhoCorasick *ac) {
    int32_t *queue = (int32_t *)malloc((size_t)ac->node_count * sizeof(int32_t));
    int32_t head = 0, tail = 0;

    for (int b = 0; b < 256; b++) {
        int32_t nxt = ac->nodes[0].next[b];
        if (nxt >= 0) {
            ac->nodes[nxt].fail = 0;
            queue[tail++] = nxt;
        } else {
            ac->nodes[0].next[b] = 0;
        }
    }

    while (head < tail) {
        int32_t cur = queue[head++];
        /* 出力配列をフラット化 (自身 + fail 先) */
        ac->nodes[cur].out_head = ac->out_count;
        for (int32_t p = ac->node_pat_head[cur]; p >= 0; p = ac->pat_next[p]) {
            ac_push_out(ac, ac->pat_rules[p]);
        }
        int32_t f = ac->nodes[cur].fail;
        int32_t f_head = ac->nodes[f].out_head;
        int32_t f_cnt = ac->nodes[f].out_count;
        for (int32_t i = 0; i < f_cnt; i++) {
            ac_push_out(ac, ac->outputs[f_head + i]);
        }
        ac->nodes[cur].out_count = ac->out_count - ac->nodes[cur].out_head;

        /* DFA 完全遷移テーブル化 (検索時の failure ループ完全撤廃!) */
        for (int b = 0; b < 256; b++) {
            int32_t nxt = ac->nodes[cur].next[b];
            if (nxt >= 0) {
                ac->nodes[nxt].fail = ac->nodes[f].next[b];
                queue[tail++] = nxt;
            } else {
                ac->nodes[cur].next[b] = ac->nodes[f].next[b];
            }
        }
    }

    free(queue);
}

static inline void ac_search(
    const AhoCorasick *ac,
    const uint8_t *text,
    uint32_t len,
    uint32_t *marks,
    uint32_t epoch,
    int32_t *hits,
    int32_t *hit_count
) {
    if (ac->node_count <= 1) return;
    const AcNode *nodes = ac->nodes;
    const int32_t *outputs = ac->outputs;
    int32_t state = 0;
    for (uint32_t i = 0; i < len; i++) {
        state = nodes[state].next[text[i]];
        int32_t cnt = nodes[state].out_count;
        if (cnt > 0) {
            int32_t head = nodes[state].out_head;
            for (int32_t j = 0; j < cnt; j++) {
                int32_t ridx = outputs[head + j];
                if (marks[ridx] != epoch) {
                    marks[ridx] = epoch;
                    hits[(*hit_count)++] = ridx;
                }
            }
        }
    }
}

/* ===== userId ハッシュテーブル ===== */

typedef struct {
    Str key;
    uint64_t hash;
    int32_t *rule_indexes;
    int32_t count;
    int32_t cap;
} UserBucket;

typedef struct {
    UserBucket *buckets;
    uint32_t mask;
} UserMap;

static void umap_init(UserMap *m, uint32_t size_pow2) {
    m->buckets = (UserBucket *)calloc(size_pow2, sizeof(UserBucket));
    m->mask = size_pow2 - 1;
}

static void umap_add(UserMap *m, Str key, int32_t rule_idx) {
    uint64_t h = fnv1a_update(14695981039346656037ULL, key.data, key.len);
    uint32_t idx = (uint32_t)h & m->mask;
    while (m->buckets[idx].count > 0) {
        if (m->buckets[idx].hash == h && m->buckets[idx].key.len == key.len &&
            memcmp(m->buckets[idx].key.data, key.data, key.len) == 0) {
            break;
        }
        idx = (idx + 1) & m->mask;
    }
    UserBucket *b = &m->buckets[idx];
    if (b->count == 0) {
        b->key = key;
        b->hash = h;
    }
    if (b->count >= b->cap) {
        b->cap = b->cap ? b->cap * 2 : 4;
        b->rule_indexes = (int32_t *)realloc(b->rule_indexes, (size_t)b->cap * sizeof(int32_t));
    }
    b->rule_indexes[b->count++] = rule_idx;
}

static const UserBucket *umap_get(const UserMap *m, const char *s, uint32_t len) {
    uint64_t h = fnv1a_update(14695981039346656037ULL, s, len);
    uint32_t idx = (uint32_t)h & m->mask;
    while (m->buckets[idx].count > 0) {
        if (m->buckets[idx].hash == h && m->buckets[idx].key.len == len &&
            memcmp(m->buckets[idx].key.data, s, len) == 0) {
            return &m->buckets[idx];
        }
        idx = (idx + 1) & m->mask;
    }
    return NULL;
}

/* ===== コマンド許可リスト・4-bit 排他マスク (Lean 4 証明済み) ===== */

#define CMD_MASK_SIZE 1u
#define CMD_MASK_FONT 2u
#define CMD_MASK_POS  4u
#define CMD_MASK_COL  8u

static int is_hex_color(const char *s, uint32_t len) {
    if (len != 7 || s[0] != '#') return 0;
    for (int i = 1; i < 7; i++) {
        char c = s[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return 0;
    }
    return 1;
}

static int classify_command(const char *lower, uint32_t len, uint32_t *out_mask) {
    *out_mask = 0;
    if (len == 0) return 0;
    switch (lower[0]) {
        case '1': return (len == 3 && memcmp(lower, "184", 3) == 0);
        case '_': return (len == 5 && memcmp(lower, "_live", 5) == 0);
        case 'b':
            if (len == 3 && memcmp(lower, "big", 3) == 0) { *out_mask = CMD_MASK_SIZE; return 1; }
            if ((len == 4 && memcmp(lower, "blue", 4) == 0) ||
                (len == 5 && (memcmp(lower, "black", 5) == 0 || memcmp(lower, "blue2", 5) == 0)) ||
                (len == 6 && memcmp(lower, "black2", 6) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 'c':
            if (len == 2 && memcmp(lower, "ca", 2) == 0) return 1;
            if ((len == 4 && memcmp(lower, "cyan", 4) == 0) ||
                (len == 5 && memcmp(lower, "cyan2", 5) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 'd':
            if (len == 6 && memcmp(lower, "defont", 6) == 0) { *out_mask = CMD_MASK_FONT; return 1; }
            if (len > 7 && memcmp(lower, "device:", 7) == 0) {
                const char *d = lower + 7;
                return strcmp(d, "3ds") == 0 || strcmp(d, "wiiu") == 0 || strcmp(d, "psvita") == 0 ||
                       strcmp(d, "ps4") == 0 || strcmp(d, "ps5") == 0 || strcmp(d, "ps6") == 0 ||
                       strcmp(d, "xbox") == 0 || strcmp(d, "xbox360") == 0 || strcmp(d, "xboxone") == 0 ||
                       strcmp(d, "xboxseries") == 0 || strcmp(d, "nintendo") == 0 ||
                       strcmp(d, "nintendoswitch") == 0 || strcmp(d, "nintendoswitchlite") == 0 ||
                       strcmp(d, "nintendoswitcholed") == 0 || strcmp(d, "switch") == 0 ||
                       strcmp(d, "switch2") == 0;
            }
            return 0;
        case 'e': return (len == 5 && memcmp(lower, "ender", 5) == 0);
        case 'f': return (len == 4 && memcmp(lower, "full", 4) == 0);
        case 'g':
            if (len == 6 && memcmp(lower, "gothic", 6) == 0) { *out_mask = CMD_MASK_FONT; return 1; }
            if ((len == 5 && memcmp(lower, "green", 5) == 0) ||
                (len == 6 && memcmp(lower, "green2", 6) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 'i': return (len == 9 && memcmp(lower, "invisible", 9) == 0);
        case 'm':
            if (len == 6 && memcmp(lower, "medium", 6) == 0) { *out_mask = CMD_MASK_SIZE; return 1; }
            if (len == 6 && memcmp(lower, "mincho", 6) == 0) { *out_mask = CMD_MASK_FONT; return 1; }
            return 0;
        case 'n':
            if (len == 4 && memcmp(lower, "naka", 4) == 0) { *out_mask = CMD_MASK_POS; return 1; }
            return 0;
        case 'o':
            if ((len == 6 && memcmp(lower, "orange", 6) == 0) ||
                (len == 7 && memcmp(lower, "orange2", 7) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 'p':
            if (len == 9 && memcmp(lower, "patissier", 9) == 0) return 1;
            if ((len == 4 && memcmp(lower, "pink", 4) == 0) ||
                (len == 5 && memcmp(lower, "pink2", 5) == 0) ||
                (len == 6 && memcmp(lower, "purple", 6) == 0) ||
                (len == 7 && memcmp(lower, "purple2", 7) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 'r':
            if ((len == 3 && memcmp(lower, "red", 3) == 0) ||
                (len == 4 && memcmp(lower, "red2", 4) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 's':
            if (len == 5 && memcmp(lower, "small", 5) == 0) { *out_mask = CMD_MASK_SIZE; return 1; }
            if (len == 5 && memcmp(lower, "shita", 5) == 0) { *out_mask = CMD_MASK_POS; return 1; }
            return 0;
        case 'u':
            if (len == 2 && memcmp(lower, "ue", 2) == 0) { *out_mask = CMD_MASK_POS; return 1; }
            return 0;
        case 'w':
            if ((len == 5 && memcmp(lower, "white", 5) == 0) ||
                (len == 6 && memcmp(lower, "white2", 6) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        case 'y':
            if ((len == 6 && memcmp(lower, "yellow", 6) == 0) ||
                (len == 7 && memcmp(lower, "yellow2", 7) == 0)) { *out_mask = CMD_MASK_COL; return 1; }
            return 0;
        default:
            return 0;
    }
}

static uint32_t get_command_type_mask(const char *cmd, uint32_t len) {
    if (is_hex_color(cmd, len)) return CMD_MASK_COL;
    char lower[64];
    if (len >= sizeof(lower)) return 0;
    ascii_tolower_copy(cmd, len, lower);
    uint32_t m = 0;
    if (classify_command(lower, len, &m)) return m;
    return 0;
}

static uint32_t sanitize_commands_inplace(Str *cmds, uint32_t count) {
    uint32_t used_mask = 0;
    uint32_t out = 0;
    char lower[64];
    for (uint32_t i = 0; i < count; i++) {
        Str c = cmds[i];
        if (is_hex_color(c.data, c.len)) {
            if ((used_mask & CMD_MASK_COL) == 0) {
                cmds[out++] = c;
                used_mask |= CMD_MASK_COL;
            }
            continue;
        }
        if (c.len >= sizeof(lower)) continue;
        ascii_tolower_copy(c.data, c.len, lower);
        uint32_t bit = 0;
        if (!classify_command(lower, c.len, &bit)) continue;
        if (bit != 0) {
            if ((used_mask & bit) == 0) {
                cmds[out++] = c;
                used_mask |= bit;
            }
        } else {
            cmds[out++] = c;
        }
    }
    return out;
}

static uint32_t apply_fork_commands(
    const Str *orig, uint32_t orig_count,
    const Str *forced, uint32_t forced_count,
    int clear_existing,
    Str *out_buf
) {
    uint32_t n = 0;
    if (!clear_existing) {
        for (uint32_t i = 0; i < orig_count; i++) out_buf[n++] = orig[i];
        n = sanitize_commands_inplace(out_buf, n);
    }
    if (forced_count == 0) return n;
    for (uint32_t f = 0; f < forced_count; f++) {
        Str fc = forced[f];
        uint32_t fmask = get_command_type_mask(fc.data, fc.len);
        if (fmask != 0) {
            uint32_t w = 0;
            for (uint32_t i = 0; i < n; i++) {
                if (get_command_type_mask(out_buf[i].data, out_buf[i].len) != fmask) {
                    out_buf[w++] = out_buf[i];
                }
            }
            n = w;
        } else {
            char fl[64], el[64];
            if (fc.len < sizeof(fl)) ascii_tolower_copy(fc.data, fc.len, fl);
            uint32_t w = 0;
            for (uint32_t i = 0; i < n; i++) {
                int eq = 0;
                if (out_buf[i].len == fc.len && fc.len < sizeof(el)) {
                    ascii_tolower_copy(out_buf[i].data, out_buf[i].len, el);
                    eq = (memcmp(fl, el, fc.len) == 0);
                }
                if (!eq) out_buf[w++] = out_buf[i];
            }
            n = w;
        }
        out_buf[n++] = fc;
    }
    return sanitize_commands_inplace(out_buf, n);
}

/* ===== 本文サニタイズ (対象文字なしならゼロコピー) ===== */

static const char *sanitize_body(const char *s, size_t len, char **heap_buf, size_t *out_len) {
    int needs = 0;
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (c == '&' || c == '"' || c == '\'') { needs = 1; break; }
    }
    if (!needs) {
        *out_len = len;
        return s;
    }
    char *dst = (char *)malloc(len * 6 + 1);
    size_t w = 0;
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (c == '&') { memcpy(dst + w, "&amp;", 5); w += 5; }
        else if (c == '"') { memcpy(dst + w, "&quot;", 6); w += 6; }
        else if (c == '\'') { memcpy(dst + w, "&#x27;", 6); w += 6; }
        else { dst[w++] = c; }
    }
    dst[w] = '\0';
    *heap_buf = dst;
    *out_len = w;
    return dst;
}

/* ===== ルール・コメント構造体 ===== */

typedef struct {
    uint8_t enabled;
    uint8_t kind; /* 0 = pattern, 1 = userId */
    Str pattern_or_uid;
    Str flags;
    Str required_token;
    uint8_t is_plain_literal;
    uint8_t literal_match_is_final;
    uint8_t action_type; /* 0 = unspecified, 1 = hide, 2 = replace */
    Str replacement;
    uint8_t smid_matches;
    uint8_t has_nicoru;
    uint8_t nicoru_op;
    uint8_t nicoru_mode; /* 0 = exclude, 1 = include */
    int32_t nicoru_value;
    int32_t nicoru_range_end;
} RawRule;

typedef struct {
    int32_t index;
    const RawRule *raw;
    Regex regex;
    uint8_t has_regex;
    uint8_t is_user_rule;
    uint8_t has_prefilter;
    uint8_t literal_final;
} PreparedRule;

typedef struct {
    Str id;
    Str user_id;
    Str body;
    int32_t nicoru;
    Str *commands;
    uint32_t cmd_count;
} Comment;

static inline int does_nicoru_match(const RawRule *r, int32_t n) {
    switch (r->nicoru_op) {
        case 0: return n == r->nicoru_value;
        case 1: return n > r->nicoru_value;
        case 2: return n < r->nicoru_value;
        case 3: return n >= r->nicoru_value;
        case 4: return n <= r->nicoru_value;
        case 5: return n >= r->nicoru_value && n <= r->nicoru_range_end;
        default: return 1;
    }
}

static inline int eval_nicoru_cond(const RawRule *r, int32_t n) {
    if (!r->has_nicoru) return 1;
    int m = does_nicoru_match(r, n);
    return r->nicoru_mode ? m : !m;
}

static int can_cond_be_met(const RawRule *r, int32_t min_n, int32_t max_n) {
    switch (r->nicoru_op) {
        case 0: return min_n <= r->nicoru_value && r->nicoru_value <= max_n;
        case 1: return max_n > r->nicoru_value;
        case 2: return min_n < r->nicoru_value;
        case 3: return max_n >= r->nicoru_value;
        case 4: return min_n <= r->nicoru_value;
        case 5: return min_n <= r->nicoru_range_end && r->nicoru_value <= max_n;
        default: return 1;
    }
}

static int can_cond_be_unmet(const RawRule *r, int32_t min_n, int32_t max_n) {
    switch (r->nicoru_op) {
        case 0: return 1;
        case 1: return min_n <= r->nicoru_value;
        case 2: return max_n >= r->nicoru_value;
        case 3: return min_n < r->nicoru_value;
        case 4: return max_n > r->nicoru_value;
        case 5: return 1;
        default: return 1;
    }
}

static void sort_i32(int32_t *a, int32_t n) {
    for (int32_t i = 1; i < n; i++) {
        int32_t key = a[i];
        int32_t j = i - 1;
        while (j >= 0 && a[j] > key) {
            a[j + 1] = a[j];
            j--;
        }
        a[j + 1] = key;
    }
}

static int cmp_double(const void *a, const void *b) {
    double da = *(const double *)a;
    double db = *(const double *)b;
    return (da > db) - (da < db);
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "Usage: engine <workload.bin> [warmup] [rounds]\n");
        return 1;
    }
    int warmup = (argc >= 3) ? atoi(argv[2]) : 10;
    int rounds = (argc >= 4) ? atoi(argv[3]) : 30;

    FILE *fp = fopen(argv[1], "rb");
    if (!fp) { fprintf(stderr, "Failed to open %s\n", argv[1]); return 1; }
    fseek(fp, 0, SEEK_END);
    size_t fsize = (size_t)ftell(fp);
    fseek(fp, 0, SEEK_SET);
    uint8_t *fbuf = (uint8_t *)malloc(fsize);
    if (fread(fbuf, 1, fsize, fp) != fsize) { fprintf(stderr, "Read error\n"); return 1; }
    fclose(fp);

    Reader rd = {fbuf, fsize, 0};
    if (fsize < 4 || memcmp(fbuf, "CF2W", 4) != 0) { fprintf(stderr, "Bad magic\n"); return 1; }
    rd.pos = 4;

    Str current_smid = rd_str(&rd);
    int clear_existing = rd_u8(&rd);
    uint32_t forced_count = rd_u32(&rd);
    Str *forced_cmds = (Str *)malloc((size_t)(forced_count + 1) * sizeof(Str));
    for (uint32_t i = 0; i < forced_count; i++) forced_cmds[i] = rd_str(&rd);
    forced_count = sanitize_commands_inplace(forced_cmds, forced_count);

    uint32_t raw_rule_count = rd_u32(&rd);
    RawRule *raw_rules = (RawRule *)calloc(raw_rule_count, sizeof(RawRule));
    for (uint32_t i = 0; i < raw_rule_count; i++) {
        RawRule *r = &raw_rules[i];
        r->enabled = rd_u8(&rd);
        r->kind = rd_u8(&rd);
        r->pattern_or_uid = rd_str(&rd);
        r->flags = rd_str(&rd);
        r->required_token = rd_str(&rd);
        r->is_plain_literal = rd_u8(&rd);
        r->literal_match_is_final = rd_u8(&rd);
        r->action_type = rd_u8(&rd);
        r->replacement = rd_str(&rd);
        uint32_t sc = rd_u32(&rd);
        r->smid_matches = 0;
        for (uint32_t s = 0; s < sc; s++) {
            Str sm = rd_str(&rd);
            if ((sm.len == 3 && memcmp(sm.data, "ALL", 3) == 0) ||
                (sm.len == current_smid.len && memcmp(sm.data, current_smid.data, sm.len) == 0)) {
                r->smid_matches = 1;
            }
            free(sm.data);
        }
        r->has_nicoru = rd_u8(&rd);
        if (r->has_nicoru) {
            r->nicoru_op = rd_u8(&rd);
            r->nicoru_mode = rd_u8(&rd);
            r->nicoru_value = rd_i32(&rd);
            r->nicoru_range_end = rd_i32(&rd);
        }
    }

    uint32_t comment_count = rd_u32(&rd);
    Comment *comments = (Comment *)calloc(comment_count, sizeof(Comment));
    for (uint32_t i = 0; i < comment_count; i++) {
        comments[i].id = rd_str(&rd);
        comments[i].user_id = rd_str(&rd);
        comments[i].body = rd_str(&rd);
        comments[i].nicoru = rd_i32(&rd);
        uint32_t cc = rd_u32(&rd);
        comments[i].cmd_count = cc;
        comments[i].commands = (Str *)malloc((size_t)(cc + 1) * sizeof(Str));
        for (uint32_t j = 0; j < cc; j++) comments[i].commands[j] = rd_str(&rd);
    }

    /* ===== Prepare Rules ===== */
    double t_prep_start = now_ms();
    PreparedRule *prep = (PreparedRule *)calloc(raw_rule_count, sizeof(PreparedRule));
    int32_t prep_count = 0;
    int32_t *ex_list = (int32_t *)malloc((size_t)(raw_rule_count + 1) * sizeof(int32_t));
    int32_t ex_count = 0;
    int32_t *ev_list = (int32_t *)malloc((size_t)(raw_rule_count + 1) * sizeof(int32_t));
    int32_t ev_count = 0;

    AhoCorasick ac_cs, ac_ci;
    ac_init(&ac_cs);
    ac_init(&ac_ci);
    UserMap umap;
    umap_init(&umap, 4096);

    for (uint32_t i = 0; i < raw_rule_count; i++) {
        RawRule *r = &raw_rules[i];
        if (!r->enabled || !r->smid_matches) continue;
        int32_t idx = prep_count++;
        PreparedRule *pr = &prep[idx];
        pr->index = idx;
        pr->raw = r;
        pr->is_user_rule = (r->kind == 1 && r->pattern_or_uid.len > 0);
        if (pr->is_user_rule) {
            umap_add(&umap, r->pattern_or_uid, idx);
        } else if (r->pattern_or_uid.len > 0) {
            rx_compile(&pr->regex, r->pattern_or_uid.data, r->pattern_or_uid.len, r->flags.data);
            pr->has_regex = 1;
            if (r->required_token.len > 0) {
                pr->has_prefilter = 1;
                pr->literal_final = r->literal_match_is_final;
                int ci = (strchr(r->flags.data, 'i') != NULL);
                if (ci) {
                    char *lt = (char *)malloc((size_t)r->required_token.len + 1);
                    ascii_tolower_copy(r->required_token.data, r->required_token.len, lt);
                    ac_add(&ac_ci, (const uint8_t *)lt, r->required_token.len, idx);
                    free(lt);
                } else {
                    ac_add(&ac_cs, (const uint8_t *)r->required_token.data, r->required_token.len, idx);
                }
            }
        }
        if (r->action_type == 0 && r->has_nicoru) {
            ex_list[ex_count++] = idx;
            if (r->nicoru_mode == 1) ev_list[ev_count++] = idx;
        } else if (r->action_type != 0) {
            ev_list[ev_count++] = idx;
        }
    }
    ac_build(&ac_cs);
    ac_build(&ac_ci);
    int needs_lower = (ac_ci.node_count > 1);
    double prep_ms = now_ms() - t_prep_start;

    /* ===== スクラッチ領域 ===== */
    uint8_t *elig_ex = (uint8_t *)malloc((size_t)(prep_count + 1));
    uint8_t *elig_ev = (uint8_t *)malloc((size_t)(prep_count + 1));
    int32_t *unidx_ex = (int32_t *)malloc((size_t)(prep_count + 1) * sizeof(int32_t));
    int32_t *unidx_ev = (int32_t *)malloc((size_t)(prep_count + 1) * sizeof(int32_t));
    uint32_t *cand_marks = (uint32_t *)calloc((size_t)(prep_count + 1), sizeof(uint32_t));
    uint32_t *user_marks = (uint32_t *)calloc((size_t)(prep_count + 1), sizeof(uint32_t));
    int32_t *hits = (int32_t *)malloc((size_t)(prep_count + 1) * sizeof(int32_t));
    char *lower_buf = (char *)malloc(65536);
    Str *cmd_buf = (Str *)malloc(256 * sizeof(Str));

    double *durations = (double *)malloc((size_t)rounds * sizeof(double));
    uint32_t final_kept = 0;
    uint64_t final_digest = 0;
    uint32_t epoch = 0;

    for (int round = 0; round < warmup + rounds; round++) {
        double t0 = now_ms();
        int compute_digest = (round == warmup + rounds - 1);
        uint64_t digest = 14695981039346656037ULL;
        uint32_t kept = 0;

        /* スレッド単位 Nicoru 境界集計 */
        int32_t min_n = 2147483647, max_n = -2147483647 - 1;
        for (uint32_t i = 0; i < comment_count; i++) {
            int32_t n = comments[i].nicoru;
            if (n < min_n) min_n = n;
            if (n > max_n) max_n = n;
        }
        if (comment_count == 0) { min_n = 0; max_n = 0; }

        memset(elig_ex, 0, (size_t)prep_count);
        memset(elig_ev, 0, (size_t)prep_count);
        int32_t unidx_ex_cnt = 0, unidx_ev_cnt = 0;
        int has_any_ex = 0, has_any_ev = 0;

        for (int32_t i = 0; i < ex_count; i++) {
            int32_t idx = ex_list[i];
            const PreparedRule *pr = &prep[idx];
            if (!can_cond_be_met(pr->raw, min_n, max_n)) continue;
            elig_ex[idx] = 1;
            has_any_ex = 1;
            if (!pr->is_user_rule && !pr->has_prefilter) unidx_ex[unidx_ex_cnt++] = idx;
        }
        for (int32_t i = 0; i < ev_count; i++) {
            int32_t idx = ev_list[i];
            const PreparedRule *pr = &prep[idx];
            if (pr->raw->has_nicoru && pr->raw->action_type != 0) {
                int ok = pr->raw->nicoru_mode ? can_cond_be_met(pr->raw, min_n, max_n)
                                              : can_cond_be_unmet(pr->raw, min_n, max_n);
                if (!ok) continue;
            }
            elig_ev[idx] = 1;
            has_any_ev = 1;
            if (!pr->is_user_rule && !pr->has_prefilter) unidx_ev[unidx_ev_cnt++] = idx;
        }

        for (uint32_t ci = 0; ci < comment_count; ci++) {
            const Comment *cm = &comments[ci];
            const char *cur_body = cm->body.data;
            size_t cur_body_len = cm->body.len;
            char *owned_body = NULL;

            if (!has_any_ex && !has_any_ev) {
                uint32_t c_cnt = apply_fork_commands(cm->commands, cm->cmd_count, forced_cmds, forced_count, clear_existing, cmd_buf);
                kept++;
                if (compute_digest) {
                    digest = fnv1a_update(digest, cm->id.data, cm->id.len);
                    digest = fnv1a_update(digest, "|", 1);
                    digest = fnv1a_update(digest, cur_body, cur_body_len);
                    for (uint32_t k = 0; k < c_cnt; k++) {
                        digest = fnv1a_update(digest, ",", 1);
                        digest = fnv1a_update(digest, cmd_buf[k].data, cmd_buf[k].len);
                    }
                    digest = fnv1a_update(digest, "\n", 1);
                }
                continue;
            }

            epoch++;
            int32_t hit_cnt = 0;
            const UserBucket *ub = umap_get(&umap, cm->user_id.data, cm->user_id.len);
            if (ub) {
                for (int32_t k = 0; k < ub->count; k++) {
                    int32_t ridx = ub->rule_indexes[k];
                    user_marks[ridx] = epoch;
                    if (cand_marks[ridx] != epoch) {
                        cand_marks[ridx] = epoch;
                        hits[hit_cnt++] = ridx;
                    }
                }
            }
            ac_search(&ac_cs, (const uint8_t *)cm->body.data, cm->body.len, cand_marks, epoch, hits, &hit_cnt);
            if (needs_lower) {
                ascii_tolower_copy(cm->body.data, cm->body.len, lower_buf);
                ac_search(&ac_ci, (const uint8_t *)lower_buf, cm->body.len, cand_marks, epoch, hits, &hit_cnt);
            }
            if (hit_cnt > 1) sort_i32(hits, hit_cnt);

            /* Pass 1: Exemption */
            int exempted = 0;
            if (has_any_ex && (unidx_ex_cnt > 0 || hit_cnt > 0)) {
                int32_t u = 0, h = 0;
                while (u < unidx_ex_cnt || h < hit_cnt) {
                    int32_t ridx;
                    if (u < unidx_ex_cnt && (h >= hit_cnt || unidx_ex[u] < hits[h])) {
                        ridx = unidx_ex[u++];
                    } else {
                        ridx = hits[h++];
                        if (!elig_ex[ridx]) continue;
                    }
                    const PreparedRule *pr = &prep[ridx];
                    if (!does_nicoru_match(pr->raw, cm->nicoru)) continue;
                    int targeted = 0;
                    if (pr->is_user_rule) targeted = (user_marks[ridx] == epoch);
                    else if (pr->literal_final) targeted = 1;
                    else if (pr->has_regex) targeted = rx_test(&pr->regex, cm->body.data, cm->body.len);
                    if (targeted) {
                        exempted = 1;
                        break;
                    }
                }
            }

            if (exempted) {
                kept++;
                if (compute_digest) {
                    digest = fnv1a_update(digest, cm->id.data, cm->id.len);
                    digest = fnv1a_update(digest, "|", 1);
                    digest = fnv1a_update(digest, cur_body, cur_body_len);
                    for (uint32_t k = 0; k < cm->cmd_count; k++) {
                        digest = fnv1a_update(digest, ",", 1);
                        digest = fnv1a_update(digest, cm->commands[k].data, cm->commands[k].len);
                    }
                    digest = fnv1a_update(digest, "\n", 1);
                }
                continue;
            }

            /* Pass 2: Evaluation */
            int rule_applied = 0;
            int hidden = 0;
            int has_include = 0;
            int include_matched = 0;

            if (has_any_ev && (unidx_ev_cnt > 0 || hit_cnt > 0)) {
                int32_t u = 0, h = 0;
                while (u < unidx_ev_cnt || h < hit_cnt) {
                    int32_t ridx;
                    if (u < unidx_ev_cnt && (h >= hit_cnt || unidx_ev[u] < hits[h])) {
                        ridx = unidx_ev[u++];
                    } else {
                        ridx = hits[h++];
                        if (!elig_ev[ridx]) continue;
                    }
                    const PreparedRule *pr = &prep[ridx];
                    const RawRule *rr = pr->raw;

                    if (rr->action_type == 0) {
                        if (rr->has_nicoru && rr->nicoru_mode == 1) {
                            int targeted = 0;
                            if (pr->is_user_rule) targeted = (user_marks[ridx] == epoch);
                            else if (pr->literal_final) targeted = 1;
                            else if (pr->has_regex) targeted = rx_test(&pr->regex, cm->body.data, cm->body.len);
                            if (targeted) {
                                has_include = 1;
                                if (does_nicoru_match(rr, cm->nicoru)) include_matched = 1;
                            }
                        }
                        continue;
                    }

                    if (!eval_nicoru_cond(rr, cm->nicoru)) continue;

                    int targeted = 0;
                    if (pr->is_user_rule) targeted = (user_marks[ridx] == epoch);
                    else if (pr->literal_final) targeted = 1;
                    else if (pr->has_regex) targeted = rx_test(&pr->regex, cm->body.data, cm->body.len);
                    if (!targeted) continue;

                    rule_applied = 1;
                    if (rr->action_type == 1) {
                        hidden = 1;
                        break;
                    } else if (rr->action_type == 2 && pr->has_regex) {
                        size_t new_len = 0;
                        char *replaced = rx_replace(&pr->regex, cur_body, cur_body_len, rr->replacement.data, rr->replacement.len, &new_len);
                        if (owned_body) free(owned_body);
                        owned_body = replaced;
                        cur_body = replaced;
                        cur_body_len = new_len;
                    }
                }
            }

            if (hidden) {
                if (owned_body) free(owned_body);
                continue;
            }

            uint32_t c_cnt = cm->cmd_count;
            const Str *out_cmds = cm->commands;
            int should_apply_cmd = has_include ? include_matched : 1;
            if (should_apply_cmd) {
                c_cnt = apply_fork_commands(cm->commands, cm->cmd_count, forced_cmds, forced_count, clear_existing, cmd_buf);
                out_cmds = cmd_buf;
            }

            char *san_heap = NULL;
            if (rule_applied) {
                cur_body = sanitize_body(cur_body, cur_body_len, &san_heap, &cur_body_len);
            }

            kept++;
            if (compute_digest) {
                digest = fnv1a_update(digest, cm->id.data, cm->id.len);
                digest = fnv1a_update(digest, "|", 1);
                digest = fnv1a_update(digest, cur_body, cur_body_len);
                for (uint32_t k = 0; k < c_cnt; k++) {
                    digest = fnv1a_update(digest, ",", 1);
                    digest = fnv1a_update(digest, out_cmds[k].data, out_cmds[k].len);
                }
                digest = fnv1a_update(digest, "\n", 1);
            }

            if (san_heap) free(san_heap);
            if (owned_body) free(owned_body);
        }

        double elapsed = now_ms() - t0;
        if (round >= warmup) {
            durations[round - warmup] = elapsed;
        }
        if (compute_digest) {
            final_kept = kept;
            final_digest = digest;
        }
    }

    qsort(durations, (size_t)rounds, sizeof(double), cmp_double);
    double sum = 0.0;
    for (int i = 0; i < rounds; i++) sum += durations[i];

    printf("{\"lang\":\"c\",\"prepareMs\":%.4f,\"medianMs\":%.4f,\"averageMs\":%.4f,\"minMs\":%.4f,\"kept\":%u,\"digest\":\"%016llx\"}\n",
           prep_ms, durations[rounds / 2], sum / rounds, durations[0], final_kept, (unsigned long long)final_digest);

    free(durations);
    return 0;
}
