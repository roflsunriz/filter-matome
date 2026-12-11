import {
  filterThread,
  PreparedRuleCache,
  RuleMatchLogEvent,
} from "@/comment-filter2/filter/comment-filter-engine";
import { CF2Thread, NGWordRule, Settings } from "@/types/filter-types";

interface ProcessRequest {
  type: "process";
  payload: {
    threads: CF2Thread[];
    rules: NGWordRule[];
    currentSmid: string | null;
    settings: Settings | null;
    debugMode: boolean;
  };
}

interface ProcessResponse {
  type: "result";
  payload: {
    threads: CF2Thread[];
    logs: RuleMatchLogEvent[];
  };
}

const ctx: DedicatedWorkerGlobalScope =
  self as unknown as DedicatedWorkerGlobalScope;

const preparedRuleCache = new PreparedRuleCache();

ctx.onmessage = (event: MessageEvent<ProcessRequest>) => {
  const { data } = event;

  if (data.type === "process") {
    const { threads, rules, currentSmid, settings, debugMode } = data.payload;

    const effectiveSettings: Settings | null = settings ?? null;
    const { preparedRules, regexCache } = preparedRuleCache.getOrPrepare(
      rules,
      currentSmid,
    );

    const processedThreads: CF2Thread[] = [];
    const allLogs: RuleMatchLogEvent[] = [];

    for (const thread of threads) {
      const { comments, logs } = filterThread({
        thread,
        preparedRules,
        settings: effectiveSettings,
        regexCache,
        debugMode,
      });
      processedThreads.push({ ...thread, comments });
      allLogs.push(...logs);
    }

    const response: ProcessResponse = {
      type: "result",
      payload: {
        threads: processedThreads,
        logs: allLogs,
      },
    };

    ctx.postMessage(response);
  }
};
