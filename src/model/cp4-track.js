/*
  Community Patch 4 build 2.0.52.4's track rules, checked from inside one archive: what JSPod can
  tell about a track (.SIT, .SI2, .SI3), its race rules (WORLD\<level>.CPX) and its version record
  (DATA\<stem>.TXV) before the game is asked. The rules are the ones OpenMTM2 restates in
  docs/CP4_ENGINE_UPDATES.md from the CP4 developer's notes of 2026-11-24 (he provided no source
  code; the notes state behaviour, layouts and limits only). Every byte is read by OpenPhotex
  (parseMtmSit, parseMtmLvl, parseTxvAsEngine, readTxvV6, readCpx, parseWtr, parseWfl); what stays
  here is which file the game would take and what it would say about it.

  A note is { level, text }: "refused" (the game will not start the race or load the file),
  "warning" (it loads with something missing or left out) or "info". Pure: the tests use it.

  Within one archive: the game looks level files up across every mounted archive, so a file that
  is not here may be in another one (a warning, never a refusal), except the four sidecars of
  section 5 (.VEG, .WTR, .WFL, .CPX), which count only in the archive of LEVELS\<level>.LVL.
*/
import {
  parseMtmSit, parseMtmLvl, parseTxvAsEngine, readTxvInfo, readTxvV6, txvUsesV6Keys, txvValue,
  TXV_MAX_BYTES, TXV_MAX_LINE, TXV_FORMAT_VERSION_V6,
  readCpx, parseWtr, parseWfl, wtrHeightRange, wtrV1HeightOk, isWtr, isWfl,
  checkMtm2GridSize, mtm2GroundBoxDepth, mtm2SituationExtension, sitTrackTypeName, normalizePodPath, podPathTitle,
} from "../vendor/openphotex/index.js";

export const CPX_MODE_NAMES = { 1: "New-style drag", 2: "Parallel Race", 3: "Race with split checkpoints" };
export const CPX_ROLE_NAMES = { 1: "pre-stage", 2: "stage", 3: "launch", 4: "finish", 5: "gate" };
export const CPX_SPLIT_NAMES = { 0: "none", 1: "any copy", 2: "per lane" };

/** Section 6 (2026-11-24). Over a limit CP4 keeps the first N, except checkpoints, which refuse the track. */
export const CP4_LIMITS = Object.freeze({
  objects: 4608, objectsSi3: 16384, checkpoints: 100, copies: 8, ramps: 100, topCrush: 100, movers: 100,
  lights: 128, fog: 64, lakes: 255, falls: 64, cpxWalls: 64, cpxWallPoints: 1024, cpxPoints: 8192,
  surfaceBoxes: 64, vegSpecies: 64, vegTrees: 32768, vegClumps: 2097152, vegClumpsPerTile: 1024,
  tracks: 2048, levelName: 21,
});

/** The fingerprint's tolerances (8.6): 1/256 ft on each axis, 1/65536 turn on the heading. */
const FINGERPRINT = { position: 16, heading: 64 };
/** Which situation track types a .CPX mode fits (8): drag 1, Parallel 2, a race with splits 2 or 3. */
const MODE_FITS = { 1: [1], 2: [2], 3: [2, 3] };
const RACE_RULES = { drag: 1, parallel: 2, race: 3 };
const SIDECARS = ["VEG", "WTR", "WFL", "CPX"];
const CLASSIC_CELLS = 256;

const refused = (text) => ({ level: "refused", text });
const warning = (text) => ({ level: "warning", text });
const info = (text) => ({ level: "info", text });

const stemOf = (name) => podPathTitle(String(name ?? "")).replace(/\.[^.]*$/, "").toUpperCase();
const extOf = (name) => String(name ?? "").toUpperCase().replace(/^.*\./, "");

/** The archive entry at `path` (any case, either separator), or null. */
export function findEntry(entries, path) {
  const key = normalizePodPath(path);
  return entries.find((e) => normalizePodPath(e.name) === key) ?? null;
}

/** `<level>`: the first token of the situation's first line, its file name cut at the first dot (5). */
export function situationLevel(sit, situationName = "") {
  const first = String(sit?.lvlName ?? "").trim().split(/[\s,]+/)[0] ?? "";
  const level = podPathTitle(first).split(".")[0].toUpperCase();
  return level || stemOf(situationName);
}

/** Every .SIT, .SI2 and .SI3 of the archive, each its own track (no merging by stem, section 1). */
export function situationEntries(entries) {
  return entries.filter((e) => mtm2SituationExtension(e.name) !== null);
}

