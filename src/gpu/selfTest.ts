import * as THREE from "three";
import { intrinsicsFromDfov } from "../math/intrinsics";
import { projectToImage } from "../math/projection";
import type { Intrinsics, PoseSample } from "../math/types";
import { applyPoseToCamera, PROJECTION_FAR, PROJECTION_NEAR } from "../render/poseCamera";
import { depthFragment, depthVertex, projectionFragment, projectionVertex } from "../render/shaders";

export interface GpuSelfTest {
  webgl2: boolean;
  depthMode: string;
  front: number[];
  backTop: number[];
  backBottom: number[];
  reprojLeftRef: number[];
  reprojLeftGot: number[];
  reprojRightRef: number[];
  reprojRightGot: number[];
  occlusionPass: boolean;
  reprojectionPass: boolean;
  notes: string[];
}

const W = 320;
const H = 240;

export function runGpuSelfTest(renderer: THREE.WebGLRenderer): GpuSelfTest {
  const notes: string[] = [];
  const prevTarget = renderer.getRenderTarget();
  const prevClear = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  const K = intrinsicsFromDfov(W, H, 83.4, "gpu-self-test");
  const result: GpuSelfTest = {
    webgl2: renderer.capabilities.isWebGL2,
    depthMode: "float",
    front: [0, 0, 0],
    backTop: [0, 0, 0],
    backBottom: [0, 0, 0],
    reprojLeftRef: [0, 0, 0],
    reprojLeftGot: [0, 0, 0],
    reprojRightRef: [0, 0, 0],
    reprojRightGot: [0, 0, 0],
    occlusionPass: false,
    reprojectionPass: false,
    notes,
  };
  try {
    const occ = renderOcclusion(renderer, K, notes);
    result.depthMode = occ.depthMode;
    result.front = occ.front;
    result.backTop = occ.backTop;
    result.backBottom = occ.backBottom;
    result.occlusionPass = isRed(occ.front) && isRed(occ.backTop) && isNeutral(occ.backBottom) && !isRed(occ.backBottom);
    if (!result.occlusionPass) {
      notes.push("遮挡自检未通过：近处墙和后墙上沿应为红色投影，后墙下沿应保持白色。");
    }
    const rep = renderReprojection(renderer, K, occ.depthMode, notes);
    result.reprojLeftRef = rep.leftRef;
    result.reprojLeftGot = rep.leftGot;
    result.reprojRightRef = rep.rightRef;
    result.reprojRightGot = rep.rightGot;
    result.reprojectionPass =
      near(rep.leftRef, rep.leftGot) &&
      near(rep.rightRef, rep.rightGot) &&
      rep.leftRef[0] > rep.leftRef[1] + 40 &&
      rep.rightRef[1] > rep.rightRef[0] + 40;
    if (!result.reprojectionPass) notes.push("重投影自检未通过：同一相机回投后左右色块应与参考帧一致。");
  } catch (err) {
    notes.push(err instanceof Error ? err.message : String(err));
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClear, prevAlpha);
  }
  return result;
}

function renderOcclusion(renderer: THREE.WebGLRenderer, K: Intrinsics, notes: string[]) {
  const drone: PoseSample = { t: 0, x: 0, y: 2, z: 12, yaw: 0, pitch: 0, roll: 0 };
  // 站在两堵墙之间看后墙。这里能看见后墙下沿，而无人机在前墙南侧，那一块被前墙挡住。
  const gap: PoseSample = { t: 0, x: 0, y: 1.5, z: -2, yaw: 0, pitch: 0, roll: 0 };
  const world = new THREE.Scene();
  const front = plane(12, 4, 0, 2);
  const back = plane(12, 10, -6, 5);
  world.add(front, back);
  world.updateMatrixWorld(true);
  const video = solidTexture("#ff0000");
  const { projScene, depthMat, projMat, depthTarget, depthMode } = buildProjection(world, video, 1, 0.2);
  const cam = new THREE.PerspectiveCamera();
  applyPoseToCamera(cam, drone, K);
  renderDepth(renderer, world, cam, depthMat, depthTarget);
  syncProjector(projMat, cam);
  const droneColor = colorRT();
  renderer.setRenderTarget(droneColor);
  renderer.setClearColor(0x101010, 1);
  renderer.clear(true, true, true);
  renderer.render(world, cam);
  renderer.render(projScene, cam);
  const droneBuf = read(renderer, droneColor);
  const gapColor = colorRT();
  const gapCam = new THREE.PerspectiveCamera();
  applyPoseToCamera(gapCam, gap, K);
  renderer.setRenderTarget(gapColor);
  renderer.setClearColor(0x101010, 1);
  renderer.clear(true, true, true);
  renderer.render(world, gapCam);
  renderer.render(projScene, gapCam);
  const gapBuf = read(renderer, gapColor);
  const picked = {
    front: pick(droneBuf, K, drone, { x: 0, y: 2, z: 0 }, notes, "前墙"),
    backTop: pick(droneBuf, K, drone, { x: 0, y: 6.6, z: -6 }, notes, "后墙上沿"),
    backBottom: pick(gapBuf, K, gap, { x: 0, y: 1.5, z: -6 }, notes, "后墙下沿"),
  };
  disposeAll(world, projScene, depthTarget, droneColor, gapColor, video);
  return { ...picked, depthMode };
}

