import type { ChatMessage } from "./chat-storage";
import type { ApiConfig } from "./settings-types";
import { beginWindow, fingerprint, type HistoryDraft, type WindowJob } from "./history-window";

// Narrow opt-in for the Vertex OpenAI-compatible endpoint and Float's relay.
export function isVertexArgon(config: ApiConfig) {
    if (config.defaultModel !== "google/gemini-4-argon" || !config.baseUrl ||
        !["Custom", "OpenAI"].includes(config.provider)) return false;
    try {
        const url = new URL(config.baseUrl);
        return /\/api\/vertex(?:\/v1)?(?:\/chat\/completions)?\/?$/.test(url.pathname)
            || (/(^|[.-])aiplatform\.googleapis\.com$/.test(url.hostname)
                && /\/endpoints\/openapi(?:\/chat\/completions)?\/?$/.test(url.pathname));
    } catch { return false; }
}

export function beginArgonWindow(job: WindowJob, scope: unknown[], version: unknown, offline: boolean,
    budget: number, growth: number, history: ChatMessage[]) {
    const draft = beginWindow(job, ["argon-v1", ...scope, offline], version,
        offline ? "线下" : "线上", budget, growth, true, false, crypto.randomUUID());
    draft.implicit = true;
    if (!offline || !draft.enabled) return { draft, history };

    // Offline storage reconstructs user time from reply completion. Keep only
    // original send times for this window, keyed by the persisted turn's user ID.
    const pending = history.at(-1);
    const previous = draft.old?.version === draft.version ? draft.old?.offlineTimes : undefined;
    const adjusted = history.map(m => {
        if (m.role !== "user" || !previous) return m;
        const sent = previous[fingerprint(["msg", m.id])];
        return typeof sent === "string" && Number.isFinite(Date.parse(sent)) && sent <= m.createdAt
            ? { ...m, createdAt: sent } : m;
    });
    const commit = job.saved;
    job.saved = turnId => {
        const anchor = draft.proposed;
        if (anchor && turnId && pending?.id.startsWith("offline_pending_")) {
            const selected = new Set(draft.ids);
            const times = Object.fromEntries(Object.entries(previous ?? {}).filter(([id]) => selected.has(id)));
            const savedId = fingerprint(["msg", turnId + "_user"]);
            const pendingId = fingerprint(["msg", pending.id]);
            if (selected.has(pendingId)) times[savedId] = pending.createdAt;
            if (anchor.start === pendingId) anchor.start = anchor.end = savedId;
            anchor.offlineTimes = times;
        }
        commit?.();
    };
    return { draft, history: adjusted };
}

export function describeArgonWindow(d: HistoryDraft) {
    const action = !d.proposed ? "常规滚动（" + (d.reason ?? "未建立") + "）"
        : d.keep ? "沿用历史起点" : d.old ? "重选历史起点" : "建立历史起点";
    return "Argon " + d.mode + " · " + action + " · 历史估算 " +
        (d.proposed ? d.size : d.baseSize) + " / " + (d.budget + d.growth) + "，命中看实际用量";
}
