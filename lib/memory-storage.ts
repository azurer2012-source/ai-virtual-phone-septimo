// lib/memory-storage.ts
// IndexedDB persistence for long-term memory entries + short-term events + localStorage config.

import type { MemoryEntry, MemoryConfig } from "./memory-types";
import { DEFAULT_MEMORY_CONFIG } from "./memory-types";
import { kvGet, kvSet, registerKvMigration, registerDynamicPrefix } from "./kv-db";
import { openIndexedDbAtLeast } from "./idb-open";

// ── Long-term memory DB (unchanged from v1) ──

const DB_NAME = "ai_phone_memory_db_v1";
const DB_VERSION = 5;
const REVIEW_STORE = "local_memory_review";
const SUMMARY_STORE = "summary_progress";
const STORE_NAME = "memories";

const CONFIG_KEY = "ai_phone_memory_config_v1";

function hasBrowserApi(): boolean {
    return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function ensureMemoryIndexes(store: IDBObjectStore): void {
    if (!store.indexNames.contains("by_character")) {
        store.createIndex("by_character", "characterId", { unique: false });
    }
    if (!store.indexNames.contains("by_character_type")) {
        store.createIndex("by_character_type", ["characterId", "type"], { unique: false });
    }
    if (!store.indexNames.contains("by_character_created")) {
        store.createIndex("by_character_created", ["characterId", "createdAt"], { unique: false });
    }
}

async function openDb(): Promise<IDBDatabase | null> {
    if (!hasBrowserApi()) return null;
    // Open at >= DB_VERSION: a backup restore may have bumped the stored version
    // higher, and opening at a fixed lower version would throw a VersionError.
    const upgrade = (db: IDBDatabase, _oldVersion: number, tx: IDBTransaction | null) => {
        if (!db.objectStoreNames.contains(REVIEW_STORE)) db.createObjectStore(REVIEW_STORE);
        if (!db.objectStoreNames.contains(SUMMARY_STORE)) db.createObjectStore(SUMMARY_STORE, { keyPath: "characterId" });
        let store: IDBObjectStore;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
            store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        } else {
            store = tx!.objectStore(STORE_NAME);
        }
        ensureMemoryIndexes(store);
    };
    return openIndexedDbAtLeast(DB_NAME, DB_VERSION, upgrade).then(async db => {
        // 旧备份可能把版本升到 4 以上但不包含新进度 store，仅补结构，不改原记录。
        if (db.objectStoreNames.contains(SUMMARY_STORE) && db.objectStoreNames.contains(REVIEW_STORE)) return db;
        const version = db.version + 1;
        db.close();
        return openIndexedDbAtLeast(DB_NAME, version, upgrade);
    }).catch(() => null);
}

function runRequest<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// ── Long-term Entry CRUD ──

export async function saveMemoryEntry(entry: MemoryEntry, expected?: MemoryEntry): Promise<void> {
    const db = await openDb();
    if (!db) throw new Error("记忆数据库不可用，未保存");
    try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        if (!expected) store.put(entry);
        else {
            const read = store.get(entry.id);
            read.onsuccess = () => {
                if (!sameMemory(read.result, expected)) return tx.abort();
                store.put(entry);
            };
        }
        await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
            tx.onabort = () => rej(tx.error || new Error("记忆保存被中断"));
        });
    } finally {
        db.close();
    }
}

// Check the snapshot both before sending text and atomically when merging the response.
export async function checkMissingEmbedding(entry: MemoryEntry, embedding?: number[]): Promise<boolean> {
    const db = await openDb();
    if (!db) throw new Error("记忆数据库不可用");
    try {
        const tx = db.transaction(STORE_NAME, embedding ? "readwrite" : "readonly");
        const store = tx.objectStore(STORE_NAME);
        return await new Promise<boolean>((resolve, reject) => {
            let eligible = false;
            const request = store.get(entry.id);
            request.onsuccess = () => {
                const current: MemoryEntry | undefined = request.result;
                if (!sameMemory(current, entry) || current?.type !== "long_term" || current.characterId !== entry.characterId ||
                    current.content !== entry.content || current.createdAt !== entry.createdAt ||
                    current.embedding?.length || !current.content.trim()) return;
                eligible = true;
                if (embedding) store.put({ ...current, embedding });
            };
            tx.oncomplete = () => resolve(eligible);
            tx.onabort = () => reject(tx.error || new Error("向量更新中断"));
        });
    } finally {
        db.close();
    }
}

