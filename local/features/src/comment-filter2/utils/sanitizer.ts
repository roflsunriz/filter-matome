// サニタイズユーティリティ

// 計画書に基づく許可されたコメントコマンドのリスト
const ALLOWED_COMMENT_COMMANDS = new Set([
  // サイズ
  "big",
  "medium",
  "small",
  // フォント
  "defont",
  "gothic",
  "mincho",
  // 位置
  "ue",
  "naka",
  "shita",
  // 特殊効果
  "_live",
  "invisible",
  "full",
  "ender",
  "patissier",
  "ca",
  // 一般+プレミアム色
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
  // プレミアム専用色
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
  // 匿名コマンド(ユーザーIDを暗号化するためのもの)
  "184",
  // デバイス系コマンド（正式な一覧が無いため既知の代表例を許可）
  "device:3ds",
  "device:wiiu",
  "device:psvita",
  "device:ps4",
  "device:ps5",
  "device:ps6",
  "device:xbox",
  "device:xbox360",
  "device:xboxone",
  "device:xboxseries",
  "device:nintendo",
  "device:nintendoswitch",
  "device:nintendoswitchlite",
  "device:nintendoswitcholed",
  "device:switch",
  "device:switch2",
]);

/**
 * 正規表現パターンをサニタイズして安全な形式に変換
 * 完全なES6+正規表現フラグサポート（gimuysd）
 */
export function sanitizeRegexPattern(
  pattern: string,
): { pattern: string; flags: string } | null {
  try {
    // 正規表現のフラグを抽出（gimuysdフラグを完全サポート）
    const flagMatch = pattern.match(/^\/(.+)\/([gimuysd]*)$/);

    let cleanPattern: string;
    let flags = "";

    if (flagMatch) {
      cleanPattern = flagMatch[1];
      // ユーザーが指定したフラグを処理
      const userFlags = flagMatch[2];
      flags = normalizeRegexFlags(userFlags);
    } else {
      // スラッシュがない場合はそのまま使用し、デフォルトでgiを適用
      cleanPattern = pattern.replace(/^\/|\/$/g, "");
      flags = "gi";
    }

    // 危険なパターンをチェック
    if (cleanPattern.length === 0) {
      return null;
    }

    // 正規表現として有効かテスト（フラグも含めてチェック）
    new RegExp(cleanPattern, flags);

    return { pattern: cleanPattern, flags };
  } catch (error) {
    window.logger?.warn(
      "[CommentFilter2] Invalid regex pattern:",
      pattern,
      error,
    );
    return null;
  }
}

/**
 * 正規表現フラグを正規化（重複除去、順序統一、無効フラグ検出）
 * サポート: g(global), i(ignorecase), m(multiline), u(unicode), y(sticky), s(dotAll), d(hasIndices)
 */
function normalizeRegexFlags(inputFlags: string): string {
  if (!inputFlags) {
    return "gi"; // デフォルトフラグ
  }

  // サポートされているフラグの定義（ES6+完全対応）
  const supportedFlags = new Set(["g", "i", "m", "u", "y", "s", "d"]);
  const validFlags = new Set<string>();

  // 入力フラグを1文字ずつチェック
  for (const flag of inputFlags) {
    if (supportedFlags.has(flag)) {
      validFlags.add(flag);
    } else {
      window.logger?.warn(
        `[CommentFilter2] Unsupported regex flag ignored: '${flag}'`,
      );
    }
  }

  // フラグが何も指定されていない場合はデフォルト
  if (validFlags.size === 0) {
    return "gi";
  }

  // フラグを決まった順序で並べる（標準的な順序）
  const flagOrder = ["d", "g", "i", "m", "s", "u", "y"];
  const normalizedFlags = flagOrder
    .filter((flag) => validFlags.has(flag))
    .join("");

  return normalizedFlags;
}

/**
 * 置換文字列をサニタイズ
 */
export function sanitizeReplaceString(replace: string): string {
  // 先頭と末尾のスラッシュを除去
  return replace.replace(/^\/|\/$/g, "");
}

/**
 * SMIDをサニタイズ
 */
export function sanitizeSmid(smid: string): string {
  const cleaned = smid.trim();
  const upper = cleaned.toUpperCase();

  if (upper === "ALL") {
    return "ALL";
  }

  if (/^[a-z]{2}\d+$/i.test(cleaned)) {
    return cleaned.toLowerCase();
  }

  return "ALL";
}

/**
 * ニコる数をサニタイズ
 */
