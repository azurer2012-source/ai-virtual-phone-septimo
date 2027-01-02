// lib/memory-summarizer.ts
// Auto-summarization engine: summarizes short-term events into long-term memories.
// Trigger: every N events (configurable). Short-term events are NOT deleted after summarization.

import type { MemoryEntry } from "./memory-types";
import { activeSummarizationPrompt } from "./memory-types";
import { loadFreshSummaryTimeline } from "./memory-summary-source";
import { estimateTokens } from "./token-counter";
import { isMemoryChatBusyAcrossTabs, hasMemoryPersistenceFailure, wakeMemorySummary } from "./memory-summary-activity";
import {
    loadMemoryConfig,
    loadMemoryEntriesByType,
    loadSummaryProgress,
    saveSummaryProgress,
    ensureSummaryCycleStart,
    getCoreMemoryCounter,
    type SummaryProgress,
    deleteMemoryEntries,
    getEventCounter,
    consumeEventCounter,
    getLastSummarizedTimestamp,
    setLastSummarizedTimestamp,
} from "./memory-storage";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { loadNativeTimeline, formatTimelineForSummarization, filterTimelineByAllowedSources } from "./short-term-assembler";
import { generateEmbedding, resolveEmbeddingModel } from "./memory-embedding";
import { simpleLLMCall } from "./api-helpers";
import { maybeRunCoreMemoryPipeline } from "./core-memory-builder";

/** Per-character lock to prevent concurrent summarization. */
const summarizingSet = new Set<string>();

export type SummaryResult = { success: boolean; error?: string; remaining?: number; alreadySaved?: boolean };
const HOUR = 3600000;
const entryKey = (e: { sourceApp: string; id: string }) => e.sourceApp + ":" + e.id;

export function pendingSummaryEntries(characterId: string, progress: SummaryProgress, timeline = loadNativeTimeline(characterId, { forSummarization: true })) {
    const config = loadMemoryConfig();
    const coveredAt = progress.coveredAt ?? getLastSummarizedTimestamp(characterId);
    const processed = new Set(progress.processedIds);
    return filterTimelineByAllowedSources(timeline, config.shortTermAllowedSources)
        .filter(e => progress.processedIds !== undefined
            ? (!progress.trackingAfter || e.timestamp > progress.trackingAfter || (e.timestamp === progress.trackingAfter && !!progress.trackingBoundaryIds && !progress.trackingBoundaryIds.includes(entryKey(e)))) && (!processed.has(entryKey(e)) || (e.sourceApp !== "chat" && !!(progress.processedVersions?.[entryKey(e)] || progress.coveredAt) && e.timestamp > (progress.processedVersions?.[entryKey(e)] || progress.coveredAt)!))
            : !coveredAt || e.timestamp > coveredAt || (e.timestamp === coveredAt && !!progress.coveredIds && !progress.coveredIds.includes(entryKey(e))))
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || entryKey(a).localeCompare(entryKey(b)));
}

function eventSource(e: ReturnType<typeof pendingSummaryEntries>[number]) {
    if (e.sourceApp !== "chat") return e.sourceApp;
    return e.sourceDetail === "group" || e.groupSessionId ? "group_chat" : "chat";
}

export function eventBalance(progress: SummaryProgress, entries: ReturnType<typeof pendingSummaryEntries>) {
    const pending = new Set(entries.map(entryKey));
    const linked = Object.values(progress.eventGroups || {}).filter(ids => ids.some(id => pending.has(id))).length;
    const sources = new Set(entries.map(eventSource));
    const other = Object.entries(progress.sourceCounts || {}).reduce((sum, [source, units]) =>
        sum + (sources.has(source as ReturnType<typeof eventSource>) ? units : 0), 0);
    return linked + other + Math.max(0, (progress.unassigned ?? getEventCounter(progress.characterId)) - (progress.frozenEvents || 0));
}