export async function loadMemoryEntries(characterId: string, strict = false): Promise<MemoryEntry[]> {
    const db = await openDb();
    if (!db && strict) throw new Error("记忆数据库不可用");
    if (!db) return [];
    try {
        let entries: MemoryEntry[];
        try {
            const tx = db.transaction(STORE_NAME, "readonly");
            const store = tx.objectStore(STORE_NAME);
            const idx = store.index("by_character");
            entries = await runRequest(idx.getAll(characterId));
        } catch {
            const tx = db.transaction(STORE_NAME, "readonly");
            const allEntries: MemoryEntry[] = await runRequest(tx.objectStore(STORE_NAME).getAll());
            entries = allEntries.filter(entry => entry.characterId === characterId);
        }
        entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return entries;
    } finally {
        db.close();
    }
}

export async function loadMemoryEntriesByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<MemoryEntry[]> {
    const entries = await loadMemoryEntries(characterId);
    return entries.filter(entry => entry.type === type);
}

export async function deleteMemoryEntry(entry: MemoryEntry): Promise<void> {
    return deleteMemoryEntries([entry.id], [entry]);
}

export async function deleteMemoryEntries(ids: string[], expected?: MemoryEntry[], clearAll = false): Promise<void> {
    if (ids.length === 0) return;
    const db = await openDb();
    if (!db) throw Error("记忆数据库不可用");
    try {
        const tx = db.transaction([STORE_NAME, REVIEW_STORE], "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const local = tx.objectStore(REVIEW_STORE);
        // A stale confirmation must roll back both removals and undo cleanup.
        if (expected) {
            const first = expected[0];
            const read = store.index("by_character_type").getAll([first.characterId, first.type]);
            read.onsuccess = () => {
                const current = new Map<string, MemoryEntry>(read.result.map(row => [row.id,row]));
                if ((clearAll && current.size !== expected.length) || expected.length !== ids.length ||
                    expected.some((row,i) => row.id !== ids[i] || !sameMemory(current.get(row.id),row))) tx.abort();
            };
        }
        const cursor = local.openCursor();
        cursor.onsuccess = () => {
            const item = cursor.result;
            if (!item) return;
            const state: LocalReview = item.value;
            if (state.undo && ids.includes(state.undo.after.id)) item.update({ignored:state.ignored});
            item.continue();
        };
        for (const id of ids) {
            store.delete(id);
        }
        await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
            tx.onabort = () => rej(Error("记忆已变化，请重新核对"));
        });
    } finally {
        db.close();
    }
}

export async function deleteCharacterMemories(characterId: string): Promise<void> {
    const entries = await loadMemoryEntries(characterId);
    await deleteMemoryEntries(entries.map(e => e.id));
}

export async function deleteCharacterMemoriesByType(
    characterId: string,
    type: MemoryEntry["type"],
    entries: MemoryEntry[],
): Promise<void> {
    if (entries.some(r=>r.characterId!==characterId || r.type!==type)) throw Error("清除范围已变化");
    await deleteMemoryEntries(entries.map(e => e.id), entries, true);
}

export async function getAllCharacterIdsWithMemories(): Promise<string[]> {
    const db = await openDb();
    if (!db) throw Error("记忆数据库不可用");
    try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const entries: MemoryEntry[] = await runRequest(tx.objectStore(STORE_NAME).getAll());
        const ids = new Set<string>();
        for (const e of entries) ids.add(e.characterId);
        return Array.from(ids);
    } finally {
        db.close();
    }
}

export async function getMemoryCount(characterId: string): Promise<number> {
    const entries = await loadMemoryEntries(characterId);
    return entries.length;
}

export async function getMemoryCountByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<number> {
    const entries = await loadMemoryEntriesByType(characterId, type);
    return entries.length;
}

// ── Config (localStorage for fast sync access) ──

export function loadMemoryConfig(): MemoryConfig {
    if (typeof window === "undefined") return { ...DEFAULT_MEMORY_CONFIG, shortTermOfflineTokenBudget: DEFAULT_MEMORY_CONFIG.shortTermTokenBudget };
    try {
        const raw = kvGet(CONFIG_KEY);
        if (!raw) return { ...DEFAULT_MEMORY_CONFIG, shortTermOfflineTokenBudget: DEFAULT_MEMORY_CONFIG.shortTermTokenBudget };
        const saved = JSON.parse(raw);
        return { ...DEFAULT_MEMORY_CONFIG, ...saved,
            shortTermOfflineTokenBudget: saved.shortTermOfflineTokenBudget ?? saved.shortTermTokenBudget ?? DEFAULT_MEMORY_CONFIG.shortTermTokenBudget,
        };
    } catch {
        return { ...DEFAULT_MEMORY_CONFIG, shortTermOfflineTokenBudget: DEFAULT_MEMORY_CONFIG.shortTermTokenBudget };
    }
}