/**
 * Check a read .CPX against its track (8.6), listing every defect rather than stopping at the first.
 * `checkpoints` are the situation's checkpoint boxes (type 6) in box order, `trackType` its type code.
 */
export function checkCpxRules(cpx, { checkpoints = null, trackType = null, worldFt = 8192 } = {}) {
  const notes = [];
  const mismatch = "Track rules do not match the track (re-export from Traxx)";
  for (const e of cpx.errors) {
    if (e.code.startsWith("COUR")) notes.push(warning(`${e.message}: the lead-in courses are ignored, with a note.`));
    else notes.push(refused(e.code === "NEWER_MAJOR" ? `${e.message}: this track's race rules need a newer build.` : `${e.message}: this track's race rules are damaged.`));
  }
  if (!cpx.rule || !cpx.boxes) return notes;
  const { mode, laps, timeoutMs, penaltyMs, rearmMs } = cpx.rule;
  if (!MODE_FITS[mode]) notes.push(refused(`Mode ${mode} is not one CP4 knows (1 drag, 2 Parallel, 3 race with splits).`));
  else if (trackType !== null && !MODE_FITS[mode].includes(trackType)) {
    notes.push(refused(`Mode ${mode} (${CPX_MODE_NAMES[mode]}) on a ${sitTrackTypeName(trackType, "MTM2").toLowerCase()} track (type ${trackType}): "Track rules do not fit this track type (re-export from Traxx)."`));
  }

  const boxes = cpx.boxes;
  if (checkpoints) {
    if (boxes.length !== checkpoints.length) {
      notes.push(refused(`${boxes.length} CPBX record${boxes.length === 1 ? "" : "s"} for ${checkpoints.length} checkpoint box${checkpoints.length === 1 ? "" : "es"} in the situation: "${mismatch}".`));
    } else {
      const W = worldFt * 256;
      const wrapped = (a, b) => { const d = Math.abs(a - b) % W; return Math.min(d, W - d); };
      const off = [];
      boxes.forEach((b, i) => {
        const c = checkpoints[i];
        const p = (c.positionFt ?? c.position).map((v) => v * 256);
        const turn = ((Math.round(((c.psi ?? 0) / (2 * Math.PI)) * 65536) % 65536) + 65536) % 65536;
        const dh = Math.abs(turn - b.psi);
        if (wrapped(p[0], b.x) > FINGERPRINT.position || Math.abs(p[1] - b.y) > FINGERPRINT.position
          || wrapped(p[2], b.z) > FINGERPRINT.position || Math.min(dh, 65536 - dh) > FINGERPRINT.heading) off.push(i + 1);
      });
      if (off.length) notes.push(refused(`Fingerprint off on CPBX ${list(off)} (more than 16/256 ft on an axis or 64/65536 turn): "${mismatch}".`));
    }
  }

  // Slots: from 0 without gaps, never decreasing, at most 100; a slot's copies share role and split.
  const slots = [];
  let last = -1;
  const order = [];
  boxes.forEach((b, i) => {
    if (b.slot < last || b.slot > last + 1) order.push(i + 1);
    last = Math.max(last, b.slot);
    const s = (slots[b.slot] ??= { slot: b.slot, role: b.role, split: b.split, copies: [], lanes: [], groundLine: false, mixed: false });
    if (s.role !== b.role || s.split !== b.split) s.mixed = true;
    s.copies.push(i + 1);
    s.lanes.push(b.lane);
    if (b.groundLine & 1) s.groundLine = true;
  });
  if (order.length) notes.push(refused(`CPBX ${list(order)}: slots must run from 0 without gaps and never decrease.`));
  const used = slots.filter(Boolean);
  if (!used.length) notes.push(refused("No checkpoint slots."));
  if (used.length > CP4_LIMITS.checkpoints) notes.push(refused(`${used.length} slots; at most ${CP4_LIMITS.checkpoints}.`));
  for (const s of used) {
    const at = `Slot ${s.slot}`;
    if (s.mixed) notes.push(refused(`${at}: its copies do not share role and split.`));
    if (!CPX_ROLE_NAMES[s.role]) notes.push(refused(`${at}: role ${s.role} is not 1 to 5.`));
    if (s.copies.length > CP4_LIMITS.copies) notes.push(refused(`${at}: ${s.copies.length} copies; at most ${CP4_LIMITS.copies}.`));
    if (s.split > 2) notes.push(refused(`${at}: split ${s.split} is not 0, 1 or 2.`));
    if (s.split === 0 && s.copies.length !== 1) notes.push(refused(`${at}: split 0 has one copy, not ${s.copies.length}.`));
    if (s.split === 1 && s.copies.length < 2) notes.push(refused(`${at}: split 1 needs at least two copies.`));
    if (s.split === 2 && (s.copies.length !== 2 || [...s.lanes].sort().join() !== "1,2")) notes.push(refused(`${at}: split 2 needs exactly two copies, lane 1 and lane 2.`));
    if (s.split !== 2 && s.lanes.some((l) => l !== 0)) notes.push(refused(`${at}: a lane is set on a slot that is not per lane.`));
  }

  const roles = used.map((s) => s.role);
  const finish = roles.lastIndexOf(4);
  if (roles.length && (finish !== roles.length - 1 || roles.indexOf(4) !== finish)) notes.push(refused("There must be one finish slot, the last."));
  const gatesBetween = (from, to) => roles.slice(from, to).every((r) => r === 5);
  if (mode === 1) {
    if (roles[0] !== 1 || roles[1] !== 2 || roles[2] !== 3) notes.push(refused("Mode 1: slots 0, 1 and 2 must be pre-stage, stage and launch."));
    if (finish > 3 && !gatesBetween(3, finish)) notes.push(refused("Mode 1: the slots between launch and finish must be gates."));
    if (used.slice(0, 3).some((s) => s.split === 2) && used.some((s) => s.split !== 2)) notes.push(refused("Mode 1: the start slots are per lane, so every slot must be."));
    if (laps !== 0 && laps !== 1) notes.push(refused(`Mode 1: laps ${laps}; 0 (looped) or 1 (one run).`));
  } else if (mode === 2 || mode === 3) {
    if (roles.some((r) => r >= 1 && r <= 3)) notes.push(refused(`Mode ${mode}: no start roles (pre-stage, stage, launch).`));
    else if (finish > 0 && !gatesBetween(0, finish)) notes.push(refused(`Mode ${mode}: every slot before the finish must be a gate.`));
    if (laps !== 0) notes.push(refused(`Mode ${mode}: laps must be 0 (the menu sets them), not ${laps}.`));
  }
  const walls = cpx.walls ?? [];
  if (mode === 3) {
    if (used.some((s) => s.split === 2)) notes.push(refused("Mode 3: split 0 or 1 only."));
    if (used.some((s) => s.groundLine)) notes.push(refused("Mode 3: no ground lines."));
    if (timeoutMs || penaltyMs || rearmMs) notes.push(refused("Mode 3: the RULE timing fields (time-out, wall penalty, re-arm) must be 0."));
    if (walls.length || cpx.points?.length) notes.push(refused("Mode 3: no walls."));
  }

  // Walls: the points each claims must exist, within the format's 1,024 a wall.
  const points = cpx.points ?? [];
  walls.forEach((w, i) => {
    const name = `Wall ${i + 1}${w.name ? ` (${w.name})` : ""}`;
    if (w.first + w.count > points.length) notes.push(refused(`${name}: points ${w.first + 1} to ${w.first + w.count}, but WPNT holds ${points.length}.`));
    if (w.count < (w.closed ? 3 : 2)) notes.push(refused(`${name}: ${w.count} point${w.count === 1 ? "" : "s"}; a wall needs ${w.closed ? 3 : 2}.`));
    if (w.count > CP4_LIMITS.cpxWallPoints) notes.push(refused(`${name}: ${w.count} points; at most ${CP4_LIMITS.cpxWallPoints}.`));
  });

  // COUR: a defect is ignored with a note (8.6).
  const courses = cpx.courses ?? [];
  const courseNote = (text) => notes.push(warning(`Lead-in courses: ${text} CP4 ignores the COUR chunk with a note.`));
  const seen = new Set();
  for (const c of courses) {
    if (c.course > 4) courseNote(`course ${c.course} is not 0 to 4.`);
    if (seen.has(c.course)) courseNote(`course ${c.course} has more than one record.`);
    seen.add(c.course);
    if (!c.firstPassOnly) continue;
    if (c.thenCourse === c.course) courseNote(`course ${c.course} continues on itself.`);
    if (courses.some((o) => o.course === c.thenCourse && o.firstPassOnly)) courseNote(`course ${c.course} continues on course ${c.thenCourse}, itself a lead-in.`);
    if ((mode === 1 || mode === 2) && c.thenCourse > 1) courseNote(`course ${c.course} continues on course ${c.thenCourse}; in modes 1 and 2 it must be 0 or 1.`);
    if (c.course <= 1) courseNote(`course ${c.course} is a lane course and cannot be a lead-in.`);
    if (courses.filter((o) => o.firstPassOnly && o.thenCourse === c.thenCourse).length > 1) courseNote(`more than one lead-in continues on course ${c.thenCourse}.`);
  }
  return dedupe(notes);
}