export function evaluateTimeSummary(progress: SummaryProgress, entries: ReturnType<typeof pendingSummaryEntries>, now = Date.now(), busy = false, latestActivity?: string) {
    if (progress.attempt) return { reason: progress.attempt.error || "上次请求结果未确认，请手动接续前核对记录", nextAt: undefined };
    if (progress.automaticHold) return { reason: progress.automaticHold, nextAt: undefined };
    if (!entries.length) return { reason: "没有待整理的新材料", nextAt: undefined };
    const start = Date.parse(progress.completedAt || progress.cycleStartedAt || progress.coveredAt || entries[0].timestamp);
    if (!progress.completedAt && !progress.coveredAt && !progress.cycleStartedAt && now - start >= 96 * HOUR) return { reason: "首次待处理材料较早，请先手动接续确认范围", nextAt: undefined };
    if (entries.length < 4) return { reason: "待整理材料不足 4 条", nextAt: undefined };
    if (busy) return { reason: "等待本轮回复与工具链保存完成", nextAt: now + 90000 };
    const recent = latestActivity ?? entries.filter(e => e.sourceApp === "chat").at(-1)?.timestamp;
    const idleAt = recent ? Date.parse(recent) + HOUR : 0;
    const nextAt = Math.min(Math.max(start + 72 * HOUR, idleAt), start + 96 * HOUR);
    return { reason: now >= nextAt ? "待整理" : now < start + 72 * HOUR ? "等待三天周期" : "等待聊天空档（60 分钟）", nextAt };
}

export function summaryTemplateError(config: ReturnType<typeof loadMemoryConfig>) {
    return /\{\{events\}\}/i.test(activeSummarizationPrompt(config))
        ? undefined : "总结提示词缺少 {{events}}，请先在记忆设置中补回材料变量";
}

export async function inspectTimeSummary(characterId: string) {
    let progress = await loadSummaryProgress(characterId);
    if (!progress.coveredAt) progress.coveredAt = getLastSummarizedTimestamp(characterId) ?? undefined;
    const timeline = await loadFreshSummaryTimeline(characterId);
    const entries = pendingSummaryEntries(characterId, progress, timeline);
    const templateError = summaryTemplateError(loadMemoryConfig());
    if (templateError) return { progress, entries, reason: templateError, nextAt: undefined, templateError };
    if (!progress.completedAt && !progress.coveredAt && !progress.cycleStartedAt && entries.length && Date.now() - Date.parse(entries[0].timestamp) < 96 * HOUR) {
        await ensureSummaryCycleStart(characterId, entries[0].timestamp);
        progress = await loadSummaryProgress(characterId);
    }
    if (hasMemoryPersistenceFailure(characterId)) return { progress, entries, reason: "聊天保存失败，已暂停整理；请重新打开并确认聊天记录", nextAt: undefined };
    const latestActivity = timeline.filter(e => e.sourceApp === "chat").at(-1)?.timestamp;
    return { progress, entries, ...evaluateTimeSummary(progress, entries, Date.now(), await isMemoryChatBusyAcrossTabs(characterId), latestActivity) };
}

export async function maybeRunSummarization(characterId: string, characterName: string): Promise<void> {
    const config = loadMemoryConfig();
    if (!config.autoSummarizeEnabled) return;
    if (config.summarizationMode === "time") {
        const state = await inspectTimeSummary(characterId);
        if (state.nextAt === undefined) return;
        if (state.nextAt > Date.now()) { wakeMemorySummary(characterId); return; }
    } else {
        const progress = await loadSummaryProgress(characterId);
        if (progress.attempt || progress.automaticHold) return;
        if ((progress.unassigned ?? getEventCounter(characterId)) + Object.values(progress.sourceCounts || {}).reduce((n, v) => n + v, 0) + Object.keys(progress.eventGroups || {}).length < config.summarizationEventInterval) return;
        const pending = pendingSummaryEntries(characterId, progress, await loadFreshSummaryTimeline(characterId));
        if (eventBalance(progress, pending) < config.summarizationEventInterval) return;
    }
    await runSummarizationPipeline(characterId, characterName, { automatic: true });
}

