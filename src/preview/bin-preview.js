import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { PALETTES } from "../shared/bundled-palettes.js";
import { advancePlayback, keyframeMorphs, makePlayback, setKeyframeBlend, wrapFrame, writeSwappedLerp } from "./keyframe-animation.js";

const MRGLMAT_BLEND = 0x0004;
const MRGLMAT_ALPHATEST = 0x0008;
const MRGLMAT_ADDITIVE = 0x0010;
const MRGLMAT_TWOSIDED = 0x0080;
const MRGLMAT_NOZWRITE = 0x0100;
const MRGLMAT_ALPHAREF = 0x0800;

let _cleanupPrev       = null;
let _savedPaletteLabel = null;
let _savedViewState    = null;
// Animated-BIN state lives outside the render pass so playback survives scene rebuilds.
// One preview is open at a time, so one instance is enough.
let _animation      = null;
let _frameKeyHandler = null;
let _nocturneEntryKey = null;
let _nocturneSelection = freshNocturneSelection();

// JSTrackViewer holds each BIN keyframe for half a second while continuously blending
// into the next one. Animated BIN headers do not carry a playback rate.
const BIN_KEYFRAME_FPS = 2;

export function dispose() {
  if (_animation) { _animation.playing = false; _animation = null; }
  if (_frameKeyHandler) {
    document.removeEventListener("keydown", _frameKeyHandler);
    _frameKeyHandler = null;
  }
  _cleanupPrev?.();
  _cleanupPrev = null;
}

export async function render(container, bytes, context) {
  dispose();
  const entryName = context.entry?.normalizedName ?? context.entry?.title ?? "";
  const entryKey = `${context.opfsPodPath ?? ""}\0${entryName}`;
  if (entryKey !== _nocturneEntryKey) {
    _nocturneEntryKey = entryKey;
    _nocturneSelection = freshNocturneSelection();
  }
  await renderInto(container, bytes, context, null);
}

/**
 * Draws one model. `animation` is null for an ordinary BIN and the shared animation
 * state when the model being drawn is one frame of an animated BIN.
 */