export function saveMemoryConfig(config: MemoryConfig): void {
    if (typeof window === "undefined") return;
    kvSet(CONFIG_KEY, JSON.stringify(config));
    window.dispatchEvent(new CustomEvent("memory-summary-config-changed"));
}

// ── Per-character event counter (localStorage) ──

const EVENT_COUNTER_PREFIX = "ai_phone_mem_evt_count_";
const LAST_SUMMARY_TS_PREFIX = "ai_phone_mem_last_sum_";
const CORE_COUNTER_PREFIX = "ai_phone_mem_core_count_";
const LAST_CORE_SUMMARY_TS_PREFIX = "ai_phone_mem_last_core_sum_";
registerKvMigration(CONFIG_KEY);
registerDynamicPrefix(EVENT_COUNTER_PREFIX);
registerDynamicPrefix(LAST_SUMMARY_TS_PREFIX);
registerDynamicPrefix(CORE_COUNTER_PREFIX);
registerDynamicPrefix(LAST_CORE_SUMMARY_TS_PREFIX);

export function getEventCounter(characterId: string): number {
    if (typeof window === "undefined") return 0;
    const val = kvGet(EVENT_COUNTER_PREFIX + characterId);
    return val ? parseInt(val, 10) || 0 : 0;
}

// Writers without a stable material ID retain their original units. Only a
// complete pass can safely settle these contributions.
export type EventSource = "group_chat" | "chat" | "cocreate";
export async function incrementEventCounter(characterId: string, units = 1, source?: EventSource): Promise<void> {
    await recordMemoryEvents(characterId, {}, undefined, units, source);
}

export function getLastSummarizedTimestamp(characterId: string): string | null {
    if (typeof window === "undefined") return null;
    return kvGet(LAST_SUMMARY_TS_PREFIX + characterId) || null;
}

export function setLastSummarizedTimestamp(characterId: string, ts: string): void {
    if (typeof window === "undefined") return;
    kvSet(LAST_SUMMARY_TS_PREFIX + characterId, ts);
}

export function getCoreMemoryCounter(characterId: string): number {
    if (typeof window === "undefined") return 0;
    const val = kvGet(CORE_COUNTER_PREFIX + characterId);
    return val ? parseInt(val, 10) || 0 : 0;
}

export function incrementCoreMemoryCounter(characterId: string): number {
    const next = getCoreMemoryCounter(characterId) + 1;
    if (typeof window !== "undefined") {
        kvSet(CORE_COUNTER_PREFIX + characterId, String(next));
    }
    return next;
}

export function resetCoreMemoryCounter(characterId: string): void {
    if (typeof window === "undefined") return;
    kvSet(CORE_COUNTER_PREFIX + characterId, "0");
}

export function getLastCoreSummarizedTimestamp(characterId: string): string | null {
    if (typeof window === "undefined") return null;
    return kvGet(LAST_CORE_SUMMARY_TS_PREFIX + characterId) || null;
}

export function setLastCoreSummarizedTimestamp(characterId: string, ts: string): void {
    if (typeof window === "undefined") return;
    kvSet(LAST_CORE_SUMMARY_TS_PREFIX + characterId, ts);
}

// 与长期记录在同一数据库、同一事务提交；备份/恢复和记忆模块清除包含整个数据库。
export type SummaryProgress = {
    eventGroups?: Record<string, string[]>;
    frozenEvents?: number;
    unassigned?: number;
    sourceCounts?: Partial<Record<EventSource, number>>;
    revision?: number;
    characterId: string;
    coveredAt?: string;
    coveredIds?: string[];
    /** 已确实保存的材料 ID；保留稍后可见的早期记录。 */
    processedIds?: string[];
    /** 朋友圈等聚合记录保留已处理版本时间，新评论不能仅因 post ID 相同被跳过。 */
    processedVersions?: Record<string, string>;
    trackingAfter?: string;
    trackingBoundaryIds?: string[];
    automaticHold?: string;
    completedAt?: string;
    cycleStartedAt?: string;
    batchId?: string;
    coreCount?: number;
    attempt?: { id: string; startedAt: string; error?: string };
    status?: string;
};

