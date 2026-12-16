/*
  Previews for Community Patch 4 build 2.0.52.4's files: WORLD\<level>.CPX race rules, the .TXV
  as the engine reads it, Tournaments\*.trn and *.trs (MTM2 Series 1.0), Ghosts\*.gst (MTM2GHOST 1),
  and the track checks shown above a .SIT, .SI2 or .SI3. Parsing is OpenPhotex's (readCpx,
  parseTxvAsEngine, parseSeries, parseGhost, parseMtmSit); the rules are model/cp4-track.js.
*/
import { readCpx, parseSeries, parseGhost, GHOST_COLUMNS, GHOST_RATE_HZ, SERIES_MAGIC, podPathTitle } from "../vendor/openphotex/index.js";
import {
  CPX_MODE_NAMES, CPX_ROLE_NAMES, CPX_SPLIT_NAMES, checkCpxRules, readTxvReport, situationsOfLevel, trackNotes,
  findEntry, srfNotes,
} from "../model/cp4-track.js";
import { render as renderText } from "./text-preview.js";
import { blankCanvas, dataTable, heading, info, notesList } from "./cp4-world-preview.js";

/** Lane 2 on the course map: palette colour 253, magenta in every stock level palette (8.6). */
const LANE2 = "rgb(255, 0, 255)";
const LANE1 = "rgb(90, 200, 255)";
const ROLE_COLOURS = { 1: "rgb(250, 220, 90)", 2: "rgb(250, 170, 60)", 3: "rgb(120, 230, 120)", 4: "rgb(255, 255, 255)", 5: "rgb(180, 180, 200)" };
const WEATHER = { 0: "random" };

const stemOf = (name) => podPathTitle(String(name ?? "")).replace(/\.[^.]*$/, "").toUpperCase();
const ms = (v) => (v ? `${(v / 1000).toLocaleString()} s` : "0");

/** True when a .TRN or .TRS is CP4's series text, not MTM1's TOURNEY tournament. */
export function isSeries(bytes) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 32));
  return head.split(/\r\n|\r|\n/)[0].trim() === SERIES_MAGIC;
}

// ─── .CPX ────────────────────────────────────────────────────────────────────