function renderReprojection(
  renderer: THREE.WebGLRenderer,
  K: Intrinsics,
  depthMode: string,
  notes: string[],
) {
  const pose: PoseSample = { t: 0, x: 0, y: 2, z: 8, yaw: 0, pitch: 0, roll: 0 };
  const world = new THREE.Scene();
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(4, 4),
    new THREE.MeshBasicMaterial({ map: splitTexture(), toneMapped: false }),
  );
  quad.position.set(0, 2, 0);
  world.add(quad);
  world.updateMatrixWorld(true);
  const cam = new THREE.PerspectiveCamera();
  applyPoseToCamera(cam, pose, K);
  const refTarget = colorRT();
  renderer.setRenderTarget(refTarget);
  renderer.setClearColor(0x000000, 1);
  renderer.clear(true, true, true);
  renderer.render(world, cam);
  const ref = read(renderer, refTarget);
  const video = pixelsToTexture(ref, W, H);
  const built = buildProjection(world, video, 1, 0.25, depthMode === "unorm");
  renderDepth(renderer, world, cam, built.depthMat, built.depthTarget);
  const gotTarget = colorRT();
  renderer.setRenderTarget(gotTarget);
  renderer.setClearColor(0x000000, 1);
  renderer.clear(true, true, true);
  syncProjector(built.projMat, cam);
  renderer.render(built.projScene, cam);
  const got = read(renderer, gotTarget);
  const left = pick(ref, K, pose, { x: -1, y: 2, z: 0 }, notes, "左参考");
  const right = pick(ref, K, pose, { x: 1, y: 2, z: 0 }, notes, "右参考");
  const leftGot = pick(got, K, pose, { x: -1, y: 2, z: 0 }, notes, "左回投");
  const rightGot = pick(got, K, pose, { x: 1, y: 2, z: 0 }, notes, "右回投");
  disposeAll(world, built.projScene, built.depthTarget, refTarget, gotTarget, video);
  return { leftRef: left, leftGot, rightRef: right, rightGot };
}

function buildProjection(world: THREE.Scene, video: THREE.Texture, opacity: number, bias: number, unorm = false) {
  const depthMode = unorm ? "unorm" : "float";
  const invScale = depthMode === "float" ? 1 : 1 / PROJECTION_FAR;
  const storedScale = depthMode === "float" ? 1 : PROJECTION_FAR;
  const depthMat = new THREE.ShaderMaterial({
    vertexShader: depthVertex,
    fragmentShader: depthFragment,
    uniforms: { uInvScale: { value: invScale } },
    side: THREE.FrontSide,
  });
  const projMat = new THREE.ShaderMaterial({
    vertexShader: projectionVertex,
    fragmentShader: projectionFragment,
    uniforms: {
      uVideo: { value: video },
      uDepth: { value: null },
      uProjectorView: { value: new THREE.Matrix4() },
      uProjectorProj: { value: new THREE.Matrix4() },
      uOpacity: { value: opacity },
      uBias: { value: bias },
      uStoredScale: { value: storedScale },
      uMarkEdge: { value: 0 },
      uUseDistortion: { value: 0 },
      uK: { value: new THREE.Vector4(1, 1, 0, 0) },
      uDist: { value: new THREE.Vector4(0, 0, 0, 0) },
      uK3: { value: 0 },
      uImageSize: { value: new THREE.Vector2(1, 1) },
      uContrast: { value: 1 },
    },
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    toneMapped: false,
  });
  const depthTarget = new THREE.WebGLRenderTarget(W, H, {
    type: depthMode === "float" ? THREE.FloatType : THREE.UnsignedByteType,
    format: depthMode === "float" ? THREE.RedFormat : THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  projMat.uniforms.uDepth.value = depthTarget.texture;
  const projScene = new THREE.Scene();
  world.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const clone = new THREE.Mesh(mesh.geometry, projMat);
    clone.matrixAutoUpdate = false;
    clone.matrix.copy(mesh.matrixWorld);
    clone.matrixWorld.copy(mesh.matrixWorld);
    clone.matrixWorldNeedsUpdate = false;
    projScene.add(clone);
  });
  return { projScene, depthMat, projMat, depthTarget, depthMode };
}