export async function loadSummaryProgress(characterId: string): Promise<SummaryProgress> {
    const db = await openDb();
    if (!db) throw new Error("记忆数据库不可用");
    try {
        if (!db.objectStoreNames.contains(SUMMARY_STORE)) throw new Error("记忆进度结构缺失，请重新备份恢复后重试");
        return await runRequest(db.transaction(SUMMARY_STORE).objectStore(SUMMARY_STORE).get(characterId)) || { characterId };
    } finally { db.close(); }
}

export async function saveSummaryProgress(progress: SummaryProgress, entry?: MemoryEntry, settled = 0, sourceDebits: SummaryProgress["sourceCounts"] = {}): Promise<void> {
    const db = await openDb();
    if (!db) throw new Error("记忆数据库不可用，未保存");
    try {
        const tx = db.transaction(entry ? [STORE_NAME, SUMMARY_STORE] : [SUMMARY_STORE], "readwrite");
        const store = tx.objectStore(SUMMARY_STORE);
        const read = store.get(progress.characterId);
        read.onsuccess = () => {
            const current: SummaryProgress = read.result || { characterId: progress.characterId };
            if ((current.revision ?? 0) !== (progress.revision ?? 0)) { tx.abort(); return; }
            const groups = { ...current.eventGroups };
            if (entry) {
                const covered = new Set(entry.metadata?.summaryMaterialIds as string[] | undefined);
                for (const [key, ids] of Object.entries(groups)) {
                    if (!progress.eventGroups?.[key]) continue;
                    groups[key] = ids.filter(id => !covered.has(id));
                    if (!groups[key].length) delete groups[key];
                }
            }
            const unassigned = Math.max(0, (current.unassigned ?? getEventCounter(progress.characterId)) - settled);
            const sourceCounts = { ...current.sourceCounts };
            for (const source of Object.keys(sourceDebits) as EventSource[]) {
                sourceCounts[source] = Math.max(0, (sourceCounts[source] || 0) - (sourceDebits[source] || 0));
            }
            store.put({ ...progress, sourceCounts, unassigned, eventGroups: groups, revision: (current.revision ?? 0) + 1 });
        };
        if (entry) tx.objectStore(STORE_NAME).add(entry);
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = tx.onabort = () => reject(tx.error || new Error("记忆保存被中断"));
        });
        progress.revision = (progress.revision ?? 0) + 1;
    } finally { db.close(); }
}

// Only identities are retained. Read-modify-write in one transaction so concurrent
// chat receipts cannot overwrite each other or a summary in flight.
export type ChatReplacement = { oldKeys: string[]; newKeys: string[] };

export async function migrateChatEvents(characterId: string, replacements: ChatReplacement[]) {
    const db = await openDb();
    if (!db) throw Error("记忆数据库不可用");
    try {
        const tx = db.transaction(SUMMARY_STORE, "readwrite");
        const store = tx.objectStore(SUMMARY_STORE);
        const read = store.get(characterId);
        read.onsuccess = () => {
            const row: SummaryProgress | undefined = read.result;
            if (!row) return;
            const covered = new Set(row.processedIds);
            for (const {oldKeys, newKeys} of replacements) {
                const old = new Set(oldKeys);
                if (oldKeys.length && oldKeys.every(key => covered.has(key))) {
                    newKeys.forEach(key => covered.add(key));
                }
                for (const [key, members] of Object.entries(row.eventGroups || {})) {
                    if (!members.some(id => old.has(id))) continue;
                    const next = new Set(members.filter(id => !old.has(id)));
                    newKeys.forEach(id => { if (!covered.has(id)) next.add(id); });
                    if (next.size) row.eventGroups![key] = [...next];
                    else delete row.eventGroups![key];
                }
            }
            if (row.processedIds) row.processedIds = [...covered];
            row.revision = (row.revision ?? 0) + 1;
            store.put(row);
        };
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
    } finally { db.close(); }
}

