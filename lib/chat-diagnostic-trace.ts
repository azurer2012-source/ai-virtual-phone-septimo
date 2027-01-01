import type { memoryCapture, RequestMemory } from "./memory-diagnostics";
import type { ObRetryTask } from "./ob-write-guard";

export type DiagnosticMode = "online" | "offline";
export type DiagnosticRequestSource = { mode: DiagnosticMode; kind: "initial" | "tool_result" | "follow_up" };
export type DiagnosticToolKind = "internal" | "rest" | "mcp" | "composite" | "custom_app" | "loader" | "unknown";
const builtInDiagnosticNames = new Set(["写入记忆", "发送文件", "角色电脑", "稍后主动联系", "设置定时醒来", "查看全部手机数据"]);
const toolKinds = new Set<DiagnosticToolKind>(["internal", "rest", "mcp", "composite", "custom_app", "loader", "unknown"]);
export type DiagnosticMessageTarget = { sessionId: string; mode: DiagnosticMode; messageId: string };
type Outcome = "pending" | "complete" | "failed" | "cancelled" | "partial" | "no_output";
export type ProactiveDiagnostic = {
    kind: "followup" | "idle_wake";
    delivery: "local" | "outbox";
    characterId?: string;
    silenceSeconds?: number;
    followUpNumber?: number;
    apiMode?: "inherit" | "off" | "independent";
};
type Usage = { input?: number; output?: number; read?: number; write?: number; cost?: number };
export type DiagnosticStep = {
    ob?: { name: string; state: "blocked" | "existing" | "queued" | "unknown" | "failed" | "complete" | "cancelled"; retryId?: string };
    memory?: RequestMemory;
    id: string;
    kind: "request" | "tool";
    sourceId?: string;
    consumes?: string[];
    at: number;
    elapsed?: number;
    result?: string;
    http?: number;
    mcpErrors?: number[];
    resultLength?: number;
    artifactIds?: string[];
    cachePolicy?: string;
    usage?: Usage;
    toolKind?: DiagnosticToolKind;
    toolName?: string;
    bodyRetention?: "temporary" | "over_budget";
    responseCaptured?: boolean;
};
export type ChatDiagnostic = {
    id: string;
    sessionId: string;
    mode: DiagnosticMode;
    at: number;
    outcome: Outcome;
    inputIds: string[];
    outputIds: string[];
    failureMessageIds?: string[];
    retries: string[];
    steps: DiagnosticStep[];
    proactive?: ProactiveDiagnostic;
    proactiveFailureSeen?: boolean;
};

const retention = 7 * 86400_000;
const backgroundRetention = 3 * 86400_000;
const storeName = "rounds";
let database: Promise<IDBDatabase> | undefined;

export function openDiagnosticDatabase() {
    if (database) return database;
    database = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("float-chat-diagnostics-v1", 9);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains("cacheRevisions")) db.createObjectStore("cacheRevisions");
            if (!db.objectStoreNames.contains("cachePending")) db.createObjectStore("cachePending");
            for (const name of ["cachePrefixes", "opusLedger"]) {
                if (!db.objectStoreNames.contains(name)) {
                    db.createObjectStore(name, { keyPath: "round" }).createIndex("order", "order");
                }
            }
            if (!db.objectStoreNames.contains("backupTasks")) {
                db.createObjectStore("backupTasks", { keyPath: "id" }).createIndex("at", "at");
            }
            if (!db.objectStoreNames.contains("calendarTasks")) {
                db.createObjectStore("calendarTasks", { keyPath: "id" }).createIndex("at", "at");
            }
            if (!db.objectStoreNames.contains("momentPosts")) {
                db.createObjectStore("momentPosts", { keyPath: "id" }).createIndex("at", "at");
            }
            if (!db.objectStoreNames.contains("obRetries")) {
                db.createObjectStore("obRetries", { keyPath: "id" }).createIndex("due", "due");
            }
            if (!db.objectStoreNames.contains(storeName)) {
                const store = db.createObjectStore(storeName, { keyPath: "id" });
                store.createIndex("session", "sessionId");
                store.createIndex("at", "at");
            }
            if (!db.objectStoreNames.contains("images")) {
                const images = db.createObjectStore("images", { keyPath: "id" });
                images.createIndex("object", ["kind", "sessionId", "objectId"]);
                images.createIndex("at", "at");
            }
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); database = undefined; };
            resolve(db);
        };
        request.onerror = () => reject(request.error);
    });
    void database.catch(() => { database = undefined; });
    return database;
}

