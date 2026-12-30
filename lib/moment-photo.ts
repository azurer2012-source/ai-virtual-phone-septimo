import { generateImageAsset, IMAGE_REQUEST_TIMEOUT_MS } from "./image-generation-service";
import { saveChatImageToIndexedDB } from "./chat-asset-storage";
import { type PhotoTrace } from "./moment-photo-log";
import { loadMomentPosts, updateMomentPost, persistMomentPhoto } from "./moments-storage";
import type { MomentPost } from "./moments-types";
import { imageFailureCategory, startImageDiagnostic, loadImageDiagnostics, type ImageDiagnostic, type ImageDiagnosticTarget } from "./image-diagnostics";

const active = new Set<string>();
// A stale snapshot is not proof that the upstream failed. Never overwrite a late result.
const uncertain = new Map<string, string>();
const changed = "moment-photo-status";
export function subscribePhotoStatus(listener: () => void) {
    window.addEventListener(changed, listener);
    return () => window.removeEventListener(changed, listener);
}
export function photoUnconfirmed(post: MomentPost) {
    const attempt = uncertain.get(post.id);
    return !!attempt && post.photoGenerationStatus === "pending" && !post.photoUrl &&
        (!post.photoAttemptId || post.photoAttemptId === attempt);
}

export async function readPhotoDiagnostics(target?: ImageDiagnosticTarget) {
    const rows = await loadImageDiagnostics(target);
    if (target?.kind === "chat") return rows;
    const latest = new Map<string, ImageDiagnostic>();
    for (const row of rows) {
        if (row.kind !== "moment" || row.outcome === "skipped") continue;
        if ((latest.get(row.objectId)?.attempt ?? 0) < row.attempt) latest.set(row.objectId, row);
    }
    const stale = [...latest.values()].filter(row => row.outcome === "pending" &&
        Date.now() - row.at - (row.stages.at(-1)?.elapsed ?? 0) >= IMAGE_REQUEST_TIMEOUT_MS + 30_000);
    if (!stale.length && !uncertain.size) return rows;
    const held = new Set<string>();
    if (stale.length && typeof navigator !== "undefined" && navigator.locks?.query) {
        const locks = await navigator.locks.query();
        for (const lock of locks.held ?? []) if (lock.name) held.add(lock.name);
    }
    const pending = new Map(loadMomentPosts().filter(p => !p.photoUrl && p.photoGenerationStatus === "pending").map(p => [p.id, p]));
    const next = new Map<string, string>();
    for (const row of stale) {
        const post = pending.get(row.objectId);
        if (!post || (post.photoAttemptId && post.photoAttemptId !== row.id) ||
            active.has(post.id) || held.has("float-photo-" + post.id)) continue;
        next.set(post.id, row.id);
    }
    let dirty = false;
    for (const id of uncertain.keys()) {
        if ((!target || target.objectId === id) && !next.has(id)) dirty = uncertain.delete(id) || dirty;
    }
    for (const [id, attempt] of next) {
        if (uncertain.get(id) !== attempt) {
            uncertain.set(id, attempt);
            dirty = true;
        }
    }
    if (dirty) window.dispatchEvent(new Event(changed));
    return rows.map(row => next.get(row.objectId) === row.id ? { ...row, outcome: "unconfirmed" as const } : row);
}

export function refreshPendingPhotos() {
    if (document.visibilityState === "hidden") return;
    if (!uncertain.size && !loadMomentPosts().some(p => p.photoGenerationStatus === "pending" && !p.photoUrl)) return;
    void readPhotoDiagnostics().catch(() => { /* Retry on foreground or the next poll. */ });
}

// A storage failure can be retried without another POST while this page stays open.
type Saved = { description: string; reference: boolean; blob: Blob; prompt: string; asset?: string };
const recoverable = new Map<string, Saved>();
const notify = () => window.dispatchEvent(new CustomEvent("moments-updated"));

export async function runMomentPhoto(post: MomentPost, description: string, reference: boolean, manual: boolean, signal?: AbortSignal) {
    const id = post.id;
    const busy = "此帖已有配图任务，未重复提交。";
    const redraw = description.trim() !== (post.photoDescription ?? "").trim() || reference !== (post.photoUseReferenceImage === true);
    const diagnostic = startImageDiagnostic({ kind: "moment", sessionId: "", objectId: id }, manual, undefined, redraw);
    const skip = (stage: string, reason: string): never => {
        diagnostic.trace(stage);
        diagnostic.finish("skipped");
        throw new Error(reason);
    };
    if (active.has(id)) return skip("已有在途任务，未提交", busy);
    active.add(id);
    const run = async () => {
        const current = loadMomentPosts().find(p => p.id === id);
        if (!current || current.photoUrl !== post.photoUrl || (!manual && current.photoUrl))
            return skip("对象已变化，未提交", "帖子已删除或配图已更新，未提交。");
        let stage = "准备配图";
        const trace: PhotoTrace = (step, status) => { stage = step; diagnostic.trace(step, status); };
        trace(stage);
        updateMomentPost(id, { photoGenerationStatus: "pending", photoAttemptId: diagnostic.id, photoGenerationError: undefined });
        if (uncertain.delete(id)) window.dispatchEvent(new Event(changed));
        if (manual) notify();
        try {
            let saved = recoverable.get(id);
            if (saved && saved.description === description && saved.reference === reference) {
                trace("复用本页图片，不再生图");
            } else {
                const image = await generateImageAsset({
                    description, useReferenceImage: reference, signal, trace,
                    characterId: post.authorType === "character" ? post.authorId : undefined,
                });
                if (!image) throw new Error("未配置");
                trace("校验图片");
                if (!image.blob.size) throw new Error("图片为空");
                if (typeof createImageBitmap === "function") (await createImageBitmap(image.blob)).close();
                saved = { description, reference, blob: image.blob, prompt: image.prompt };
                if (recoverable.size >= 4) recoverable.delete(recoverable.keys().next().value!);
                recoverable.set(id, saved);
            }
            trace("保存图片");
            saved.asset ??= await saveChatImageToIndexedDB(saved.blob);
            trace("回填帖子");
            const updated = await persistMomentPhoto(id, {
                photoUrl: "asset://" + saved.asset, photoDescription: description,
                photoUseReferenceImage: reference, photoGenerationPrompt: saved.prompt,
                photoGenerationStatus: "generated", photoGenerationError: undefined,
            });
            recoverable.delete(id);
            trace("完成");
            diagnostic.finish("complete");
            notify();
            return updated;
        } catch (err) {
            const cause = imageFailureCategory(err, signal);
            diagnostic.trace(cause);
            diagnostic.finish(signal?.aborted ? "cancelled" : "failed");
            const reason = stage + " · " + cause + "。请先核对扣费，再决定是否重试。";
            updateMomentPost(id, { photoGenerationStatus: "failed", photoGenerationError: reason });
            notify();
            throw new Error(reason);
        }
    };
    try {
        if (typeof navigator === "undefined" || !navigator.locks) return await run();
        return await navigator.locks.request("float-photo-" + id, { ifAvailable: true }, async lock => {
            if (!lock) return skip("已有在途任务，未提交", busy);
            return run();
        });
    } finally { active.delete(id) }
}