async function renderInto(container, bytes, context, animation) {
  const { entry, podIndex, workerClient, opfsPodPath, selectEntry } = context;

  // ── Toolbar ────────────────────────────────────────────────────────────────
  const toolbar = document.createElement("div");
  toolbar.className = "bin-toolbar";

  const resetBtn = document.createElement("button");
  resetBtn.className = "btn";
  resetBtn.textContent = "Reset View";

  const wireLabel   = makeToggle("Wireframe");
  const texLabel    = makeToggle("Textures", true);
  const gridLabel   = makeToggle("Grid", true);
  const smoothLabel = makeToggle("Smooth", true);
  const lightLabel  = makeToggle("Lighting");
  const [wireCheck, texCheck, gridCheck, smoothCheck, lightCheck] =
    [wireLabel, texLabel, gridLabel, smoothLabel, lightLabel].map((l) => l.querySelector("input"));

  const lightSelect = document.createElement("select");
  lightSelect.className = "raw-palette-select";
  for (const [val, lbl] of [
    ["top",         "Light: Top"],
    ["front-left",  "Light: Front-Left"],
    ["front-right", "Light: Front-Right"],
    ["rear-left",   "Light: Rear-Left"],
    ["rear-right",  "Light: Rear-Right"],
  ]) {
    const opt = document.createElement("option");
    opt.value = val; opt.textContent = lbl;
    lightSelect.appendChild(opt);
  }

  const bgLabel = document.createElement("label");
  bgLabel.className = "toggle-label";
  bgLabel.textContent = "BG ";
  const bgInput = document.createElement("input");
  bgInput.type = "color";
  bgInput.value = "#2a2a2e";
  bgLabel.appendChild(bgInput);

  toolbar.append(resetBtn, wireLabel, texLabel, gridLabel, smoothLabel, lightLabel, lightSelect, bgLabel);

  // ── Panels ─────────────────────────────────────────────────────────────────
  const viewport  = document.createElement("div");
  viewport.className = "bin-viewport";

  const texViewer = document.createElement("div");
  texViewer.className = "tex-viewer";
  texViewer.hidden = true;

  const warnings = document.createElement("div");
  warnings.className = "bin-warnings";
  warnings.hidden = true;

  if (animation) {
    container.replaceChildren(toolbar, buildFrameBar(animation), viewport, texViewer, warnings);
  } else {
    container.replaceChildren(toolbar, viewport, texViewer, warnings);
  }

  // ── Decode (once — reused by scene and texture viewer) ─────────────────────
  // `models` is one model for an ordinary BIN and one per frame for an animated one,
  // so everything below treats an animation as the general case.
  let models;
  if (animation) {
    models = animation.models;
  } else {
    const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    /*
      .SMF is 4x4 Evolution's static model format and shares nothing with .BIN but the job.
      It is detected by its "C3DModel" magic rather than by extension, so a mis-named entry
      still opens and a .BIN is never handed to the text parser.
    */
    const extension = entry.title.toUpperCase().replace(/.*\./, "");
    const decoded = extension === "DFM"
      ? await decodeDfm(uint8, context)
      : extension === "KFM"
        ? await workerClient.call("decodeKfm", { bytes: uint8, name: entry.title, frameIndex: _nocturneSelection.kfmFrameIndex })
      : extension === "CMD"
        ? await workerClient.call("decodeCmd", { bytes: uint8, name: entry.title })
      : isC3DModel(uint8)
        ? await workerClient.call("decodeSmf", { bytes: uint8, name: entry.title })
        : await workerClient.call("decodeBin", { bytes: uint8, name: entry.title, origin: "LEGACY" });

    // An animated BIN holds no geometry of its own, only the names of the models that
    // are its frames. C-POD opens on frame 1 and says so across the top of the
    // viewport, and this does the same rather than reporting an empty model. Every
    // frame is decoded up front so that stepping the animation never re-reads the
    // archive or rebuilds the scene.
    if (decoded?.format === "ANIMATED_BIN" && decoded.frameNames?.length) {
      const frames = decoded.frameNames.map((name) => ({ name, entry: findModelEntry(podIndex, name) }));
      const frameModels = [];
      for (const frame of frames) {
        frameModels.push(frame.entry
          ? await decodeFrameModel(frame.entry, context)
          : { format: "MISSING", meshes: [], textureNames: [], warnings: [] });
      }
      _animation = Object.assign(makePlayback(frameModels.length, BIN_KEYFRAME_FPS), {
        frames,
        models: frameModels,
      });
      installFrameKey(container, _animation);
      await renderInto(container, null, context, _animation);
      return;
    }
    models = [decoded];
  }

  const dfmAnimation = models[0]?.keyframeAnimation
    ? makePlayback(models[0].keyframeAnimation.frameCount, models[0].keyframeAnimation.fps,
        models[0].keyframeAnimation.initialIndex, true)
    : null;
  if (models[0]?.nocturne) {
    installNocturneControls(toolbar, models[0].nocturne,
      () => rerenderNocturne(container, bytes, context), dfmAnimation);
  }

  const frameIndex = () => (animation ? animation.index : 0);
  const frameLabel = (index) => (animation ? animation.frames[index].name : entry.title);
  const binKeyframes = animation ? keyframeMorphs(models[0], models) : null;
  const animatedKeyframes = binKeyframes ?? models[0]?.keyframes ?? null;
  const gpuMorphs = !!binKeyframes;
  const playback = animation ?? dfmAnimation;

  if (!models.some((candidate) => candidate?.meshes?.length)) {
    viewport.innerHTML = `<p class="preview-error">${animation
      ? "None of this animation's frames are in this archive; they resolve from another pod."
      : `Format: ${escapeHtml(models[0]?.format ?? "UNKNOWN")} — no renderable mesh data.`}</p>`;
    return;
  }

  // CPR CMD files contain both race-setup-dependent aero packages. Select one
  // package for every CMD model in this preview rather than drawing both at once.
  const cprWingModels = models.filter((candidate) => candidate?.wingPackages?.length > 1);
  let activeWingPackage = cprWingModels[0]?.wingConfiguration ?? "road-course";
  let wingSelect = null;
  if (cprWingModels.length) {
    const wingLabel = document.createElement("label");
    wingLabel.className = "raw-ctrl-label";
    wingLabel.textContent = "Wing package:";
    wingSelect = document.createElement("select");
    wingSelect.className = "raw-palette-select";
    for (const [value, label] of [
      ["road-course", "Road / street course"],
      ["speedway", "Speedway / oval"]
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      wingSelect.appendChild(option);
    }
    wingSelect.value = activeWingPackage;
    wingLabel.appendChild(wingSelect);
    toolbar.appendChild(wingLabel);
  }

  // ── Stats overlay ──────────────────────────────────────────────────────────
  const statsEl = document.createElement("div");
  statsEl.className = "bin-stats";
  statsEl.innerHTML = buildStatsHtml(models[frameIndex()], frameLabel(frameIndex()));
  viewport.appendChild(statsEl);

  // ── Load textures (once — shared between Three.js scene and thumbnail strip)
  // Frames of one animation are the same object in different poses and share their
  // art, so the textures are resolved once over the union of every frame's names.
  const textureNames = [...new Set(models.flatMap((candidate) => candidate?.textureNames ?? []))];
  const model = { textureNames, warnings: models.flatMap((candidate) => candidate?.warnings ?? []) };
  const paletteOptions       = buildBinPaletteOptions(podIndex, textureNames);
  const savedIndex           = paletteOptions.findIndex((option) => option.label === _savedPaletteLabel);
  const initIndex            = savedIndex >= 0 ? savedIndex : 0;
  const initFallbackActBytes = await resolveBinFallbackActBytes(paletteOptions[initIndex], workerClient, opfsPodPath);
  const { textureMap, missingTextures, usedFallback } = await loadTextures(
    model, podIndex, workerClient, opfsPodPath, initFallbackActBytes
  );

  // Naming the unresolved frames is the whole point: the animation plays for whoever
  // built the pod and stops dead for anyone without the pod the frame came from.
  const unresolvedFrames = (animation?.frames ?? []).filter((frame) => !frame.entry).map((frame) => frame.name);
  const allWarnings = [
    ...(model.warnings ?? []),
    ...(animation && models.length > 1 && !binKeyframes
      ? ["Animation frames differ in shape, so this BIN uses discrete frame changes."] : []),
    ...(missingTextures.length ? [`Missing textures: ${missingTextures.join(", ")}`] : []),
    ...(unresolvedFrames.length ? [`Animation frames outside this archive: ${unresolvedFrames.join(", ")}`] : []),
  ];
  if (allWarnings.length > 0) {
    warnings.hidden = false;
    warnings.innerHTML = allWarnings.map((message) => `<div>${escapeHtml(message)}</div>`).join("");
  }

  // ── Texture thumbnail strip ────────────────────────────────────────────────
  // When selectEntry is available, clicking a thumbnail navigates to the RAW file.
  const onTexClick = selectEntry
    ? (name) => {
        const bundle = textureMap.get(normalizeTextureStem(name));
        if (bundle?.entry) selectEntry(bundle.entry);
      }
    : null;
  buildTextureStrip(texViewer, model.textureNames, textureMap, onTexClick);

  // ── Background color updates active scene directly (no rebuild) ────────────
  let activeScene  = null;
  let cameraState  = null;
  let frameGroups  = [];
  let morphMeshes  = [];
  let dynamicGeometries = [];
  bgInput.addEventListener("input", () => {
    if (activeScene) activeScene.background = new THREE.Color(bgInput.value);
  });

  const rebuild = () => {
    _cleanupPrev?.(); _cleanupPrev = null;
    void buildScene().then((fn) => { _cleanupPrev = fn; });
  };
  wireCheck.onchange   = rebuild;
  texCheck.onchange    = rebuild;
  smoothCheck.onchange = rebuild;
  lightCheck.onchange  = rebuild;
  lightSelect.onchange = rebuild;
  if (wingSelect) {
    wingSelect.onchange = () => {
      activeWingPackage = wingSelect.value;
      for (const cprModel of cprWingModels) cprModel.wingConfiguration = activeWingPackage;
      statsEl.innerHTML = buildStatsHtml(models[frameIndex()], frameLabel(frameIndex()));
      rebuild();
    };
  }

  // ── Three.js scene (rebuilt when toggles change) ───────────────────────────
  const LIGHT_POSITIONS = {
    "top":         [0, 55, 0],
    "front-left":  [-30, 40, -25],
    "front-right": [30, 40, -25],
    "rear-left":   [-30, 35, 25],
    "rear-right":  [30, 35, 25],
  };

  async function buildScene() {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(bgInput.value);
    activeScene = scene;

    const camera   = new THREE.PerspectiveCamera(48, 1, 0.1, 10000);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setSize(viewport.clientWidth || 480, viewport.clientHeight || 360);
    renderer.domElement.title = "Drag to orbit, scroll to zoom, and press Left/Right Arrow to strafe";
    // Insert canvas before the stats overlay so overlays stay on top.
    viewport.insertBefore(renderer.domElement, viewport.firstChild);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    const removeStrafeControls = installHorizontalCameraStrafe(camera, controls, () => renderer.domElement.isConnected);

    // Lighting
    if (lightCheck.checked) {
      const ambient     = new THREE.AmbientLight(0xffffff, 0.8);
      const directional = new THREE.DirectionalLight(0xffffff, 1.8);
      const [lx, ly, lz] = LIGHT_POSITIONS[lightSelect.value] ?? LIGHT_POSITIONS.top;
      directional.position.set(lx, ly, lz);
      scene.add(ambient, directional);
    }

    // Compatible animated BINs use GPU morph targets. Looping DFMs stream adjacent poses
    // through dynamic buffers, while incompatible BIN frames retain the discrete fallback.
    const group = new THREE.Group();
    scene.add(group);
    const useKeyframes = animatedKeyframes?.length >= 2;
    const renderModels = useKeyframes ? [models[0]] : models;
    frameGroups = renderModels.map((_, index) => {
      const frameGroup = new THREE.Group();
      frameGroup.visible = useKeyframes || index === frameIndex();
      group.add(frameGroup);
      return frameGroup;
    });
    morphMeshes = [];
    dynamicGeometries = [];

    const wireOn   = wireCheck.checked;
    const smoothOn = smoothCheck.checked;
    const lightOn  = lightCheck.checked;
    for (let f = 0; f < renderModels.length; f++) {
      const target = frameGroups[f];
      for (let meshIndex = 0; meshIndex < (renderModels[f]?.meshes?.length ?? 0); meshIndex++) {
        const meshData = renderModels[f].meshes[meshIndex];
        if (meshData.wingPackage && meshData.wingPackage !== activeWingPackage) continue;
        const texBundle  = textureMap.get(normalizeTextureStem(meshData.textureName));
        const needsAlpha = !!meshData.transparent || !!(meshData.material?.flags & (0x0004 | 0x0008 | 0x2000));
        const diffuseMap = (texBundle?.diffuse && texCheck.checked)
          ? makeDataTexture(texBundle.diffuse, smoothOn, { rawCutout: needsAlpha }) : null;
        const normalMap = (texBundle?.normal && lightOn && texCheck.checked)
          ? makeDataTexture(texBundle.normal, smoothOn, { normal: true }) : null;

        const geometry = new THREE.BufferGeometry();
        // One transform for every model. .SMF is decoded into the .BIN convention rather
        // than carrying its own axis flag, so nothing here has to know which format it is.
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(swapYZ(meshData.positions), 3));
        geometry.setAttribute("normal",   new THREE.Float32BufferAttribute(swapYZ(meshData.normals),   3));
        if (meshData.uvs?.length) {
          geometry.setAttribute("uv", new THREE.Float32BufferAttribute(
            buildDisplayUvs(meshData.uvs, diffuseMap), 2));
        }
        if (gpuMorphs) {
          geometry.morphAttributes.position = animatedKeyframes.slice(1).map((frame) =>
            new THREE.Float32BufferAttribute(swapYZ(frame.meshes[meshIndex].positions), 3));
          geometry.morphAttributes.normal = animatedKeyframes.slice(1).map((frame) =>
            new THREE.Float32BufferAttribute(swapYZ(frame.meshes[meshIndex].normals), 3));
        } else if (useKeyframes) {
          geometry.getAttribute("position").setUsage(THREE.DynamicDrawUsage);
          geometry.getAttribute("normal").setUsage(THREE.DynamicDrawUsage);
          dynamicGeometries.push({ geometry, meshIndex });
        }
        geometry.computeBoundingSphere();

        // Whether the resolved art actually carries alpha is only known here, once the
        // texture is loaded, so it is handed to the material rather than guessed in the
        // decoder from a flag the Evo models do not set.
        const withAlphaFlag = texBundle?.diffuse?.hasAlpha
          ? { ...meshData, textureHasAlpha: true }
          : meshData;
        const material = createPreviewMaterial(withAlphaFlag, diffuseMap, normalMap, lightOn, wireOn);
        const solid = new THREE.Mesh(geometry, material);
        if (useKeyframes) solid.frustumCulled = false;
        target.add(solid);
        if (gpuMorphs) morphMeshes.push(solid);
        if (meshData.material?.flags & 0x2000) {
          const solidPass = createPreviewMaterial({
            ...meshData,
            material: { ...meshData.material, flags: (meshData.material.flags | 0x0008) & ~(0x0004 | 0x0100 | 0x2000), baseAlpha: 1 }
          }, diffuseMap, normalMap, lightOn, false);
          solidPass.depthWrite = true;
          solidPass.polygonOffset = true;
          solidPass.polygonOffsetFactor = -1;
          const secondPass = new THREE.Mesh(geometry, solidPass);
          if (useKeyframes) secondPass.frustumCulled = false;
          target.add(secondPass);
          if (gpuMorphs) morphMeshes.push(secondPass);
        }

        // Wireframe overlay on textured geometry — yellow lines, no transparency.
        if (wireOn && diffuseMap) {
          if (useKeyframes) {
            const wireMesh = new THREE.Mesh(geometry,
              new THREE.MeshBasicMaterial({ color: 0xffff00, wireframe: true }));
            wireMesh.frustumCulled = false;
            target.add(wireMesh);
            if (gpuMorphs) morphMeshes.push(wireMesh);
          } else {
            target.add(new THREE.LineSegments(
              new THREE.WireframeGeometry(geometry),
              new THREE.LineBasicMaterial({ color: 0xffff00 })
            ));
          }
        }
      }
    }

    // Grid at the base of every frame together, so the ground plane and the framing
    // hold still while the animation runs. setFromObject skips hidden children, so the
    // frames are made visible for the measurement and hidden again after it.
    for (const frameGroup of frameGroups) frameGroup.visible = true;
    const box    = new THREE.Box3().setFromObject(group);
    if (useKeyframes) expandBoxByKeyframes(box, animatedKeyframes);
    frameGroups.forEach((frameGroup, index) => { frameGroup.visible = useKeyframes || index === frameIndex(); });
    const center = box.getCenter(new THREE.Vector3());
    const size   = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;

    const grid = new THREE.GridHelper(
      Math.ceil(maxDim * 3),
      Math.max(10, Math.min(40, Math.ceil(maxDim * 2))),
      0x4a4a5a, 0x38383e
    );
    grid.position.set(center.x, box.min.y, center.z);
    scene.add(grid);

    // Calibrate near/far to model scale for clean depth precision
    if (cameraState) {
      camera.position.copy(cameraState.position);
      controls.target.copy(cameraState.target);
    } else if (_savedViewState) {
      camera.position.copy(center).addScaledVector(_savedViewState.positionOffset, maxDim);
      controls.target.copy(center).addScaledVector(_savedViewState.targetOffset, maxDim);
    } else {
      camera.position.set(center.x, center.y + maxDim * 0.5, center.z + maxDim * 1.5);
      controls.target.copy(center);
    }
    camera.near = maxDim * 0.001;
    camera.far  = maxDim * 100;
    camera.updateProjectionMatrix();
    controls.update();

    const updateDisplayedFrame = (from, to = from, blend = 0) => {
      const oldIndex = playback?.index;
      if (playback) playback.index = from;
      if (morphMeshes.length) {
        for (const mesh of morphMeshes) setKeyframeBlend(mesh.morphTargetInfluences, from, to, blend);
      } else if (dynamicGeometries.length) {
        updateDynamicKeyframes(dynamicGeometries, animatedKeyframes, from, to, blend);
      } else if (animation) {
        frameGroups.forEach((frameGroup, index) => { frameGroup.visible = index === from; });
      }
      if (animation && oldIndex !== from) {
        statsEl.innerHTML = buildStatsHtml(models[from], frameLabel(from));
      }
      if (oldIndex !== from) playback?.updateBar?.();
    };
    if (playback) {
      playback.applyPose = updateDisplayedFrame;
      playback.showFrame = (index) => {
        const wrapped = wrapFrame(index, playback.frameCount);
        playback.phase = wrapped;
        playback.lastTime = null;
        updateDisplayedFrame(wrapped);
        playback.updateBar?.();
      };
      playback.showFrame(playback.index);
    }

    let animId;
    const loop = (time) => {
      animId = requestAnimationFrame(loop);
      advancePlayback(playback, time);
      controls.update();
      renderer.render(scene, camera);
    };
    animId = requestAnimationFrame(loop);

    const ro = new ResizeObserver(() => {
      const w = viewport.clientWidth, h = viewport.clientHeight;
      if (!w || !h) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(viewport);

    resetBtn.onclick   = () => {
      cameraState = null;
      _savedViewState = null;
      camera.position.set(center.x, center.y + maxDim * 0.5, center.z + maxDim * 1.5);
      controls.target.copy(center);
      controls.update();
    };
    gridCheck.onchange = () => { grid.visible = gridCheck.checked; };

    return () => {
      cameraState = { position: camera.position.clone(), target: controls.target.clone() };
      _savedViewState = {
        positionOffset: camera.position.clone().sub(center).divideScalar(maxDim),
        targetOffset: controls.target.clone().sub(center).divideScalar(maxDim),
      };
      if (playback) playback.applyPose = null;
      activeScene = null;
      cancelAnimationFrame(animId);
      ro.disconnect();
      removeStrafeControls();
      controls.dispose();
      renderer.domElement.remove();
      renderer.dispose();
      grid.geometry.dispose();
      grid.material.dispose();
      for (const child of frameGroups.flatMap((frameGroup) => frameGroup.children)) {
        child.geometry?.dispose();
        if (child.material?.map) child.material.map.dispose();
        child.material?.dispose();
      }
      frameGroups = [];
      morphMeshes = [];
      dynamicGeometries = [];
    };
  }

  _cleanupPrev = await buildScene();

  // ── Default palette selector (textures with no same-name ACT) ─────────────
  if (usedFallback.length > 0) {
    const palLabel = document.createElement("label");
    palLabel.className = "raw-ctrl-label";
    palLabel.textContent = "Default Palette:";
    const palSelect = document.createElement("select");
    palSelect.className = "raw-palette-select";
    for (let i = 0; i < paletteOptions.length; i++) {
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = paletteOptions[i].label;
      palSelect.appendChild(opt);
    }
    palSelect.value = String(initIndex);
    palLabel.appendChild(palSelect);
    toolbar.appendChild(palLabel);

    palSelect.addEventListener("change", async () => {
      const selectedIndex = parseInt(palSelect.value, 10);
      const selected = paletteOptions[selectedIndex];
      _savedPaletteLabel = selected?.label ?? null;
      const newFallbackActBytes = await resolveBinFallbackActBytes(selected, workerClient, opfsPodPath);
      await reloadFallbackTextures(usedFallback, textureMap, newFallbackActBytes, podIndex, workerClient, opfsPodPath);
      buildTextureStrip(texViewer, model.textureNames, textureMap, onTexClick);
      _cleanupPrev?.(); _cleanupPrev = null;
      _cleanupPrev = await buildScene();

    });
  }
}

// ─── Animated BIN frames ──────────────────────────────────────────────────────

function expandBoxByKeyframes(box, keyframes) {
  const point = new THREE.Vector3();
  for (const frame of keyframes) {
    for (const mesh of frame.meshes) {
      const positions = mesh.positions;
      for (let i = 0; i < positions.length; i += 3) {
        point.set(positions[i], positions[i + 2], -positions[i + 1]);
        box.expandByPoint(point);
      }
    }
  }
}

function updateDynamicKeyframes(targets, keyframes, from, to, amount) {
  const inverse = 1 - amount;
  for (const { geometry, meshIndex } of targets) {
    const a = keyframes[from].meshes[meshIndex];
    const b = keyframes[to].meshes[meshIndex];
    const position = geometry.getAttribute("position");
    const normal = geometry.getAttribute("normal");
    writeSwappedLerp(position.array, a.positions, b.positions, inverse, amount);
    writeSwappedLerp(normal.array, a.normals, b.normals, inverse, amount);
    position.needsUpdate = true;
    normal.needsUpdate = true;
  }
}

/**
 * Where a frame model lives. Frames are stored as bare file names, so they are
 * looked up the way the game looks them up: MODELS first, then anywhere.
 */
function findModelEntry(podIndex, name, defaultExtension = "BIN") {
  const target = String(name ?? "").replace(/\\/g, "/").trim().toUpperCase();
  if (!target) return null;
  const withExt = target.includes(".") ? target : `${target}.${defaultExtension}`;
  for (const path of [`MODELS/${withExt}`, `ART/${withExt}`, `DATA/${withExt}`, withExt]) {
    const hit = podIndex.entries.find((e) => e.normalizedName === path);
    if (hit) return hit;
  }
  return podIndex.entries.find((e) => e.title.toUpperCase() === withExt) ?? null;
}

async function decodeDfm(bytes, context) {
  const { entry, podIndex, workerClient, opfsPodPath } = context;
  const { skeleton } = await workerClient.call("inspectDfm", { bytes, name: entry.title });
  const skeletonEntry = findModelEntry(podIndex, skeleton, "SKL");
  let skeletonBytes = null;
  if (skeletonEntry) {
    const result = await workerClient.call("readEntryBytes", { opfsPodPath, entry: skeletonEntry });
    skeletonBytes = result.bytes instanceof Uint8Array ? result.bytes : new Uint8Array(result.bytes);
  }
  return workerClient.call(_nocturneSelection.autoLoop ? "decodeDfmMotion" : "decodeDfm", {
    bytes,
    skeletonBytes,
    name: entry.title,
    lodIndex: _nocturneSelection.lodIndex,
    motionIndex: _nocturneSelection.motionIndex,
    frameIndex: _nocturneSelection.skeletonFrameIndex,
  });
}

function freshNocturneSelection() {
  return { lodIndex: 0, motionIndex: 0, skeletonFrameIndex: 0, kfmFrameIndex: 0, autoLoop: false };
}

async function rerenderNocturne(container, bytes, context) {
  _cleanupPrev?.();
  _cleanupPrev = null;
  await renderInto(container, bytes, context, null);
}

function installNocturneControls(toolbar, info, rerender, playback = null) {
  if (info.kind === "kfm") {
    if (info.frameCount <= 1) return;
    const frame = makeRangeControl("Morph frame", 0, info.frameCount - 1, info.frameIndex, (value) => {
      _nocturneSelection.kfmFrameIndex = value;
      void rerender();
    });
    toolbar.appendChild(frame);
    return;
  }
  if (info.kind !== "dfm") return;

  const loopLabel = makeToggle("Loop motion", _nocturneSelection.autoLoop);
  loopLabel.querySelector("input").addEventListener("change", (event) => {
    _nocturneSelection.autoLoop = event.target.checked;
    void rerender();
  });
  toolbar.appendChild(loopLabel);

  if (info.lods.length > 1) {
    const label = document.createElement("label");
    label.className = "raw-ctrl-label";
    label.textContent = "LOD: ";
    const select = document.createElement("select");
    select.className = "raw-palette-select";
    for (const lod of info.lods) {
      const option = document.createElement("option");
      option.value = String(lod.index);
      option.textContent = `${lod.index + 1}: ${lod.vertexCount} vertices, ${lod.triangleCount} triangles${lod.shadowOnly ? " (shadow)" : ""}`;
      select.appendChild(option);
    }
    select.value = String(info.lodIndex);
    select.addEventListener("change", () => {
      _nocturneSelection.lodIndex = Number(select.value);
      void rerender();
    });
    label.appendChild(select);
    toolbar.appendChild(label);
  }

  if (!info.motions.length) return;
  const selectedMotionIndex = Math.max(0, Math.min(info.motions.length - 1, _nocturneSelection.motionIndex));
  const motionLabel = document.createElement("label");
  motionLabel.className = "raw-ctrl-label";
  motionLabel.textContent = "Motion: ";
  const motionSelect = document.createElement("select");
  motionSelect.className = "raw-palette-select";
  for (const motion of info.motions) {
    const option = document.createElement("option");
    option.value = String(motion.index);
    option.textContent = `${motion.name} — ${motion.frameCount} @ ${motion.fps} fps`;
    motionSelect.appendChild(option);
  }
  motionSelect.value = String(selectedMotionIndex);
  motionSelect.addEventListener("change", () => {
    const motion = info.motions[Number(motionSelect.value)];
    _nocturneSelection.motionIndex = motion.index;
    _nocturneSelection.skeletonFrameIndex = motion.frameStart;
    void rerender();
  });
  motionLabel.appendChild(motionSelect);
  toolbar.appendChild(motionLabel);

  const motion = info.motions[selectedMotionIndex];
  const relativeFrame = Math.max(0, Math.min(motion.frameCount - 1, info.frameIndex - motion.frameStart));
  const frameControl = makeRangeControl("Motion frame", 0, Math.max(0, motion.frameCount - 1), relativeFrame, (value) => {
    _nocturneSelection.skeletonFrameIndex = motion.frameStart + value;
    if (playback) {
      playback.index = value;
      playback.phase = value;
      playback.showFrame?.(value);
    } else void rerender();
  });
  toolbar.appendChild(frameControl);
  if (playback) {
    playback.updateBar = () => {
      _nocturneSelection.skeletonFrameIndex = motion.frameStart + playback.index;
      frameControl.setRangeValue(playback.index);
    };
    playback.updateBar();
  }
}

function makeRangeControl(title, min, max, value, onChange) {
  const label = document.createElement("label");
  label.className = "raw-ctrl-label";
  const caption = document.createElement("span");
  const updateCaption = (current) => { caption.textContent = `${title}: ${current + 1}/${max + 1} `; };
  updateCaption(value);
  const range = document.createElement("input");
  range.type = "range";
  range.min = String(min); range.max = String(max); range.step = "1"; range.value = String(value);
  range.addEventListener("input", () => updateCaption(Number(range.value)));
  range.addEventListener("change", () => onChange(Number(range.value)));
  label.append(caption, range);
  label.setRangeValue = (current) => {
    range.value = String(current);
    updateCaption(current);
  };
  return label;
}

/** Reads and decodes one frame model, or a stand-in when the archive lacks it. */
async function decodeFrameModel(entry, context) {
  const { bytes } = await context.workerClient.call("readEntryBytes", {
    opfsPodPath: context.opfsPodPath, entry
  });
  const frameBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return context.workerClient.call("decodeBin", {
    bytes: frameBytes, name: entry.title, origin: "LEGACY"
  });
}

function togglePlayback(animation) {
  if (animation.playing) {
    animation.playing = false;
    animation.showFrame?.(animation.index);
    animation.updateBar?.();
    return;
  }
  animation.playing = true;
  animation.phase = animation.index;
  animation.lastTime = null;
  animation.updateBar?.();
}

function installFrameKey(container, animation) {
  _frameKeyHandler = (event) => {
    if (event.key !== "a" && event.key !== "A") return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (!container.isConnected) return;
    event.preventDefault();
    togglePlayback(animation);
  };
  document.addEventListener("keydown", _frameKeyHandler);
}

/**
 * The banner across the top of the viewport: which frame is showing, where every
 * frame resolves from, and the control that steps them. It is built once and updated
 * in place through `animation.updateBar`.
 */
function buildFrameBar(animation) {
  const bar = document.createElement("div");
  bar.className = "bin-frame-bar";

  const label = document.createElement("span");

  const select = document.createElement("select");
  select.className = "raw-palette-select";
  select.title = "Animation frames, and where each one resolves from";
  animation.frames.forEach((frame, i) => {
    const option = document.createElement("option");
    option.value = String(i);
    option.textContent = `${frame.name} — ${frame.entry ? frame.entry.title : "not in this archive"}`;
    select.appendChild(option);
  });
  select.addEventListener("change", () => {
    if (animation.playing) togglePlayback(animation);
    animation.showFrame?.(parseInt(select.value, 10));
  });

  const play = document.createElement("button");
  play.className = "btn";
  play.addEventListener("click", () => togglePlayback(animation));

  animation.updateBar = () => {
    label.textContent = `Animated BIN — frame ${animation.index + 1} of ${animation.frames.length}`;
    select.value = String(animation.index);
    play.textContent = animation.playing ? "Stop (A)" : "Play (A)";
  };
  animation.updateBar();

  bar.append(label, select, play);
  return bar;
}

// ─── Texture loading ──────────────────────────────────────────────────────────
async function loadTextures(model, podIndex, workerClient, opfsPodPath, fallbackActBytes) {
  const textureMap      = new Map();
  const missingTextures = [];
  const usedFallback    = [];

  for (const texName of model.textureNames ?? []) {
    const pngEntry = findArtEntry(podIndex, texName, ".PNG");
    const tgaEntry = findArtEntry(podIndex, texName, ".TGA");
    const rawEntry = findArtEntry(podIndex, texName, ".RAW");
    // Evo 2 model art is palette-indexed .TIF, which browsers do not decode and the
    // true-colour path cannot help with. It ranks below the HD forms and above .RAW, the
    // same way the material names it.
    const tifEntry = findArtEntry(podIndex, texName, ".TIF");
    const diffuseEntry = pngEntry ?? tgaEntry ?? tifEntry ?? rawEntry;
    if (!diffuseEntry) { missingTextures.push(texName); continue; }
    try {
      const { bytes: sourceBuf } = await workerClient.call("readEntryBytes", { opfsPodPath, entry: diffuseEntry });
      const sourceBytes = sourceBuf instanceof Uint8Array ? sourceBuf : new Uint8Array(sourceBuf);
      let decoded;
      if (diffuseEntry.title.endsWith(".TIF")) {
        decoded = await workerClient.call("decodeTiff", { bytes: sourceBytes, name: diffuseEntry.title });
      } else if (diffuseEntry.title.endsWith(".RAW")) {
        // MTM2's same-stem ACT is the automatic palette source. Embedded POD1
        // metadata is exposed in the selector, but never overrides this lookup.
        const actEntry = findArtEntry(podIndex, texName, ".ACT");
        let actBytes = null;
        if (actEntry) {
          const { bytes: actBuf } = await workerClient.call("readEntryBytes", { opfsPodPath, entry: actEntry });
          actBytes = actBuf instanceof Uint8Array ? actBuf : new Uint8Array(actBuf);
        } else {
          actBytes = fallbackActBytes;
          usedFallback.push(texName);
        }
        /*
          An Evo .OPA is the texture's opacity plane, paired by stem. It carries a real
          gradient rather than a mask, so it is merged into the decoded alpha instead of
          being reduced to a colour key. Pods without one are unaffected.
        */
        const opaEntry = findArtEntry(podIndex, texName, ".OPA");
        let opaBytes = null;
        if (opaEntry) {
          const { bytes: opaBuf } = await workerClient.call("readEntryBytes", { opfsPodPath, entry: opaEntry });
          opaBytes = opaBuf instanceof Uint8Array ? opaBuf : new Uint8Array(opaBuf);
        }
        decoded = await workerClient.call("decodeRaw", { rawBytes: sourceBytes, actBytes, opaBytes, name: texName });
      } else {
        const format = diffuseEntry.title.endsWith(".TGA") ? "TGA" : "PNG";
        decoded = await workerClient.call("decodeImage", { bytes: sourceBytes, name: diffuseEntry.title, format });
        const warning = hdDimensionWarning(diffuseEntry.title, decoded);
        if (warning) model.warnings.push(warning);
      }
      if (decoded?.rgba?.length) {
        const normalEntry = findArtEntry(podIndex, `${normalizeTextureStem(texName)}_N`, ".PNG")
          ?? findArtEntry(podIndex, `${normalizeTextureStem(texName)}_N`, ".TGA");
        let normal = null;
        if (normalEntry) {
          const { bytes: normalBuf } = await workerClient.call("readEntryBytes", { opfsPodPath, entry: normalEntry });
          normal = await workerClient.call("decodeImage", {
            bytes: normalBuf,
            name: normalEntry.title,
            format: normalEntry.title.endsWith(".TGA") ? "TGA" : "PNG"
          });
          const warning = hdDimensionWarning(normalEntry.title, normal);
          if (warning) model.warnings.push(warning);
        }
        textureMap.set(normalizeTextureStem(texName), { diffuse: decoded, normal, entry: diffuseEntry, normalEntry });
      } else {
        missingTextures.push(texName);
      }
    } catch (err) {
      missingTextures.push(`${texName} (${err.message})`);
    }
  }
  return { textureMap, missingTextures, usedFallback };
}

// ─── Palette helpers for BIN fallback ────────────────────────────────────────
function buildBinPaletteOptions(podIndex, textureNames) {
  const options = [];
  const sameNamePalettes = new Map();
  const metadataPaletteNames = new Map();
  for (const textureName of textureNames ?? []) {
    const rawEntry = findArtEntry(podIndex, textureName, ".RAW");
    if (!rawEntry) continue;
    const sameAct = findArtEntry(podIndex, textureName, ".ACT");
    if (sameAct) {
      sameNamePalettes.set(sameAct.normalizedName, sameAct);
    }
    const paletteName = rawEntry?.paletteName?.trim();
    if (paletteName?.toUpperCase().endsWith(".ACT")) {
      metadataPaletteNames.set(paletteName.toUpperCase(), paletteName);
    }
  }

  for (const [upperName, paletteName] of metadataPaletteNames) {
    const entry = podIndex.entries.find((candidate) => candidate.title.toUpperCase() === upperName) ?? null;
    const option = { label: `${paletteName} (POD metadata)`, podMetadata: true };
    if (entry) {
      option.entry = entry;
    } else if (upperName === "METALCR2.ACT") {
      option.bytes = PALETTES.metalcr2Mtm1;
    } else {
      option.unresolved = true;
      option.label += " — not in archive";
    }
    options.push(option);
  }

  // Same ranking as the RAW preview: the pod's own METALCR2 before the bundled copies,
  // because CPR's METALCR2 is not MTM1's, and its VGA.ACT before them because a pod
  // that carries one is a flight game whose exact title cannot be told from here.
  const archiveMetal = podIndex.entries.find((e) => e.title.toUpperCase() === "METALCR2.ACT") ?? null;
  const archiveVga   = podIndex.entries.find((e) => e.title.toUpperCase() === "VGA.ACT") ?? null;
  const ranked = [archiveMetal, archiveVga].filter((e) =>
    e && !sameNamePalettes.has(e.normalizedName) && !metadataPaletteNames.has(e.title.toUpperCase()));
  for (const e of ranked) options.push({ label: `Archive ${e.title}`, entry: e });

  options.push({ label: "METALCR2 (MTM1)",  bytes: PALETTES.metalcr2Mtm1 });
  options.push({ label: "METALCR2 (CPR)",   bytes: PALETTES.metalcr2Cpr });
  options.push({ label: "VGA (Hellbender)", bytes: PALETTES.vgaHB });
  options.push({ label: "VGA (TV/F3)",      bytes: PALETTES.vgaTV });
  options.push({ label: "Greyscale",        greyscale: true });

  // Same-name palettes are listed but never lead, because this selector only supplies
  // the fallback for textures that have no same-name ACT of their own. Handing those
  // some other texture's palette is a guess; METALCR2 is not.
  for (const entry of sameNamePalettes.values()) {
    options.push({ label: `${entry.title} (same name)`, entry });
  }

  // Differently-named palettes last, and never the automatic choice.
  for (const e of podIndex.entries) {
    if (!e.title.toUpperCase().endsWith(".ACT")) continue;
    if (sameNamePalettes.has(e.normalizedName)) continue;
    if (metadataPaletteNames.has(e.title.toUpperCase())) continue;
    if (ranked.includes(e)) continue;
    options.push({ label: e.title, entry: e });
  }

  return options;
}

async function resolveBinFallbackActBytes(option, workerClient, opfsPodPath) {
  if (!option || option.greyscale || option.unresolved) return null;
  if (option.bytes) return option.bytes;
  try {
    const { bytes } = await workerClient.call("readEntryBytes", { opfsPodPath, entry: option.entry });
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  } catch {
    return PALETTES.metalcr2Mtm1;
  }
}

async function reloadFallbackTextures(usedFallback, textureMap, newFallbackActBytes, podIndex, workerClient, opfsPodPath) {
  for (const texName of usedFallback) {
    const rawEntry = findArtEntry(podIndex, texName, ".RAW");
    if (!rawEntry) continue;
    try {
      const { bytes: rawBuf } = await workerClient.call("readEntryBytes", { opfsPodPath, entry: rawEntry });
      const rawBytes = rawBuf instanceof Uint8Array ? rawBuf : new Uint8Array(rawBuf);
      const decoded  = await workerClient.call("decodeRaw", { rawBytes, actBytes: newFallbackActBytes, name: texName });
      if (decoded?.rgba?.length) {
        const key = normalizeTextureStem(texName);
        const existing = textureMap.get(key) ?? {};
        textureMap.set(key, { ...existing, diffuse: decoded, entry: rawEntry });
      }
    } catch {}
  }
}

// ─── Texture thumbnail strip ──────────────────────────────────────────────────
function buildTextureStrip(container, textureNames, textureMap, onSelect) {
  container.innerHTML = "";
  if (!textureNames?.length) { container.hidden = true; return; }

  for (const name of textureNames) {
    const data = textureMap.get(normalizeTextureStem(name))?.diffuse;

    const canvas = document.createElement("canvas");
    canvas.width  = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");

    if (data?.rgba) {
      // Convert decoded RGBA to ImageData and draw scaled to 64×64
      const clampedRgba = data.rgba instanceof Uint8ClampedArray
        ? data.rgba
        : new Uint8ClampedArray(data.rgba.buffer, data.rgba.byteOffset, data.rgba.byteLength);
      const tmp = document.createElement("canvas");
      tmp.width  = data.width;
      tmp.height = data.height;
      tmp.getContext("2d").putImageData(new ImageData(clampedRgba, data.width, data.height), 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, 64, 64);
      canvas.className = "tex-thumb";
    } else {
      // Missing — draw a placeholder
      ctx.fillStyle = "#1a1a1e";
      ctx.fillRect(0, 0, 64, 64);
      ctx.strokeStyle = "#444";
      ctx.strokeRect(0.5, 0.5, 63, 63);
      ctx.fillStyle = "#555";
      ctx.font = "bold 20px monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("?", 32, 32);
      canvas.className = "tex-thumb missing";
    }

    const label = document.createElement("span");
    label.className = "tex-label";
    label.textContent = name;
    label.title = name;

    const item = document.createElement("div");
    item.className = onSelect ? "tex-item tex-item-clickable" : "tex-item";
    if (onSelect) item.addEventListener("click", () => onSelect(name));
    item.append(canvas, label);
    container.appendChild(item);
  }
  container.hidden = false;
}

// ─── Stats ────────────────────────────────────────────────────────────────────
function buildStatsHtml(model, filename) {
  const transparentMeshes = (model.meshes ?? []).filter((m) => m.transparent).length;
  const texturedMeshes    = (model.meshes ?? []).filter((m) => m.textureName).length;
  const rows = [
    ["File",     escapeHtml(filename)],
    ["Format",   escapeHtml(model.format ?? "—")],
    ["Vertices", model.vertexCount ?? "—"],
    ["Polygons", model.polygonCount ?? "—"],
    ["Magnify",  model.magnifyPower ?? "—"],
    ["Base Z",   typeof model.baseZ === "number" ? model.baseZ.toFixed(3) : "—"],
    ["Textures", (model.textureNames ?? []).length],
    ["Meshes",   `${(model.meshes ?? []).length} (${transparentMeshes} transp, ${texturedMeshes} textured)`],
  ];
  if (model.wingPackages?.length) {
    const label = model.wingConfiguration === "speedway" ? "Speedway / oval" : "Road / street course";
    rows.push(["Wings", escapeHtml(label)]);
  }
  return rows.map(([k, v]) =>
    `<div class="bin-stat-row"><span class="bin-stat-key">${k}</span><span class="bin-stat-val">${v}</span></div>`
  ).join("");
}

// ─── Three.js helpers ─────────────────────────────────────────────────────────
function makeDataTexture(texData, smooth = false, { rawCutout = false, normal = false } = {}) {
  const data   = new Uint8Array(texData.rgba);
  /*
    The colour key is the MTM rule: no alpha channel exists anywhere, so a black texel is the
    cutout. It must not run over art that carries a real alpha channel - an Evo .RAW with its
    .OPA plane merged, or a two-sample .TIF - because it would discard that alpha and harden
    every soft edge into a stencil. `hasAlpha` is set by whatever supplied the channel.
  */
  if (rawCutout && texData.sourceFormat === "RAW" && !texData.hasAlpha) {
    for (let i = 0; i < data.length; i += 4) data[i + 3] = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 ? 0 : 255;
  }
  const filter = smooth ? THREE.LinearFilter : THREE.NearestFilter;
  const tex    = new THREE.DataTexture(data, texData.width, texData.height, THREE.RGBAFormat);
  tex.colorSpace      = normal ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  tex.flipY           = true;
  tex.generateMipmaps = false;
  tex.minFilter       = filter;
  tex.magFilter       = filter;
  // UVs reach outside the first square (worker/bin-decoder.js UV_SCALE): the game wraps them.
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate     = true;
  return tex;
}

function createPreviewMaterial(meshData, diffuseMap, normalMap, lightOn, wireOn) {
  const material = meshData.material;
  const flags = material?.flags ?? 0;
  const lit = lightOn && (!material || !!(flags & 0x0001));
  /*
    An .SMF states transparency two ways and the flag is the weaker one: every stock Evo
    vegetation model writes its material transparent flag as 0 while naming a two-sample .TIF
    whose second sample is opacity. An alpha channel in the art is the material intent.
  */
  const alphaTested = material
    ? !!(flags & MRGLMAT_ALPHATEST)
    : !!meshData.transparent || meshData.textureHasAlpha === true;
  // Alpha cutouts belong in Three.js's opaque queue and must populate the depth buffer.
  // Give ALPHATEST precedence if a modified glass preset still carries BLEND/NOZWRITE.
  const transparent = material ? !!(flags & MRGLMAT_BLEND) && !alphaTested : !!meshData.transparent && !alphaTested;
  const tint = material && (flags & 0x0400) ? material.tint : [1, 1, 1];
  const color = diffuseMap ? rgbMultiplierToHex(tint) : (meshData.color ?? 0x999999);
  const props = {
    color,
    map: diffuseMap,
    side: meshData.doubleSided || (material && (flags & MRGLMAT_TWOSIDED))
      ? THREE.DoubleSide : THREE.BackSide,
    transparent,
    opacity: transparent ? clamp01(material?.baseAlpha ?? 1) : 1,
    alphaTest: alphaTested ? ((flags & MRGLMAT_ALPHAREF) ? clamp01((material?.alphaRef ?? 128) / 255) : 0.5) : 0,
    depthWrite: alphaTested || !(flags & MRGLMAT_NOZWRITE),
    blending: flags & MRGLMAT_ADDITIVE ? THREE.AdditiveBlending : THREE.NormalBlending,
    wireframe: wireOn && !diffuseMap
  };
  if (!lit) return new THREE.MeshBasicMaterial(props);
  const strength = meshData.material2?.normalStrength ?? 1;
  return new THREE.MeshPhongMaterial({
    ...props,
    normalMap,
    normalScale: normalMap ? new THREE.Vector2(strength, -strength) : undefined,
    shininess: Math.max(0, material?.specPower ?? 0),
    emissive: material && (flags & 0x0200) ? 0xffffff : 0x000000,
    emissiveIntensity: material && (flags & 0x0200) ? clamp01(material.emissive) : 0
  });
}

function normalizeTextureStem(name) {
  const normalized = String(name ?? "").replace(/\\/g, "/").trim().toUpperCase();
  const title = normalized.slice(normalized.lastIndexOf("/") + 1);
  return title.replace(/\.[^.]+$/, "");
}

function rgbMultiplierToHex(rgb) {
  const channel = (value) => Math.round(clamp01(value) * 255);
  return (channel(rgb?.[0] ?? 1) << 16) | (channel(rgb?.[1] ?? 1) << 8) | channel(rgb?.[2] ?? 1);
}

function hdDimensionWarning(name, texture) {
  const valid = texture.width === texture.height
    && texture.width >= 32 && texture.width <= 1024
    && (texture.width & (texture.width - 1)) === 0;
  return valid ? null : `${name} is ${texture.width}×${texture.height}; the engine will resample it to a square power-of-two size in 32..1024`;
}

/** True when these bytes begin a 4x4 Evolution "C3DModel" text model. */
function isC3DModel(bytes) {
  const magic = "C3DModel";
  if (!bytes || bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic.charCodeAt(i)) return false;
  return true;
}

function swapYZ(arr) {
  if (!arr) return [];
  const out = new Float32Array(arr.length);
  writeSwappedLerp(out, arr, arr, 1, 0);
  return out;
}

/*
  The display UVs: u as stored and v flipped (worker/bin-decoder.js), both unbounded because the
  texture repeats. Each corner is moved to the centre of the texel it falls in, counted in the
  image's own rows (v flipped back), so a corner on a texel's edge never picks up the texel across
  the wrap.
*/
function buildDisplayUvs(sourceUvs, texture) {
  const out = new Float32Array(sourceUvs.length);
  const w   = texture?.image?.width;
  const h   = texture?.image?.height;
  for (let i = 0; i < sourceUvs.length; i += 2) {
    const u = Number.isFinite(sourceUvs[i]) ? sourceUvs[i] : 0;
    const v = Number.isFinite(sourceUvs[i + 1]) ? sourceUvs[i + 1] : 0;
    out[i]     = w && h ? snapUvToTexel(u, w) : u;
    out[i + 1] = w && h ? 1 - snapUvToTexel(1 - v, h) : v;
  }
  return out;
}

function snapUvToTexel(value, size) {
  if (!Number.isFinite(size) || size <= 1) return value;
  return (Math.floor(value * size) + 0.5) / size;
}

function clamp01(v) {
  return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
}

function installHorizontalCameraStrafe(camera, controls, isActive) {
  const right = new THREE.Vector3();
  const onKeyDown = (event) => {
    if (!isActive() || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isTextEntryTarget(event.target)) {
      return;
    }
    const direction = event.key === "ArrowLeft"
      ? -1
      : event.key === "ArrowRight" ? 1 : 0;
    if (!direction) return;

    camera.updateMatrixWorld();
    right.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    const distance = Math.max(camera.position.distanceTo(controls.target), 1);
    right.multiplyScalar(direction * distance * 0.04);
    camera.position.add(right);
    controls.target.add(right);
    controls.update();
    event.preventDefault();
  };
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}

function isTextEntryTarget(target) {
  const tagName = target?.tagName?.toUpperCase();
  return target?.isContentEditable || tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";
}

// ─── Utilities ────────────────────────────────────────────────────────────────
function makeToggle(label, checked = false) {
  const lbl = document.createElement("label");
  lbl.className = "toggle-label";
  const inp = document.createElement("input");
  inp.type = "checkbox";
  inp.checked = checked;
  lbl.appendChild(inp);
  lbl.append(` ${label}`);
  return lbl;
}

function findArtEntry(podIndex, texName, ext) {
  const slashified = texName.replace(/\\/g, "/").trim().toUpperCase();
  const basename   = slashified.includes("/")
    ? slashified.slice(slashified.lastIndexOf("/") + 1) : slashified;
  const stem = basename.includes(".")
    ? basename.slice(0, basename.lastIndexOf(".")) : basename;
  if (!stem) return null;
  const target = stem + ext.toUpperCase();
  for (const path of [`ART/${target}`, `MODELS/${target}`, `DATA/${target}`, `TEXTURES/${target}`, target]) {
    const hit = podIndex.entries.find((e) => e.normalizedName === path);
    if (hit) return hit;
  }
  return podIndex.entries.find((e) => e.title.toUpperCase() === target) ?? null;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