export async function renderCpx(container, bytes, context = {}) {
  const cpx = readCpx(bytes);
  const entries = context.podIndex?.entries ?? [];
  const read = context.readEntry;
  const level = stemOf(context.entry?.title ?? context.entry?.name ?? "");
  const parts = [];
  const r = cpx.rule;
  parts.push(info(`MCPX ${cpx.major}.${cpx.minor} · ${cpx.directory.map((d) => d.id).join(", ") || "no chunks"}`));
  if (r) {
    const laps = r.mode === 1 ? (r.laps === 1 ? "1 (one run)" : r.laps === 0 ? "0 (looped, laps from the menu)" : String(r.laps)) : `${r.laps} (the menu sets them)`;
    parts.push(dataTable(["Mode", "Laps", "Time-out", "Wall penalty", "Re-arm"], [[
      `${r.mode} ${CPX_MODE_NAMES[r.mode] ?? "(unknown)"}`, laps,
      r.timeoutMs ? ms(r.timeoutMs) : "0 (laps x 90 s)", ms(r.penaltyMs), ms(r.rearmMs),
    ]]));
  }

  // The tracks of this archive on this level, for the checks and the map's lanes.
  const notesBox = document.createElement("div");
  parts.push(heading("Checks (Community Patch 4 2.0.52.4, section 8.6)"), notesBox);

  if (cpx.boxes) {
    parts.push(heading(`Checkpoints (${cpx.boxes.length} CPBX records, one per checkpoint box in the situation's order)`));
    parts.push(dataTable(["#", "Slot", "Role", "Split", "Lane", "Ground line", "x (ft)", "y (ft)", "z (ft)", "Heading (deg)"], cpx.boxes.map((b, i) => [
      i + 1, b.slot, CPX_ROLE_NAMES[b.role] ?? `role ${b.role}`, CPX_SPLIT_NAMES[b.split] ?? `split ${b.split}`, b.lane || "-",
      b.groundLine & 1 ? "yes" : "no", ft(b.x), ft(b.y), ft(b.z), (b.psi * 360 / 65536).toFixed(1),
    ])));
  }
  if (cpx.courses?.length) {
    parts.push(heading("Courses (COUR)"), dataTable(["Course", "First pass only (lead-in)", "Then course"], cpx.courses.map((c) => [
      c.course, c.firstPassOnly ? "yes" : "no", c.thenCourse,
    ])));
  }
  if (cpx.walls?.length) {
    parts.push(heading(`Walls (${cpx.walls.length} walls, ${cpx.points?.length ?? 0} points)`), dataTable(
      ["#", "Name", "Points", "Side", "Closed", "Ground line", "Thickness (ft)", "Height (ft)", "Gaps"],
      cpx.walls.map((w, i) => [
        i + 1, w.name || "-", w.count, ["none", "inside", "outside"][w.side] ?? w.side, w.closed ? "yes" : "no", w.noline ? "no" : "yes",
        ft(w.thickness), ft(w.height), (cpx.points ?? []).slice(w.first, w.first + w.count).filter((p) => p.gap & 1).length,
      ]),
    ));
  }
  const mapBox = document.createElement("div");
  parts.push(mapBox);
  container.replaceChildren(...parts);

  // The checks against the archive's tracks.
  const notes = [];
  let sit = null;
  if (entries.length && read) {
    const lvl = findEntry(entries, `LEVELS\\${level}.LVL`);
    if (!lvl) notes.push({ level: "warning", text: `LEVELS\\${level}.LVL is not in this archive: a .CPX counts only in the archive of its level's .LVL.` });
    const tracks = (await situationsOfLevel(entries, level, read)).filter((t) => t.sit);
    const rulesOf = tracks.filter((t) => t.ext !== "SIT");
    for (const t of tracks.filter((t) => t.ext === "SIT")) notes.push({ level: "info", text: `${t.entry.name}: a .SIT keeps the old rules; race rules need a .SI2 or .SI3.` });
    if (!rulesOf.length) {
      notes.push({ level: "info", text: `No .SI2 or .SI3 in this archive uses level ${level}: the checks against the track (CPBX count, fingerprints, track type) are skipped.` });
      notes.push(...checkCpxRules(cpx));
    }
    for (const t of rulesOf) {
      const { notes: track } = await trackNotes({ situation: t.entry, sitBytes: await read(t.entry), entries, read });
      const own = track.filter((n) => n.text.includes(".CPX") || n.text.toLowerCase().includes("racerules"));
      notes.push({ level: "info", text: `${t.entry.name}: ${t.sit.boxes.filter((b) => b.type === 6).length} checkpoint boxes, ${t.sit.trackTypeCode === null ? "no track type" : `track type ${t.sit.trackTypeCode}`}.` });
      notes.push(...own.map((n) => ({ level: n.level, text: `${t.entry.name}: ${n.text}` })));
      if (!own.some((n) => n.level === "refused")) notes.push({ level: "info", text: `${t.entry.name}: the race rules fit the track.` });
    }
    sit = rulesOf[0]?.sit ?? null;
  } else {
    notes.push(...checkCpxRules(cpx));
  }
  notesBox.replaceChildren(notes.length ? notesList(notes) : info("No defects."));
  mapBox.replaceChildren(...cpxMap(cpx, sit));
}