function renderDepth(
  renderer: THREE.WebGLRenderer,
  world: THREE.Scene,
  cam: THREE.PerspectiveCamera,
  depthMat: THREE.ShaderMaterial,
  target: THREE.WebGLRenderTarget,
) {
  const prev = world.overrideMaterial;
  world.overrideMaterial = depthMat;
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, true, true);
  renderer.render(world, cam);
  world.overrideMaterial = prev;
}

function syncProjector(mat: THREE.ShaderMaterial, cam: THREE.PerspectiveCamera) {
  mat.uniforms.uProjectorView.value.copy(cam.matrixWorldInverse);
  mat.uniforms.uProjectorProj.value.copy(cam.projectionMatrix);
}

function plane(w: number, h: number, z: number, y: number) {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h),
    new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.FrontSide, toneMapped: false }),
  );
  mesh.position.set(0, y, z);
  return mesh;
}

function colorRT() {
  const rt = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    depthBuffer: true,
  });
  rt.texture.colorSpace = THREE.SRGBColorSpace;
  return rt;
}

function read(renderer: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget) {
  const buf = new Uint8Array(W * H * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf);
  return buf;
}

function pick(
  buf: Uint8Array,
  K: Intrinsics,
  pose: PoseSample,
  world: { x: number; y: number; z: number },
  notes: string[],
  label: string,
) {
  const hit = projectToImage(K, pose, world, PROJECTION_NEAR, PROJECTION_FAR);
  if (!hit || !hit.insideFrustum) {
    notes.push(`${label} 不在测试相机视锥内`);
    return [0, 0, 0];
  }
  const x = Math.min(W - 1, Math.max(0, Math.round(hit.u)));
  const yTop = Math.min(H - 1, Math.max(0, Math.round(hit.v)));
  const y = H - 1 - yTop;
  const i = (y * W + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2]];
}

function solidTexture(css: string) {
  const c = document.createElement("canvas");
  c.width = 32;
  c.height = 32;
  const g = c.getContext("2d")!;
  g.fillStyle = css;
  g.fillRect(0, 0, 32, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

function splitTexture() {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ff0000";
  g.fillRect(0, 0, 32, 64);
  g.fillStyle = "#00ff00";
  g.fillRect(32, 0, 32, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

function pixelsToTexture(buf: Uint8Array, w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const src = (h - 1 - y) * w * 4;
    img.data.set(buf.subarray(src, src + w * 4), y * w * 4);
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = true;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function isRed(c: number[]) {
  return c[0] > 180 && c[0] > c[1] + 80 && c[0] > c[2] + 80;
}

function isNeutral(c: number[]) {
  return c[0] > 180 && Math.abs(c[0] - c[1]) < 25 && Math.abs(c[1] - c[2]) < 25;
}

function near(a: number[], b: number[]) {
  return Math.abs(a[0] - b[0]) < 12 && Math.abs(a[1] - b[1]) < 12 && Math.abs(a[2] - b[2]) < 12;
}

function disposeAll(...objs: unknown[]) {
  for (const obj of objs) {
    const any = obj as { dispose?: () => void; traverse?: (fn: (o: THREE.Object3D) => void) => void };
    any.traverse?.((o) => {
      const mesh = o as THREE.Mesh;
      mesh.geometry?.dispose?.();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose?.();
    });
    any.dispose?.();
  }
}
