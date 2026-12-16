import test from "node:test";
import assert from "node:assert/strict";
import {
  writeCpx, readCpx, writeMtm2Sit, writeMtm2Lvl, writeGhost, writeSeries, GHOST_COLUMNS,
} from "../src/vendor/openphotex/index.js";
import { makeEntry } from "../src/model/pod-document.js";
import {
  checkCpxRules, readTxvReport, trackNotes, situationLevel, situationLimitNotes, srfNotes,
} from "../src/model/cp4-track.js";
import { renderCpx, renderGhost, renderSeries, renderTxv, renderSituation, isSeries } from "../src/preview/cp4-rules-preview.js";
import { getFileTypeInfo, getRawDescription } from "../src/file-type-info.js";

const enc = (t) => new TextEncoder().encode(t);
const truck = { position: [0, 0, 0], orient: [0, 0, 0] };

/** A drag .SI2 with four checkpoint boxes on two lanes (x 100 and 300), and course 0 and 1 as the lanes. */
function dragSit({ lvl = "DRAGX.LVL", type = 1, boxes = null } = {}) {
  const cp = (x, z) => ({ position: [x, 10, z], orient: [0, 0, 0], extents: [10, 10, 10], mass: 0, type: 6 });
  return writeMtm2Sit({
    lvlName: lvl, trackName: "Drag X", localeName: "Here", pictureBmp: "A.BMP", iconBmp: "B.BMP", descriptionTxt: "C.TXT", raceType: type,
    yourTruck: truck, vehicles: [truck], boxes: boxes ?? [cp(100, 200), cp(300, 200), cp(100, 400), cp(300, 400)],
    course: [{ start: [100, 0, 100], end: [100, 0, 500] }],
    extendedCourses: [[{ start: [300, 0, 100], end: [300, 0, 500] }], [], [], []],
  });
}

/** The .CPX for dragSit: slot 0 a per-lane launch... here a simple per-lane pre-stage, stage, launch, finish needs 8 boxes; use mode 2. */
function parallelCpx(overrides = {}) {
  const box = (slot, role, lane, x, z) => ({ slot, role, split: 2, lane, groundLine: 0, psi: 0, x: x * 256, y: 10 * 256, z: z * 256 });
  return writeCpx({
    rule: { mode: 2, laps: 0, timeoutMs: 0, penaltyMs: 5000, rearmMs: 1000 },
    boxes: [box(0, 5, 1, 100, 200), box(0, 5, 2, 300, 200), box(1, 4, 1, 100, 400), box(1, 4, 2, 300, 400)],
    walls: [{ name: "Middle", first: 0, count: 2, side: 0, flags: 0, thickness: 256, height: 1024 }],
    points: [{ x: 200 * 256, z: 100 * 256, baseY: 0, bend: 0, above: 0, gap: 0 }, { x: 200 * 256, z: 500 * 256, baseY: 0, bend: 0, above: 0, gap: 0 }],
    ...overrides,
  });
}

function archive(files) {
  const entries = Object.keys(files).map((name) => makeEntry({ name, length: files[name].length, source: { kind: "blob", path: name } }));
  const read = async (e) => files[e.name];
  return { entries, read, entry: (name) => entries.find((e) => e.name === name) };
}

const levels = (notes, level) => notes.filter((n) => n.level === level).map((n) => n.text);

