// フィルターヘルパー - 循環依存を避けるための独立したフィルター処理
import { CONSTANTS } from "@/comment-filter2/utils/constants";
import {
  CF2CommentApiResponse,
  NGWordRule,
  Settings,
  CommentFilter2GlobalData,
} from "@/types/filter-types";
import { DEFAULT_CLEAR_EXISTING_COMMANDS } from "@/comment-filter2/utils/command-settings";

/**
 * グローバルデータを取得
 */
export function getGlobalData(): CommentFilter2GlobalData | null {
  return (
    (window[CONSTANTS.GLOBAL_DATA_KEY] as CommentFilter2GlobalData) || null
  );
}

import type { FilterStorage } from "@/comment-filter2/storage/indexed-db";
import type { JsonCommentFilter } from "@/comment-filter2/filter/json-comment-filter";

let sharedStoragePromise: Promise<FilterStorage> | null = null;
let sharedJsonFilterPromise: Promise<JsonCommentFilter> | null = null;

async function getSharedStorage(): Promise<FilterStorage> {
  if (!sharedStoragePromise) {
    sharedStoragePromise = (async () => {
      const { FilterStorage: StorageCtor } =
        await import("@/comment-filter2/storage/indexed-db");
      const storage = new StorageCtor();
      await storage.initialize();
      return storage;
    })().catch((error) => {
      sharedStoragePromise = null;
      throw error;
    });
  }
  return sharedStoragePromise;
}

async function getSharedJsonFilter(): Promise<JsonCommentFilter> {
  if (!sharedJsonFilterPromise) {
    sharedJsonFilterPromise = (async () => {
      const { JsonCommentFilter: FilterCtor } =
        await import("@/comment-filter2/filter/json-comment-filter");
      return new FilterCtor(false);
    })().catch((error) => {
      sharedJsonFilterPromise = null;
      throw error;
    });
  }
  return sharedJsonFilterPromise;
}

/**
 * 設定を取得（IndexedDBから・共有接続を再利用）
 */
export async function getFilterSettings(): Promise<Settings> {
  try {
    const storage = await getSharedStorage();
    return await storage.getSettings();
  } catch (error) {
    window.logger?.error("[CommentFilter2] Failed to load settings:", error);
    const defaultSettings = {
      debugMode: false,
      isEnabled: true,
      commandSettings: {
        owner: [],
        main: [],
        easy: [],
        normal: [],
      },
      clearExistingCommands: DEFAULT_CLEAR_EXISTING_COMMANDS,
    };
    return defaultSettings;
  }
}

/**
 * ルールを取得（IndexedDBから・共有接続を再利用）
 */
export async function getFilterRules(): Promise<NGWordRule[]> {
  try {
    const storage = await getSharedStorage();
    return await storage.getRules();
  } catch (error) {
    window.logger?.error("[CommentFilter2] Failed to load rules:", error);
    return [];
  }
}

/**
 * データにフィルターを適用（data-interceptor用・共有ストレージ/フィルター再利用）
 */
export async function applyFiltersToData(
  data: CF2CommentApiResponse,
  smid: string | null,
): Promise<CF2CommentApiResponse> {
  try {
    const storage = await getSharedStorage();

    const [settings, jsonRules] = await Promise.all([
      storage.getSettings(),
      storage.getJsonRules(),
    ]);

    // フィルターが有効でない場合は元データを返す
    if (!settings.isEnabled) {
      return data;
    }

    // JSON形式フィルター処理を実行（PreparedJsonRuleCache + Worker プールを再利用）
    const jsonFilter = await getSharedJsonFilter();
    jsonFilter.updateSettings(settings);

    return (await jsonFilter.applyFilters(jsonRules, smid)) || data;
  } catch (error) {
    window.logger?.error("[CommentFilter2] Filter application failed:", error);
    return data; // エラー時は元データを返す
  }
}