async function save(round: ChatDiagnostic, prune: boolean, mergeExisting: boolean) {
    const db = await openDiagnosticDatabase();
    const transaction = db.transaction(storeName, "readwrite");
    const store = transaction.objectStore(storeName);
    if (round.proactive) {
        const request = store.get(round.id);
        request.onsuccess = () => {
            const previous = request.result as ChatDiagnostic | undefined;
            if (previous?.sessionId === round.sessionId) {
                if (previous.proactiveFailureSeen) round.proactiveFailureSeen = true;
                if (mergeExisting) {
                    round.at = previous.at;
                    round.inputIds = [...new Set([...previous.inputIds, ...round.inputIds])];
                    round.outputIds = [...new Set([...previous.outputIds, ...round.outputIds])];
                }
            }
            store.put(round);
        };
    } else {
        store.put(round);
    }
    if (!prune) return;
    let count = 0;
    const cursor = store.index("at").openCursor(null, "prev");
    cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        const value = row.value as ChatDiagnostic;
        if (value.at < Date.now() - retention || (++count > 500 && value.outcome !== "pending")) row.delete();
        row.continue();
    };
}

export async function loadChatDiagnostics(sessionId?: string): Promise<ChatDiagnostic[]> {
    const db = await openDiagnosticDatabase();
    return new Promise((resolve, reject) => {
        const store = db.transaction(storeName).objectStore(storeName);
        const request = sessionId === undefined ? store.getAll() : store.index("session").getAll(sessionId);
        request.onsuccess = () => resolve((request.result as ChatDiagnostic[])
            .filter(row => row.at >= Date.now() - retention)
            .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)));
        request.onerror = () => reject(request.error);
    });
}

export function isToolAnomaly(step: DiagnosticStep) {
    if (step.kind !== "tool") return false;
    if (step.ob) return step.ob.state === "failed" || step.ob.state === "unknown" ||
        (step.ob.state === "complete" && !!step.mcpErrors?.length);
    return step.result === "failed" || !!step.mcpErrors?.length;
}

export function isUnreadProactiveFailure(round: ChatDiagnostic) {
    return !!round.proactive && round.outcome === "failed" && !round.proactiveFailureSeen;
}

export async function markProactiveFailuresSeen(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const db = await openDiagnosticDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, "readwrite");
        const store = transaction.objectStore(storeName);
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        for (const id of new Set(ids)) {
            const request = store.get(id);
            request.onsuccess = () => {
                const row = request.result as ChatDiagnostic | undefined;
                if (row && isUnreadProactiveFailure(row)) store.put({ ...row, proactiveFailureSeen: true });
            };
        }
    });
}

export function diagnosticsForMessage(rounds: ChatDiagnostic[], mode: DiagnosticMode, messageId?: string) {
    return rounds.filter(round => round.mode === mode && (!messageId ||
        round.inputIds.includes(messageId) || round.outputIds.includes(messageId) || round.failureMessageIds?.includes(messageId)));
}