function fakeDom() {
  const ctx = new Proxy({}, {
    get: (t, k) => k in t ? t[k] : k === "createImageData" ? (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) : () => {},
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const el = (tag) => {
    const node = {
      tag, children: [], style: {}, className: "", textContent: "",
      append: (...c) => node.children.push(...c), appendChild: (c) => node.children.push(c), prepend: (...c) => node.children.unshift(...c),
      replaceChildren: (...c) => { node.children = c; }, addEventListener: () => {}, getContext: () => ctx,
    };
    return node;
  };
  return { createElement: el };
}

const text = (node) => [node.textContent, ...(node.children ?? []).map(text)].join(" ");

async function withDom(fn) {
  const saved = globalThis.document;
  globalThis.document = fakeDom();
  try { await fn(); } finally { globalThis.document = saved; }
}

test("cp4 rules: a Parallel .CPX that fits its track has no refusal", () => {
  const sit = (async () => (await import("../src/vendor/openphotex/index.js")).parseMtmSit(dragSit({ type: 2 }), "DRAGX.SI2"))();
  return sit.then((s) => {
    const checkpoints = s.boxes.filter((b) => b.type === 6);
    const notes = checkCpxRules(readCpx(parallelCpx()), { checkpoints, trackType: 2 });
    assert.deepEqual(levels(notes, "refused"), []);
  });
});

test("cp4 rules: CPBX count, fingerprints, mode against type, slots and COUR are checked (8.6)", async () => {
  const { parseMtmSit } = await import("../src/vendor/openphotex/index.js");
  const checkpoints = parseMtmSit(dragSit(), "DRAGX.SI2").boxes.filter((b) => b.type === 6);
  // Mode 2 on a drag track (type 1).
  assert.ok(levels(checkCpxRules(readCpx(parallelCpx()), { checkpoints, trackType: 1 }), "refused").some((t) => /do not fit this track type/.test(t)));
  // One box fewer than the situation.
  assert.ok(levels(checkCpxRules(readCpx(parallelCpx()), { checkpoints: checkpoints.slice(0, 3), trackType: 2 }), "refused").some((t) => /4 CPBX records for 3 checkpoint boxes/.test(t)));
  // A box moved 1 ft: off by 256 units.
  const moved = checkpoints.map((c, i) => (i === 2 ? { ...c, positionFt: [c.positionFt[0] + 1, c.positionFt[1], c.positionFt[2]] } : c));
  assert.ok(levels(checkCpxRules(readCpx(parallelCpx()), { checkpoints: moved, trackType: 2 }), "refused").some((t) => /Fingerprint off on CPBX 3/.test(t)));
  // Mode 3 with walls and timing, a split 2 slot and laps.
  const race = readCpx(parallelCpx({ rule: { mode: 3, laps: 2, timeoutMs: 0, penaltyMs: 5000, rearmMs: 1000 } }));
  const raceNotes = levels(checkCpxRules(race, { checkpoints, trackType: 3 }), "refused").join("\n");
  assert.match(raceNotes, /Mode 3: no walls/);
  assert.match(raceNotes, /Mode 3: split 0 or 1 only/);
  assert.match(raceNotes, /RULE timing fields/);
  assert.match(raceNotes, /laps must be 0/);
  // A lead-in on a lane course is ignored with a note, not refused.
  const cour = readCpx(parallelCpx({ courses: [{ course: 1, flags: 1, thenCourse: 0 }] }));
  const courNotes = checkCpxRules(cour, { checkpoints, trackType: 2 });
  assert.deepEqual(levels(courNotes, "refused"), []);
  assert.ok(levels(courNotes, "warning").some((t) => /course 1 is a lane course/.test(t)));
  // A gap in the slots.
  const gap = readCpx(writeCpx({ rule: { mode: 2, laps: 0, timeoutMs: 0, penaltyMs: 0, rearmMs: 0 }, boxes: [
    { slot: 0, role: 5, split: 0, lane: 0, groundLine: 0, psi: 0, x: 0, y: 0, z: 0 },
    { slot: 2, role: 4, split: 0, lane: 0, groundLine: 0, psi: 0, x: 0, y: 0, z: 0 },
  ] }));
  assert.ok(levels(checkCpxRules(gap), "refused").some((t) => /without gaps/.test(t)));
});

test("cp4 rules: the .TXV as the engine reads it", () => {
  const report = readTxvReport(enc("formatVersion=5\r\nraceRules=drag\r\nformatVersion=6\r\nterrainHeightBase=-4\r\nuiSmall=UI\\X.BMP\r\n"));
  assert.equal(report.keys.find((k) => k.key === "formatVersion").value, "6");
  assert.equal(report.info.raceRules, "drag");
  assert.equal(report.info.uiSmall, "UI\\X.BMP");
  const all = report.notes.map((n) => n.text).join("\n");
  assert.match(all, /formatVersion appears 2 times \(5, 6\); the last one wins: 6/);
  assert.match(all, /CP4 refuses a negative base/);
  // Over 64 KB: no record at all.
  const big = readTxvReport(new Uint8Array(65537).fill(0x41));
  assert.equal(big.keys.length, 0);
  assert.ok(levels(big.notes, "refused").some((t) => /over 64 KB/.test(t)));
  // A line over 255 characters is left out.
  const long = readTxvReport(enc(`tool=${"x".repeat(300)}\r\nformatVersion=6\r\n`));
  assert.equal(long.keys.length, 1);
  assert.ok(levels(long.notes, "warning").some((t) => /Line 1 is over 255/.test(t)));
  // Version 6 keys and a classic track on the level.
  const v6 = readTxvReport(enc("formatVersion=6\r\nworldCells=256\r\n"), { situations: [{ entry: { name: "WORLD\\X.SIT" }, ext: "SIT" }] });
  assert.ok(levels(v6.notes, "refused").some((t) => /this level is a version 6 level/.test(t)));
});

test("cp4 rules: track checks from one archive (sections 4, 5, 6 and 8)", async () => {
  const lvl = writeMtm2Lvl({ descriptionTxt: "DRAGX.TXT", rawName: "DRAGX.RAW", clrName: "DRAGX.CLR", actName: "DRAGX.ACT", texName: "DRAGX.TEX",
    pupName: "DRAGX.PUP", aniName: "DRAGX.ANI", tdfName: "DRAGX.TDF", defName: "DRAGX.DEF", navName: "DRAGX.NAV", fogName: "DRAGX.FOG", lteName: "DRAGX.LTE",
    sunVector: [0, 0, 0], waterHeight: 0 });
  const a = archive({
    "WORLD\\DRAGX.SI2": dragSit({ type: 2 }),
    "LEVELS\\DRAGX.LVL": lvl,
    "DATA\\DRAGX.TXV": enc("formatVersion=6\r\nraceRules=parallel\r\n"),
    "DATA\\DRAGX.RA0": new Uint8Array(65536),
  });
  const si2 = a.entry("WORLD\\DRAGX.SI2");
  let { level, notes } = await trackNotes({ situation: si2, sitBytes: await a.read(si2), entries: a.entries, read: a.read });
  assert.equal(level, "DRAGX");
  const refusedText = levels(notes, "refused").join("\n");
  assert.match(refusedText, /race rules \(WORLD\\DRAGX\.CPX\) are missing/);
  assert.match(refusedText, /DATA\\DRAGX\.RA0 without its \.RA1/);
  assert.ok(levels(notes, "warning").some((t) => /without DATA\\DRAGX\.CL0: CP4 refuses the track; OpenMTM2 loads it/.test(t)));

  // With the .CPX and a full set of ground files the rules fit.
  const b = archive({
    "WORLD\\DRAGX.SI2": dragSit({ type: 2 }),
    "WORLD\\DRAGX.CPX": parallelCpx(),
    "LEVELS\\DRAGX.LVL": lvl,
    "DATA\\DRAGX.TXV": enc("formatVersion=6\r\nraceRules=parallel\r\n"),
    "DATA\\DRAGX.RA0": new Uint8Array(65536), "DATA\\DRAGX.RA1": new Uint8Array(65536), "DATA\\DRAGX.CL0": new Uint8Array(65536 * 12),
  });
  ({ notes } = await trackNotes({ situation: b.entry("WORLD\\DRAGX.SI2"), sitBytes: await b.read(b.entry("WORLD\\DRAGX.SI2")), entries: b.entries, read: b.read }));
  assert.deepEqual(levels(notes, "refused"), []);

  // Sidecars with no .LVL here do not count; a .SIT keeps the old rules and ignores a .CPX.
  const c = archive({ "WORLD\\DRAGX.SIT": dragSit(), "WORLD\\DRAGX.CPX": parallelCpx(), "DATA\\DRAGX.TXV": enc("formatVersion=6\r\nworldCells=256\r\n") });
  ({ notes } = await trackNotes({ situation: c.entry("WORLD\\DRAGX.SIT"), sitBytes: await c.read(c.entry("WORLD\\DRAGX.SIT")), entries: c.entries, read: c.read }));
  assert.ok(levels(notes, "warning").some((t) => /WORLD\\DRAGX\.CPX does not count/.test(t)));
  assert.ok(levels(notes, "info").some((t) => /a \.SIT keeps the old rules/.test(t)));
  assert.ok(levels(notes, "refused").some((t) => /this level is a version 6 level/.test(t)));

  // A .SI3 sharing its level with a classic track, and its sidecar sizes for the world.
  const d = archive({
    "WORLD\\DRAGX.SI3": dragSit(), "WORLD\\OTHER.SIT": dragSit(), "LEVELS\\DRAGX.LVL": lvl,
    "DATA\\DRAGX.TXV": enc("formatVersion=6\r\nworldCells=256\r\n"), "DATA\\DRAGX.CLR": new Uint8Array(100), "DATA\\DRAGX.RAW": new Uint8Array(65536),
  });
  ({ notes } = await trackNotes({ situation: d.entry("WORLD\\DRAGX.SI3"), sitBytes: await d.read(d.entry("WORLD\\DRAGX.SI3")), entries: d.entries, read: d.read }));
  const v6 = levels(notes, "refused").join("\n");
  assert.match(v6, /shared with the classic track WORLD\\OTHER\.SIT/);
  assert.match(v6, /DATA\\DRAGX\.CLR is 100 bytes/);
});

test("cp4 rules: limits, level names and .SRF beside its .BIN", () => {
  assert.equal(situationLevel({ lvlName: "TPARK.LVL" }), "TPARK");
  assert.equal(situationLevel({ lvlName: "levels\\Odd.Name.LVL" }), "ODD");
  const boxes = Array.from({ length: 101 }, () => ({ type: 6 }));
  assert.ok(levels(situationLimitNotes({ boxes }), "refused").some((t) => /101 checkpoints/.test(t)));
  assert.deepEqual(levels(situationLimitNotes({ boxes }, { hasCpx: true }), "refused"), []);
  const lights = Array.from({ length: 130 }, () => ({ type: 12 }));
  assert.ok(levels(situationLimitNotes({ boxes: lights }), "warning").some((t) => /130 lights \(type 12\); CP4 keeps the first 128/.test(t)));
  const many = Array.from({ length: 4609 }, () => ({ type: 0 }));
  assert.equal(levels(situationLimitNotes({ boxes: many }), "warning").length, 1);
  assert.equal(levels(situationLimitNotes({ boxes: many }, { si3: true }), "warning").length, 0);
  const srf = makeEntry({ name: "MODELS\\ROCK.SRF", length: 1, source: { kind: "blob", path: "x" } });
  assert.equal(srfNotes(srf, [srf]).length, 1);
  assert.equal(srfNotes(srf, [srf, makeEntry({ name: "MODELS\\ROCK.BIN", length: 1, source: { kind: "blob", path: "y" } })]).length, 0);
});

function ghost() {
  const n = 3;
  const samples = new Float64Array(n * GHOST_COLUMNS);
  for (let i = 0; i < n; i++) { samples[i * GHOST_COLUMNS] = i * 0.04; samples[i * GHOST_COLUMNS + 1] = 100 + i; samples[i * GHOST_COLUMNS + 3] = 50 + 2 * i; }
  return enc(writeGhost({ track: "TPARK.SI2", trackName: "Thunder Park", truck: "BIGFOOT.TRK", truckName: "Bigfoot", driver: "Driver", lapTime: 61.25, splits: [20.5, 41], samples }));
}

const SERIES = {
  name: "Weekend", description: "Two rounds", format: 1, scoring: 1, sonic: false, aiSpeed: 110, field: 7,
  rounds: [{ track: "DRAG1.SI2", pod: "DRAGS.POD", laps: 1, weather: 0 }, { track: "OOPS", pod: "", laps: 2, weather: 3 }],
  progress: { currentRound: 1, playerTruck: "BIGFOOT.TRK", banked: 0, entrants: [
    { truck: "BIGFOOT.TRK", pod: "", player: true, points: 25, name: "Me", ai: null },
    { truck: "GRAVE.TRK", pod: "", player: false, points: 20, name: "Grave Digger", ai: "0a0b" },
  ], results: [[{ points: 25, place: 1, contested: true }, { points: 20, place: 2, contested: true }]] },
};

test("cp4 rules: previews of .CPX, .GST, .TRS, .TXV and a track", async () => {
  await withDom(async () => {
    const box = document.createElement("div");
    const a = archive({ "WORLD\\DRAGX.SI2": dragSit({ type: 2 }), "WORLD\\DRAGX.CPX": parallelCpx(), "DATA\\DRAGX.TXV": enc("formatVersion=6\r\nraceRules=parallel\r\nraceRules=drag\r\n") });
    const context = { podIndex: { entries: a.entries }, readEntry: a.read };
    await renderCpx(box, parallelCpx(), { ...context, entry: a.entry("WORLD\\DRAGX.CPX") });
    let out = text(box);
    assert.match(out, /MCPX 1\.0 · RULE, CPBX, WALL, WPNT/);
    assert.match(out, /2 Parallel Race/);
    assert.match(out, /per lane/);
    assert.match(out, /Middle/);
    assert.match(out, /palette colour 253/);
    assert.match(out, /LEVELS\\DRAGX\.LVL is not in this archive/);

    renderGhost(box, ghost());
    out = text(box);
    assert.match(out, /MTM2GHOST 1 · 3 samples/);
    assert.match(out, /Thunder Park/);
    assert.match(out, /41\.000/);

    const trs = enc(writeSeries(SERIES));
    assert.equal(isSeries(trs), true);
    assert.equal(isSeries(enc("== Tournament Name ==\r\nTri\r\n")), false);
    renderSeries(box, trs, {});
    out = text(box);
    assert.match(out, /season in progress/);
    assert.match(out, /Grave Digger/);
    assert.match(out, /25\/1/);
    assert.match(out, /Round 2: OOPS is not a situation file name/);

    await renderTxv(box, await a.read(a.entry("DATA\\DRAGX.TXV")), { ...context, entry: a.entry("DATA\\DRAGX.TXV") });
    out = text(box);
    assert.match(out, /raceRules appears 2 times/);
    assert.match(out, /DRAGX\.SI2/);

    const si2 = a.entry("WORLD\\DRAGX.SI2");
    await renderSituation(box, await a.read(si2), { ...context, entry: si2 });
    assert.match(text(box), /Track checks, Community Patch 4 2\.0\.52\.4 \(level DRAGX/);
  });
});

test("cp4 rules: type labels for .CPX, .GST, .TRN and .TRS", () => {
  assert.match(getFileTypeInfo("WORLD\\X.CPX").description, /Race rules/);
  assert.match(getFileTypeInfo("X.GST").description, /MTM2GHOST 1/);
  assert.match(getFileTypeInfo("AUTOSAVE.TRS").description, /MTM2 Series 1\.0/);
  assert.equal(getRawDescription("A.TRN", 10, "Tournaments\\A.TRN"), "Tournament series preset (CP4)");
  assert.equal(getRawDescription("TRI.TRN", 10, "TOURNEY\\TRI.TRN"), "Tournament definition file");
  assert.equal(getRawDescription("A.TRN", 10, "A.TRN"), "Tournament definition file");
});
