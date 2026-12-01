import JSZip from "jszip";
import * as THREE from "three";
import { intrinsicsFromDfov, wideEstimateForSensor, C640SE_ZOOM } from "./math/intrinsics";
import { ZERO_CALIBRATION, CAMERA_NOTE, type Calibration, type Intrinsics } from "./math/types";
import { fetchManifest } from "./io/demoManifest";
import { parseTrajectoryText } from "./io/trajectoryFile";
import { DEMO_FPS, DEMO_VIDEO_HEIGHT, DEMO_VIDEO_WIDTH } from "./scene/flight";
import { Viewer, type FrameState } from "./render/viewer";
import { createSession, applyEstimatedOrigin, exportConfig, importConfig, ingestCsv, ingestXlsx, setIntraSecond, setTimeOffset, statusText, type RiverSession } from "./dataset/session";
import { applyRiverVisualGuess, buildFusionPoses, classifyLoadedMesh, defaultFusionSettings, fusionSettingsFromJson, fusionStatusLines, RIVER_VISUAL_GUESS_NOTE, scaleIntrinsics, translationForPair, type FusionSettings } from "./dataset/fusion";
import { bootTarget } from "./boot/startup";
import { buildOsbbPoses, OSGB_TM, parseOsbbSource, type OsbbSourceFile } from "./dataset/osgbFrame";
import { initProductUi } from "./product";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const banner = $("banner");
const overlay = $("overlay-note");
banner.hidden = true;
banner.textContent = "";
overlay.hidden = true;
overlay.textContent = "";
const clock = $("clock");
const posePre = $("pose");
const warn = $("warn");
const metaPre = $("meta");
const logPre = $("log");
const preview = $("preview") as HTMLImageElement;
const timeInput = $("time") as HTMLInputElement;
const cameraNote = $("camera-note");
cameraNote.textContent = CAMERA_NOTE;

const viewer = new Viewer($("view") as HTMLCanvasElement, onFrame);
let calibration: Calibration = { ...ZERO_CALIBRATION };
let suppress = false;
const logs: string[] = [];

function log(line: string) {
  logs.unshift(line);
  logPre.textContent = logs.slice(0, 12).join("\n");
}

function onFrame(state: FrameState) {
  clock.textContent = `录像 ${state.videoTime.toFixed(2)} s  ·  轨迹 ${state.trajectoryTime.toFixed(2)} s  ·  帧 ${state.frameIndex}/${Math.max(0, state.frameCount - 1)}  ·  ${state.renderFps.toFixed(0)} fps`;
  if (!timeInput.matches(":active") && document.activeElement !== timeInput) {
    timeInput.max = String(Math.max(0.01, viewer.duration()));
    timeInput.value = String(state.videoTime);
  }
  $("time-read").textContent = `${state.videoTime.toFixed(2)} s`;
  const p = state.pose;
  const lines = [
    `场景  ${state.sceneLabel}`,
    `录像  ${state.videoLabel}`,
    `局部  东 ${p.x.toFixed(2)}  上 ${p.y.toFixed(2)}  南 ${p.z.toFixed(2)} m`,
    `姿态  航向 ${p.yaw.toFixed(2)}°  俯仰 ${p.pitch.toFixed(2)}°  横滚 ${p.roll.toFixed(2)}°`,
  ];
  if (state.sceneKind === "river-fusion" && fusionFrame === "osgb") {
    lines.push(`TM120 E ${(OSGB_TM.originE + state.pose.x).toFixed(1)}  N ${(OSGB_TM.originN - state.pose.z).toFixed(1)}  高 ${state.pose.y.toFixed(1)} m`);
    lines.push("平面是文件所写中央经线 120°。垂直基准未知，不是 EPSG:4548，也不是罐体原点。");
  } else if (state.sceneKind === "river-fusion") {
    lines.push("文件坐标，不是 EPSG 读数。质心没有写成网格原点。");
  } else if (state.sceneKind === "river-test" && state.enu) {
    lines.push(`试算 E ${state.enu.e.toFixed(1)}  N ${state.enu.n.toFixed(1)}（水平基准未核实）`);
    lines.push("相对高是椭球高减去航迹均值。航向是地面航迹角，俯仰为 0，不是镜头光轴。");
  } else if (state.enu) {
    lines.push(`EPSG:4548  E ${state.enu.e.toFixed(2)}  N ${state.enu.n.toFixed(2)}  Z ${state.enu.z.toFixed(2)}`);
    lines.push("垂直基准未确认，Z 只是网格高程。");
  }
  if (state.bbox) {
    lines.push(
      `包围盒  X ${state.bbox.min[0].toFixed(1)}…${state.bbox.max[0].toFixed(1)}  Y ${state.bbox.min[1].toFixed(1)}…${state.bbox.max[1].toFixed(1)}  Z ${state.bbox.min[2].toFixed(1)}…${state.bbox.max[2].toFixed(1)}`,
    );
  }
  posePre.textContent = lines.join("\n");
  warn.textContent = state.warnings.join(" ");
  $("play").textContent = state.playing ? "暂停" : "播放";
  const frameImg = viewer.currentFrameImage();
  const inset = $("inset") as HTMLImageElement;
  if (frameImg) {
    inset.hidden = false;
    if (inset.src !== frameImg.src) inset.src = frameImg.src;
  } else {
    inset.hidden = true;
  }
  banner.hidden = true;
  banner.textContent = "";
  overlay.hidden = !overlay.textContent;
}

function pushCalibration() {
  viewer.setCalibration(calibration);
}

function readCalibration() {
  calibration = {
    dx: num("dx"),
    dy: num("dy"),
    dz: num("dz"),
    dyaw: num("dyaw"),
    dpitch: num("dpitch"),
    droll: num("droll"),
    timeOffset: Number(( $("offset") as HTMLInputElement).value),
  };
  pushCalibration();
  $("offset-read").textContent = `${calibration.timeOffset.toFixed(2)} s`;
}