export async function recordMemoryEvents(characterId: string, additions: Record<string, string[]>, active = () => true, units = 0, source?: EventSource, removed: string[] = []) {
    if (!units && !removed.length && !Object.keys(additions).length) return;
    const db = await openDb();
    if (!db) throw Error("记忆数据库不可用");
    try {
        const tx = db.transaction(SUMMARY_STORE, "readwrite");
        const store = tx.objectStore(SUMMARY_STORE);
        const read = store.get(characterId);
        read.onsuccess = () => {
            if (!active()) return;
            const row: SummaryProgress = read.result || { characterId };
            row.unassigned ??= getEventCounter(characterId);
            if (source) {
                const counts = row.sourceCounts ??= {};
                counts[source] = (counts[source] || 0) + units;
            } else row.unassigned += units;
            const groups = row.eventGroups ??= {};
            if (removed.length) {
                const deleted = new Set(removed);
                for (const [key, members] of Object.entries(groups)) {
                    groups[key] = members.filter(id => !deleted.has(id));
                    if (!groups[key].length) delete groups[key];
                }
            }
            const seen = new Set([...(row.processedIds || []), ...Object.values(groups).flat()]);
            for (const [key, members] of Object.entries(additions)) {
                const fresh = key.startsWith("projection:") ? members : members.filter(id => !seen.has(id));
                if (fresh.length) groups[key] = [...(groups[key] || []), ...fresh];
                fresh.forEach(id => seen.add(id));
            }
            store.put(row);
        };
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
    } finally { db.close(); }
}

// One projection can represent multiple actions. Each action keeps its own weight.
export async function recordProjectionEvent(characterId: string, material: string, weight = 1) {
    const key = "projection:" + crypto.randomUUID();
    try {
        await recordMemoryEvents(characterId, Object.fromEntries(
            Array.from({ length: weight }, (_, i) => [key + ":" + i, [material]])));
    } catch (error) {
        // Do not turn a published post into a failed task or retry its side effects.
        console.warn("[Memory] projection receipt failed", error);
    }
}

export async function loadSummaryCoreCount(characterId: string): Promise<number> {
    return (await loadSummaryProgress(characterId)).coreCount ?? getCoreMemoryCounter(characterId);
}
export async function resetSummaryCoreCount(characterId: string): Promise<void> {
    const progress = await loadSummaryProgress(characterId);
    await saveSummaryProgress({ ...progress, coreCount: 0 });
    resetCoreMemoryCounter(characterId);
}

// 仅初始化首次近期周期，事务内重读以免覆盖另一个标签页刚提交的进度。
export async function ensureSummaryCycleStart(characterId: string, startedAt: string): Promise<void> {
    const db = await openDb();
    if (!db) throw new Error("记忆数据库不可用");
    try {
        const tx = db.transaction(SUMMARY_STORE, "readwrite");
        const store = tx.objectStore(SUMMARY_STORE);
        const request = store.get(characterId);
        request.onsuccess = () => {
            const progress: SummaryProgress = request.result || { characterId };
            if (!progress.cycleStartedAt && !progress.completedAt && !progress.coveredAt && !progress.attempt) store.put({ ...progress, cycleStartedAt: startedAt });
        };
        await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error); });
    } finally { db.close(); }
}

export function consumeEventCounter(characterId: string, consumed: number): void {
    if (typeof window !== "undefined") kvSet(EVENT_COUNTER_PREFIX + characterId, String(Math.max(0, getEventCounter(characterId) - consumed)));
}

export function withoutVector({ embedding, ...row }: MemoryEntry): MemoryEntry {
    return row;
}
export function sameMemory(a: MemoryEntry | undefined, b: MemoryEntry) {
    return !!a && JSON.stringify(withoutVector(a)) === JSON.stringify(withoutVector(b));
}

export interface LocalReview {
    ignored: string[];
    undo?: { before: MemoryEntry[]; after: MemoryEntry };
}

export async function readReview(id: string): Promise<LocalReview> {
    const db = await openDb();
    if (!db) throw Error("记忆数据库不可用");
    try {
        return await runRequest(db.transaction(REVIEW_STORE).objectStore(REVIEW_STORE).get(id)) ?? { ignored: [] };
    } finally { db.close(); }
}

// Issue all reads before writing. Keep the validation and writes in the last success callback.
export async function changeReview(id: string, expected: LocalReview, ids: string[],
    apply: (rows: (MemoryEntry | undefined)[], store: IDBObjectStore) => LocalReview) {
    const db = await openDb();
    if (!db) throw Error("记忆数据库不可用");
    try {
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, REVIEW_STORE], "readwrite");
            const store = tx.objectStore(STORE_NAME);
            const local = tx.objectStore(REVIEW_STORE);
            const reads = ids.map(key => store.get(key));
            const state = local.get(id);
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(Error("记录已变化或写入失败，请重新载入"));
            state.onsuccess = () => {
                try {
                    if (JSON.stringify(state.result ?? { ignored: [] }) !== JSON.stringify(expected)) return tx.abort();
                    local.put(apply(reads.map(r => r.result), store), id);
                } catch { tx.abort(); }
            };
        });
    } finally { db.close(); }
}