/** Section 6's counts on a parsed situation. */
export function situationLimitNotes(sit, { si3 = false, hasCpx = false } = {}) {
  const notes = [];
  const boxes = sit.boxes ?? [];
  const count = (pred) => boxes.filter(pred).length;
  const cap = si3 ? CP4_LIMITS.objectsSi3 : CP4_LIMITS.objects;
  const kept = (what, n, limit) => { if (n > limit) notes.push(warning(`${n.toLocaleString()} ${what}; CP4 keeps the first ${limit.toLocaleString()}.`)); };
  kept(`placed objects on a .${si3 ? "SI3" : "SIT/.SI2"}`, boxes.length, cap);
  const checkpoints = count((b) => b.type === 6);
  if (!hasCpx && checkpoints > CP4_LIMITS.checkpoints) notes.push(refused(`${checkpoints} checkpoints; a track may have at most ${CP4_LIMITS.checkpoints} slots, so CP4 refuses it.`));
  kept("ramps", count((b) => b.type === 99), CP4_LIMITS.ramps);
  kept("top-crush cars", (sit.topCrush ?? []).length, CP4_LIMITS.topCrush);
  kept("movers (trains and type 13)", count((b) => (b.type === 10 || b.type === 13) && b.bvel), CP4_LIMITS.movers);
  kept("lights (type 12)", count((b) => b.type === 12), CP4_LIMITS.lights);
  kept("fog volumes (type 14)", count((b) => b.type === 14), CP4_LIMITS.fog);
  return notes;
}