/** Top-down drawing of the checkpoints, the lane courses and the walls, fitted to what is drawn. */
function cpxMap(cpx, sit) {
  const layers = [];
  const courses = sit ? [sit.primaryCourse, ...(sit.extendedCourses ?? [])] : [];
  const coursePath = (c) => (c?.segments ?? []).flatMap((s) => [[s.startFt[0], s.startFt[2]], [s.endFt[0], s.endFt[2]]]);
  const leadIns = new Set((cpx.courses ?? []).filter((c) => c.firstPassOnly).map((c) => c.course));
  // Lanes are courses 0 and 1; lead-ins are drawn too, dashed.
  const drawn = [0, 1, ...leadIns].filter((k, i, a) => a.indexOf(k) === i && courses[k]?.segments?.length);
  for (const k of drawn) layers.push({ kind: "course", course: k, pts: coursePath(courses[k]) });
  const points = cpx.points ?? [];
  for (const w of cpx.walls ?? []) {
    const pts = points.slice(w.first, w.first + w.count).map((p) => ({ x: p.x / 256, z: p.z / 256, gap: !!(p.gap & 1) }));
    if (pts.length) layers.push({ kind: "wall", closed: w.closed, pts });
  }
  const boxes = (cpx.boxes ?? []).map((b) => ({ x: b.x / 256, z: b.z / 256, b }));
  const all = [...boxes.map((p) => [p.x, p.z]), ...layers.flatMap((l) => l.pts.map((p) => (Array.isArray(p) ? p : [p.x, p.z])))];
  if (!all.length) return [];
  let [minX, minZ, maxX, maxZ] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, z] of all) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
  const span = Math.max(maxX - minX, maxZ - minZ, 64) * 1.1;
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  const size = 512;
  const scale = size / span;
  const at = (x, z) => [(x - cx) * scale + size / 2, (z - cz) * scale + size / 2];
  const { canvas, ctx } = blankCanvas(size, size);
  ctx.fillStyle = "rgb(24, 24, 28)";
  ctx.fillRect(0, 0, size, size);

  for (const l of layers.filter((l) => l.kind === "course")) {
    ctx.strokeStyle = l.course === 1 ? LANE2 : l.course === 0 ? LANE1 : "rgb(160, 160, 160)";
    ctx.lineWidth = 2;
    ctx.setLineDash?.(leadIns.has(l.course) ? [6, 4] : []);
    ctx.beginPath();
    l.pts.forEach(([x, z], i) => { const [px, pz] = at(x, z); if (i === 0) ctx.moveTo(px, pz); else ctx.lineTo(px, pz); });
    ctx.stroke();
  }
  ctx.setLineDash?.([]);
  ctx.strokeStyle = "rgb(230, 60, 60)";
  ctx.lineWidth = 2;
  for (const l of layers.filter((l) => l.kind === "wall")) {
    const pts = l.closed ? [...l.pts, l.pts[0]] : l.pts;
    for (let i = 1; i < pts.length; i++) {
      if (pts[i - 1].gap) continue;
      const [x0, z0] = at(pts[i - 1].x, pts[i - 1].z);
      const [x1, z1] = at(pts[i].x, pts[i].z);
      ctx.beginPath(); ctx.moveTo(x0, z0); ctx.lineTo(x1, z1); ctx.stroke();
    }
  }
  ctx.font = "11px sans-serif";
  for (const { x, z, b } of boxes) {
    const [px, pz] = at(x, z);
    ctx.fillStyle = b.lane === 2 ? LANE2 : ROLE_COLOURS[b.role] ?? "rgb(200, 200, 200)";
    ctx.beginPath(); ctx.arc(px, pz, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillText(`${b.slot}${b.lane ? `/${b.lane}` : ""}`, px + 6, pz - 4);
  }
  const legend = `x right, z down, ${Math.round(span)} ft across. Dots: checkpoints labelled slot/lane (yellow pre-stage, orange stage, green launch, white finish, grey gate, magenta lane 2).`
    + (drawn.length ? " Lines: course 0 (lane 1) blue, course 1 (lane 2) magenta, palette colour 253; lead-ins dashed." : " No situation on this level here, so no lanes.")
    + ((cpx.walls ?? []).length ? " Red: walls, gaps left open." : "");
  return [heading("Map"), canvas, info(legend)];
}

const ft = (v) => (v / 256).toFixed(1);

// ─── .TXV ────────────────────────────────────────────────────────────────────

