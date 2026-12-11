import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * comment-filter2 フルエンジン Java 21 実装
 * Lean 4 証明済み最適化 (スレッド単位 Nicoru 枝刈り・スパース候補駆動・
 * Nicoru 先行短絡・4-bit コマンド排他マスク・本文サニタイズ短絡) を完全実装。
 */
public final class Engine {
    private static final long FNV_OFFSET = 0xcbf29ce484222325L;
    private static final long FNV_PRIME = 0x100000001b3L;

    private static final int CMD_MASK_SIZE = 1;
    private static final int CMD_MASK_FONT = 2;
    private static final int CMD_MASK_POS = 4;
    private static final int CMD_MASK_COL = 8;

    private static final Map<String, Integer> ALLOWED_COMMANDS = new HashMap<>();
    static {
        for (String c : List.of("big", "medium", "small")) ALLOWED_COMMANDS.put(c, CMD_MASK_SIZE);
        for (String c : List.of("defont", "gothic", "mincho")) ALLOWED_COMMANDS.put(c, CMD_MASK_FONT);
        for (String c : List.of("ue", "naka", "shita")) ALLOWED_COMMANDS.put(c, CMD_MASK_POS);
        for (String c : List.of(
                "white", "red", "pink", "orange", "yellow", "green", "cyan", "blue", "purple", "black",
                "white2", "red2", "pink2", "orange2", "yellow2", "green2", "cyan2", "blue2", "purple2", "black2")) {
            ALLOWED_COMMANDS.put(c, CMD_MASK_COL);
        }
        for (String c : List.of(
                "_live", "invisible", "full", "ender", "patissier", "ca", "184",
                "device:3ds", "device:wiiu", "device:psvita", "device:ps4", "device:ps5", "device:ps6",
                "device:xbox", "device:xbox360", "device:xboxone", "device:xboxseries",
                "device:nintendo", "device:nintendoswitch", "device:nintendoswitchlite",
                "device:nintendoswitcholed", "device:switch", "device:switch2")) {
            ALLOWED_COMMANDS.put(c, 0);
        }
    }

    private static long fnv1aUpdate(long h, byte[] bytes) {
        for (byte b : bytes) {
            h ^= (b & 0xFFL);
            h *= FNV_PRIME;
        }
        return h;
    }

    private static long fnv1aUpdateByte(long h, int b) {
        h ^= (b & 0xFFL);
        return h * FNV_PRIME;
    }