function num(id: string) {
  const v = Number(($(id) as HTMLInputElement).value);
  return Number.isFinite(v) ? v : 0;
}

$("play").onclick = () => {
  if (viewer.state().playing) viewer.pause();
  else viewer.play();
};
$("stop").onclick = () => viewer.pause();
timeInput.addEventListener("input", () => {
  viewer.pause();
  viewer.setVideoTime(Number(timeInput.value));
});
for (const id of ["offset", "dx", "dy", "dz", "dyaw", "dpitch", "droll"]) {
  $(id).addEventListener("input", readCalibration);
}
$("reset-cal").onclick = () => {
  for (const id of ["dx", "dy", "dz", "dyaw", "dpitch", "droll"]) ($(id) as HTMLInputElement).value = "0";
  ($("offset") as HTMLInputElement).value = "0";
  readCalibration();
};
$("proj").onchange = () => viewer.setProjection(($("proj") as HTMLInputElement).checked);
$("traj").onchange = () => viewer.setVisibility({ trajectory: ($("traj") as HTMLInputElement).checked });
$("drone").onchange = () => viewer.setVisibility({ drone: ($("drone") as HTMLInputElement).checked });
$("frustum").onchange = () => viewer.setVisibility({ frustum: ($("frustum") as HTMLInputElement).checked });
$("edge").onchange = () => viewer.setMarkEdge(($("edge") as HTMLInputElement).checked);
$("follow").onchange = () => {
  const on = ($("follow") as HTMLInputElement).checked;
  if (on) ($("map-lock") as HTMLInputElement).checked = false;
  viewer.setMapLock(!on && ($("map-lock") as HTMLInputElement).checked);
  viewer.setFollow(on);
};
$("map-lock").onchange = () => {
  const on = ($("map-lock") as HTMLInputElement).checked;
  if (on) ($("follow") as HTMLInputElement).checked = false;
  viewer.setFollow(false);
  viewer.setMapLock(on);
};
$("diag").onchange = () => viewer.setDiagnostic(($("diag") as HTMLInputElement).checked);
$("fiducials").onchange = () => viewer.setVisibility({ fiducials: ($("fiducials") as HTMLInputElement).checked });
$("opacity").oninput = () => {
  const v = Number(($("opacity") as HTMLInputElement).value);
  $("opacity-read").textContent = v.toFixed(2);
  viewer.setOpacity(v);
};
$("bias").oninput = () => {
  const v = Number(($("bias") as HTMLInputElement).value);
  $("bias-read").textContent = `${v.toFixed(2)} m`;
  viewer.setBias(v);
};

function fillIntrinsics(K: Intrinsics) {
  suppress = true;
  ($("fx") as HTMLInputElement).value = K.fx.toFixed(3);
  ($("fy") as HTMLInputElement).value = K.fy.toFixed(3);
  ($("cx") as HTMLInputElement).value = K.cx.toFixed(3);
  ($("cy") as HTMLInputElement).value = K.cy.toFixed(3);
  suppress = false;
}

function intrinsicsFromFields(): Intrinsics {
  const current = viewer.getIntrinsics();
  return {
    ...current,
    fx: num("fx"),
    fy: num("fy"),
    cx: num("cx"),
    cy: num("cy"),
    estimated: true,
    distortion: null,
    label: "手动估计内参（非标定）",
  };
}

$("camera-preset").onchange = () => {
  const preset = ($("camera-preset") as HTMLSelectElement).value;
  let K: Intrinsics;
  if (preset === "wide-full") K = wideEstimateForSensor();
  else if (preset === "zoom-short") K = intrinsicsFromDfov(DEMO_VIDEO_WIDTH, DEMO_VIDEO_HEIGHT, C640SE_ZOOM.dfovDeg[0], "变焦短焦端估计");
  else if (preset === "zoom-long") K = intrinsicsFromDfov(DEMO_VIDEO_WIDTH, DEMO_VIDEO_HEIGHT, C640SE_ZOOM.dfovDeg[1], "变焦长焦端估计");
  else K = intrinsicsFromDfov(DEMO_VIDEO_WIDTH, DEMO_VIDEO_HEIGHT, 83.4, "C640-SE 广角估计（演示分辨率）");
  viewer.setIntrinsics(K);
  fillIntrinsics(K);
  log(`相机模型：${K.label}，对角视场 ${K.dfovDeg}°，${K.width}×${K.height}，fx=${K.fx.toFixed(2)}`);
};
for (const id of ["fx", "fy", "cx", "cy"]) {
  $(id).addEventListener("change", () => {
    if (suppress) return;
    const K = intrinsicsFromFields();
    viewer.setIntrinsics(K);
    log("已改用手动内参。这仍然是估计，不是标定。");
  });
}

async function loadDemoVideo(kind: "laian" | "synthetic") {
  const url = `${import.meta.env.BASE_URL}demo/${kind}/manifest.json`;
  try {
    const { manifest, frameUrls } = await fetchManifest(url);
    viewer.setVideoUrls(frameUrls, manifest.fps, `模拟录像 · ${manifest.note}`, manifest.intrinsics);
    fillIntrinsics(manifest.intrinsics);
    log(`已加载模拟录像 ${frameUrls.length} 帧，${manifest.fps} fps，${manifest.width}×${manifest.height}。按当前帧读取，不把全部帧常驻显存。`);
  } catch {
    viewer.clearVideo(kind === "laian" ? "来安场景还没有模拟录像" : "还没有模拟录像，先运行 npm run generate");
    log("没有找到模拟录像清单。轨迹仍可播放，投影要等帧序列生成后才有画面。");
  }
}