// Web Locks 跨标签页互斥。平台不支持时停止生成，保留材料；不采用有竞态的 KV 假锁。
export async function runSummarizationPipeline(characterId: string, characterName: string, options?: SummaryOptions): Promise<SummaryResult> {
    if (summarizingSet.has(characterId)) return { success: false, error: "该角色正在整理记忆" };
    if (typeof navigator === "undefined" || !navigator.locks) return { success: false, error: "当前浏览器不支持安全的跨标签页记忆锁，请使用较新浏览器" };
    summarizingSet.add(characterId);
    try {
        return await navigator.locks.request("float-memory-summary:" + characterId, { ifAvailable: true }, async lock => {
            if (!lock) return { success: false, error: "另一个标签页正在整理该角色记忆" };
            try { return await runLockedSummary(characterId, characterName, options); }
            catch { return { success: false, error: "记忆保存或读取失败，未确认的批次已保留，请核对后手动重试" }; }
        });
    } finally { summarizingSet.delete(characterId); }
}
type SummaryOptions = { force?: boolean; sinceTimestamp?: string; automatic?: boolean; oldestFirst?: boolean; expectedOldestIds?: string[]; expectedPreview?: string };

export function summaryPromptFor(entries: ReturnType<typeof pendingSummaryEntries>, name: string, config: ReturnType<typeof loadMemoryConfig>): string {
    const formatted = formatTimelineForSummarization(entries);
    if (!formatted) return "";
    const fields: Record<string,string> = { char:name, earliest:formatted.earliest, latest:formatted.latest, events:formatted.eventsText };
    return activeSummarizationPrompt(config).replace(/\{\{(char|earliest|latest|events)\}\}/gi,
        (_, key: string) => fields[key.toLowerCase()]);
}
function oldestBatch(entries: ReturnType<typeof pendingSummaryEntries>, name: string, config: ReturnType<typeof loadMemoryConfig>) {
    let low = 0, high = entries.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(summaryPromptFor(entries.slice(0, mid), name, config)) <= 24000) low = mid; else high = mid - 1;
    }
    return entries.slice(0, low);
}
async function previewVersion(batch: ReturnType<typeof pendingSummaryEntries>, total: number, prompt: string) {
    const data = JSON.stringify([total, prompt, batch.map(e => [entryKey(e), e.timestamp, e.content])]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
    return Array.from(new Uint8Array(digest)).join(".");
}

export async function previewOldestSummary(characterId: string, name: string) {
    const progress = await loadSummaryProgress(characterId);
    const entries = pendingSummaryEntries(characterId, progress, await loadFreshSummaryTimeline(characterId));
    const config = loadMemoryConfig();
    const templateError = summaryTemplateError(config);
    const batch = templateError ? [] : oldestBatch(entries, name, config);
    return { version: await previewVersion(batch, entries.length, batch.length ? summaryPromptFor(batch, name, config) : ""), ids: batch.map(entryKey), total: entries.length, count: batch.length, earliest: batch[0]?.timestamp, latest: batch.at(-1)?.timestamp,
        remaining: entries.length - batch.length,
        error: templateError || (entries.length && !batch.length ? "最早的一条完整记录连同提示词已超过约 24000 估算 tokens，无法安全整理；请在原记录处核对，历史未截断或删除" : undefined) };
}

/**
 * Run the full summarization pipeline.
 * Reads events since last summarization, summarizes them, saves as long-term memory.
 * Does NOT delete short-term events — they are only trimmed by token budget elsewhere.
 * API config is resolved from auxiliary binding (global, not per-character).
 */
async function runLockedSummary(characterId: string, characterName: string, options?: SummaryOptions): Promise<SummaryResult> {
    const config = loadMemoryConfig();
    const error = summaryTemplateError(config);
    if (error) return { success: false, error };

    let progress = await loadSummaryProgress(characterId);
    progress = { ...progress, coveredAt: progress.coveredAt ?? getLastSummarizedTimestamp(characterId) ?? undefined };
    if (await isMemoryChatBusyAcrossTabs(characterId)) return { success: false, error: "请等待本轮回复与工具链保存完成" };
    if (options?.automatic && (!config.autoSummarizeEnabled || progress.attempt || progress.automaticHold)) return { success: false, error: progress.automaticHold || progress.attempt?.error };
    const consumedCounter = progress.unassigned ?? getEventCounter(characterId);
    const snapshot = await loadFreshSummaryTimeline(characterId);
    const pending = pendingSummaryEntries(characterId, progress, snapshot);
    if (options?.automatic && config.summarizationMode !== "time" &&
        (pending.length < 4 || eventBalance(progress, pending) < config.summarizationEventInterval)) return { success: false };
    if (options?.automatic && config.summarizationMode === "time") {
        const decision = evaluateTimeSummary(progress, pending, Date.now(), false, snapshot.filter(e => e.sourceApp === "chat").at(-1)?.timestamp);
        if (decision.nextAt === undefined || decision.nextAt > Date.now()) return { success: false, error: decision.reason };
    }
    const apiConfig = resolveAuxiliaryApiConfig("memorySummaryApiConfigId");
    if (!apiConfig) {
        await saveSummaryProgress({ ...progress, status: "未配置记忆总结 API", attempt: { id: "missing-config", startedAt: new Date().toISOString(), error: "未配置记忆总结 API，请配置后手动接续" } });
        return { success: false, error: "未配置记忆总结 API（请在绑定配置 → 辅助API绑定中设置）" };
    }
    let allEntries = options?.force || options?.sinceTimestamp
        ? filterTimelineByAllowedSources(snapshot, config.shortTermAllowedSources).filter(e => !options?.sinceTimestamp || e.timestamp > options.sinceTimestamp)
            .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || entryKey(a).localeCompare(entryKey(b)))
        : pending;
    if (options?.oldestFirst) allEntries = oldestBatch(pending, characterName, config);
    if (options?.expectedPreview && options.expectedPreview !== await previewVersion(allEntries, pending.length,
        allEntries.length ? summaryPromptFor(allEntries, characterName, config) : "")) {
        return { success: false, error: "本批材料或范围已变化，请重新预览确认" };
    }
    if (options?.expectedOldestIds && JSON.stringify(allEntries.map(entryKey)) !== JSON.stringify(options.expectedOldestIds)) return { success: false, error: "待处理范围已变化，请重新查看本批范围后开始" };
    if (options?.oldestFirst && pending.length && !allEntries.length) return { success: false, error: "最早的一条完整记录连同提示词已超过约 24000 估算 tokens，无法安全整理；历史未截断或删除" };
    // 显式最早批次可消化不足 4 条的尾部；自动及原范围入口保留原限制。
    if (allEntries.length < (options?.oldestFirst ? 1 : 4)) return { success: false, error: allEntries.length ? "事件不足 4 条" : "没有可总结的事件" };
    // 范围重选只有完整覆盖未处理前缀才推进进度；快照冻结后新消息留给下一批。
    const selected = new Set(allEntries.map(entryKey));
    const continuous = pending.length > 0 && selected.has(entryKey(pending[0])) && pending.every(e => e.timestamp >= allEntries.at(-1)!.timestamp || selected.has(entryKey(e)));
    const formatted = formatTimelineForSummarization(allEntries);
    if (!formatted) return { success: false, error: "格式化事件数据失败" };

    const { eventsText, earliest, latest } = formatted;

    const summaryPrompt = summaryPromptFor(allEntries, characterName, config);

    // 辅助 API 未登记可靠的上下文上限。过大的批次明确停下，避免静默截断或盲目分段收费。
    if (estimateTokens(summaryPrompt) > 24000) {
        const error = "待整理材料超过本地安全输入预算（约 24000 tokens），接口上下文上限未知；请使用“从最早待处理开始”分批接续；每批保存一条并产生一次总结调用，原进度保留";
        await saveSummaryProgress({ ...progress, attempt: { id: "input-limit", startedAt: new Date().toISOString(), error } });
        return { success: false, error };
    }
    const materialIds = allEntries.map(entryKey).sort();
    const materialHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(summaryPrompt)))).map(byte => byte.toString(16).padStart(2, "0")).join("");
    if (options?.force || options?.sinceTimestamp) {
        const prior = await loadMemoryEntriesByType(characterId, "long_term");
        if (prior.some(e => e.metadata?.summaryMaterialHash === materialHash || (Array.isArray(e.metadata?.priorHashes) && e.metadata.priorHashes.includes(materialHash)))) {
            return { success: true, alreadySaved: true, remaining: pending.length };
        }
    }
    const batchId = "mem_lt_" + crypto.randomUUID();
    progress = { ...progress, attempt: { id: batchId, startedAt: new Date().toISOString() } };
    await saveSummaryProgress(progress);
    const fail = async (error: string): Promise<SummaryResult> => {
        await saveSummaryProgress({ ...progress, attempt: { ...progress.attempt!, error } });
        return { success: false, error };
    };
    // Call LLM for summarization — compatible with all providers
    // label 用于在「底层调用大模型日志」中标识这是记忆总结调用
    const result = await requestSummary(apiConfig, summaryPrompt, characterName);

    if (!result.content?.trim()) {
        return fail(result.error ? "总结请求失败，请检查已有接口日志后手动重试" : "LLM 返回了空内容");
    }

    if (result.wasTruncated) {
        console.warn("[MemorySummarizer] Summary generation truncated:", result.finishReason);
        return fail("记忆总结结果疑似被截断，已取消入库，请稍后重试或提高模型输出上限");
    }

    const summary = result.content.trim();

    // Generate embedding for the summary (only if vector recall is enabled)
    let embedding: number[] | undefined;
    const embeddingApiConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    if (embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig)) {
        try {
            const emb = await generateEmbedding(summary, embeddingApiConfig);
            if (emb) embedding = emb;
        } catch { /* ignore */ }
    }

    // Determine sourceApp: use the most common source among summarized entries
    const sourceCounts = new Map<string, number>();
    for (const e of allEntries) {
        sourceCounts.set(e.sourceApp, (sourceCounts.get(e.sourceApp) || 0) + 1);
    }
    let dominantSource = "chat";
    let maxCount = 0;
    for (const [src, count] of sourceCounts) {
        if (count > maxCount) { dominantSource = src; maxCount = count; }
    }
    const sourceSessionIds = Array.from(new Set(
        allEntries
            .map(entry => entry.sessionId)
            .filter((sessionId): sessionId is string => Boolean(sessionId)),
    ));

    // Save as long-term memory
    const now = new Date().toISOString();
    const longTermEntry: MemoryEntry = {
        id: batchId,
        characterId,
        sourceApp: dominantSource as MemoryEntry["sourceApp"],
        type: "long_term",
        content: summary,
        embedding,
        importance: 0.8,
        createdAt: now,
        updatedAt: now,
        metadata: {
            summarizedEvents: allEntries.length,
            timeSpan: `${earliest} ~ ${latest}`,
            sourceSessionIds,
        },
    };
    const fresh = new Map(filterTimelineByAllowedSources(await loadFreshSummaryTimeline(characterId),
        loadMemoryConfig().shortTermAllowedSources).map(e => [entryKey(e), e]));
    if (allEntries.some(e => {
        const current = fresh.get(entryKey(e));
        return !current || current.content !== e.content || current.timestamp !== e.timestamp;
    })) return fail("整理期间材料已变化，请核对后手动接续");
    const remaining = pending.filter(e => !selected.has(entryKey(e)));
    const processedIds = [...new Set([...(progress.processedIds || []), ...materialIds])];
    const processedVersions = { ...progress.processedVersions };
    for (const entry of allEntries) if (entry.sourceApp !== "chat") processedVersions[entryKey(entry)] = entry.timestamp;
    const lastCovered = remaining.length ? allEntries.at(-1)!.timestamp : filterTimelineByAllowedSources(snapshot, config.shortTermAllowedSources).filter(e => processedIds.includes(entryKey(e)) && (e.sourceApp === "chat" || processedVersions[entryKey(e)] === e.timestamp)).map(e => e.timestamp).sort().at(-1) || allEntries.at(-1)!.timestamp;
    const coveredAt = continuous ? (progress.coveredAt && progress.coveredAt > lastCovered ? progress.coveredAt : lastCovered) : progress.coveredAt;
    const hold = remaining.length && (!options?.automatic || progress.automaticHold)
        ? "仍有早期待处理材料，自动整理已暂停；请主动接续或从最早待处理开始，已保存部分不会重复整理" : undefined;
    const nextProgress: SummaryProgress = {
        ...progress,
        frozenEvents: remaining.length ? consumedCounter : 0,
        cycleStartedAt: remaining.length ? progress.cycleStartedAt || progress.coveredAt || pending[0]?.timestamp : undefined,
        processedIds, processedVersions, trackingAfter: progress.processedIds === undefined ? progress.coveredAt : progress.trackingAfter,
        trackingBoundaryIds: progress.processedIds === undefined ? progress.coveredIds : progress.trackingBoundaryIds,
        ...(continuous ? {
            coveredAt,
            coveredIds: [...new Set([...(progress.coveredAt === coveredAt ? progress.coveredIds || [] : []), ...allEntries.filter(e => e.timestamp === coveredAt).map(entryKey)])],
            completedAt: remaining.length ? progress.completedAt : now,
        } : {}),
        automaticHold: hold,
        coreCount: (progress.coreCount ?? getCoreMemoryCounter(characterId)) + 1,
        batchId, attempt: undefined,
        status: remaining.length ? "本批已保存，剩余 " + remaining.length + " 条待处理；请主动接续" : "总结已保存",
    };
    longTermEntry.metadata = { ...longTermEntry.metadata, batchId, coveredAt, continuous, summaryMaterialIds: materialIds, summaryMaterialHash: materialHash };
    // Unknown member IDs must not be apportioned by row count. Settle only
    // sources whose entire eligible range was present in this frozen batch.
    const coveredSources = new Set(pending.map(eventSource));
    for (const e of remaining) coveredSources.delete(eventSource(e));
    const debits = Object.fromEntries(Object.entries(progress.sourceCounts || {})
        .filter(([source]) => coveredSources.has(source as ReturnType<typeof eventSource>)));
    await saveSummaryProgress(nextProgress, longTermEntry, continuous && !remaining.length ? consumedCounter : 0, debits);
    // 旧字段仅作兼容镜像；恢复以数据库内与记忆原子提交的进度为准。
    if (continuous && coveredAt) { setLastSummarizedTimestamp(characterId, coveredAt); if (!remaining.length) consumeEventCounter(characterId, consumedCounter); }
    try {
        const allLongTerm = await loadMemoryEntriesByType(characterId, "long_term");
        if (allLongTerm.length > config.maxLongTermEntries) {
            await deleteMemoryEntries(allLongTerm.slice(0, allLongTerm.length - config.maxLongTermEntries).map(e => e.id));
        }
    } catch { await saveSummaryProgress({ ...nextProgress, status: "总结已保存，容量清理失败" }); }
    try {
        const coreResult = await maybeRunCoreMemoryPipeline(characterId, characterName);
        if (coreResult && !coreResult.success) {
            const current = await loadSummaryProgress(characterId);
            await saveSummaryProgress({ ...current, status: "长期已保存，核心提炼失败；不会重跑本批长期" });
        }
    }
    catch {
        const current = await loadSummaryProgress(characterId);
        await saveSummaryProgress({ ...current, status: "长期已保存，核心提炼失败；不会重跑本批长期" });
    }
    wakeMemorySummary(characterId);
    return { success: true, remaining: remaining.length };
}

export function requestSummary(apiConfig: NonNullable<ReturnType<typeof resolveAuxiliaryApiConfig>>, prompt: string, name: string) {
    return simpleLLMCall(apiConfig, [{role:"user",content:prompt}], {temperature:0.3,label:"记忆总结·"+name});
}