function numeric(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function summarizeUsage(usage?: Record<string, unknown>): Usage | undefined {
    if (!usage) return;
    const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
    const read = numeric(details?.cached_tokens ?? usage.cachedContentTokenCount ?? usage.cache_read_input_tokens);
    const write = numeric(details?.cache_write_tokens ?? usage.cache_creation_input_tokens);
    const anthropicInput = numeric(usage.input_tokens);
    return {
        input: numeric(usage.prompt_tokens ?? usage.promptTokenCount) ??
            (anthropicInput === undefined ? undefined : anthropicInput + (read ?? 0) + (write ?? 0)),
        output: numeric(usage.completion_tokens ?? usage.candidatesTokenCount ?? usage.output_tokens),
        read,
        write,
        cost: numeric(usage.cost),
    };
}

export function startChatDiagnostic(id: string, sessionId: string, mode: DiagnosticMode, inputIds: string[], retryMessageId?: string,
    options?: { proactive: ProactiveDiagnostic },
) {
    const round: ChatDiagnostic = { id, sessionId, mode, at: Date.now(), outcome: "pending",
        inputIds: [...new Set(inputIds)], outputIds: [], retries: [], steps: [] };
    if (options) round.proactive = { ...options.proactive };
    let lastRequest: string | undefined;
    let historyPolicy: string | undefined;
    let captureMemory: ReturnType<typeof memoryCapture> | undefined;
    let requestCount = 0;
    const order = nextDiagnosticOrder();
    let finished = false;
    const finishListeners = new Set<() => void>();
    const unsubmitted = new Set<string>();
    const persist = (prune = false) => {
        try {
            void save(structuredClone(round), prune, round.proactive?.delivery === "outbox").catch(() => undefined);
        } catch { /* Diagnostics do not interrupt chat. */ }
    };
    persist(true);
    if (retryMessageId) {
        void loadChatDiagnostics(sessionId).then(rows => {
            const previous = diagnosticsForMessage(rows, mode, retryMessageId).find(row => row.id !== id);
            if (!previous) return;
            round.retries = [previous.id];
            if (mode === "online") round.inputIds = [...new Set([...round.inputIds, ...previous.inputIds])];
            persist();
        }).catch(() => undefined);
    }
    const startStep = (kind: DiagnosticStep["kind"], cachePolicy?: string) => {
        const step: DiagnosticStep = {
            id: crypto.randomUUID(), kind, at: Date.now(),
            ...(kind === "tool" ? { sourceId: lastRequest } : { consumes: [...unsubmitted], cachePolicy: cachePolicy ?? historyPolicy }),
        };
        const requestSource: DiagnosticRequestSource | undefined = kind === "request" ? {
            mode,
            kind: unsubmitted.size > 0 ? "tool_result" : lastRequest ? "follow_up" : "initial",
        } : undefined;
        if (kind === "request") {
            lastRequest = step.id;
            unsubmitted.clear();
        }
        round.steps.push(step);
        persist();
        return {
            id: step.id,
            roundId: round.id,
            recordOb(ob: NonNullable<DiagnosticStep["ob"]>) {
                step.ob = ob;
                persist();
            },
            requestSource,
            requestNumber: kind === "request" ? ++requestCount : undefined,
            toolStepIds: step.consumes,
            recordMemory(body: Record<string, unknown>, submitted: boolean) {
                if (kind !== "request" || !captureMemory) return;
                step.memory = captureMemory(step.id, body, submitted);
                persist();
            },
            markRequestBody(retention: NonNullable<DiagnosticStep["bodyRetention"]>) {
                step.bodyRetention = retention;
                persist();
            },
            markResponseCaptured() {
                step.responseCaptured = true;
                persist();
            },
            identifyTool(toolKind: DiagnosticToolKind, builtInName?: string) {
                if (kind !== "tool" || !toolKinds.has(toolKind)) return;
                step.toolKind = toolKind;
                step.toolName = toolKind === "internal" && builtInName && builtInDiagnosticNames.has(builtInName)
                    ? builtInName : undefined;
                persist();
            },
            mcpError(status: number) {
                (step.mcpErrors ??= []).push(status);
                persist();
            },
            finish(result: string, data?: { http?: number; usage?: Usage; resultLength?: number }) {
                if (step.ob) result = step.ob.state;
                Object.assign(step, data, { result, elapsed: step.elapsed ?? Date.now() - step.at });
                if (round.outcome === "complete" && result !== "complete" && !step.ob) round.outcome = "partial";
                persist();
            },
        };
    };
    return {
        id,
        order,
        proactiveKind: round.proactive?.kind,
        whenFinished(listener: () => void) {
            if (finished) listener();
            else finishListeners.add(listener);
        },
        startStep,
        setHistoryPolicy(value: string) { historyPolicy = value; },
        setMemoryCapture(capture: ReturnType<typeof memoryCapture>) {
            captureMemory = capture;
        },
        setProactiveApiMode(apiMode: NonNullable<ProactiveDiagnostic["apiMode"]>) {
            if (!round.proactive) return;
            round.proactive.apiMode = apiMode;
            persist();
        },
        returned(toolId: string) { unsubmitted.add(toolId); },
        linkFailure(id: string) {
            const ids = round.failureMessageIds ??= [];
            if (!ids.includes(id)) {
                ids.push(id);
                persist();
            }
        },
        linkOutput(id: string, toolResult?: object) {
            const stepId = toolResult ? resultSteps.get(toolResult) : undefined;
            const step = stepId ? round.steps.find(item => item.id === stepId) : undefined;
            if (step && !step.artifactIds?.includes(id)) (step.artifactIds ??= []).push(id);
            if (!round.outputIds.includes(id)) {
                round.outputIds.push(id);
                persist();
            }
        },
        finish(outcome: Exclude<Outcome, "pending">) {
            captureMemory = undefined;
            round.outcome = outcome === "complete" && round.steps.some(step => step.result && step.result !== "complete" && !step.ob)
                ? "partial" : outcome;
            persist();
            finished = true;
            for (const listener of finishListeners) listener();
            finishListeners.clear();
        },
    };
}

const resultSteps = new WeakMap<object, string>();

export function rememberToolResultStep(result: object, stepId: string) {
    resultSteps.set(result, stepId);
}

export type ChatDiagnosticTrace = ReturnType<typeof startChatDiagnostic>;

export type MomentPostTask = {
    preparationReason?: "missing_character" | "missing_api";
    id: string;
    at: number;
    characterId: string;
    trigger: "scheduled" | "immediate";
    state: "preparation_failed" | "request_failed" | "invalid" | "duplicate" | "storage_failed" | "published";
    requestId?: string;
    http?: number;
    postId?: string;
    photo?: boolean;
};

export function saveMomentPostTask(task: MomentPostTask) {
    saveBackgroundTask("momentPosts", "at", task);
}

export async function loadMomentPostTasks(): Promise<MomentPostTask[]> {
    return loadBackgroundTasks("momentPosts", "at");
}

export function saveObRetryTask(task: ObRetryTask) {
    saveBackgroundTask("obRetries", "due", task);
}

export async function loadObRetryTasks(): Promise<ObRetryTask[]> {
    return loadBackgroundTasks("obRetries", "due");
}

export type CalendarTask = {
    id: string;
    at: number;
    characterId: string;
    trigger: "weekly" | "manual" | "online" | "offline";
    state: "running" | "added" | "moved" | "cancelled" | "updated" | "unchanged" | "stale" | "invalid" | "failed" | "missing_api" | "protected";
    count?: number;
    requestId?: string;
    http?: number;
    week?: string;
    reason?: string;
};

export function loadCalendarTasks(): Promise<CalendarTask[]> {
    return loadBackgroundTasks("calendarTasks", "at");
}

export async function trackCalendarTask<T>(characterId: string, trigger: CalendarTask["trigger"],
    run: (task: CalendarTask) => Promise<T>, week?: string, reason?: string): Promise<T> {
    const task: CalendarTask = { id: "calendar-" + crypto.randomUUID(), characterId, at: Date.now(), trigger, week, reason, state: "running" };
    saveBackgroundTask("calendarTasks", "at", { ...task });
    try {
        return await run(task);
    } catch (error) {
        task.state = error instanceof Error && /未绑定日历 API|日历 API 配置不存在/.test(error.message) ? "missing_api" : "failed";
        const status = (error as { details?: { httpStatus?: number } })?.details?.httpStatus;
        if (typeof status === "number") task.http = status;
        throw error;
    } finally {
        if (task.state === "running") task.state = "unchanged";
        saveBackgroundTask("calendarTasks", "at", task);
    }
}

export type BackupTask = {
    id: string;
    at: number;
    environment: string;
    stage: "打包" | "准备分卷" | "创建文件" | "检查分享支持" | "系统分享" | "浏览器下载" | "整包直存" | "新窗口直存";
    state: "running" | "returned" | "failed" | "timeout" | "aborted";
    bytes?: number;
    part?: number;
    elapsed?: number;
    waitMs?: number;
    active?: boolean;
    error?: string;
};

export function loadBackupTasks(): Promise<BackupTask[]> {
    return loadBackgroundTasks("backupTasks", "at");
}

export function saveBackupTask(task: BackupTask) {
    saveBackgroundTask("backupTasks", "at", { ...task });
}

function saveBackgroundTask(name: string, index: string, task: ObRetryTask | MomentPostTask | CalendarTask | BackupTask) {
    void openDiagnosticDatabase().then(db => {
        const store = db.transaction(name, "readwrite").objectStore(name);
        store.put(task);
        const cursor = store.index(index).openCursor(null, "prev");
        let count = 0;
        cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            if (Number(row.key) < Date.now() - backgroundRetention || ++count > 500) row.delete();
            row.continue();
        };
    }).catch(() => undefined);
}

async function loadBackgroundTasks<T>(name: string, index: string): Promise<T[]> {
    const db = await openDiagnosticDatabase();
    return new Promise((resolve, reject) => {
        const request = db.transaction(name).objectStore(name).index(index)
            .getAll(IDBKeyRange.lowerBound(Date.now() - backgroundRetention));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}
export type DiagnosticStepHandle = ReturnType<ChatDiagnosticTrace["startStep"]>;

export function onlineInputs(messages: { role: string; id: string }[]) {
    const ids: string[] = [];
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role === "assistant") break;
        if (message.role === "user") ids.unshift(message.id);
    }
    return ids;
}
import { nextDiagnosticOrder } from "./diagnostic-round-buffer";