async function loadLaian() {
  viewer.clearFusionVideo();
  $("fusion-video").classList.remove("show");
  const base = import.meta.env.BASE_URL;
  const res = await fetch(`${base}scenes/laian/scene.glb`);
  if (!res.ok) throw new Error("public/scenes/laian/scene.glb 不存在。请导入 ZIP，或运行 node scripts/import-laian.mjs。");
  const buf = await res.arrayBuffer();
  let metadata: unknown = null;
  const metaRes = await fetch(`${base}scenes/laian/metadata.json`);
  if (metaRes.ok) metadata = await metaRes.json();
  await viewer.loadGlbBuffer(buf, metadata, "laian");
  showMetadata(metadata);
  noteBounds(metadata);
  await loadDemoVideo("laian");
  const prev = await fetch(`${base}scenes/laian/preview.jpg`);
  if (prev.ok) {
    preview.hidden = false;
    preview.src = `${base}scenes/laian/preview.jpg`;
  }
  log("已加载来安 GLB。轨迹和录像仍标记为模拟数据。");
}

function noteBounds(metadata: unknown) {
  const box = viewer.state().bbox;
  if (!box) return;
  const glb = (metadata as { glb?: { bbox_gltf_m?: { min: number[]; max: number[] } } } | null)?.glb?.bbox_gltf_m;
  const spanE = box.max[0] - box.min[0];
  const spanN = box.max[2] - box.min[2];
  const spanZ = box.max[1] - box.min[1];
  log(`网格包围盒 东向 ${spanE.toFixed(2)} m，南北 ${spanN.toFixed(2)} m，高差 ${spanZ.toFixed(2)} m。未缩放几何。`);
  if (!glb) return;
  const dx = Math.max(Math.abs(box.min[0] - glb.min[0]), Math.abs(box.max[0] - glb.max[0]));
  const dy = Math.max(Math.abs(box.min[1] - glb.min[1]), Math.abs(box.max[1] - glb.max[1]));
  const dz = Math.max(Math.abs(box.min[2] - glb.min[2]), Math.abs(box.max[2] - glb.max[2]));
  if (dx > 0.5 || dy > 0.5 || dz > 0.5) {
    log(`与 metadata 的 glTF 包围盒相差超过 0.5 m（东 ${dx.toFixed(2)}，上 ${dy.toFixed(2)}，南 ${dz.toFixed(2)}）。`);
  } else {
    log("与 metadata.json 的 glTF 包围盒一致。文字里若把东向写成约 142 m，和这份网格不符。");
  }
}

function showMetadata(metadata: unknown) {
  metaPre.textContent = metadata ? JSON.stringify(metadata, null, 2) : "没有 metadata.json。垂直基准按未确认处理。";
}

$("load-laian").onclick = () => {
  loadLaian().catch((err: Error) => log(err.message));
};
$("load-river-test").onclick = () => {
  loadRiverTest().catch((err: Error) => log(err.message));
};

async function loadRiverTest() {
  const base = import.meta.env.BASE_URL;
  const glbRes = await fetch(`${base}scenes/river-test/scene.glb`);
  if (!glbRes.ok) throw new Error("还没有河道测试网格。请先运行 scripts/build-river-test-mesh.ts。");
  const metaRes = await fetch(`${base}scenes/river-test/metadata.json`);
  const trajRes = await fetch(`${base}scenes/river-test/trajectory.json`);
  const metadata = metaRes.ok ? await metaRes.json() : null;
  await viewer.loadGlbBuffer(await glbRes.arrayBuffer(), metadata, "river-test");
  if (trajRes.ok) viewer.setSamples(parseTrajectoryText(await trajRes.text()));
  viewer.setPlaybackClock(30, 4541, "未加载原始 MP4。时间按帧号/30，位置来自整秒 GPS。");
  viewer.setProjection(false);
  ($("proj") as HTMLInputElement).checked = false;
  applyEstimatedOrigin(river);
  refreshRiver();
  showMetadata(metadata);
  preview.hidden = true;
  log("已加载河道估计网格。原点是航迹质心的试算值，投影保持关闭。");
}
$("load-synthetic").onclick = () => {
  viewer.clearFusionVideo();
  $("fusion-video").classList.remove("show");
  viewer.loadSynthetic();
  preview.hidden = true;
  showMetadata({
    label: "模拟场景（非来安）",
    note: "程序生成的棋盘格和方块，不是来安测绘成果。",
  });
  loadDemoVideo("synthetic").catch((err: Error) => log(err.message));
};

($("file-scene") as HTMLInputElement).onchange = async () => {
  const file = ($("file-scene") as HTMLInputElement).files?.[0];
  if (!file) return;
  if (file.name.toLowerCase().endsWith(".obj")) {
    await viewer.loadObjText(await file.text(), null);
    log(`已导入 OBJ ${file.name}。程序不读取 OSGB。`);
  } else {
    await viewer.loadGlbBuffer(await file.arrayBuffer(), null, "imported");
    log(`已导入 ${file.name}`);
  }
};

($("file-zip") as HTMLInputElement).onchange = async () => {
  const file = ($("file-zip") as HTMLInputElement).files?.[0];
  if (!file) return;
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const names = Object.keys(zip.files);
  const glbName = names.find((n) => n.toLowerCase().endsWith("scene.glb")) ?? names.find((n) => n.toLowerCase().endsWith(".glb"));
  if (!glbName) {
    log("ZIP 里没有 GLB。本程序不能直接读 OSGB。");
    return;
  }
  const metaName = names.find((n) => n.toLowerCase().endsWith("metadata.json"));
  const previewName = names.find((n) => n.toLowerCase().endsWith("preview.jpg"));
  const readmeName = names.find((n) => /readme/i.test(n) && !n.endsWith("/"));
  const metadata = metaName ? JSON.parse(await zip.file(metaName)!.async("string")) : null;
  const glb = await zip.file(glbName)!.async("arraybuffer");
  await viewer.loadGlbBuffer(glb, metadata, "laian");
  showMetadata(metadata);
  noteBounds(metadata);
  if (previewName) {
    preview.hidden = false;
    preview.src = URL.createObjectURL(new Blob([await zip.file(previewName)!.async("arraybuffer")], { type: "image/jpeg" }));
  }
  if (readmeName) log(`ZIP 内说明 ${readmeName} 已跳过改写，原始压缩包未修改。`);
  log(`已从 ZIP 读取 ${glbName}。这是内存中的副本，没有回写原始文件。`);
};

