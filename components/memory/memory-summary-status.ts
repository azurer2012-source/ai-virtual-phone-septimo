import type { MemoryConfig, MemoryEntry } from "@/lib/memory-types";
import type { inspectTimeSummary } from "@/lib/memory-summarizer";

export type MemorySummaryStatus = { text: string; count: number; canSummarize: boolean; needsOldest: boolean };

export function describeMemorySummary(
    config: MemoryConfig,
    state: Awaited<ReturnType<typeof inspectTimeSummary>>,
    longTermEntries: MemoryEntry[],
    eventCounter: number,
    now = Date.now(),
): MemorySummaryStatus {
    const count = state.entries.length;
    const progress = state.progress;
    const blocked = !!progress.attempt || !!progress.automaticHold;
    const parts = [count ? `待整理 ${count} 条` : "没有待整理的新材料"];
    if ("templateError" in state && state.templateError) return { text: parts[0] + "；" + state.templateError, count, canSummarize: false, needsOldest: false };
    if (!config.autoSummarizeEnabled) parts.push("自动总结已关闭，仍可手动接续");
    if (blocked || count && config.autoSummarizeEnabled && (config.summarizationMode === "time" || count < 4)) parts.push(state.reason);
    if (!blocked && count && config.autoSummarizeEnabled && config.summarizationMode !== "time") parts.push(`按事件整理：当前计数 ${eventCounter} / ${config.summarizationEventInterval}`);
    if (count && config.autoSummarizeEnabled && config.summarizationMode === "time" && !blocked && state.nextAt !== undefined) {
        const minutes = Math.ceil((state.nextAt - now) / 60000);
        parts.push(minutes <= 0 ? "已到检查时间" : minutes < 60 ? `约 ${minutes} 分钟后再检查` : minutes < 1440 ? `约 ${Math.ceil(minutes / 60)} 小时后再检查` : `约 ${Math.ceil(minutes / 1440)} 天后再检查`);
    }
    if (!progress.attempt && progress.status?.includes("失败")) parts.push(progress.status);
    if (count) parts.push(`材料范围：${new Date(state.entries[0].timestamp).toLocaleDateString()} 至 ${new Date(state.entries.at(-1)!.timestamp).toLocaleDateString()}`);
    const batch = progress.batchId ? longTermEntries.find(entry => entry.id === progress.batchId) : undefined;
    if (batch && batch.createdAt === progress.completedAt) parts.push(`最近一批保存并完成本轮：${new Date(batch.createdAt).toLocaleString()}`);
    else {
        if (batch) parts.push(`最近一批保存：${new Date(batch.createdAt).toLocaleString()}`);
        if (progress.completedAt) parts.push(`最近整轮完成：${new Date(progress.completedAt).toLocaleString()}`);
    }
    return { text: parts.filter(Boolean).join("；"), count, canSummarize: count > 0,
        needsOldest: !!progress.automaticHold || progress.attempt?.id === "input-limit" || count > 0 && count < 4 };
}
