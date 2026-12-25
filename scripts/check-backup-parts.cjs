// Node 22+, synthetic ZIP only. No browser data or API access.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const JSZip = require("jszip");
// JSZip uses FileReader for Blob inputs in browsers.
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onload({ target: this });
  }
};
require.extensions[".ts"] = (module, filename) => {
  const source = fs.readFileSync(filename, "utf8");
  module._compile(ts.transpile(source, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  }), filename);
};
const { createBackupParts, joinBackupParts, readBackupManifest, downloadBackupBlob } = require("../lib/data-management/backup.ts");

(async () => {
  const manifest = { format: "ai-phone-backup", version: 2, createdAt: new Date().toISOString(), modules: [], totalBytes: 0, totalRecords: 0 };
  const zip = new JSZip().file("manifest.json", JSON.stringify(manifest));
  const original = new Blob([await zip.generateAsync({ type: "uint8array" })]);
  assert.deepEqual(await createBackupParts(original), []);
  assert.equal(await joinBackupParts([original]), original);
  assert.deepEqual(await readBackupManifest(original), manifest);
  const mib = 1024 * 1024;
  zip.file("sample.bin", new Uint8Array(128 * mib));
  const big = await zip.generateAsync({ type: "blob", compression: "STORE" });
  const parts = await createBackupParts(big);
  assert.equal(parts.length, 3);
  assert(parts.every(p => p.type === "application/zip" && p.size < 49 * mib));
  const restored = await joinBackupParts([parts[2], parts[0], parts[1]]);
  assert.equal(restored.size, big.size);
  assert.deepEqual(await readBackupManifest(restored), manifest);
  await assert.rejects(readBackupManifest(parts[0]), /分卷/);
  await assert.rejects(joinBackupParts(parts.slice(1)), /选齐/);
  await assert.rejects(joinBackupParts([parts[0], parts[0], parts[2]]), /重复/);
  await assert.rejects(joinBackupParts([parts[0], original, parts[2]]), /同一份/);
  const last = await JSZip.loadAsync(parts[2]);
  const name = Object.keys(last.files)[0];
  const substitute = async key => new Blob([await new JSZip().file(key, "damaged").generateAsync({ type: "uint8array" })]);
  const mixed = await substitute(name.replace(/[a-f0-9]{64}/, "0".repeat(64)));
  await assert.rejects(joinBackupParts([parts[0], mixed, parts[1]]), /同一份/);
  const damaged = await substitute(name);
  await assert.rejects(joinBackupParts([parts[0], parts[1], damaged]), /校验失败/);
  Object.defineProperty(globalThis, "navigator", { value: {
    canShare: () => true, share: async () => { throw new DOMException("cancel", "AbortError"); },
  }, configurable: true });
  await assert.rejects(downloadBackupBlob(original, manifest, { nativeShareOnly: true }), { name: "AbortError" });
  console.log("PASS: single ZIP, 128 MiB split and rejoin, incomplete/duplicate/mixed/damaged parts, share cancellation");
})().catch(error => { console.error(error); process.exitCode = 1; });