export async function renderTxv(container, bytes, context = {}) {
  const entries = context.podIndex?.entries ?? [];
  const read = context.readEntry;
  const stem = stemOf(context.entry?.title ?? context.entry?.name ?? "");
  renderText(container, bytes, context);
  const panel = document.createElement("div");
  panel.className = "cp4-panel";
  container.prepend?.(panel);
  const situations = entries.length && read ? await situationsOfLevel(entries, stem, read) : [];
  const report = readTxvReport(bytes, { situations, entries, level: stem });
  const keyRows = report.keys.map((k) => [k.key, k.value, k.count > 1 ? `${k.count} (last wins)` : "1"]);
  const v = report.info;
  const rules = [
    ["raceRules", v.raceRules ?? "(none: the old rules)"],
    ["uiSmall", v.uiSmall ?? "(derived as before)"],
    ["uiLarge", v.uiLarge ?? "(derived as before)"],
    ["logo", v.logo ?? "(derived as before)"],
  ];
  panel.replaceChildren(
    info(`Read as Community Patch 4 2.0.52.4 reads it: ${report.keys.length} key${report.keys.length === 1 ? "" : "s"}`
      + `${v.formatVersion !== null ? ` · formatVersion ${v.formatVersion}` : ""}${report.v6Keys ? " · version 6 keys" : ""}`
      + `${situations.length ? ` · tracks here on this level: ${situations.map((s) => s.entry.title).join(", ")}` : ""}`),
    dataTable(["Key", "Effective value", "Lines"], keyRows),
    heading("Race rules and UI bitmaps"),
    dataTable(["Key", "Value"], rules),
    ...(report.notes.length ? [heading("Notes"), notesList(report.notes)] : []),
  );
}

// ─── .TRN / .TRS ─────────────────────────────────────────────────────────────

export function renderSeries(container, bytes, context = {}) {
  const s = parseSeries(bytes);
  renderText(container, bytes, context);
  const notes = [];
  const maxField = s.format === 1 ? 15 : 7;
  if (s.field > maxField) notes.push({ level: "warning", text: `FIELD=${s.field} opponents; format ${s.format} holds ${maxField + 1} entrants.` });
  for (const [i, r] of s.rounds.entries()) {
    if (!/\.(SIT|SI2|SI3)$/i.test(r.track)) notes.push({ level: "warning", text: `Round ${i + 1}: ${r.track || "(empty)"} is not a situation file name with its extension.` });
  }
  const rows = s.rounds.map((r, i) => [i + 1, r.track, r.pod || "-", r.laps, WEATHER[r.weather] ?? r.weather]);
  const parts = [
    info(`${SERIES_MAGIC} · ${s.progress ? "season in progress (.trs)" : "preset (.trn)"} · ${s.rounds.length} round${s.rounds.length === 1 ? "" : "s"}`),
    dataTable(["Name", "Description", "Format", "Scoring", "Sonic", "AI speed", "Opponents"], [[
      s.name || "-", s.description || "-", s.format === 1 ? "1 drags only (16)" : "0 standard (8)",
      s.scoring === 1 ? "1 championship" : "0 classic", s.sonic ? "yes" : "no", s.aiSpeed === null ? "the player's" : `${s.aiSpeed} %`, s.field,
    ]]),
    heading("Rounds"),
    dataTable(["#", "Track", "Archive", "Laps", "Weather"], rows),
  ];
  const p = s.progress;
  if (p) {
    parts.push(info(`Current round ${p.currentRound} · player truck ${p.playerTruck || "-"} · banked ${p.banked}`));
    const roundCols = p.results.map((_, k) => `R${k + 1} pts/place`);
    parts.push(heading(`Entrants (${p.entrants.length})`), dataTable(
      ["#", "Name", "Truck", "Archive", "Player", "Points", ...roundCols, "Computer state"],
      p.entrants.map((e, i) => [
        i + 1, e.name || "-", e.truck, e.pod || "-", e.player ? "yes" : "no", e.points,
        ...p.results.map((round) => (round[i] ? `${round[i].points}/${round[i].place}${round[i].contested ? "" : " (not contested)"}` : "-")),
        e.ai ? `${e.ai.length / 2} bytes` : "-",
      ]),
    ));
  }
  if (notes.length) parts.push(notesList(notes));
  const panel = document.createElement("div");
  panel.className = "cp4-panel";
  panel.replaceChildren(...parts);
  container.prepend?.(panel);
}

// ─── .GST ────────────────────────────────────────────────────────────────────