export function sanitizeNicoruCount(nicoru: string): number | "EMPTY" {
  const cleaned = nicoru.trim();

  if (cleaned === "EMPTY" || cleaned === "") {
    return "EMPTY";
  }

  const num = parseInt(cleaned, 10);
  if (isNaN(num) || num < 0) {
    return "EMPTY";
  }

  return num;
}

// 4-bit 排他カテゴリマスク (Lean 4 `dedupCommandsFast_eq_spec` で参照仕様との同値性を証明)
const CMD_MASK_SIZE = 1;
const CMD_MASK_FONT = 2;
const CMD_MASK_POSITION = 4;
const CMD_MASK_COLOR = 8;

const COMMAND_CATEGORY_MASK = new Map<string, number>([
  ["big", CMD_MASK_SIZE],
  ["medium", CMD_MASK_SIZE],
  ["small", CMD_MASK_SIZE],
  ["defont", CMD_MASK_FONT],
  ["gothic", CMD_MASK_FONT],
  ["mincho", CMD_MASK_FONT],
  ["ue", CMD_MASK_POSITION],
  ["naka", CMD_MASK_POSITION],
  ["shita", CMD_MASK_POSITION],
  ["white", CMD_MASK_COLOR],
  ["red", CMD_MASK_COLOR],
  ["pink", CMD_MASK_COLOR],
  ["orange", CMD_MASK_COLOR],
  ["yellow", CMD_MASK_COLOR],
  ["green", CMD_MASK_COLOR],
  ["cyan", CMD_MASK_COLOR],
  ["blue", CMD_MASK_COLOR],
  ["purple", CMD_MASK_COLOR],
  ["black", CMD_MASK_COLOR],
  ["white2", CMD_MASK_COLOR],
  ["red2", CMD_MASK_COLOR],
  ["pink2", CMD_MASK_COLOR],
  ["orange2", CMD_MASK_COLOR],
  ["yellow2", CMD_MASK_COLOR],
  ["green2", CMD_MASK_COLOR],
  ["cyan2", CMD_MASK_COLOR],
  ["blue2", CMD_MASK_COLOR],
  ["purple2", CMD_MASK_COLOR],
  ["black2", CMD_MASK_COLOR],
]);

const HEX_COLOR_COMMAND_REGEX = /^#[0-9A-Fa-f]{6}$/;

/**
 * コメントコマンドをサニタイズ（許可リストに基づく + 4-bit マスクによる1パス排他性処理）
 */
export function sanitizeCommentCommands(commands: string[]): string[] {
  const result: string[] = [];
  let usedMask = 0;

  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i];
    if (command.length === 7 && command.charCodeAt(0) === 35) {
      if (!HEX_COLOR_COMMAND_REGEX.test(command)) {
        continue;
      }
      if ((usedMask & CMD_MASK_COLOR) === 0) {
        result.push(command);
        usedMask |= CMD_MASK_COLOR;
      }
      continue;
    }

    const lowerCommand = command.toLowerCase();
    if (!ALLOWED_COMMENT_COMMANDS.has(lowerCommand)) {
      continue;
    }

    const catBit = COMMAND_CATEGORY_MASK.get(lowerCommand);
    if (catBit !== undefined) {
      if ((usedMask & catBit) === 0) {
        result.push(command);
        usedMask |= catBit;
      }
    } else {
      result.push(command);
    }
  }

  return result;
}

const HTML_ESCAPE_REGEX = /[&<>"']/g;
const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * HTMLエスケープ（Lean 4 `escape_html_eliminates_dom`: DOM要素生成ゼロの純粋文字列置換）
 */
export function escapeHtml(text: string): string {
  if (!text) {
    return "";
  }
  return text.replace(HTML_ESCAPE_REGEX, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * コメント本文をサニタイズ
 * <と>は表示のためにそのまま残し、最低限の危険な文字のみをエスケープする。
 * スラッシュ(/)はそのままにしてURLが壊れないようにする。
 */
export function sanitizeCommentBody(body: string): string {
  // 対象文字を含まない場合はコピー・正規表現置換を省略
  if (!body.includes("&") && !body.includes('"') && !body.includes("'")) {
    return body;
  }
  // <と>をそのまま表示するため、手動で最低限のエスケープのみ実行
  return body
    .replace(/&/g, "&amp;") // &を最初にエスケープ（他のエスケープと干渉しないため）
    .replace(/"/g, "&quot;") // ダブルクォートをエスケープ
    .replace(/'/g, "&#x27;"); // シングルクォートをエスケープ
  // <と>は意図的にエスケープしない（お主の要求により）
}