/**
 * Everything JSPod can check about one track of the archive. `read(entry)` returns its bytes.
 * Returns { level, notes }.
 */
export async function trackNotes({ situation, sitBytes, entries, read }) {
  const notes = [];
  const ext = mtm2SituationExtension(situation.name) ?? extOf(situation.name);
  const si3 = ext === "SI3";
  const stem = stemOf(situation.name);
  let sit = safe(() => parseMtmSit(sitBytes, situation.title ?? podPathTitle(situation.name)));
  if (!sit) return { level: stem, notes: [refused("The situation could not be read.")] };
  if (sit.origin === "CPR") return { level: stem, notes: [info("A CART Precision Racing situation: Community Patch 4's track rules do not apply.")] };
  const level = situationLevel(sit, situation.name);
  const get = async (path) => { const e = findEntry(entries, path); return e ? { entry: e, bytes: await read(e) } : null; };
  // Level files: the level's name first, then the situation's stem (2).
  const levelFile = async (folder, extension) => (await get(`${folder}\\${level}.${extension}`)) ?? (level !== stem ? await get(`${folder}\\${stem}.${extension}`) : null);

  notes.push(info(`Level ${level}; a .${ext} is listed as its own track, never merged with another situation of the same stem.`));

  // Section 5: the sidecars count only in the archive of LEVELS\<level>.LVL.
  const lvlHit = (await get(`LEVELS\\${level}.LVL`)) ?? (level !== stem ? await get(`LEVELS\\${stem}.LVL`) : null);
  const lvl = lvlHit ? parseMtmLvl(lvlHit.bytes) : null;
  const sidecarsHere = SIDECARS.flatMap((x) => [findEntry(entries, `WORLD\\${level}.${x}`), level !== stem && x !== "CPX" ? findEntry(entries, `WORLD\\${stem}.${x}`) : null]).filter(Boolean);
  if (!lvlHit) {
    notes.push(warning(`LEVELS\\${level}.LVL is not in this archive (the game finds it in another one if mounted).`));
    if (sidecarsHere.length) notes.push(warning(`${sidecarsHere.map((e) => e.name).join(", ")} ${sidecarsHere.length === 1 ? "does" : "do"} not count: .VEG, .WTR, .WFL and .CPX are used only from the archive of the level's .LVL.`));
  }

  // The version record, as the engine reads it.
  const txvHit = await levelFile("DATA", "TXV");
  const txvLines = txvHit ? parseTxvAsEngine(txvHit.bytes) : null;
  if (txvHit && txvHit.bytes.length > TXV_MAX_BYTES) notes.push(warning(`${txvHit.entry.name} is over 64 KB: unreadable, the track loads as classic.`));
  const txv = txvLines ? readTxvInfo(txvLines) : null;
  let v6 = null;
  if (si3) {
    try {
      v6 = readTxvV6(txvLines && txvLines.length ? txvLines : null);
      for (const w of v6.warnings) notes.push(info(`${txvHit.entry.name}: ${w}.`));
    } catch (err) {
      notes.push(refused(txvHit ? `${txvHit.entry.name}: ${err.message.replace(/^TXV: /, "")}.` : `DATA\\${level}.TXV is not in this archive; a .SI3 needs it with formatVersion=6.`));
    }
  } else if (txvLines && txvUsesV6Keys(txvLines)) {
    notes.push(refused(`${txvHit.entry.name} carries a version 6 key on a .${ext}: CP4 refuses it, "this level is a version 6 level".`));
  }
  if (txv?.formatVersion > TXV_FORMAT_VERSION_V6) notes.push(info(`formatVersion=${txv.formatVersion}: it loads and plays, with a note that it needs a newer build.`));
  const worldFt = v6?.worldFt ?? CLASSIC_CELLS * 32;
  const cells = v6?.worldCells ?? CLASSIC_CELLS;
  if (v6 && worldFt !== CLASSIC_CELLS * 32) sit = safe(() => parseMtmSit(sitBytes, situation.title, { worldFt })) ?? sit;

  // A version 6 level never shares its level files with a classic track (3).
  const others = situationEntries(entries).filter((e) => e !== situation && e.name !== situation.name);
  for (const other of others) {
    const otherExt = mtm2SituationExtension(other.name);
    if (si3 === (otherExt === "SI3")) continue;
    const otherSit = safe(async () => parseMtmSit(await read(other), other.title));
    const otherLevel = situationLevel(await otherSit, other.name);
    if (otherLevel === level) {
      notes.push(refused(si3
        ? `The version 6 level ${level} is shared with the classic track ${other.name}; a version 6 level never shares its level files.`
        : `This classic track shares level ${level} with the version 6 track ${other.name}; a version 6 level never shares its level files.`));
    }
  }

  // Race rules (8): a .SI2 or .SI3 with formatVersion=6 and raceRules.
  const cpxHit = await get(`WORLD\\${level}.CPX`);
  const raceRules = txv?.raceRules ?? null;
  let cpx = null;
  if (ext === "SIT") {
    if (cpxHit) notes.push(info(`${cpxHit.entry.name} is not used: race rules need a .SI2 or .SI3 situation; a .SIT keeps the old rules.`));
  } else {
    if (level.length > CP4_LIMITS.levelName) notes.push(warning(`Level name ${level} is ${level.length} characters: WORLD\\${level}.CPX does not fit the engine's 31 (21 for the level).`));
    if (raceRules && !RACE_RULES[raceRules]) notes.push(warning(`raceRules=${raceRules} is not drag, parallel or race.`));
    if (raceRules && txv.formatVersion !== null && txv.formatVersion < TXV_FORMAT_VERSION_V6) notes.push(warning(`raceRules with formatVersion=${txv.formatVersion}; race rules need formatVersion=6.`));
    if (raceRules && !cpxHit) notes.push(refused(`raceRules=${raceRules} but WORLD\\${level}.CPX is not in this archive: "This track's race rules (WORLD\\${level}.CPX) are missing."`));
    if (cpxHit) {
      cpx = readCpx(cpxHit.bytes);
      if (!lvlHit) notes.push(warning(`${cpxHit.entry.name} counts only beside the level's .LVL, which is not in this archive.`));
      if (!raceRules) notes.push(info(`${cpxHit.entry.name} is used, but the .TXV does not announce it (raceRules): CP4 shows a note.`));
      else if (cpx.rule && RACE_RULES[raceRules] && RACE_RULES[raceRules] !== cpx.rule.mode) notes.push(info(`raceRules=${raceRules}, and the .CPX is mode ${cpx.rule.mode} (${CPX_MODE_NAMES[cpx.rule.mode] ?? "unknown"}); the .CPX mode is the truth.`));
      const checkpoints = sit.boxes.filter((b) => b.type === 6);
      for (const n of checkCpxRules(cpx, { checkpoints, trackType: sit.trackTypeCode, worldFt })) notes.push({ level: n.level, text: `${cpxHit.entry.name}: ${n.text}` });
    }
  }

  notes.push(...situationLimitNotes(sit, { si3, hasCpx: !!cpx }));

  // Ground files.
  const ra0 = await levelFile("DATA", "RA0");
  const ra1 = await levelFile("DATA", "RA1");
  const cl0 = await levelFile("DATA", "CL0");
  if (!si3) {
    // Section 4, and OpenMTM2's departure for the .CL0 (14).
    if (!ra0 && !ra1 && !cl0) notes.push(info(`No DATA\\${level}.RA0, .RA1 or .CL0 in this archive: CP4 loads the track with no ground boxes (CP3 and older keep the previous level's ground). Track tools should write all three, zero-filled if empty.`));
    if (ra0 && !ra1) notes.push(refused(`${ra0.entry.name} without its .RA1: CP4 refuses the track.`));
    if (ra0 && !cl0) notes.push(warning(`${ra0.entry.name} without DATA\\${level}.CL0: CP4 refuses the track; OpenMTM2 loads it with a notice and the ground boxes take their default faces.`));
    if (cl0 && cl0.bytes.length !== CLASSIC_CELLS * CLASSIC_CELLS * 6 && cl0.bytes.length < CLASSIC_CELLS * CLASSIC_CELLS * 12) {
      notes.push(warning(`${cl0.entry.name} is ${cl0.bytes.length.toLocaleString()} bytes, not ${(CLASSIC_CELLS * CLASSIC_CELLS * 6).toLocaleString()} or ${(CLASSIC_CELLS * CLASSIC_CELLS * 12).toLocaleString()}: OpenMTM2 loads it with a notice, the ground boxes on their default faces.`));
    }
  } else if (v6) {
    // Section 3: the grid sidecars are checked for the world's size.
    const sized = (hit, isWarning = false) => {
      if (!hit) return;
      try { checkMtm2GridSize(hit.entry.name, hit.bytes.length, cells); } catch (err) {
        notes.push(isWarning
          ? warning(`${err.message}: CP4 refuses the race; OpenMTM2 loads it with a notice, the ground boxes on their default faces.`)
          : refused(`${err.message}: the race is refused, naming the file.`));
      }
    };
    const clr = (lvl?.clrName ? await get(`DATA\\${podPathTitle(lvl.clrName)}`) : null) ?? await levelFile("DATA", "CLR");
    const lte = (lvl?.lteName ? await get(`DATA\\${podPathTitle(lvl.lteName)}`) : null) ?? await levelFile("DATA", "LTE");
    if (!clr) notes.push(warning(`No .CLR for the level in this archive: if no other archive has it the level loads flat and the race is cancelled.`));
    sized(clr);
    sized(lte);
    sized(cl0, true);
    if (ra0 && ra1) {
      sized(ra0);
      sized(ra1);
      try { mtm2GroundBoxDepth(ra0.bytes, ra1.bytes, cells, [ra0.entry.name, ra1.entry.name]); } catch (err) {
        if (!/needs/.test(err.message)) notes.push(refused(`${err.message}.`));
      }
    }
    if (ra0 && !ra1) notes.push(refused(`${ra0.entry.name} without its .RA1: the level loads, the race is cancelled.`));
    if (ra0 && !cl0) notes.push(warning(`${ra0.entry.name} without a .CL0: CP4 cancels the race; OpenMTM2 loads it with a notice, the ground boxes on their default faces.`));
    const raw = lvl?.rawName ? await get(`DATA\\${podPathTitle(lvl.rawName)}`) : await levelFile("DATA", "RAW");
    if (!raw && !v6.terrainHeightMap) notes.push(warning(`No .RAW heights in this archive and no terrainHeightMap: if no other archive has it the level loads flat and the race is cancelled.`));
    if (v6.terrainHeightMap && !findEntry(entries, v6.terrainHeightMap)) notes.push(warning(`terrainHeightMap=${v6.terrainHeightMap} is not in this archive.`));
    const unread = [];
    for (const x of ["RA2", "RA3", "RA4", "RA5", "CL1", "CL2"]) { const hit = await levelFile("DATA", x); if (hit) unread.push(hit.entry.name); }
    if (unread.length) notes.push(info(`${unread.join(", ")}: old cave layers, never read on a .SI3.`));
    // !waterHeight stays in half feet, within 0 .. 2 x (base + 65536 / step).
    const top = 2 * (v6.terrainHeightBase + 65536 / v6.terrainHeightStep);
    const water = lvl?.waterHeight ?? 0;
    if (lvl && (water < 0 || water > top)) notes.push(refused(`!waterHeight=${water} is outside 0 to ${top} half feet: the track is refused.`));
  }

  // Lakes and falls in this archive (5): bodies CP4 would skip.
  const heightWindow = v6 ? { step: v6.terrainHeightStep, base: v6.terrainHeightBase } : null;
  const heightOk = (major, h) => {
    if (!v6) return h >= 1 && h <= 4096;
    if (major === 2 || cells === 512) { const [lo, hi] = wtrHeightRange(2, heightWindow.step, heightWindow.base); return h >= lo && h <= hi; }
    return wtrV1HeightOk(h, heightWindow);
  };
  const water = lvl?.waterHeight ?? null;
  if (lvlHit) {
    const wtrHit = await levelFile("WORLD", "WTR");
    if (wtrHit && isWtr(wtrHit.bytes)) {
      try {
        const wtr = parseWtr(wtrHit.bytes, v6 ? { cells } : {});
        for (const s of wtr.skipped) notes.push(warning(`${wtrHit.entry.name}: ${skipReason(s)}`));
        for (const k of wtr.lakes) {
          if (!heightOk(wtr.major, k.height)) notes.push(warning(`${wtrHit.entry.name}: lake ${k.id} at ${k.height} half feet is outside the track's lake heights; skipped.`));
          else if (water !== null && k.height <= water) notes.push(warning(`${wtrHit.entry.name}: lake ${k.id} at ${k.height} half feet is at or below the track's water (${water}); skipped.`));
        }
        if (wtr.lakes.length > CP4_LIMITS.lakes) notes.push(warning(`${wtr.lakes.length} lakes; CP4 keeps the first ${CP4_LIMITS.lakes}.`));
      } catch (err) {
        notes.push(refused(`${wtrHit.entry.name}: ${err.message.replace(/^WTR: /, "")}; the whole file is refused.`));
      }
    }
    const wflHit = await levelFile("WORLD", "WFL");
    if (wflHit && isWfl(wflHit.bytes)) {
      try {
        const wfl = parseWfl(wflHit.bytes, v6 ? { cells } : {});
        wfl.falls.forEach((f, i) => {
          if (f.source === 0 && !heightOk(wfl.major, f.height)) notes.push(warning(`${wflHit.entry.name}: fall ${i + 1}'s spring at ${f.height} half feet is outside the track's fall heights.`));
        });
      } catch (err) {
        notes.push(warning(`${wflHit.entry.name}: ${err.message.replace(/^WFL: /, "")}.`));
      }
    }
  }

  // Surface boxes: MODELS\<model>.SRF counts only beside its .BIN; at most 64 a track.
  const srfStems = new Set(entries
    .filter((e) => /\.SRF$/i.test(e.name) && findEntry(entries, e.name.replace(/\.SRF$/i, ".BIN")))
    .map((e) => stemOf(e.name)));
  if (srfStems.size) {
    const surfaced = sit.boxes.filter((b) => b.modelName && srfStems.has(stemOf(b.modelName))).length;
    if (surfaced > CP4_LIMITS.surfaceBoxes) notes.push(warning(`${surfaced} boxes use a model with a .SRF; CP4 keeps the first ${CP4_LIMITS.surfaceBoxes} surface boxes.`));
  }
  if (!notes.some((n) => n.level !== "info")) notes.push(info("Nothing in this archive that CP4 2.0.52.4 would refuse or leave out."));
  return { level, notes: dedupe(notes), sit, cpx };
}