export function renderGhost(container, bytes) {
  const g = parseGhost(bytes);
  const n = g.samples.length / GHOST_COLUMNS;
  const col = (i, c) => g.samples[i * GHOST_COLUMNS + c];
  const parts = [
    info(`MTM2GHOST 1 · ${n.toLocaleString()} samples (${(n / GHOST_RATE_HZ).toFixed(1)} s at ${GHOST_RATE_HZ} Hz) · lap ${g.lapTime.toFixed(3)} s · ${g.splits.length} split${g.splits.length === 1 ? "" : "s"}`),
    dataTable(["Track", "Track name", "Truck", "Truck name", "Driver", "Lap time (s)"], [[g.track, g.trackName || "-", g.truck, g.truckName || "-", g.driver || "-", g.lapTime.toFixed(3)]]),
  ];
  if (g.splits.length) {
    parts.push(heading("Splits (cumulative checkpoint times of the lap)"), dataTable(["Checkpoint", "Time (s)", "Since the one before (s)"], g.splits.map((t, i) => [
      i + 1, t.toFixed(3), (t - (i ? g.splits[i - 1] : 0)).toFixed(3),
    ])));
  }
  // The path on the first and third position values. The game's axis conventions were not published.
  const size = 384;
  let [minA, minB, maxA, maxB] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const a = col(i, 1), b = col(i, 3);
    minA = Math.min(minA, a); maxA = Math.max(maxA, a); minB = Math.min(minB, b); maxB = Math.max(maxB, b);
  }
  const span = Math.max(maxA - minA, maxB - minB, 1) * 1.1;
  const scale = size / span;
  const at = (i) => [(col(i, 1) - (minA + maxA) / 2) * scale + size / 2, (col(i, 3) - (minB + maxB) / 2) * scale + size / 2];
  const { canvas, ctx } = blankCanvas(size, size);
  ctx.fillStyle = "rgb(24, 24, 28)";
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = "rgb(90, 200, 255)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i < n; i++) { const [x, y] = at(i); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
  ctx.stroke();
  // The start, and where each split falls on the path.
  ctx.fillStyle = "rgb(120, 230, 120)";
  const [sx, sy] = at(0);
  ctx.beginPath(); ctx.arc(sx, sy, 4, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "rgb(250, 220, 90)";
  ctx.font = "11px sans-serif";
  let i = 0;
  g.splits.forEach((t, k) => {
    while (i < n - 1 && col(i, 0) < t) i++;
    const [x, y] = at(i);
    ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fill();
    ctx.fillText(String(k + 1), x + 5, y - 4);
  });
  parts.push(
    heading("Recorded path"), canvas,
    info(`Position values 1 and 3 of each sample (${Math.round(span)} units across); green is the start, numbers the splits. The game's axis conventions were not published, so the picture may be mirrored.`),
  );
  container.replaceChildren(...parts);
}

// ─── .SIT / .SI2 / .SI3, .SRF ────────────────────────────────────────────────

/** The text view with the track's CP4 checks above it. */
export async function renderSituation(container, bytes, context = {}) {
  renderText(container, bytes, context);
  const entries = context.podIndex?.entries ?? [];
  if (!context.entry || !context.readEntry || !entries.length) return;
  const panel = document.createElement("div");
  panel.className = "cp4-panel";
  panel.replaceChildren(info("Checking the track..."));
  container.prepend?.(panel);
  const { level, notes } = await trackNotes({ situation: context.entry, sitBytes: bytes, entries, read: context.readEntry });
  panel.replaceChildren(heading(`Track checks, Community Patch 4 2.0.52.4 (level ${level}, from this archive only)`), notesList(notes));
}

export function renderSrf(container, bytes, context = {}) {
  renderText(container, bytes, context);
  const entries = context.podIndex?.entries ?? [];
  if (!context.entry || !entries.length) return;
  const notes = srfNotes(context.entry, entries);
  if (!notes.length) return;
  const panel = document.createElement("div");
  panel.className = "cp4-panel";
  panel.replaceChildren(notesList(notes));
  container.prepend?.(panel);
}
