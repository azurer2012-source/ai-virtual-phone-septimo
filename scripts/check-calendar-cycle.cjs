// Synthetic local records only. No browser storage or network.
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");
require.extensions[".ts"] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, file);
const data = new Map();
global.window = {};
require.cache[require.resolve("../lib/kv-db")] = { exports: {
  registerKvMigration() {}, kvGet: key => data.get(key), kvSet: (key, value) => data.set(key, value),
}};
global.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : ["2026-12-28T12:00:00"])); }
};
const cycle = require("../lib/menstrual-storage");
const summary = date => cycle.getMenstrualSummary(cycle.loadMenstrualRecords(), cycle.loadMenstrualConfig(), date);
const previous = "2026-11-30", today = "2026-12-28";
cycle.startCurrentPeriod(previous);
assert.equal(summary(today).todayState.type, "predicted_period");
assert.equal(summary(today).canCompletePrevious, true);
assert.equal(summary("2026-12-01").canCompletePrevious, false);
assert.equal(summary("2026-12-29").canCompletePrevious, false);
for (const end of ["", "2026-11-29", "2026-11-31", today, "2026-12-29"]) {
  assert.equal(cycle.completePreviousAndStartPeriod(previous, end, today), null);
}
assert.equal(cycle.completePreviousAndStartPeriod("2026-11-29", "2026-12-04", today), null);
assert.equal(summary(today).currentPeriodStartDate, previous);
assert.equal(cycle.loadMenstrualRecords().length, 0);
const result = cycle.completePreviousAndStartPeriod(previous, "2026-12-04", today);
assert.equal(result.config.currentPeriodStartDate, today);
assert.equal(result.records[0].startDate, previous);
assert.equal(result.records[0].endDate, "2026-12-04");
assert.equal(cycle.completePreviousAndStartPeriod(previous, "2026-12-04", today), null);
assert.equal(cycle.cancelFinishCurrentPeriod("2026-12-04").restored, false);
assert.equal(summary(today).todayState.type, "period");
cycle.cancelCurrentPeriodStart(today);
assert.equal(cycle.loadMenstrualRecords().length, 1);
assert.equal(summary(today).isPeriodActive, false);
assert.equal(cycle.cancelFinishCurrentPeriod("2026-12-04").restored, true);
console.log("PASS predicted day, missing end, invalid and stale input, save, duplicate and undo");
