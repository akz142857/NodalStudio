import { useEffect, useState } from "react";
import {
  countInterruptedAgentPlans,
  listenAgentOrchestratorEvents,
} from "../../../platform/agent-cli-driver";
import { isDesktopRecordStoreAvailable } from "../../../platform/workspace-records";
import { loadStoredOrchestrationByRepo } from "../agent-orchestration";

export interface PremountAgentAwareness {
  interruptedPlanCount: number;
  hygieneWarningCount: number;
}

/**
 * 0-Token Always-Aware premount hook mounted at the TopbarAgentHub level (active even
 * in default `code` mode before `AgentsWorkspace` is lazily mounted). Never invokes LLMs
 * or remote endpoints; only aggregates local deterministic counts.
 */
export function usePremountAgentAwareness(enabled: boolean): PremountAgentAwareness {
  const [counts, setCounts] = useState<PremountAgentAwareness>({
    interruptedPlanCount: 0,
    hygieneWarningCount: 0,
  });

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let refreshSeq = 0;

    const computeFallbackLocalStorageCount = (): number => {
      try {
        const stored = loadStoredOrchestrationByRepo();
        let interrupted = 0;
        for (const repoState of Object.values(stored)) {
          for (const plan of Object.values(repoState.plansById)) {
            if (plan.status === "interrupted") {
              interrupted += 1;
            }
          }
        }
        return interrupted;
      } catch {
        return 0;
      }
    };

    const refresh = async () => {
      const seq = ++refreshSeq;
      let interrupted = 0;
      if (isDesktopRecordStoreAvailable()) {
        try {
          // SQLite is authoritative on desktop (do not Math.max with stale localStorage).
          interrupted = await countInterruptedAgentPlans();
        } catch {
          interrupted = computeFallbackLocalStorageCount();
        }
      } else {
        interrupted = computeFallbackLocalStorageCount();
      }
      if (active && seq === refreshSeq) {
        setCounts((prev) => (
          prev.interruptedPlanCount === interrupted
            ? prev
            : { ...prev, interruptedPlanCount: interrupted }
        ));
      }
    };

    void refresh();
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    let unlisten: (() => void) | null = null;
    void listenAgentOrchestratorEvents(() => {
      void refresh();
    }).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });

    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      unlisten?.();
    };
  }, [enabled]);

  return counts;
}