($("file-traj") as HTMLInputElement).onchange = async () => {
  const file = ($("file-traj") as HTMLInputElement).files?.[0];
  if (!file) return;
  const samples = parseTrajectoryText(await file.text());
  viewer.setSamples(samples);
  log(`已导入轨迹 ${samples.length} 个采样，并标记为外部时间序列。播放插值仍按本程序的姿态约定。`);
};

($("file-manifest") as HTMLInputElement).onchange = async () => {
  const file = ($("file-manifest") as HTMLInputElement).files?.[0];
  if (!file) return;
  log("请改用目录型帧序列：把 manifest.json 和 frames 放进 public/demo 后刷新。浏览器单独选择清单时，相对图片路径无法读取。");
};

($("file-mp4") as HTMLInputElement).onchange = async () => {
  const file = ($("file-mp4") as HTMLInputElement).files?.[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.src = url;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => undefined);
  video.pause();
  const tex = new THREE.VideoTexture(video);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  viewer.setVideoFrames([tex], 30, "外部 MP4。拖动只能落到浏览器给出的时间，不一定是精确帧。");
  log("MP4 已作为单纹理接入。逐帧确定的回放请使用帧序列。");
};

$("self-test").onclick = () => {
  const result = viewer.runSelfTest();
  log(`自检 遮挡 ${result.occlusionPass ? "通过" : "未通过"}，重投影 ${result.reprojectionPass ? "通过" : "未通过"}，深度 ${result.depthMode}`);
  log(`前墙 ${result.front.join(",")} 后上 ${result.backTop.join(",")} 后下 ${result.backBottom.join(",")}`);
  log(`左参考/回投 ${result.reprojLeftRef.join(",")} / ${result.reprojLeftGot.join(",")}`);
  if (result.notes.length) log(result.notes.join(" "));
};

window.addEventListener("keydown", (ev) => {
  if (ev.code === "Space") {
    ev.preventDefault();
    if (viewer.state().playing) viewer.pause();
    else viewer.play();
  } else if (ev.code === "ArrowRight") viewer.setVideoTime(viewer.state().videoTime + 0.1);
  else if (ev.code === "ArrowLeft") viewer.setVideoTime(viewer.state().videoTime - 0.1);
});

