import type { ZipBytes } from "./data-management/backup";

// The browser can acknowledge consuming the stream, but cannot confirm a disk save.
export async function downloadZipDirect(zip: ZipBytes, filename: string, signal: AbortSignal) {
    const worker = navigator.serviceWorker?.controller;
    if (!worker || typeof MessageChannel === "undefined") throw new DOMException("", "NotSupportedError");
    if (signal.aborted) throw new DOMException("", "AbortError");
    const { port1: port, port2 } = new MessageChannel();
    const frame = document.createElement("iframe");
    return new Promise<void>((resolve, reject) => {
        let index = 0, offset = 0, sent = 0;
        let timer: number;
        function finish(error?: string) {
            window.clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            navigator.serviceWorker.removeEventListener("controllerchange", changed);
            if (error) port.postMessage("cancel");
            port.close();
            if (error) {
                frame.remove();
                reject(new DOMException("", error));
            } else {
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
                    document.body.append(frame);
                    // A download attribute can bypass the worker. Use an attachment response instead.
                    const link = document.createElement("a");
                    link.target = frame.name;
                    link.referrerPolicy = "no-referrer";
                    link.href = "/api/local-backup?id=" + encodeURIComponent(data.id);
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