    private static boolean isHexColor(String s) {
        if (s.length() != 7 || s.charAt(0) != '#') return false;
        for (int i = 1; i < 7; i++) {
            char c = s.charAt(i);
            boolean ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!ok) return false;
        }
        return true;
    }

    private static int commandTypeMask(String cmd) {
        if (isHexColor(cmd)) return CMD_MASK_COL;
        Integer m = ALLOWED_COMMANDS.get(cmd.toLowerCase(Locale.ROOT));
        return m == null ? 0 : m;
    }

    private static List<String> sanitizeCommands(List<String> cmds) {
        List<String> out = new ArrayList<>(cmds.size());
        int usedMask = 0;
        for (int i = 0; i < cmds.size(); i++) {
            String c = cmds.get(i);
            if (isHexColor(c)) {
                if ((usedMask & CMD_MASK_COL) == 0) {
                    out.add(c);
                    usedMask |= CMD_MASK_COL;
                }
                continue;
            }
            Integer bit = ALLOWED_COMMANDS.get(c.toLowerCase(Locale.ROOT));
            if (bit == null) continue;
            if (bit != 0) {
                if ((usedMask & bit) == 0) {
                    out.add(c);
                    usedMask |= bit;
                }
            } else {
                out.add(c);
            }
        }
        return out;
    }

    private static List<String> applyForkCommands(
            List<String> orig, List<String> forced, boolean clearExisting) {
        List<String> cur = clearExisting ? new ArrayList<>() : sanitizeCommands(orig);
        if (forced.isEmpty()) return cur;
        for (int f = 0; f < forced.size(); f++) {
            String fc = forced.get(f);
            int fmask = commandTypeMask(fc);
            if (fmask != 0) {
                for (int i = cur.size() - 1; i >= 0; i--) {
                    if (commandTypeMask(cur.get(i)) == fmask) cur.remove(i);
                }
            } else {
                String fl = fc.toLowerCase(Locale.ROOT);
                for (int i = cur.size() - 1; i >= 0; i--) {
                    if (cur.get(i).toLowerCase(Locale.ROOT).equals(fl)) cur.remove(i);
                }
            }
            cur.add(fc);
        }
        return sanitizeCommands(cur);
    }

    private static String sanitizeBody(String s) {
        if (s.indexOf('&') < 0 && s.indexOf('"') < 0 && s.indexOf('\'') < 0) return s;
        StringBuilder sb = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '&') sb.append("&amp;");
            else if (c == '"') sb.append("&quot;");
            else if (c == '\'') sb.append("&#x27;");
            else sb.append(c);
        }
        return sb.toString();
    }

    /* ===== DFA 化 Aho-Corasick (UTF-8 バイト遷移) ===== */
    private static final class AhoCorasick {
        private int[][] next = new int[256][];
        private int[] fail = new int[256];
        private int[] outHead = new int[256];
        private int[] outCount = new int[256];
        private List<List<Integer>> pending = new ArrayList<>();
        private int nodeCount = 0;
        private int[] outputs = new int[256];
        private int outputLen = 0;

        AhoCorasick() {
            newNode();
        }

        private int newNode() {
            if (nodeCount >= next.length) {
                int nc = next.length * 2;
                next = Arrays.copyOf(next, nc);
                fail = Arrays.copyOf(fail, nc);
                outHead = Arrays.copyOf(outHead, nc);
                outCount = Arrays.copyOf(outCount, nc);
            }
            int id = nodeCount++;
            int[] row = new int[256];
            Arrays.fill(row, -1);
            next[id] = row;
            pending.add(null);
            return id;
        }

        void add(byte[] pat, int ruleIdx) {
            int cur = 0;
            for (byte b : pat) {
                int ub = b & 0xFF;
                int nxt = next[cur][ub];
                if (nxt < 0) {
                    nxt = newNode();
                    next[cur][ub] = nxt;
                }
                cur = nxt;
            }
            List<Integer> list = pending.get(cur);
            if (list == null) {
                list = new ArrayList<>(2);
                pending.set(cur, list);
            }
            list.add(ruleIdx);
        }

        private void pushOut(int v) {
            if (outputLen >= outputs.length) outputs = Arrays.copyOf(outputs, outputs.length * 2);
            outputs[outputLen++] = v;
        }

        void build() {
            int[] queue = new int[nodeCount];
            int head = 0, tail = 0;
            for (int b = 0; b < 256; b++) {
                int nxt = next[0][b];
                if (nxt >= 0) {
                    fail[nxt] = 0;
                    queue[tail++] = nxt;
                } else {
                    next[0][b] = 0;
                }
            }
            while (head < tail) {
                int cur = queue[head++];
                int f = fail[cur];
                outHead[cur] = outputLen;
                List<Integer> p = pending.get(cur);
                if (p != null) {
                    for (int i = 0; i < p.size(); i++) pushOut(p.get(i));
                }
                int fh = outHead[f], fc = outCount[f];
                for (int i = 0; i < fc; i++) pushOut(outputs[fh + i]);
                outCount[cur] = outputLen - outHead[cur];

                int[] curRow = next[cur];
                int[] failRow = next[f];
                for (int b = 0; b < 256; b++) {
                    int nxt = curRow[b];
                    if (nxt >= 0) {
                        fail[nxt] = failRow[b];
                        queue[tail++] = nxt;
                    } else {
                        curRow[b] = failRow[b];
                    }
                }
            }
            pending = null;
        }

        int search(byte[] text, int[] marks, int epoch, int[] hits, int hitCount) {
            if (nodeCount <= 1) return hitCount;
            int state = 0;
            for (int i = 0; i < text.length; i++) {
                state = next[state][text[i] & 0xFF];
                int cnt = outCount[state];
                if (cnt > 0) {
                    int h = outHead[state];
                    for (int j = 0; j < cnt; j++) {
                        int ridx = outputs[h + j];
                        if (marks[ridx] != epoch) {
                            marks[ridx] = epoch;
                            hits[hitCount++] = ridx;
                        }
                    }
                }
            }
            return hitCount;
        }
    }

    private static final class RawRule {
        boolean enabled;
        int kind;
        String patternOrUid;
        String flags;
        String requiredToken;
        boolean literalFinal;
        int actionType;
        String replacement;
        boolean smidMatches;
        boolean hasNicoru;
        int nicoruOp;
        int nicoruMode;
        int nicoruValue;
        int nicoruRangeEnd;
    }

    private static final class PreparedRule {
        int index;
        RawRule raw;
        Pattern pattern;
        boolean global;
        boolean sticky;
        boolean isUserRule;
        boolean hasPrefilter;
        boolean literalFinal;
    }

    private static final class Comment {
        String id;
        byte[] idBytes;
        String userId;
        String body;
        byte[] bodyBytes;
        int nicoru;
        List<String> commands;
    }

    private static boolean doesNicoruMatch(RawRule r, int n) {
        return switch (r.nicoruOp) {
            case 0 -> n == r.nicoruValue;
            case 1 -> n > r.nicoruValue;
            case 2 -> n < r.nicoruValue;
            case 3 -> n >= r.nicoruValue;
            case 4 -> n <= r.nicoruValue;
            case 5 -> n >= r.nicoruValue && n <= r.nicoruRangeEnd;
            default -> true;
        };
    }

    private static boolean evalNicoruCond(RawRule r, int n) {
        if (!r.hasNicoru) return true;
        boolean m = doesNicoruMatch(r, n);
        return r.nicoruMode == 1 ? m : !m;
    }

    private static boolean canCondBeMet(RawRule r, int minN, int maxN) {
        return switch (r.nicoruOp) {
            case 0 -> minN <= r.nicoruValue && r.nicoruValue <= maxN;
            case 1 -> maxN > r.nicoruValue;
            case 2 -> minN < r.nicoruValue;
            case 3 -> maxN >= r.nicoruValue;
            case 4 -> minN <= r.nicoruValue;
            case 5 -> minN <= r.nicoruRangeEnd && r.nicoruValue <= maxN;
            default -> true;
        };
    }

    private static boolean canCondBeUnmet(RawRule r, int minN, int maxN) {
        return switch (r.nicoruOp) {
            case 0 -> true;
            case 1 -> minN <= r.nicoruValue;
            case 2 -> maxN >= r.nicoruValue;
            case 3 -> minN < r.nicoruValue;
            case 4 -> maxN > r.nicoruValue;
            case 5 -> true;
            default -> true;
        };
    }

    private static String readStr(ByteBuffer bb) {
        int len = bb.getInt();
        byte[] bytes = new byte[len];
        bb.get(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static boolean matchPattern(PreparedRule pr, String body) {
        Matcher m = pr.pattern.matcher(body);
        return pr.sticky ? m.lookingAt() : m.find();
    }

    private static String replacePattern(PreparedRule pr, String body, String replacement) {
        Matcher m = pr.pattern.matcher(body);
        String quoted = Matcher.quoteReplacement(replacement);
        return pr.global ? m.replaceAll(quoted) : m.replaceFirst(quoted);
    }

    public static void main(String[] args) throws IOException {
        if (args.length < 1) {
            System.err.println("Usage: java Engine <workload.bin> [warmup] [rounds]");
            System.exit(1);
        }
        int warmup = args.length >= 2 ? Integer.parseInt(args[1]) : 10;
        int rounds = args.length >= 3 ? Integer.parseInt(args[2]) : 30;

        byte[] raw = Files.readAllBytes(Path.of(args[0]));
        ByteBuffer bb = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN);
        byte[] magic = new byte[4];
        bb.get(magic);
        if (!new String(magic, StandardCharsets.US_ASCII).equals("CF2W")) {
            throw new IllegalArgumentException("Bad magic");
        }

        String currentSmid = readStr(bb);
        boolean clearExisting = bb.get() != 0;
        int forcedCount = bb.getInt();
        List<String> rawForced = new ArrayList<>(forcedCount);
        for (int i = 0; i < forcedCount; i++) rawForced.add(readStr(bb));
        List<String> forcedCmds = sanitizeCommands(rawForced);

        int rawRuleCount = bb.getInt();
        RawRule[] rawRules = new RawRule[rawRuleCount];
        for (int i = 0; i < rawRuleCount; i++) {
            RawRule r = new RawRule();
            r.enabled = bb.get() != 0;
            r.kind = bb.get() & 0xFF;
            r.patternOrUid = readStr(bb);
            r.flags = readStr(bb);
            r.requiredToken = readStr(bb);
            bb.get(); // is_plain_literal
            r.literalFinal = bb.get() != 0;
            r.actionType = bb.get() & 0xFF;
            r.replacement = readStr(bb);
            int smidCount = bb.getInt();
            for (int s = 0; s < smidCount; s++) {
                String sm = readStr(bb);
                if (sm.equals("ALL") || sm.equals(currentSmid)) r.smidMatches = true;
            }
            r.hasNicoru = bb.get() != 0;
            if (r.hasNicoru) {
                r.nicoruOp = bb.get() & 0xFF;
                r.nicoruMode = bb.get() & 0xFF;
                r.nicoruValue = bb.getInt();
                r.nicoruRangeEnd = bb.getInt();
            }
            rawRules[i] = r;
        }

        int commentCount = bb.getInt();
        Comment[] comments = new Comment[commentCount];
        for (int i = 0; i < commentCount; i++) {
            Comment c = new Comment();
            c.id = readStr(bb);
            c.idBytes = c.id.getBytes(StandardCharsets.UTF_8);
            c.userId = readStr(bb);
            c.body = readStr(bb);
            c.bodyBytes = c.body.getBytes(StandardCharsets.UTF_8);
            c.nicoru = bb.getInt();
            int cc = bb.getInt();
            c.commands = new ArrayList<>(cc);
            for (int j = 0; j < cc; j++) c.commands.add(readStr(bb));
            comments[i] = c;
        }

        /* ===== Prepare ===== */
        long tPrep = System.nanoTime();
        List<PreparedRule> prepList = new ArrayList<>(rawRuleCount);
        List<Integer> exList = new ArrayList<>();
        List<Integer> evList = new ArrayList<>();
        Map<String, List<Integer>> userIdMap = new HashMap<>();
        AhoCorasick acCs = new AhoCorasick();
        AhoCorasick acCi = new AhoCorasick();

        for (RawRule r : rawRules) {
            if (!r.enabled || !r.smidMatches) continue;
            int idx = prepList.size();
            PreparedRule pr = new PreparedRule();
            pr.index = idx;
            pr.raw = r;
            pr.isUserRule = r.kind == 1 && !r.patternOrUid.isEmpty();
            pr.global = r.flags.indexOf('g') >= 0;
            pr.sticky = r.flags.indexOf('y') >= 0;
            if (pr.isUserRule) {
                userIdMap.computeIfAbsent(r.patternOrUid, k -> new ArrayList<>()).add(idx);
            } else if (!r.patternOrUid.isEmpty()) {
                int pflags = 0;
                if (r.flags.indexOf('i') >= 0) pflags |= Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE;
                if (r.flags.indexOf('m') >= 0) pflags |= Pattern.MULTILINE;
                pr.pattern = Pattern.compile(r.patternOrUid, pflags);
                if (!r.requiredToken.isEmpty()) {
                    pr.hasPrefilter = true;
                    pr.literalFinal = r.literalFinal;
                    if (r.flags.indexOf('i') >= 0) {
                        acCi.add(r.requiredToken.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8), idx);
                    } else {
                        acCs.add(r.requiredToken.getBytes(StandardCharsets.UTF_8), idx);
                    }
                }
            }
            if (r.actionType == 0 && r.hasNicoru) {
                exList.add(idx);
                if (r.nicoruMode == 1) evList.add(idx);
            } else if (r.actionType != 0) {
                evList.add(idx);
            }
            prepList.add(pr);
        }
        acCs.build();
        acCi.build();
        boolean needsLower = acCi.nodeCount > 1;
        PreparedRule[] prep = prepList.toArray(new PreparedRule[0]);
        int[] exIdx = exList.stream().mapToInt(Integer::intValue).toArray();
        int[] evIdx = evList.stream().mapToInt(Integer::intValue).toArray();
        double prepMs = (System.nanoTime() - tPrep) / 1e6;

        int ruleCount = prep.length;
        boolean[] eligEx = new boolean[ruleCount];
        boolean[] eligEv = new boolean[ruleCount];
        int[] unidxEx = new int[ruleCount];
        int[] unidxEv = new int[ruleCount];
        int[] candMarks = new int[ruleCount];
        int[] userMarks = new int[ruleCount];
        int[] hits = new int[ruleCount];
        int epoch = 0;

        double[] durations = new double[rounds];
        int finalKept = 0;
        long finalDigest = 0;

        for (int round = 0; round < warmup + rounds; round++) {
            boolean computeDigest = (round == warmup + rounds - 1);
            long t0 = System.nanoTime();
            int kept = 0;
            long digest = FNV_OFFSET;

            int minN = Integer.MAX_VALUE, maxN = Integer.MIN_VALUE;
            for (int i = 0; i < commentCount; i++) {
                int n = comments[i].nicoru;
                if (n < minN) minN = n;
                if (n > maxN) maxN = n;
            }
            if (commentCount == 0) { minN = 0; maxN = 0; }

            Arrays.fill(eligEx, false);
            Arrays.fill(eligEv, false);
            int unidxExCnt = 0, unidxEvCnt = 0;
            boolean hasAnyEx = false, hasAnyEv = false;

            for (int idx : exIdx) {
                PreparedRule pr = prep[idx];
                if (!canCondBeMet(pr.raw, minN, maxN)) continue;
                eligEx[idx] = true;
                hasAnyEx = true;
                if (!pr.isUserRule && !pr.hasPrefilter) unidxEx[unidxExCnt++] = idx;
            }
            for (int idx : evIdx) {
                PreparedRule pr = prep[idx];
                if (pr.raw.hasNicoru && pr.raw.actionType != 0) {
                    boolean ok = pr.raw.nicoruMode == 1
                            ? canCondBeMet(pr.raw, minN, maxN)
                            : canCondBeUnmet(pr.raw, minN, maxN);
                    if (!ok) continue;
                }
                eligEv[idx] = true;
                hasAnyEv = true;
                if (!pr.isUserRule && !pr.hasPrefilter) unidxEv[unidxEvCnt++] = idx;
            }

            for (int ci = 0; ci < commentCount; ci++) {
                Comment cm = comments[ci];
                if (!hasAnyEx && !hasAnyEv) {
                    List<String> outCmds = applyForkCommands(cm.commands, forcedCmds, clearExisting);
                    kept++;
                    if (computeDigest) {
                        digest = fnv1aUpdate(digest, cm.idBytes);
                        digest = fnv1aUpdateByte(digest, '|');
                        digest = fnv1aUpdate(digest, cm.bodyBytes);
                        for (int k = 0; k < outCmds.size(); k++) {
                            digest = fnv1aUpdateByte(digest, ',');
                            digest = fnv1aUpdate(digest, outCmds.get(k).getBytes(StandardCharsets.UTF_8));
                        }
                        digest = fnv1aUpdateByte(digest, '\n');
                    }
                    continue;
                }

                epoch++;
                int hitCnt = 0;
                List<Integer> uidxs = userIdMap.get(cm.userId);
                if (uidxs != null) {
                    for (int k = 0; k < uidxs.size(); k++) {
                        int ridx = uidxs.get(k);
                        userMarks[ridx] = epoch;
                        if (candMarks[ridx] != epoch) {
                            candMarks[ridx] = epoch;
                            hits[hitCnt++] = ridx;
                        }
                    }
                }
                hitCnt = acCs.search(cm.bodyBytes, candMarks, epoch, hits, hitCnt);
                if (needsLower) {
                    byte[] lb = cm.body.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8);
                    hitCnt = acCi.search(lb, candMarks, epoch, hits, hitCnt);
                }
                if (hitCnt > 1) Arrays.sort(hits, 0, hitCnt);

                boolean exempted = false;
                if (hasAnyEx && (unidxExCnt > 0 || hitCnt > 0)) {
                    int u = 0, h = 0;
                    while (u < unidxExCnt || h < hitCnt) {
                        int ridx;
                        if (u < unidxExCnt && (h >= hitCnt || unidxEx[u] < hits[h])) {
                            ridx = unidxEx[u++];
                        } else {
                            ridx = hits[h++];
                            if (!eligEx[ridx]) continue;
                        }
                        PreparedRule pr = prep[ridx];
                        if (!doesNicoruMatch(pr.raw, cm.nicoru)) continue;
                        boolean targeted = pr.isUserRule ? (userMarks[ridx] == epoch)
                                : pr.literalFinal ? true
                                : (pr.pattern != null && matchPattern(pr, cm.body));
                        if (targeted) {
                            exempted = true;
                            break;
                        }
                    }
                }

                if (exempted) {
                    kept++;
                    if (computeDigest) {
                        digest = fnv1aUpdate(digest, cm.idBytes);
                        digest = fnv1aUpdateByte(digest, '|');
                        digest = fnv1aUpdate(digest, cm.bodyBytes);
                        for (int k = 0; k < cm.commands.size(); k++) {
                            digest = fnv1aUpdateByte(digest, ',');
                            digest = fnv1aUpdate(digest, cm.commands.get(k).getBytes(StandardCharsets.UTF_8));
                        }
                        digest = fnv1aUpdateByte(digest, '\n');
                    }
                    continue;
                }

                String curBody = cm.body;
                boolean ruleApplied = false;
                boolean hidden = false;
                boolean hasInclude = false;
                boolean includeMatched = false;

                if (hasAnyEv && (unidxEvCnt > 0 || hitCnt > 0)) {
                    int u = 0, h = 0;
                    while (u < unidxEvCnt || h < hitCnt) {
                        int ridx;
                        if (u < unidxEvCnt && (h >= hitCnt || unidxEv[u] < hits[h])) {
                            ridx = unidxEv[u++];
                        } else {
                            ridx = hits[h++];
                            if (!eligEv[ridx]) continue;
                        }
                        PreparedRule pr = prep[ridx];
                        RawRule rr = pr.raw;
                        if (rr.actionType == 0) {
                            if (rr.hasNicoru && rr.nicoruMode == 1) {
                                boolean targeted = pr.isUserRule ? (userMarks[ridx] == epoch)
                                        : pr.literalFinal ? true
                                        : (pr.pattern != null && matchPattern(pr, cm.body));
                                if (targeted) {
                                    hasInclude = true;
                                    if (doesNicoruMatch(rr, cm.nicoru)) includeMatched = true;
                                }
                            }
                            continue;
                        }

                        if (!evalNicoruCond(rr, cm.nicoru)) continue;
                        boolean targeted = pr.isUserRule ? (userMarks[ridx] == epoch)
                                : pr.literalFinal ? true
                                : (pr.pattern != null && matchPattern(pr, cm.body));
                        if (!targeted) continue;

                        ruleApplied = true;
                        if (rr.actionType == 1) {
                            hidden = true;
                            break;
                        } else if (rr.actionType == 2 && pr.pattern != null) {
                            curBody = replacePattern(pr, curBody, rr.replacement);
                        }
                    }
                }

                if (hidden) continue;

                boolean shouldApplyCmd = !hasInclude || includeMatched;
                List<String> outCmds = shouldApplyCmd
                        ? applyForkCommands(cm.commands, forcedCmds, clearExisting)
                        : cm.commands;
                if (ruleApplied) {
                    curBody = sanitizeBody(curBody);
                }

                kept++;
                if (computeDigest) {
                    digest = fnv1aUpdate(digest, cm.idBytes);
                    digest = fnv1aUpdateByte(digest, '|');
                    digest = fnv1aUpdate(digest, curBody.getBytes(StandardCharsets.UTF_8));
                    for (int k = 0; k < outCmds.size(); k++) {
                        digest = fnv1aUpdateByte(digest, ',');
                        digest = fnv1aUpdate(digest, outCmds.get(k).getBytes(StandardCharsets.UTF_8));
                    }
                    digest = fnv1aUpdateByte(digest, '\n');
                }
            }

            double elapsed = (System.nanoTime() - t0) / 1e6;
            if (round >= warmup) durations[round - warmup] = elapsed;
            if (computeDigest) {
                finalKept = kept;
                finalDigest = digest;
            }
        }

        Arrays.sort(durations);
        double sum = 0.0;
        for (double d : durations) sum += d;
        System.out.printf(
                Locale.ROOT,
                "{\"lang\":\"java\",\"prepareMs\":%.4f,\"medianMs\":%.4f,\"averageMs\":%.4f,\"minMs\":%.4f,\"kept\":%d,\"digest\":\"%016x\"}%n",
                prepMs, durations[rounds / 2], sum / rounds, durations[0], finalKept, finalDigest);
    }
}
