import type { MomentComment, MomentLike, MomentPost, PrivateMomentBatch } from "./moments-types";
import { buildTwoLevelMomentThreads } from "./moments-comment-threading";
import { formatPromptEventLabel, formatPromptTimestamp, type PromptTimestampOptions } from "./prompt-time";
import type { NativeTimelineEntry } from "./short-term-assembler";

function excerpt(text: string, max: number) {
    const chars = Array.from(text.trim().replace(/\s+/g, " "));
    const count = Math.min(max, Math.max(1, Math.ceil(chars.length / 2)));
    return chars.slice(0, count).join("") + (chars.length > count ? "…" : "");
}

// Inputs have already passed the viewer's post, author and reply visibility checks.
// Only references to visible, already released parents can supply a quote.
export function privateMomentEvents(post: MomentPost, comments: MomentComment[], likes: MomentLike[],
    author: string, commentName: (c: MomentComment) => string, likeName: (l: MomentLike) => string,
    timeAware: boolean, options?: PromptTimestampOptions): NativeTimelineEntry[] {
    const now = Date.now();
    const groups = new Map<string, { at: number; comments: MomentComment[]; likes: MomentLike[] }>();
    function group(batch?: PrivateMomentBatch) {
        if (!batch || !Number.isFinite(batch.at) || batch.at > now || batch.at < 0) return;
        const id = JSON.stringify([post.id, batch.id, batch.at]);
        if (!groups.has(id)) groups.set(id, { at: batch.at, comments: [], likes: [] });
        return groups.get(id)!;
    }
    const parents = new Map<string, MomentComment>();
    for (const c of comments) {
        const released = group(c.privateBatch);
        if (released) released.comments.push(c);
        if (!c.privateBatch || released) parents.set(c.id, c);
    }
    for (const like of likes) group(like.privateBatch)?.likes.push(like);

    const events: NativeTimelineEntry[] = [];
    const time = (at: string) => timeAware ? formatPromptTimestamp(at, options) + " " : "";
    for (const [key, batch] of groups) {
        const timestamp = new Date(batch.at).toISOString();
        const label = formatPromptEventLabel("朋友圈", timestamp, timeAware, options);
        const topic = excerpt(post.content || post.photoDescription || "照片", 16);
        const lines = [label + " " + author + time(post.createdAt) + "发布的动态「" + topic + "」有新互动："];
        batch.likes.sort((a,b) => a.createdAt.localeCompare(b.createdAt) ||
            a.authorType.localeCompare(b.authorType) || a.authorId.localeCompare(b.authorId));
        if (batch.likes.length) lines.push("♡ 点赞：" + batch.likes.map(l => time(l.createdAt) + likeName(l)).join("，"));
        batch.comments.sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        for (const { root, replies } of buildTwoLevelMomentThreads(batch.comments)) {
            for (const c of [root, ...replies]) {
                const name = time(c.createdAt) + (commentName(c) || "某人");
                const parent = c.replyToCommentId && parents.get(c.replyToCommentId);
                if (!parent || (parent.privateBatch && parent.privateBatch.at > batch.at)) {
                    lines.push("💬 " + name + "评论：\"" + c.content + "\"");
                } else {
                    const quote = batch.comments.includes(parent) ? "" : "（原评「" + excerpt(parent.content, 12) + "」）";
                    lines.push("  ↳ " + name + "→" + (commentName(parent) || "某人") + quote + "：\"" + c.content + "\"");
                }
            }
        }
        events.push({ id: "moment-batch:" + key, sourceApp: "moments", authorType: "character",
            postAuthorType: "character", timestamp, content: lines.join("\n") });
    }
    return events.sort((a,b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}
