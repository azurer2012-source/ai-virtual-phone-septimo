// 调度信号与生成期的浏览器锁，不保存聊天正文或临时持久数据。
export const MEMORY_SUMMARY_WAKE = "memory-summary-wake";
export function wakeMemorySummary(characterId?: string): void {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(MEMORY_SUMMARY_WAKE, { detail: { characterId } }));
}
const active = new Map<string, number>();
const failedPersistence = new Map<string, Set<string>>();
export function hasMemoryPersistenceFailure(id: string): boolean { return failedPersistence.has(id); }
export function confirmMemoryWrite(characterId: string, writeKey: string) {
    const failed = failedPersistence.get(characterId);
    failed?.delete(writeKey);
    if (!failed?.size) failedPersistence.delete(characterId);
}
export function beginMemoryChatActivity(characterId: string, writeKey?: string): (saved?: boolean) => void {
    active.set(characterId, (active.get(characterId) || 0) + 1);
    let release: (() => void) | undefined;
    const completion = new Promise<void>(resolve => { release = resolve; });
    if (typeof navigator !== "undefined" && navigator.locks) {
        // 页面冻结不丢租约，关闭页面由浏览器释放；同角色的多个保存/工具链可同时持有共享锁。
        void navigator.locks.request("float-memory-chat:" + characterId, { mode: "shared" }, () => completion).catch(() => {});
    }
    let done = false;
    return (saved = true) => {
        if (done) return;
        done = true;
        if (!saved) {
            const failed = failedPersistence.get(characterId) ?? new Set<string>();
            failed.add(writeKey ?? "unknown");
            failedPersistence.set(characterId, failed);
        } else if (writeKey) {
            confirmMemoryWrite(characterId, writeKey);
        }
        release?.();
        const count = Math.max(0, (active.get(characterId) || 1) - 1);
        if (count) active.set(characterId, count); else active.delete(characterId);
        wakeMemorySummary(characterId);
    };
}
export function isMemoryChatBusy(characterId: string): boolean {
    return !!active.get(characterId) || failedPersistence.has(characterId);
}
export async function isMemoryChatBusyAcrossTabs(characterId: string): Promise<boolean> {
    if (isMemoryChatBusy(characterId)) return true;
    if (typeof navigator !== "undefined" && navigator.locks?.query) {
        const snapshot = await navigator.locks.query();
        return [...snapshot.held || [], ...snapshot.pending || []].some(lock => lock.name === "float-memory-chat:" + characterId);
    }
    return false;
}
