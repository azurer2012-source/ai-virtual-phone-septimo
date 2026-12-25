import type { ZipBytes } from "./data-management/backup";

// Must run synchronously in the click handler, before the worker handshake.
function openBackupWindow() {
    const popup = window.open("", "_blank");
    if (!popup || popup === window || popup === window.top || popup.closed) {
        throw new DOMException("", "NotAllowedError");
    }
    try {
        const doc = popup.document;
        doc.title = "保存备份文件";
        const viewport = doc.createElement("meta");
        viewport.name = "viewport";
        viewport.content = "width=device-width, initial-scale=1";
        doc.head.append(viewport);
        doc.body.style.cssText = "margin:0;min-height:100dvh;display:grid;place-content:center;text-align:center;font:16px system-ui;color-scheme:light dark";
        const title = doc.createElement("strong");
        title.textContent = "保存备份文件";
        const status = doc.createElement("p");
        status.setAttribute("role", "status");
        status.style.cssText = "margin:16px 24px;max-width:320px;font-size:14px;line-height:1.6";
        status.textContent = "正在传输完整 ZIP，请保持窗口打开。";
        const back = doc.createElement("button");
        back.textContent = "返回 Float";
        back.style.cssText = "margin:auto;padding:0 24px;min-height:44px;border:0;border-radius:12px;background:#526477;color:white;font:inherit";
        back.onclick = () => { window.focus(); popup.close(); };
        doc.body.append(title, status, back);
        return { popup, doc, status };
    } catch (error) {
        popup.close();
        throw error;
    }
}

// The browser can acknowledge consuming the stream, but cannot confirm a disk save.
export async function downloadZipDirect(zip: ZipBytes, filename: string, signal: AbortSignal, separate = false) {
    const worker = navigator.serviceWorker?.controller;
    if (!worker || typeof MessageChannel === "undefined") throw new DOMException("", "NotSupportedError");
    if (signal.aborted) throw new DOMException("", "AbortError");
    const preview = separate ? openBackupWindow() : null;
    const doc = preview?.doc ?? document;
    const { port1: port, port2 } = new MessageChannel();
    const frame = doc.createElement("iframe");
    return new Promise<void>((resolve, reject) => {
        let index = 0, offset = 0, sent = 0;
        let timer: number;
        const checkClosed = preview ? window.setInterval(() => {
            if (preview.popup.closed) finish("AbortError");
        }, 300) : undefined;
        function finish(error?: string) {
            window.clearInterval(checkClosed);
            window.clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            navigator.serviceWorker.removeEventListener("controllerchange", changed);
            if (error) port.postMessage("cancel");
            port.close();
            if (error) {
                frame.remove();
                preview?.popup.close();
                reject(new DOMException("", error));
            } else {
                if (preview) preview.status.textContent = "已传给浏览器，请在“文件”中核对 ZIP 大小。";
                window.setTimeout(() => frame.remove(), 3000);
                resolve();
            }
        }
        const cancel = () => finish("AbortError");
        const changed = () => finish("InvalidStateError");
        function watchdog() {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => finish(frame.name ? "TimeoutError" : "NotSupportedError"), frame.name ? 35000 : 5000);
        }
        signal.addEventListener("abort", cancel);
        navigator.serviceWorker.addEventListener("controllerchange", changed);
        port.onmessageerror = () => finish("DataError");
        port.onmessage = ({ data }) => {
            try {
                if (!frame.name && typeof data?.id === "string") {
                    if (navigator.serviceWorker.controller !== worker) return changed();
                    frame.name = "backup-" + data.id;
                    frame.hidden = true;
                    if (preview && (preview.popup.closed || preview.popup.document !== doc)) return cancel();
                    doc.body.append(frame);
                    // A download attribute can bypass the worker. Use an attachment response instead.
                    const link = doc.createElement("a");
                    link.target = frame.name;
                    link.referrerPolicy = "no-referrer";
                    link.href = location.origin + "/api/local-backup?id=" + encodeURIComponent(data.id);
                    link.click();
                } else if (data === "next" && sent < zip.size) {
                    // Transfer only a copy so retries and split export retain their original bytes.
                    const chunk = zip.chunks[index];
                    const bytes = chunk.slice(offset, offset + 128 * 1024);
                    offset += bytes.length;
                    sent += bytes.length;
                    if (offset === chunk.length) { index++; offset = 0; }
                    port.postMessage(bytes, [bytes.buffer]);
                } else if (data === "done" && sent === zip.size) {
                    return finish();
                } else {
                    return finish(data === "timeout" ? "TimeoutError" : "NetworkError");
                }
                watchdog();
            } catch { finish("DataError"); }
        };
        watchdog();
        try { worker.postMessage({ type: "float-zip-v1", filename, size: zip.size }, [port2]); }
        catch { finish("InvalidStateError"); }
    });
}