const river: RiverSession = createSession();
const riverStatus = $("river-status");
function refreshRiver() {
  riverStatus.textContent = statusText(river, viewer.state().videoTime);
}
($("file-river-csv") as HTMLInputElement).onchange = async () => {
  const files = [...(($("file-river-csv") as HTMLInputElement).files ?? [])];
  for (const file of files) ingestCsv(river, await file.text());
  refreshRiver();
  log(`已读入 ${files.length} 份遥测 CSV。镜头光轴仍未输出。`);
};
($("file-intrinsics") as HTMLInputElement).onchange = async () => {
  const file = ($("file-intrinsics") as HTMLInputElement).files?.[0];
  if (!file) return;
  await ingestXlsx(river, await file.arrayBuffer());
  copySessionIntrinsics();
  refreshRiver();
  log("已读入内参表。融合投影可选用这些系数，仍未证实属于本次录像。");
};
$("river-offset").oninput = () => {
  const v = Number(($("river-offset") as HTMLInputElement).value);
  $("river-offset-read").textContent = v.toFixed(1);
  setTimeOffset(river, v);
  refreshRiver();
};
$("river-intra").onchange = () => {
  setIntraSecond(river, ($("river-intra") as HTMLInputElement).checked);
  refreshRiver();
};
$("river-export").onclick = () => {
  const blob = new Blob([exportConfig(river)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "river-dataset-config.json";
  a.click();
};
let fusionSettings: FusionSettings = defaultFusionSettings();
const fusionVideo = $("fusion-video") as HTMLVideoElement;
let fusionMeshName: string | null = null;
let fusionExtraNote = "";
let fusionFrame: "osgb" | "heightfield" = "osgb";
let osbbSource: OsbbSourceFile | null = null;
let fusionVideoName: string | null = null;

function numInput(id: string) {
  const value = Number(($(id) as HTMLInputElement).value);
  return Number.isFinite(value) ? value : 0;
}

function copySessionIntrinsics() {
  const k = river.config.intrinsics;
  if (!k.distortion) return;
  fusionSettings = {
    ...fusionSettings,
    intrinsics: {
      width: k.width,
      height: k.height,
      fx: k.fx,
      fy: k.fy,
      cx: k.cx,
      cy: k.cy,
      source: "xlsx_table_unverified",
    },
    distortion: {
      enabled: fusionSettings.distortion.enabled,
      k1: k.distortion.k1,
      k2: k.distortion.k2,
      p1: k.distortion.p1,
      p2: k.distortion.p2,
      k3: k.distortion.k3,
      certifiedForThisFlight: false,
    },
  };
  writeFusionSettings(fusionSettings);
}

function readFusionSettings(): FusionSettings {
  fusionSettings = {
    ...fusionSettings,
    axisPreset: ($("fusion-axis") as HTMLSelectElement).value as FusionSettings["axisPreset"],
    elevationOffsetM: numInput("fus-elev"),
    similarity: {
      tx: numInput("fus-tx"),
      ty: numInput("fus-ty"),
      tz: numInput("fus-tz"),
      yawDeg: numInput("fus-yaw"),
      pitchDeg: numInput("fus-pitch"),
      rollDeg: numInput("fus-roll"),
      scale: Math.max(1e-4, numInput("fus-scale") || 1),
    },
    optical: {
      mode: ($("fusion-optical") as HTMLSelectElement).value as FusionSettings["optical"]["mode"],
      mountYawDeg: numInput("fus-myaw"),
      mountPitchDeg: numInput("fus-mpitch"),
      mountRollDeg: numInput("fus-mroll"),
      usesRawGimbalZyx: false,
    },
    timeOffsetSec: Number(($("offset") as HTMLInputElement).value) || 0,
    distortion: {
      ...fusionSettings.distortion,
      enabled: ($("fus-dist") as HTMLInputElement).checked,
      k1: numInput("fus-k1"),
      k2: numInput("fus-k2"),
    },
    intrinsics: {
      ...fusionSettings.intrinsics,
      fx: numInput("fus-fx") || fusionSettings.intrinsics.fx,
      fy: numInput("fus-fy") || fusionSettings.intrinsics.fy,
      cx: numInput("fus-cx"),
      cy: numInput("fus-cy"),
    },
  };
  return fusionSettings;
}

function writeFusionSettings(settings: FusionSettings) {
  fusionSettings = settings;
  ($("fusion-axis") as HTMLSelectElement).value = settings.axisPreset;
  ($("fusion-optical") as HTMLSelectElement).value = settings.optical.mode;
  ($("fus-tx") as HTMLInputElement).value = String(settings.similarity.tx);
  ($("fus-ty") as HTMLInputElement).value = String(settings.similarity.ty);
  ($("fus-tz") as HTMLInputElement).value = String(settings.similarity.tz);
  ($("fus-yaw") as HTMLInputElement).value = String(settings.similarity.yawDeg);
  ($("fus-pitch") as HTMLInputElement).value = String(settings.similarity.pitchDeg);
  ($("fus-roll") as HTMLInputElement).value = String(settings.similarity.rollDeg);
  ($("fus-scale") as HTMLInputElement).value = String(settings.similarity.scale);
  ($("fus-elev") as HTMLInputElement).value = String(settings.elevationOffsetM);
  ($("fus-myaw") as HTMLInputElement).value = String(settings.optical.mountYawDeg);
  ($("fus-mpitch") as HTMLInputElement).value = String(settings.optical.mountPitchDeg);
  ($("fus-mroll") as HTMLInputElement).value = String(settings.optical.mountRollDeg);
  ($("fus-dist") as HTMLInputElement).checked = settings.distortion.enabled;
  ($("fus-fx") as HTMLInputElement).value = String(settings.intrinsics.fx);
  ($("fus-fy") as HTMLInputElement).value = String(settings.intrinsics.fy);
  ($("fus-cx") as HTMLInputElement).value = String(settings.intrinsics.cx);
  ($("fus-cy") as HTMLInputElement).value = String(settings.intrinsics.cy);
  ($("fus-k1") as HTMLInputElement).value = String(settings.distortion.k1);
  ($("fus-k2") as HTMLInputElement).value = String(settings.distortion.k2);
  ($("offset") as HTMLInputElement).value = String(settings.timeOffsetSec);
  $("offset-read").textContent = `${settings.timeOffsetSec.toFixed(2)} s`;
}

function refreshFusionStatus() {
  const box = viewer.state().bbox;
  const meshClass = box
    ? classifyLoadedMesh(
      { x: box.min[0], y: box.min[1], z: box.min[2] },
      { x: box.max[0], y: box.max[1], z: box.max[2] },
    )
    : "not_loaded";
  let origin = null;
  if (fusionFrame !== "osgb" && river.tables.gps.length >= 2) {
    try {
      origin = buildFusionPoses(river.tables, readFusionSettings()).origin;
    } catch {
      origin = null;
    }
  }
  const lines = fusionStatusLines({
    settings: fusionSettings,
    origin,
    meshClass,
    videoName: fusionVideoName,
  });
  if (fusionVideo.videoWidth === 640 && fusionVideo.videoHeight === 480) {
    const scaled = scaleIntrinsics(fusionSettings, 640, 480);
    lines.push(`代理相对 4000×3000 的缩放是 0.16。当前 fx ${scaled.fx.toFixed(2)} fy ${scaled.fy.toFixed(2)} cx ${scaled.cx.toFixed(2)} cy ${scaled.cy.toFixed(2)}。畸变系数不乘这个比例。`);
  }
  if (fusionFrame === "osgb") {
    lines.push("平面：metadata.xml 的横轴墨卡托，中央经线 120°，椭球按 WGS84 写出。局部坐标 = 投影值 − SRSOrigin (398438, 3567701, 0)。不是 CM 117。");
    lines.push("高程初值是 alt_msl 加偏移 0。网格 Z 大约 −2.5 到 49 米，和 GPS 海拔不是同一基准。当前是 L18（缺的 L18 象限用完整 L17），UV 已按 glTF 翻转。完整 L22 没有整包载入。");
  }
  if (fusionExtraNote) lines.push(fusionExtraNote);
  $("fusion-status").textContent = lines.join("\n");
}

function applyFusionPoses() {
  if (river.tables.gps.length < 2) throw new Error("先读入 GPS CSV，才能把轨迹放进网格。");
  const settings = readFusionSettings();
  const poses = fusionFrame === "osgb" ? buildOsbbPoses(river.tables, settings) : buildFusionPoses(river.tables, settings).poses;
  viewer.setSamples(poses, "估计融合");
  calibration.timeOffset = settings.timeOffsetSec;
  pushCalibration();
  const videoW = fusionVideo.videoWidth || settings.intrinsics.width;
  const videoH = fusionVideo.videoHeight || settings.intrinsics.height;
  const scaled = scaleIntrinsics(settings, videoW, videoH);
  const hfov = 2 * Math.atan(videoW / (2 * scaled.fx)) * 180 / Math.PI;
  const vfov = 2 * Math.atan(videoH / (2 * scaled.fy)) * 180 / Math.PI;
  const dfov = 2 * Math.atan(Math.hypot(videoW, videoH) / (2 * scaled.fx)) * 180 / Math.PI;
  viewer.setIntrinsics({
    ...scaled,
    dfovDeg: dfov,
    estimated: true,
    distortion: null,
    label: `融合针孔 ${videoW}×${videoH}，水平 ${hfov.toFixed(1)}° 垂直 ${vfov.toFixed(1)}°，未证实`,
  });
  viewer.setDistortion(settings.distortion.enabled, { ...scaled, ...settings.distortion }, videoW, videoH);
  viewer.setProjection(($("fus-proj") as HTMLInputElement).checked);
  ($("proj") as HTMLInputElement).checked = ($("fus-proj") as HTMLInputElement).checked;
  refreshFusionStatus();
}

async function useFusionMesh(buffer: ArrayBuffer, name: string, frame: "osgb" | "heightfield" = "heightfield") {
  fusionMeshName = name;
  fusionFrame = frame;
  await viewer.loadGlbBuffer(buffer, {
    label: name,
    crs: frame === "osgb" ? "metadata.xml TM CM 120，无 EPSG" : "文件局部坐标，无 GIS",
    vertical_datum: "unknown",
    origin: frame === "osgb"
      ? { e: OSGB_TM.originE, n: OSGB_TM.originN, z: OSGB_TM.originZ }
      : { e: 0, n: 0, z: 0 },
    note: frame === "osgb"
      ? "顶点是相对 SRSOrigin 的 Z 向上米。显示时绕 X 转 -90°。不是 GPS 质心，也不是罐体原点。"
      : "这里的原点是文件坐标零点，不是 GPS 质心。",
  }, "river-fusion");
  if (frame === "osgb") {
    viewer.showOsbbPreview(osbbSource?.axis ?? "z-up-x-east-y-north", osbbSource?.quality ?? "OSGB L18 贴图");
    for (const id of ["traj", "drone", "frustum", "edge", "follow"]) {
      ($(id) as HTMLInputElement).checked = false;
    }
    ($("map-lock") as HTMLInputElement).checked = true;
    ($("opacity") as HTMLInputElement).value = "1";
    $("opacity-read").textContent = "1.00";
  }
  viewer.pause();
  viewer.setVideoTime(0);
  viewer.setPlaybackClock(30, 4541, fusionVideoName ?? "录像未加载");
  if (fusionVideo.readyState >= 1 && fusionVideo.src) bindFusionVideo();
  if (river.tables.gps.length >= 2) applyFusionPoses();
  else refreshFusionStatus();
  log(`已载入网格 ${name}。文件坐标未改到质心。`);
}

function bindFusionVideo() {
  if (viewer.state().sceneKind !== "river-fusion") return;
  const fps = 30;
  const count = Number.isFinite(fusionVideo.duration) ? Math.max(2, Math.round(fusionVideo.duration * fps)) : 4541;
  viewer.attachFusionVideo(fusionVideo, fps, count, `${fusionVideoName ?? "录像"} · 帧号/30，不是曝光时刻`);
  viewer.setProjection(($("fus-proj") as HTMLInputElement).checked);
}

function useFusionVideo(url: string, name: string) {
  fusionVideoName = name;
  fusionVideo.onerror = () => {
    fusionVideo.onerror = null;
    overlay.textContent = "录像没有打开，已停止请求。可重新选择 MP4。投影位置仍未配准。";
    log(`录像 ${name} 加载失败，不再重试。`);
  };
  fusionVideo.src = url;
  fusionVideo.classList.remove("show");
  fusionVideo.classList.add("texture-only");
  const onReady = () => {
    bindFusionVideo();
    if (river.tables.gps.length >= 2 && viewer.state().sceneKind === "river-fusion") applyFusionPoses();
    refreshFusionStatus();
    log(`录像 ${name} 只贴在网格上。近距俯视，脚印居中跟随。左右岸未配准。`);
  };
  if (fusionVideo.readyState >= 1) onReady();
  else fusionVideo.onloadedmetadata = onReady;
}

async function ensureOsbbSource() {
  if (osbbSource) return osbbSource;
  const res = await fetch(`${import.meta.env.BASE_URL}playback/osgb/source.json`);
  if (!res.ok) return null;
  osbbSource = parseOsbbSource(await res.text());
  return osbbSource;
}

async function loadOsbbBundled(base: string) {
  await ensureOsbbSource();
  const settings = applyRiverVisualGuess(readFusionSettings());
  settings.elevationOffsetM = 0;
  writeFusionSettings(settings);
  fusionFrame = "osgb";
  fusionExtraNote = "左右岸和沿河位置没有用控制点求解。下视和机身航向只是初值。";
  const mesh = await fetch(`${base}playback/osgb/scene.glb`);
  if (!mesh.ok) return false;
  await useFusionMesh(await mesh.arrayBuffer(), "OSGB L18 贴图", "osgb");
  useFusionVideo(`${base}playback/river/proxy.mp4`, "真实代理 640×480");
  const previewEl = $("fusion-preview") as HTMLImageElement;
  previewEl.hidden = false;
  previewEl.src = `${base}playback/osgb/preview.png`;
  return true;
}

async function loadRiverPreset(): Promise<void> {
  const presetRes = await fetch("/api/preset").catch(() => null);
  if (presetRes?.ok) {
    const preset = await presetRes.json() as {
      meshUrl: string | null;
      videoUrl: string | null;
      xlsxUrl: string | null;
      csvUrls: string[];
      notes: string[];
      frame?: string;
    };
    if (!preset.meshUrl || !preset.videoUrl) {
      const bundled = await loadOsbbBundled(import.meta.env.BASE_URL);
      overlay.textContent = bundled
        ? "预设没有同时给出网格和录像，已改打开包内 OSGB L18。左右岸未配准。"
        : "本机预设没有同时给出网格和录像。请手动选择文件。不会改去请求来安场景。";
      log(preset.notes.join(" "));
      return;
    }
    const osgb = preset.frame === "osgb_z_up_tm_cm120" || String(preset.meshUrl).includes("osgb");
    if (osgb) {
      await ensureOsbbSource();
      const settings = applyRiverVisualGuess(readFusionSettings());
      settings.elevationOffsetM = 0;
      writeFusionSettings(settings);
      fusionFrame = "osgb";
      fusionExtraNote = "左右岸和沿河位置没有用控制点求解。下视和机身航向只是初值。";
    } else {
      writeFusionSettings(applyRiverVisualGuess(readFusionSettings()));
      fusionFrame = "heightfield";
      fusionExtraNote = RIVER_VISUAL_GUESS_NOTE;
    }
    for (const url of preset.csvUrls) {
      const csv = await fetch(url);
      if (!csv.ok) throw new Error(`遥测读取失败 ${csv.status}`);
      ingestCsv(river, await csv.text());
    }
    if (preset.xlsxUrl) {
      const sheet = await fetch(preset.xlsxUrl);
      if (sheet.ok) {
        await ingestXlsx(river, await sheet.arrayBuffer());
        copySessionIntrinsics();
      }
    }
    refreshRiver();
    const mesh = await fetch(preset.meshUrl);
    if (!mesh.ok) throw new Error(`预设网格读取失败 ${mesh.status}`);
    await useFusionMesh(await mesh.arrayBuffer(), osgb ? "OSGB L18 贴图" : "本机河道预设", osgb ? "osgb" : "heightfield");
    useFusionVideo(preset.videoUrl, osgb ? "本机 OSGB 预设录像" : "本机河道预设录像");
    const previewRes = await fetch(`${import.meta.env.BASE_URL}${osgb ? "playback/osgb/preview.png" : "playback/river/preview.png"}`);
    if (previewRes.ok) {
      const previewEl = $("fusion-preview") as HTMLImageElement;
      previewEl.hidden = false;
      previewEl.src = previewRes.url;
    }
    overlay.textContent = preset.csvUrls.length
      ? (osgb
        ? "已打开 OSGB L18 贴图、录像和遥测。水平位置用文件 TM 减原点。左右岸和垂直基准未解，只是可播放初值。"
        : "已打开高度场、录像和遥测。左右岸未配准，只是可播放初值。")
      : "网格和录像已打开。预设目录里没有 CSV。左右岸未配准。";
    log(preset.notes.join(" "));
    return;
  }
  const base = import.meta.env.BASE_URL;
  if (await loadOsbbBundled(base)) {
    overlay.textContent = "已打开包内 OSGB L18 贴图和真实代理。遥测请选择 CSV，或由启动器读取预设目录。左右岸未配准。";
    return;
  }
  const mesh = await fetch(`${base}playback/river/scene.glb`);
  if (!mesh.ok) {
    overlay.textContent = "没有 OSGB 预览，也没有旧高度场。请手动选择 GLB、录像和 CSV。不会自动请求来安网格。";
    log("河道网格请求失败，已停止。");
    return;
  }
  writeFusionSettings(applyRiverVisualGuess(readFusionSettings()));
  fusionFrame = "heightfield";
  await useFusionMesh(await mesh.arrayBuffer(), "1m全场高度场", "heightfield");
  useFusionVideo(`${base}playback/river/proxy.mp4`, "真实代理 640×480");
  const previewEl = $("fusion-preview") as HTMLImageElement;
  previewEl.hidden = false;
  previewEl.src = `${base}playback/river/preview.png`;
  overlay.textContent = "包内没有 OSGB，已打开旧高度场。左右岸未配准。";
  log(RIVER_VISUAL_GUESS_NOTE);
}

$("fusion-bundled").onclick = async () => {
  const base = import.meta.env.BASE_URL;
  writeFusionSettings(applyRiverVisualGuess(readFusionSettings()));
  fusionFrame = "heightfield";
  const mesh = await fetch(`${base}playback/river/scene.glb`);
  if (!mesh.ok) throw new Error("包内没有全场高度场。");
  await useFusionMesh(await mesh.arrayBuffer(), "1m全场高度场", "heightfield");
  useFusionVideo(`${base}playback/river/proxy.mp4`, "真实代理 640×480");
  const preview = $("fusion-preview") as HTMLImageElement;
  preview.hidden = false;
  preview.src = `${base}playback/river/preview.png`;
  fusionExtraNote = RIVER_VISUAL_GUESS_NOTE;
  log(RIVER_VISUAL_GUESS_NOTE);
};
$("fusion-preset").onclick = async () => {
  const res = await fetch("/api/preset");
  if (!res.ok) {
    log("没有本机预设服务。请直接选择 GLB、MP4 和 CSV，不限制文件名。");
    return;
  }
  const preset = await res.json() as {
    meshUrl: string | null;
    videoUrl: string | null;
    xlsxUrl: string | null;
    csvUrls: string[];
    notes: string[];
  };
  for (const url of preset.csvUrls) ingestCsv(river, await (await fetch(url)).text());
  if (preset.xlsxUrl) {
    await ingestXlsx(river, await (await fetch(preset.xlsxUrl)).arrayBuffer());
    copySessionIntrinsics();
  }
  refreshRiver();
  if (preset.meshUrl) {
    const mesh = await fetch(preset.meshUrl);
    if (!mesh.ok) throw new Error("预设网格读不到");
    await useFusionMesh(await mesh.arrayBuffer(), "预设网格");
  }
  if (preset.videoUrl) useFusionVideo(preset.videoUrl, "预设录像");
  log(preset.notes.join(" "));
};
($("fusion-mesh") as HTMLInputElement).onchange = async () => {
  const file = ($("fusion-mesh") as HTMLInputElement).files?.[0];
  if (!file) return;
  await useFusionMesh(await file.arrayBuffer(), file.name);
};
($("fusion-video-file") as HTMLInputElement).onchange = () => {
  const file = ($("fusion-video-file") as HTMLInputElement).files?.[0];
  if (!file) return;
  useFusionVideo(URL.createObjectURL(file), file.name);
};
$("fusion-apply").onclick = () => {
  try {
    applyFusionPoses();
    log("已按当前估计重算轨迹和投影。配准误差仍然未知。");
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
  }
};
$("fusion-pair").onclick = () => {
  const settings = readFusionSettings();
  const shift = translationForPair(
    { x: numInput("cp-tx"), y: numInput("cp-ty"), z: numInput("cp-tz") },
    { x: numInput("cp-mx"), y: numInput("cp-my"), z: numInput("cp-mz") },
    settings,
  );
  fusionSettings.similarity.tx = shift.tx;
  fusionSettings.similarity.ty = shift.ty;
  fusionSettings.similarity.tz = shift.tz;
  writeFusionSettings(fusionSettings);
  log("已按一对点更新平移。旋转和尺度没有被解出来。");
};
$("fusion-save").onclick = () => {
  const blob = new Blob([JSON.stringify(readFusionSettings(), null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "river-fusion-settings.json";
  a.click();
};
($("fusion-load") as HTMLInputElement).onchange = async () => {
  const file = ($("fusion-load") as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    writeFusionSettings(fusionSettingsFromJson(await file.text()));
    if (river.tables.gps.length >= 2 && viewer.state().sceneKind === "river-fusion") applyFusionPoses();
    else refreshFusionStatus();
    log("已读入融合配置。状态仍是未解出的初始猜测。");
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
  }
};
$("fus-proj").onchange = () => {
  const on = ($("fus-proj") as HTMLInputElement).checked;
  ($("proj") as HTMLInputElement).checked = on;
  viewer.setProjection(on);
};

($("river-import") as HTMLInputElement).onchange = async () => {
  const file = ($("river-import") as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    river.config = importConfig(await file.text());
    refreshRiver();
    log("已导入校准配置。");
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
  }
};

const ready = (async () => {
  fillIntrinsics(viewer.getIntrinsics());
  initProductUi({
    river,
    viewer,
    loadSample: loadRiverPreset,
    useMesh: useFusionMesh,
    useVideo: useFusionVideo,
    applyFusionPoses,
    readFusionSettings,
    attachLiveVideo: (video, name) => {
      fusionVideoName = name;
      const fps = 30;
      const count = Number.isFinite(video.duration) && video.duration > 0 ? Math.max(2, Math.round(video.duration * fps)) : 100000;
      viewer.attachFusionVideo(video, fps, count, name);
    },
    setProjection: (on) => {
      ($("proj") as HTMLInputElement).checked = on;
      const fus = document.getElementById("fus-proj") as HTMLInputElement | null;
      if (fus) fus.checked = on;
      viewer.setProjection(on);
    },
    setLiveExtra: (id, pose, texture) => viewer.setLiveExtra(id, pose, texture),
    clearLiveExtras: () => viewer.clearLiveExtras(),
    removeLiveExtra: (id, disposeTexture) => viewer.removeLiveExtra(id, disposeTexture),
    overlay,
    log,
  });
  const target = bootTarget(new URLSearchParams(location.search).get("scene"));
  try {
    if (target === "laian") {
      await loadLaian();
      return;
    }
    if (target === "synthetic") {
      viewer.loadSynthetic();
      await loadDemoVideo("synthetic");
      return;
    }
    await loadRiverPreset();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    overlay.textContent = `${message} 已停止，不会逐帧重试。`;
    log(message);
  }
})();

const api = {
  ready: false,
  whenReady: () => ready.then(() => {
    api.ready = true;
  }),
  info: () => {
    const state = viewer.state();
    return {
      sceneKind: state.sceneKind,
      sceneLabel: state.sceneLabel,
      frameCount: viewer.frameCountForRecord(),
      fps: state.fps,
      videoWidth: viewer.getIntrinsics().width,
      videoHeight: viewer.getIntrinsics().height,
      intrinsics: viewer.getIntrinsics(),
    };
  },
  armRecording: () => viewer.armRecording(),
  observerState: () => viewer.observerState(),
  renderRecordFrame: (index: number) => viewer.renderRecordFrame(index),
  trajectoryJson: () => JSON.stringify(viewer.trajectoryDocument(), null, 2),
  setVideoTime: (t: number) => {
    viewer.pause();
    viewer.setVideoTime(t);
  },
  setProjection: (on: boolean) => {
    ($("proj") as HTMLInputElement).checked = on;
    viewer.setProjection(on);
  },
  state: () => viewer.state(),
  runSelfTest: () => viewer.runSelfTest(),
  play: () => viewer.play(),
  pause: () => viewer.pause(),
  loadFusionFromUrls: async (meshUrl: string, videoUrl: string, csvTexts: string[]) => {
    for (const text of csvTexts) ingestCsv(river, text);
    const mesh = await fetch(meshUrl);
    if (!mesh.ok) throw new Error(`网格请求失败 ${mesh.status}`);
    const osgb = meshUrl.includes("osgb");
    if (osgb) {
      const settings = applyRiverVisualGuess(readFusionSettings());
      settings.elevationOffsetM = Number((document.getElementById("fus-elev") as HTMLInputElement).value) || 0;
      writeFusionSettings(settings);
    }
    await useFusionMesh(await mesh.arrayBuffer(), meshUrl, osgb ? "osgb" : "heightfield");
    useFusionVideo(videoUrl, videoUrl);
    await new Promise<void>((resolve) => {
      if (fusionVideo.readyState >= 1) resolve();
      else fusionVideo.addEventListener("loadedmetadata", () => resolve(), { once: true });
    });
  },
  fusionDiagnostics: () => {
    const state = viewer.state();
    const box = state.bbox;
    const live = (window as unknown as { __dvpLive?: unknown }).__dvpLive ?? null;
    return {
      sceneKind: state.sceneKind,
      projectionOn: state.projectionOn,
      live,
      videoTime: state.videoTime,
      pose: state.pose,
      finite: [state.pose.x, state.pose.y, state.pose.z, state.pose.yaw, state.pose.pitch, state.pose.roll].every(Number.isFinite),
      meshClass: box
        ? classifyLoadedMesh(
          { x: box.min[0], y: box.min[1], z: box.min[2] },
          { x: box.max[0], y: box.max[1], z: box.max[2] },
        )
        : "not_loaded",
      bbox: box,
    };
  },
};
(window as unknown as { __droneApp: typeof api }).__droneApp = api;
void api.whenReady();