/** Notes on a .SRF: it counts only in the same archive as its model's .BIN (5). */
export function srfNotes(srfEntry, entries) {
  const bin = srfEntry.name.replace(/\.SRF$/i, ".BIN");
  return findEntry(entries, bin) ? [] : [warning(`${bin} is not in this archive: a .SRF counts only beside its model's .BIN.`)];
}

/**
 * A .TXV as CP4 2.0.52.4 reads it: the effective value of each key (the last one wins), and notes.
 * `situations`, when given, are the archive's tracks on this level ({ entry, ext }).
 */
export function readTxvReport(bytes, { situations = [], entries = [], level = "" } = {}) {
  const notes = [];
  const lines = parseTxvAsEngine(bytes);
  if (bytes.length > TXV_MAX_BYTES) notes.push(refused(`${bytes.length.toLocaleString()} bytes, over 64 KB: the file is unreadable and the track loads as classic.`));
  const text = new TextDecoder("latin1").decode(bytes);
  const long = text.split(/\r\n|\r|\n/).map((l, i) => [l.length, i + 1]).filter(([n]) => n > TXV_MAX_LINE).map(([, i]) => i);
  if (long.length && bytes.length <= TXV_MAX_BYTES) notes.push(warning(`Line ${list(long)} ${long.length === 1 ? "is" : "are"} over ${TXV_MAX_LINE} characters and left out.`));
  // Keys in their first place, each with its last value.
  const keys = new Map();
  for (const line of lines) {
    if (!("key" in line)) continue;
    const k = line.key.toLowerCase();
    const prev = keys.get(k);
    keys.set(k, { key: prev?.key ?? line.key, value: line.value, count: (prev?.count ?? 0) + 1, values: [...(prev?.values ?? []), line.value] });
  }
  for (const { key, value, count, values } of keys.values()) {
    if (count > 1 && new Set(values).size > 1) notes.push(warning(`${key} appears ${count} times (${values.join(", ")}); the last one wins: ${value}.`));
  }
  const infoRec = readTxvInfo(lines);
  const base = txvValue(lines, "terrainHeightBase");
  if (base !== null && Number.parseInt(base, 10) < 0) notes.push(refused(`terrainHeightBase=${base}: CP4 refuses a negative base (the open draft allows it).`));
  if (infoRec.formatVersion > TXV_FORMAT_VERSION_V6) notes.push(info(`formatVersion=${infoRec.formatVersion}: it loads and plays, with a note that it needs a newer build.`));
  const grid = txvValue(lines, "terrainGrid");
  if (grid !== null && !["classic", "spline", "fine"].includes(grid.toLowerCase())) notes.push(info(`terrainGrid=${grid} is unknown: read as classic, with a note.`));
  if (infoRec.raceRules && !RACE_RULES[infoRec.raceRules]) notes.push(warning(`raceRules=${infoRec.raceRules} is not drag, parallel or race.`));
  if (infoRec.raceRules && level && entries.length && !findEntry(entries, `WORLD\\${level}.CPX`)) {
    notes.push(warning(`raceRules=${infoRec.raceRules} announces WORLD\\${level}.CPX, which is not in this archive: CP4 refuses the race unless it sits beside the level's .LVL.`));
  }
  for (const key of ["uiSmall", "uiLarge", "logo"]) {
    const v = infoRec[key];
    if (v && entries.length && !findEntry(entries, v)) notes.push(info(`${key}=${v} is not in this archive (used as given; it may be in another one).`));
  }
  const v6Keys = txvUsesV6Keys(lines);
  const classic = situations.filter((s) => s.ext !== "SI3");
  const si3 = situations.filter((s) => s.ext === "SI3");
  if (v6Keys) {
    if (classic.length) {
      for (const s of classic) notes.push(refused(`${s.entry.name} is a .${s.ext} on this level, which carries version 6 keys: CP4 refuses it, "this level is a version 6 level".`));
    } else notes.push(info("Version 6 keys: a .SIT or .SI2 on this level is refused (\"this level is a version 6 level\"); only .SI3 tracks may use it."));
  }
  for (const s of si3) {
    try { readTxvV6(lines); } catch (err) { notes.push(refused(`${s.entry.name}: ${err.message.replace(/^TXV: /, "")}.`)); }
  }
  return { lines, keys: [...keys.values()], info: infoRec, v6Keys, notes: dedupe(notes) };
}

