import { saveBackupTask, type BackupTask } from "./chat-diagnostic-trace";
import { isAndroidBrowser, isIOSBrowser, type DownloadFileOptions } from "./download-utils";
import { getRuntimePwaDisplayMode } from "./pwa-display-mode";

// Only persist known categories. Native messages may include paths or other private data.
export function backupFailure(error: unknown): Pick<BackupTask, "state" | "error"> {
    const name = error instanceof Error || error instanceof DOMException ? error.name : "";
    if (name === "AbortError") {
        const message = (error as Error).message;
        if (/error while reading files/i.test(message)) return { state: "failed", error: "AbortError · 系统读取文件失败" };
        return { state: "aborted", error: /cancellation of share/i.test(message)
            ? "AbortError · 系统返回取消，无法判断面板是否出现" : "AbortError · 分享中止，原因未明" };
    }
    const known = ["NotAllowedError", "NotSupportedError", "InvalidStateError", "DataError", "NotReadableError",
        "SecurityError", "QuotaExceededError", "TypeError", "RangeError", "NetworkError"];
    return { state: "failed", error: known.includes(name) ? name : "未知错误" };
}

export function backupResult(task: BackupTask) {
    if (task.state === "running") return Date.now() - task.at > 60000 ? "结果未确认" : "进行中";
    if (task.state === "timeout") return "超时，结果未确认";
    if (task.state === "aborted") return "中止";
    if (task.state === "failed") return "失败";
    if (task.stage === "系统分享") return "系统已返回，保存需核对";
    if (task.stage === "整包直存" || task.stage === "新窗口直存") return "已传给浏览器，保存需核对";
    return task.stage === "浏览器下载" ? "已请求下载" : "完成";
}

export function startBackupTask(stage: BackupTask["stage"], bytes?: number, readyAt?: number, part?: number) {
    const at = Date.now();
    const task: BackupTask = {
        id: "backup-" + (globalThis.crypto?.randomUUID?.() ?? at + "-" + Math.random()), at, stage, bytes, part, state: "running",
        environment: (isIOSBrowser() ? "iOS" : isAndroidBrowser() ? "Android" : "其他平台") + " · " +
            ({ standalone: "独立窗口", browser: "浏览器", fullscreen: "全屏", "minimal-ui": "精简窗口" })[getRuntimePwaDisplayMode()],
        waitMs: readyAt === undefined ? undefined : Math.max(0, at - readyAt),
    };
    saveBackupTask(task);
    const onShareStage: NonNullable<DownloadFileOptions["onShareStage"]> = stage => {
        task.stage = stage;
        task.active = navigator.userActivation?.isActive;
        saveBackupTask(task);
    };
    function finish(state: BackupTask["state"], error?: string) {
        task.elapsed = Date.now() - at;
        task.state = state;
        task.error = error;
        saveBackupTask(task);
    }
    return {
        onShareStage,
        complete(size = bytes) {
            task.bytes = size;
            finish("returned");
        },
        fail(error: unknown) {
            const failure = backupFailure(error);
            finish(failure.state, failure.error);
            return task.stage + " · " + failure.error;
        },
        cancel() { finish("aborted"); },
        timeout() { finish("timeout"); },
    };
}