/** The archive's tracks whose level (or stem) is `level`, read: [{ entry, ext, sit }]. */
export async function situationsOfLevel(entries, level, read) {
  const out = [];
  for (const entry of situationEntries(entries)) {
    const sit = await safe(async () => parseMtmSit(await read(entry), entry.title ?? podPathTitle(entry.name)));
    const own = sit ? situationLevel(sit, entry.name) : stemOf(entry.name);
    if (own === level || (!sit && stemOf(entry.name) === level)) out.push({ entry, ext: mtm2SituationExtension(entry.name), sit });
  }
  return out;
}

function skipReason(s) {
  const at = s.record ? `body record ${s.record} (id ${s.id})` : `lake ${s.id}`;
  if (s.reason === "id") return `${at} has an id of 0 or a repeated id; skipped.`;
  if (s.reason === "seeds") return `${at} has a seed count outside 1 to 8; skipped.`;
  if (s.reason === "tileCount") return `${at}'s tile count differs from the tiles the map gives it; skipped.`;
  return `${at} skipped (${s.reason}).`;
}

function list(numbers) {
  if (numbers.length <= 8) return numbers.join(", ");
  return `${numbers.slice(0, 8).join(", ")} and ${numbers.length - 8} more`;
}

function dedupe(notes) {
  const seen = new Set();
  return notes.filter((n) => { const k = `${n.level}|${n.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

function safe(fn) {
  try {
    const out = fn();
    return out && typeof out.then === "function" ? out.catch(() => null) : out;
  } catch {
    return null;
  }
}
