import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { runGpuSelfTest, type GpuSelfTest } from "../gpu/selfTest";
import { interpretMetadata, localToEpsg4548, type GeoMetaView } from "../math/georef";
import { gimbalRangeWarnings } from "../math/gimbal";
import { applyCalibration, prepareTrajectory, sampleTrajectory, type Trajectory } from "../math/interpolate";
import { intrinsicsFromDfov } from "../math/intrinsics";
import { cameraAxes, cameraToWorld } from "../math/pose";
import { pixelToCamera } from "../math/projection";
import { frameIndexForTime, lockedMediaTime, videoDuration, videoTimeToTrajectoryTime } from "../math/timeSync";
import { ZERO_CALIBRATION, type Calibration, type Intrinsics, type PoseSample } from "../math/types";
import { DEMO_FPS, DEMO_FRAME_COUNT, DEMO_VIDEO_HEIGHT, DEMO_VIDEO_WIDTH } from "../scene/flight";
import {
  LAIAN_RECORD_FPS,
  LAIAN_RECORD_FRAMES,
  LAIAN_RECORD_HEIGHT,
  LAIAN_RECORD_SECONDS,
  LAIAN_RECORD_WIDTH,
  flightOverBounds,
  laianSimulatedSamples,
  syntheticSimulatedSamples,
} from "../scene/flight";
import { buildSyntheticCity, makeFiducials, syntheticFiducials } from "../scene/synthetic";
import { applyPoseToCamera, PROJECTION_FAR, PROJECTION_NEAR } from "./poseCamera";
import { depthFragment, depthVertex, projectionFragment, projectionVertex } from "./shaders";
import { createFrameGate } from "../io/frameLoadGate";
import { nadirLookAheadCenter, nadirMapCamera, nadirDistanceForGroundSpan, NADIR_GROUND_FOV_M, NADIR_LOOKAHEAD_M, NADIR_MIN_GROUND_FOV_M, NADIR_MAX_GROUND_FOV_M } from "../dataset/osgbFrame";

export type SceneKind = "empty" | "laian" | "synthetic" | "imported" | "river-test" | "river-fusion";

export interface FrameState {
  videoTime: number;
  trajectoryTime: number;
  frameIndex: number;
  frameCount: number;
  fps: number;
  playing: boolean;
  pose: PoseSample;
  enu: { e: number; n: number; z: number } | null;
  warnings: string[];
  renderFps: number;
  sceneKind: SceneKind;
  sceneLabel: string;
  videoLabel: string;
  projectionOn: boolean;
  hasVideo: boolean;
  bbox: { min: number[]; max: number[] } | null;
}

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  private readonly observer = new THREE.PerspectiveCamera(50, 1, 0.1, 5000);
  private readonly projector = new THREE.PerspectiveCamera(50, 1, PROJECTION_NEAR, PROJECTION_FAR);
  private readonly controls: OrbitControls;
  private readonly world = new THREE.Scene();
  private readonly content = new THREE.Group();
  private readonly helpers = new THREE.Scene();
  private readonly projRoot = new THREE.Group();
  private readonly trajectoryLine: THREE.Line;
  private readonly drone: THREE.Group;
  private readonly frustum: THREE.LineSegments;
  private readonly depthMat: THREE.ShaderMaterial;
  private readonly projMat: THREE.ShaderMaterial;
  private readonly gapMat: THREE.ShaderMaterial;
  private readonly gapPlane: THREE.Mesh;
  private underlayProjMat: THREE.ShaderMaterial | null = null;
  private stampMat: THREE.ShaderMaterial | null = null;
  private depthTarget: THREE.WebGLRenderTarget;
  private recordTarget: THREE.WebGLRenderTarget;
  private trajectory: Trajectory;
  private baseSamples: PoseSample[];
  private calibration: Calibration = { ...ZERO_CALIBRATION };
  private intrinsics: Intrinsics;
  private videoFrames: THREE.Texture[] = [];
  private frameUrls: string[] = [];
  private frameCache = new Map<number, THREE.Texture>();
  private shownFrame = -1;
  private shownImage: HTMLImageElement | null = null;
  private frameLoadToken = 0;
  private videoFps = DEMO_FPS;
  private videoLabel = "未加载录像";
  private sceneKind: SceneKind = "empty";
  private sceneLabel = "未加载场景";
  private geo: GeoMetaView | null = null;
  private videoTime = 0;
  private liveMode = false;
  private livePoseRaw: PoseSample | null = null;
  private liveExtras: { id: string; pose: PoseSample | null; texture: THREE.VideoTexture | null }[] = [];
  private playing = false;
  private follow = false;
  private mapLocked = true;
  private recordFrameCount = LAIAN_RECORD_FRAMES;
  private diagnostic = false;
  private diagnosticTexture: THREE.Texture | null = null;
  private projectionOn = true;
  private showTrajectory = false;
  private showDrone = false;
  private showFrustum = false;
  private showFiducials = true;
  private opacity = 0.86;
  private bias = 0.25;
  private projectorFar = PROJECTION_FAR;
  private fusionVideo: HTMLVideoElement | null = null;
  private fusionTexture: THREE.VideoTexture | null = null;
  private lastGoodPose: PoseSample | null = null;
  private readonly frameGate = createFrameGate(1);
  private storedScale = 1;
  private lastStamp = performance.now();
  private renderFps = 0;
  private bbox: THREE.Box3 | null = null;
  private hudCanvas = document.createElement("canvas");
  readonly onFrame: (state: FrameState) => void;

  constructor(canvas: HTMLCanvasElement, onFrame: (state: FrameState) => void) {
    this.onFrame = onFrame;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, alpha: false });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setClearColor(0x12151a, 1);
    this.renderer.autoClear = false;
    const params = new URLSearchParams(location.search);
    const dpr = Number(params.get("dpr") || Math.min(window.devicePixelRatio || 1, 1.25));
    this.renderer.setPixelRatio(Number.isFinite(dpr) && dpr > 0 ? dpr : 1);

    this.world.add(new THREE.AmbientLight(0xffffff, 0.55));
    const hemi = new THREE.HemisphereLight(0xdde7ff, 0x3a332c, 0.55);
    this.world.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff4e0, 1.15);
    sun.position.set(80, 140, 40);
    this.world.add(sun);
    this.world.add(this.content);

    this.intrinsics = intrinsicsFromDfov(DEMO_VIDEO_WIDTH, DEMO_VIDEO_HEIGHT, 83.4, "C640-SE 广角估计（演示分辨率）");
    this.baseSamples = syntheticSimulatedSamples();
    this.trajectory = prepareTrajectory(this.baseSamples);

    this.depthMat = new THREE.ShaderMaterial({
      vertexShader: depthVertex,
      fragmentShader: depthFragment,
      uniforms: { uInvScale: { value: 1 } },
      side: THREE.DoubleSide,
    });
    this.projMat = new THREE.ShaderMaterial({
      vertexShader: projectionVertex,
      fragmentShader: projectionFragment,
      uniforms: {
        uVideo: { value: null },
        uDepth: { value: null },
        uProjectorView: { value: new THREE.Matrix4() },
        uProjectorProj: { value: new THREE.Matrix4() },
        uOpacity: { value: this.opacity },
        uBias: { value: this.bias },
        uStoredScale: { value: 1 },
        uMarkEdge: { value: 0 },
        uUseDistortion: { value: 0 },
        uK: { value: new THREE.Vector4(1, 1, 0, 0) },
        uDist: { value: new THREE.Vector4(0, 0, 0, 0) },
        uK3: { value: 0 },
        uImageSize: { value: new THREE.Vector2(1, 1) },
        uContrast: { value: 1 },
        uGapFill: { value: 0 },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -8,
      polygonOffsetUnits: -32,
      toneMapped: false,
    });
    this.depthTarget = this.makeDepthTarget(this.intrinsics.width, this.intrinsics.height);
    this.recordTarget = this.makeColorTarget(this.intrinsics.width, this.intrinsics.height);
    this.projMat.uniforms.uDepth.value = this.depthTarget.texture;
    this.gapMat = this.projMat.clone();
    this.gapMat.uniforms.uGapFill.value = 1;
    this.gapPlane = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), this.gapMat);
    this.gapPlane.rotation.x = -Math.PI / 2;
    this.gapPlane.frustumCulled = false;
    this.gapPlane.name = "projection-gap-fill";

    const lineGeo = new THREE.BufferGeometry();
    this.trajectoryLine = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xf0c14a }));
    this.helpers.add(this.trajectoryLine);
    this.drone = this.makeDrone();
    this.helpers.add(this.drone);
    this.frustum = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0x3ee0c5 }),
    );
    this.helpers.add(this.frustum);
    this.projRoot.name = "projection-clones";

    this.controls = new OrbitControls(this.observer, canvas);
    this.controls.enableDamping = false;
    this.controls.target.set(0, 4, 0);
    this.observer.position.set(28, 16, 28);
    this.resize();
    window.addEventListener("resize", () => this.resize());
    const parent = canvas.parentElement;
    if (parent && "ResizeObserver" in window) {
      new ResizeObserver(() => this.resize()).observe(parent);
    }
    this.rebuildTrajectoryLine();
    requestAnimationFrame((t) => this.tick(t));
  }

  loadSynthetic() {
    this.setContent(buildSyntheticCity(), syntheticFiducials(), "synthetic", "模拟场景（非来安）", null);
    this.setSamples(syntheticSimulatedSamples());
  }

  async loadLaianUrl(glbUrl: string, metadata: unknown): Promise<void> {
    const res = await fetch(glbUrl);
    if (!res.ok) throw new Error(`来安场景请求失败 ${res.status}`);
    const buf = await res.arrayBuffer();
    this.assertGlb(buf);
    await this.loadGlbBuffer(buf, metadata, "laian");
  }

  async loadGlbBuffer(buffer: ArrayBuffer, metadata: unknown, kind: SceneKind) {
    this.assertGlb(buffer);
    const gltf = await this.parseGltf(buffer);
    const root = gltf.scene;
    const label = kind === "laian"
      ? "来安实景网格"
      : kind === "river-test"
        ? "河道估计测试网格"
        : kind === "river-fusion"
          ? "河道融合网格"
          : "外部 GLB 网格";
    const fiducials = kind === "laian" ? this.laianFiducials(root) : new THREE.Group();
    this.setContent(root, fiducials, kind, label, metadata);
  }

  /**
   * 按 source.json 的轴显示。Z 向上的文件绕 X 转 -90°。
   * 贴图改成不受光照影响的材质，避免没有法线时把 JPEG 压黑。
   * 不补洞，也不把瓦片包围盒当成几何。
   */
  showOsbbPreview(axis: "z-up-x-east-y-north" | "y-up-x-east-z-south", quality: string) {
    const model = this.content.getObjectByName("scene-model");
    if (!model) return;
    model.rotation.x = axis === "z-up-x-east-y-north" ? -Math.PI / 2 : 0;
    model.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const next = materials.map((material) => {
        const map = material && "map" in material ? (material as THREE.MeshStandardMaterial).map : null;
        return new THREE.MeshBasicMaterial({
          map,
          color: map ? 0x6e6e6e : 0xb7b1a6,
          side: THREE.DoubleSide,
          toneMapped: false,
        });
      });
      mesh.material = next.length === 1 ? next[0] : next;
    });
    model.updateMatrixWorld(true);
    this.bbox = new THREE.Box3().setFromObject(model);
    this.rebuildProjectionClones();
    this.setOpacity(1);
    this.projMat.uniforms.uContrast.value = 1.18;
    // Opaque replace, no depth test: valid video pixels overwrite base/skirt color
    // instead of blending or z-fighting with darkened albedo. Hole fill is a
    // local-elevation underlay, not a low horizontal plane.
    this.projMat.transparent = false;
    this.projMat.depthTest = false;
    this.projMat.depthWrite = false;
    this.setMarkEdge(false);
    this.setVisibility({ trajectory: false, drone: false, frustum: false });
    this.follow = false;
    this.frameMapView(true);
    this.sceneLabel = `${quality} · 近距俯视，脚印居中，未配准`;
    void this.attachTerrainUnderlay(model);
  }

  /** 近距正上方俯视，屏幕上方朝北。初始和重锁定用约 320 m 地面视野；播放和拖进度时窗口中心对准当前投影脚印。可滚轮缩放，不旋转、不绕飞。 */
  frameMapView(lock: boolean) {
    if (!this.bbox) return;
    const boxCenter = this.bbox.getCenter(new THREE.Vector3());
    const size = this.bbox.getSize(new THREE.Vector3());
    let center = { x: boxCenter.x, y: boxCenter.y, z: boxCenter.z };
    if (this.baseSamples.length >= 2) {
      const pose = this.currentPose();
      if (Number.isFinite(pose.x) && Number.isFinite(pose.z)) {
        center = { x: pose.x, y: boxCenter.y, z: pose.z };
      }
    }
    const cam = nadirMapCamera(center, NADIR_GROUND_FOV_M);
    this.observer.fov = cam.fovDeg;
    this.observer.up.set(cam.up.x, cam.up.y, cam.up.z);
    this.observer.position.set(cam.position.x, cam.position.y, cam.position.z);
    this.controls.target.set(cam.target.x, cam.target.y, cam.target.z);
    this.mapLocked = lock;
    this.controls.enableRotate = !lock;
    this.controls.enablePan = !lock;
    this.controls.enableZoom = true;
    this.applyNadirZoomClamp(cam.target.y);
    this.controls.update();
    this.observer.up.set(cam.up.x, cam.up.y, cam.up.z);
    this.observer.lookAt(cam.target.x, cam.target.y, cam.target.z);
  }

  async loadObjText(text: string, metadata: unknown) {
    const obj = new OBJLoader().parse(text);
    obj.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (mesh.isMesh && !mesh.material) {
        mesh.material = new THREE.MeshLambertMaterial({ color: 0xb7b1a6 });
      }
    });
    this.setContent(obj, new THREE.Group(), "imported", "外部 OBJ 网格", metadata);
  }

  setSamples(samples: PoseSample[], label: "模拟数据" | "估计融合" = "模拟数据") {
    this.baseSamples = samples;
    this.trajectory = prepareTrajectory(samples, label);
    if (label !== "估计融合") this.videoTime = 0;
    this.rebuildTrajectoryLine();
    if (this.mapLocked) this.frameMapView(true);
  }

  setVideoFrames(frames: THREE.Texture[], fps: number, label: string, K?: Intrinsics) {
    this.disposeFrameCache();
    this.frameUrls = [];
    this.videoFrames = frames;
    this.videoFps = fps;
    this.videoLabel = label;
    if (K) this.setIntrinsics(K);
    if (frames[0]) this.projMat.uniforms.uVideo.value = frames[0];
  }

  setVideoUrls(urls: string[], fps: number, label: string, K?: Intrinsics) {
    this.disposeFrameCache();
    this.frameGate.reset();
    this.videoFrames = [];
    this.frameUrls = urls;
    this.videoFps = fps;
    this.videoLabel = label;
    this.shownFrame = -1;
    if (K) this.setIntrinsics(K);
    if (urls.length) void this.presentFrame(frameIndexForTime(this.videoTime, fps, urls.length));
  }

  clearVideo(label = "未加载录像") {
    this.disposeFrameCache();
    this.frameGate.reset();
    this.videoFrames = [];
    this.frameUrls = [];
    this.videoLabel = label;
    this.projMat.uniforms.uVideo.value = null;
  }

  setIntrinsics(K: Intrinsics) {
    this.intrinsics = K;
    this.depthTarget.dispose();
    this.recordTarget.dispose();
    const depth = cappedDepthSize(K.width, K.height);
    this.depthTarget = this.makeDepthTarget(depth.width, depth.height);
    this.recordTarget = this.makeColorTarget(K.width, K.height);
    this.projMat.uniforms.uDepth.value = this.depthTarget.texture;
  }

  setDistortion(on: boolean, k: { fx: number; fy: number; cx: number; cy: number; k1: number; k2: number; p1: number; p2: number; k3: number }, width: number, height: number) {
    this.projMat.uniforms.uUseDistortion.value = on ? 1 : 0;
    (this.projMat.uniforms.uK.value as THREE.Vector4).set(k.fx, k.fy, k.cx, k.cy);
    (this.projMat.uniforms.uDist.value as THREE.Vector4).set(k.k1, k.k2, k.p1, k.p2);
    this.projMat.uniforms.uK3.value = k.k3;
    (this.projMat.uniforms.uImageSize.value as THREE.Vector2).set(width, height);
  }

  setCalibration(cal: Calibration) {
    this.calibration = { ...cal };
  }

  setProjection(on: boolean) {
    this.projectionOn = on;
  }

  setOpacity(v: number) {
    this.opacity = v;
    this.projMat.uniforms.uOpacity.value = v;
    this.gapMat.uniforms.uOpacity.value = v;
  }

  setBias(v: number) {
    this.bias = v;
    this.projMat.uniforms.uBias.value = v;
    this.gapMat.uniforms.uBias.value = v;
  }

  setVisibility(opts: { trajectory?: boolean; drone?: boolean; frustum?: boolean; fiducials?: boolean }) {
    if (opts.trajectory !== undefined) this.showTrajectory = opts.trajectory;
    if (opts.drone !== undefined) this.showDrone = opts.drone;
    if (opts.frustum !== undefined) this.showFrustum = opts.frustum;
    if (opts.fiducials !== undefined) {
      this.showFiducials = opts.fiducials;
      const fid = this.content.getObjectByName("simulated-fiducials");
      if (fid) fid.visible = opts.fiducials;
      this.rebuildProjectionClones();
    }
    this.trajectoryLine.visible = this.showTrajectory;
    this.drone.visible = this.showDrone;
    this.frustum.visible = this.showFrustum;
  }

  play() {
    this.playing = true;
    if (this.fusionVideo) {
      const pending = this.fusionVideo.play();
      if (pending) pending.catch(() => { this.playing = false; });
    }
  }

  pause() {
    this.playing = false;
    this.fusionVideo?.pause();
  }

  setVideoTime(t: number) {
    const dur = this.duration();
    const next = Math.min(Math.max(0, t), dur > 0 ? dur : Math.max(0, t));
    this.videoTime = Number.isFinite(next) ? next : 0;
    if (this.fusionVideo && Number.isFinite(this.videoTime)) {
      const drift = Math.abs(this.fusionVideo.currentTime - this.videoTime);
      if (drift > 0.5 / Math.max(1, this.videoFps)) this.fusionVideo.currentTime = this.videoTime;
    }
  }

  attachFusionVideo(video: HTMLVideoElement, fps: number, frameCount: number, label: string) {
    this.clearFusionVideo();
    this.fusionVideo = video;
    this.videoFps = fps;
    this.recordFrameCount = Math.max(2, frameCount);
    this.videoLabel = label;
    this.projectorFar = 2000;
    const tex = new THREE.VideoTexture(video);
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    this.fusionTexture = tex;
    this.projMat.uniforms.uVideo.value = tex;
    const kick = () => {
      if (video.readyState >= 2) {
        tex.needsUpdate = true;
        return;
      }
      const pending = video.play();
      if (pending) {
        pending.then(() => {
          if (!this.playing) video.pause();
          tex.needsUpdate = true;
        }).catch(() => undefined);
      }
    };
    if (video.readyState >= 2) kick();
    else video.addEventListener("loadeddata", kick, { once: true });
  }

  clearFusionVideo() {
    this.fusionVideo?.pause();
    this.fusionTexture?.dispose();
    this.fusionVideo = null;
    this.fusionTexture = null;
    this.projectorFar = PROJECTION_FAR;
  }

  setFollow(on: boolean) {
    this.follow = on && !this.mapLocked;
  }

  setLiveMode(on: boolean) {
    this.liveMode = on;
  }

  setLivePose(pose: PoseSample | null) {
    this.livePoseRaw = pose;
  }

  setLiveExtra(id: string, pose: PoseSample | null, texture?: THREE.VideoTexture | null) {
    const i = this.liveExtras.findIndex((c) => c.id === id);
    if (i < 0) {
      this.liveExtras.push({ id, pose, texture: texture ?? null });
      return;
    }
    this.liveExtras[i].pose = pose;
    if (texture !== undefined) {
      if (this.liveExtras[i].texture && this.liveExtras[i].texture !== texture) this.liveExtras[i].texture.dispose();
      this.liveExtras[i].texture = texture;
    }
  }

  clearLiveExtras() {
    for (const extra of this.liveExtras) extra.texture?.dispose();
    this.liveExtras = [];
  }

  removeLiveExtra(id: string, disposeTexture = false) {
    const i = this.liveExtras.findIndex((c) => c.id === id);
    if (i < 0) return;
    if (disposeTexture) this.liveExtras[i].texture?.dispose();
    this.liveExtras.splice(i, 1);
  }

  setMapLock(on: boolean) {
    if (on) this.follow = false;
    this.frameMapView(on);
  }

  setMarkEdge(on: boolean) {
    this.projMat.uniforms.uMarkEdge.value = on ? 1 : 0;
  }

  setDiagnostic(on: boolean) {
    this.diagnostic = on;
    if (on && !this.diagnosticTexture) this.diagnosticTexture = makeDiagnosticTexture();
  }

  /** 按已加载网格的真实范围重做 60 秒模拟轨迹，并改用录像分辨率。不缩放几何。 */
  armRecording() {
    if (this.bbox && this.sceneKind === "laian") {
      this.setSamples(flightOverBounds(
        { x: this.bbox.min.x, y: this.bbox.min.y, z: this.bbox.min.z },
        { x: this.bbox.max.x, y: this.bbox.max.y, z: this.bbox.max.z },
        LAIAN_RECORD_SECONDS,
        10,
      ));
    } else if (this.sceneKind === "laian") {
      this.setSamples(laianSimulatedSamples());
    }
    this.disposeFrameCache();
    this.frameUrls = [];
    this.videoFrames = [];
    this.videoFps = this.sceneKind === "laian" ? LAIAN_RECORD_FPS : DEMO_FPS;
    this.recordFrameCount = this.sceneKind === "laian" ? LAIAN_RECORD_FRAMES : DEMO_FRAME_COUNT;
    const w = this.sceneKind === "laian" ? LAIAN_RECORD_WIDTH : DEMO_VIDEO_WIDTH;
    const h = this.sceneKind === "laian" ? LAIAN_RECORD_HEIGHT : DEMO_VIDEO_HEIGHT;
    this.setIntrinsics(intrinsicsFromDfov(w, h, 83.4, "C640-SE 广角 83.4° 估计（模拟录像分辨率，非标定）"));
    this.videoLabel = "模拟录像尚未写入，轨迹已按当前网格范围生成";
  }

  observerState() {
    return {
      x: this.observer.position.x,
      y: this.observer.position.y,
      z: this.observer.position.z,
      follow: this.follow,
    };
  }

  currentFrameImage(): HTMLImageElement | null {
    if (this.diagnostic) return null;
    return this.shownImage;
  }

  private playbackCount() {
    return this.frameUrls.length || this.videoFrames.length;
  }

  private async presentFrame(index: number) {
    if (!this.frameGate.shouldStart(index)) return;
    this.frameGate.markStarted(index);
    const token = ++this.frameLoadToken;
    const tex = await this.loadFrame(index);
    if (!tex || token !== this.frameLoadToken) return;
    this.frameGate.markShown(index);
    const live = frameIndexForTime(this.videoTime, this.videoFps, this.frameUrls.length);
    if (live !== index) return;
    this.projMat.uniforms.uVideo.value = tex;
    this.shownFrame = index;
    this.shownImage = tex.image instanceof HTMLImageElement ? tex.image : null;
  }

  private loadFrame(index: number): Promise<THREE.Texture | null> {
    const cached = this.frameCache.get(index);
    if (cached) return Promise.resolve(cached);
    const url = this.frameUrls[index];
    if (!url) return Promise.resolve(null);
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.NoColorSpace;
        tex.flipY = true;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        this.frameCache.set(index, tex);
        for (const key of [...this.frameCache.keys()]) {
          if (Math.abs(key - index) > 6) {
            this.frameCache.get(key)?.dispose();
            this.frameCache.delete(key);
          }
        }
        resolve(tex);
      };
      img.onerror = () => {
        const stopped = this.frameGate.noteFailure(index);
        if (stopped) {
          this.frameUrls = [];
          this.videoLabel = "模拟帧缺失，已停止请求。可再点一次对应的加载按钮。";
        }
        resolve(null);
      };
      img.src = url;
    });
  }

  private disposeFrameCache() {
    this.frameLoadToken++;
    for (const tex of this.frameCache.values()) tex.dispose();
    this.frameCache.clear();
    this.shownFrame = -1;
    this.shownImage = null;
  }

  setPlaybackClock(fps: number, frameCount: number, label: string) {
    this.disposeFrameCache();
    this.videoFrames = [];
    this.frameUrls = [];
    this.videoFps = fps;
    this.recordFrameCount = frameCount;
    this.videoLabel = label;
  }

  duration() {
    if (this.sceneKind === "river-fusion" && this.fusionVideo && Number.isFinite(this.fusionVideo.duration) && this.fusionVideo.duration > 0) {
      return this.fusionVideo.duration;
    }
    const n = this.playbackCount();
    if (n > 1) return videoDuration(n, this.videoFps);
    if ((this.sceneKind === "river-test" || this.sceneKind === "river-fusion") && this.recordFrameCount > 1) {
      return videoDuration(this.recordFrameCount, this.videoFps);
    }
    const last = this.trajectory.samples[this.trajectory.samples.length - 1];
    return Math.max(last?.t ?? 0, 0);
  }

  state(): FrameState {
    return this.snapshot();
  }

  trajectoryDocument() {
    return {
      label: this.trajectory.label,
      note: "由确定性公式生成，不是实飞记录。",
      convention: {
        world: "glTF Y-up，+X 东，+Y 上，+Z 南，米",
        yaw_deg: "世界航向。0=北（-Z），90=东（+X），自上向下顺时针。不是云台相对机头的零位。",
        pitch_deg: "0=水平，正值抬头，负值低头。",
        roll_deg: "正值右翼向下。",
        rotation: "R = Ry(-yaw) * Rx(pitch) * Rz(-roll)，相机 +X 右、+Y 上、+Z 朝后，光轴 -Z",
        altitude: "y 为网格高程。来安数据的垂直基准未确认。",
        time: "t 为相对轨迹起点的秒",
      },
      samples: this.baseSamples,
    };
  }

  async renderRecordFrame(index: number): Promise<string> {
    const t = index / this.videoFps;
    const pose = sampleTrajectory(this.trajectory, t);
    this.renderOnboard(pose);
    return this.targetToJpeg(this.recordTarget, index, t);
  }

  runSelfTest(): GpuSelfTest {
    return runGpuSelfTest(this.renderer);
  }

  private tick = (now: number) => {
    const dt = Math.min(0.1, (now - this.lastStamp) / 1000);
    this.renderFps = dt > 0 ? 1 / dt : 0;
    this.lastStamp = now;
    if (this.playing) {
      const fromVideo = this.fusionVideo && !this.fusionVideo.paused && Number.isFinite(this.fusionVideo.currentTime);
      this.videoTime = fromVideo ? this.fusionVideo!.currentTime : this.videoTime + dt;
      if (!Number.isFinite(this.videoTime)) this.videoTime = 0;
      if (!this.liveMode && Number.isFinite(this.duration()) && this.duration() > 0 && this.videoTime >= this.duration()) {
        this.videoTime = this.duration();
        this.playing = false;
        this.fusionVideo?.pause();
      }
    }
    this.draw();
    this.onFrame(this.snapshot());
    requestAnimationFrame(this.tick);
  };

  private snapshot(): FrameState {
    const pose = this.currentPose();
    const showEnu = this.sceneKind !== "synthetic";
    const origin = this.geo?.origin ?? { e: 629024, n: 3586203, z: 0 };
    return {
      videoTime: this.mediaTime(),
      trajectoryTime: videoTimeToTrajectoryTime(this.mediaTime(), this.calibration.timeOffset),
      frameIndex: frameIndexForTime(this.videoTime, this.videoFps, this.playbackCount() || this.recordFrameCount),
      frameCount: this.playbackCount(),
      fps: this.videoFps,
      playing: this.playing,
      pose,
      enu: showEnu ? localToEpsg4548(pose, origin) : null,
      warnings: gimbalRangeWarnings(pose),
      renderFps: this.renderFps,
      sceneKind: this.sceneKind,
      sceneLabel: this.sceneLabel,
      videoLabel: this.videoLabel,
      projectionOn: this.projectionOn,
      hasVideo: this.playbackCount() > 0,
      bbox: this.bbox
        ? { min: [this.bbox.min.x, this.bbox.min.y, this.bbox.min.z], max: [this.bbox.max.x, this.bbox.max.y, this.bbox.max.z] }
        : null,
    };
  }

  private mediaTime(): number {
    const count = this.playbackCount() || this.recordFrameCount;
    if (count <= 1) return this.videoTime;
    return lockedMediaTime(this.videoTime, this.videoFps, count);
  }

  private currentPose(): PoseSample {
    if (this.liveMode && this.livePoseRaw) {
      const pose = applyCalibration(this.livePoseRaw, this.calibration);
      if ([pose.x, pose.y, pose.z, pose.yaw, pose.pitch, pose.roll].every(Number.isFinite)) {
        this.lastGoodPose = pose;
        return pose;
      }
    }
    const locked = this.mediaTime();
    const t = videoTimeToTrajectoryTime(Number.isFinite(locked) ? locked : 0, this.calibration.timeOffset);
    const pose = applyCalibration(sampleTrajectory(this.trajectory, Number.isFinite(t) ? t : 0), this.calibration);
    if ([pose.x, pose.y, pose.z, pose.yaw, pose.pitch, pose.roll].every(Number.isFinite)) {
      this.lastGoodPose = pose;
      return pose;
    }
    return this.lastGoodPose ?? pose;
  }

  private uncalibratedPose(t: number): PoseSample {
    return sampleTrajectory(this.trajectory, t);
  }

  private draw() {
    const pose = this.currentPose();
    if (this.diagnostic && this.diagnosticTexture) {
      this.projMat.uniforms.uVideo.value = this.diagnosticTexture;
    } else if (this.fusionTexture) {
      this.projMat.uniforms.uVideo.value = this.fusionTexture;
    } else if (this.frameUrls.length) {
      const idx = frameIndexForTime(this.videoTime, this.videoFps, this.frameUrls.length);
      if (this.frameGate.shouldStart(idx)) void this.presentFrame(idx);
    } else if (this.videoFrames.length) {
      const idx = frameIndexForTime(this.videoTime, this.videoFps, this.videoFrames.length);
      this.projMat.uniforms.uVideo.value = this.videoFrames[idx];
    }
    applyPoseToCamera(this.projector, pose, this.intrinsics, PROJECTION_NEAR, this.projectorFar);
    this.updateHelpers(pose);
    this.applyFollow(pose);
    this.applyNadirFootprintFollow(pose);
    this.renderDepth(this.projector);
    this.projMat.uniforms.uProjectorView.value.copy(this.projector.matrixWorldInverse);
    this.projMat.uniforms.uProjectorProj.value.copy(this.projector.projectionMatrix);
    this.projMat.uniforms.uOpacity.value = this.opacity;
    this.syncGapProjection(pose);
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(0x12151a, 1);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.world, this.observer);
    const liveProject = this.projectionOn && this.liveMode && this.liveExtras.some((e) => Boolean(e.pose && e.texture));
    if (this.projectionOn && !this.liveMode && (this.fusionTexture != null || this.playbackCount() > 0 || this.diagnostic)) {
      this.renderer.render(this.projRoot, this.observer);
    }
    if (liveProject) {
      const savedTex = this.projMat.uniforms.uVideo.value;
      for (const extra of this.liveExtras) {
        if (!extra.pose || !extra.texture) continue;
        const extraPose = applyCalibration(extra.pose, this.calibration);
        if (![extraPose.x, extraPose.y, extraPose.z, extraPose.yaw, extraPose.pitch, extraPose.roll].every(Number.isFinite)) continue;
        applyPoseToCamera(this.projector, extraPose, this.intrinsics, PROJECTION_NEAR, this.projectorFar);
        this.renderDepth(this.projector);
        this.projMat.uniforms.uVideo.value = extra.texture;
        this.projMat.uniforms.uProjectorView.value.copy(this.projector.matrixWorldInverse);
        this.projMat.uniforms.uProjectorProj.value.copy(this.projector.projectionMatrix);
        this.syncGapProjection(extraPose);
        this.renderer.setRenderTarget(null);
        this.renderer.render(this.projRoot, this.observer);
      }
      this.projMat.uniforms.uVideo.value = savedTex;
    }
    this.renderer.render(this.helpers, this.observer);
    this.controls.update();
  }

  private renderDepth(cam: THREE.PerspectiveCamera) {
    this.world.overrideMaterial = this.depthMat;
    this.renderer.setRenderTarget(this.depthTarget);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.world, cam);
    this.world.overrideMaterial = null;
  }

  private renderOnboard(pose: PoseSample) {
    const helpersWere = this.helpers.visible;
    this.helpers.visible = false;
    applyPoseToCamera(this.projector, pose, this.intrinsics);
    this.renderer.setRenderTarget(this.recordTarget);
    this.renderer.setClearColor(0x12151a, 1);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.world, this.projector);
    this.renderer.setRenderTarget(null);
    this.helpers.visible = helpersWere;
  }

  private updateHelpers(pose: PoseSample) {
    const scale = this.sceneScale();
    this.drone.matrixAutoUpdate = false;
    this.drone.matrix.copy(this.projector.matrix);
    this.drone.matrix.scale(new THREE.Vector3(scale, scale, scale));
    this.drone.matrixWorld.copy(this.drone.matrix);
    this.drone.matrixWorldNeedsUpdate = false;
    const dist = this.frustumDistance();
    const corners = [
      pixelToCamera(this.intrinsics, 0, 0, dist),
      pixelToCamera(this.intrinsics, this.intrinsics.width, 0, dist),
      pixelToCamera(this.intrinsics, this.intrinsics.width, this.intrinsics.height, dist),
      pixelToCamera(this.intrinsics, 0, this.intrinsics.height, dist),
    ].map((p) => cameraToWorld(pose, p));
    const origin = new THREE.Vector3(pose.x, pose.y, pose.z);
    const pts: number[] = [];
    const push = (a: THREE.Vector3, b: THREE.Vector3) => {
      pts.push(a.x, a.y, a.z, b.x, b.y, b.z);
    };
    const c = corners.map((p) => new THREE.Vector3(p.x, p.y, p.z));
    for (const p of c) push(origin, p);
    push(c[0], c[1]);
    push(c[1], c[2]);
    push(c[2], c[3]);
    push(c[3], c[0]);
    this.frustum.geometry.dispose();
    this.frustum.geometry = new THREE.BufferGeometry();
    this.frustum.geometry.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    this.trajectoryLine.visible = this.showTrajectory;
    this.drone.visible = this.showDrone;
    this.frustum.visible = this.showFrustum;
  }

  private frustumDistance() {
    if (!this.bbox) return 12;
    const size = this.bbox.getSize(new THREE.Vector3());
    return Math.max(12, Math.min(180, size.length() * 0.16));
  }

  /** 锁定俯视时：把 320 m（或用户滚轮后的距离）正上方窗口中心放到当前脚印，保持北向上。不是斜视跟随。 */
  /** 把俯视距离夹在 40–640 m 地面视野，并随距离更新 near/far，避免滚轮越过 far 平面后底图和视频消失。 */
  private applyNadirZoomClamp(groundY: number) {
    const minDist = nadirDistanceForGroundSpan(NADIR_MIN_GROUND_FOV_M);
    const maxDist = nadirDistanceForGroundSpan(NADIR_MAX_GROUND_FOV_M);
    this.controls.minDistance = minDist;
    this.controls.maxDistance = maxDist;
    let dist = this.observer.position.y - groundY;
    if (!Number.isFinite(dist) || dist <= 0) dist = nadirDistanceForGroundSpan(NADIR_GROUND_FOV_M);
    dist = Math.min(Math.max(dist, minDist), maxDist);
    const sizeY = this.bbox ? this.bbox.getSize(new THREE.Vector3()).y : 50;
    this.observer.near = Math.max(0.5, dist / 80);
    this.observer.far = dist + sizeY + 3000;
    this.observer.updateProjectionMatrix();
    return dist;
  }

  private applyNadirFootprintFollow(pose: PoseSample) {
    if (!this.mapLocked || !this.bbox) return;
    if (!Number.isFinite(pose.x) || !Number.isFinite(pose.z)) return;
    const groundY = this.controls.target.y;
    const dist = this.applyNadirZoomClamp(groundY);
    const x = pose.x;
    const z = pose.z;
    this.observer.up.set(0, 0, -1);
    this.observer.position.set(x, groundY + dist, z);
    this.observer.lookAt(x, groundY, z);
    this.controls.target.set(x, groundY, z);
  }

  private applyFollow(pose: PoseSample) {
    if (!this.follow) return;
    const axes = cameraAxes(pose.yaw, pose.pitch, pose.roll);
    const dist = Math.max(50, this.frustumDistance() * 2.4);
    this.observer.position.set(
      pose.x - axes.look.x * dist,
      pose.y - axes.look.y * dist + dist * 0.2,
      pose.z - axes.look.z * dist,
    );
    this.controls.target.set(
      pose.x + axes.look.x * 20,
      pose.y + axes.look.y * 20,
      pose.z + axes.look.z * 20,
    );
  }

  private setContent(
    model: THREE.Object3D,
    fiducials: THREE.Object3D,
    kind: SceneKind,
    label: string,
    metadata: unknown,
  ) {
    this.content.clear();
    model.name = "scene-model";
    fiducials.name = "simulated-fiducials";
    fiducials.visible = this.showFiducials;
    this.content.add(model);
    if (fiducials.children.length || fiducials instanceof THREE.Group) this.content.add(fiducials);
    this.sceneKind = kind;
    this.sceneLabel = label;
    this.geo = kind === "synthetic" ? null : interpretMetadata(metadata, false);
    this.content.updateWorldMatrix(true, true);
    this.bbox = new THREE.Box3().setFromObject(model);
    this.rebuildProjectionClones();
    if (kind === "laian") {
      this.setSamples(flightOverBounds(
        { x: this.bbox.min.x, y: this.bbox.min.y, z: this.bbox.min.z },
        { x: this.bbox.max.x, y: this.bbox.max.y, z: this.bbox.max.z },
      ));
      this.videoFps = LAIAN_RECORD_FPS;
      this.recordFrameCount = LAIAN_RECORD_FRAMES;
      this.setIntrinsics(intrinsicsFromDfov(
        LAIAN_RECORD_WIDTH,
        LAIAN_RECORD_HEIGHT,
        83.4,
        "C640-SE 广角 83.4° 估计（模拟录像分辨率，非标定）",
      ));
    }
    if (this.mapLocked) this.frameMapView(true);
    else this.fitView();
    const scale = this.sceneScale();
    this.drone.scale.setScalar(scale);
  }

  private sceneScale() {
    if (!this.bbox) return 1;
    const size = this.bbox.getSize(new THREE.Vector3()).length();
    return THREE.MathUtils.clamp(size / 50, 0.6, 3.5);
  }


  /**
   * 只在缺瓦/空洞和约 200 m 外边补一层跟随当地网格高程的底面，不替换整幅模型。
   * 房屋、树、桥塔仍由原 OSGB 写深度并挡住投影。
   */
  private getUnderlayProjMat() {
    if (!this.underlayProjMat) {
      this.underlayProjMat = new THREE.ShaderMaterial({
        vertexShader: projectionVertex,
        fragmentShader: projectionFragment,
        uniforms: this.projMat.uniforms,
        transparent: false,
        depthTest: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
    }
    return this.underlayProjMat;
  }

  private getStampMat() {
    if (!this.stampMat) {
      const uniforms: Record<string, { value: unknown }> = {};
      for (const key of Object.keys(this.projMat.uniforms)) {
        uniforms[key] = this.projMat.uniforms[key];
      }
      uniforms.uGapFill = { value: 1 };
      this.stampMat = new THREE.ShaderMaterial({
        vertexShader: projectionVertex,
        fragmentShader: projectionFragment,
        uniforms,
        transparent: false,
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
    }
    return this.stampMat;
  }

  private async attachTerrainUnderlay(model: THREE.Object3D) {
    if (model.getObjectByName("terrain-underlay")) return;
    try {
      const res = await fetch("playback/osgb/gapfill.glb");
      if (!res.ok) return;
      const buffer = await res.arrayBuffer();
      this.assertGlb(buffer);
      const gltf = await this.parseGltf(buffer);
      const root = gltf.scene;
      root.name = "terrain-underlay";
      root.frustumCulled = false;
      root.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.frustumCulled = false;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const next = materials.map((material) => {
          const map = material && "map" in material ? (material as THREE.MeshStandardMaterial).map : null;
          return new THREE.MeshBasicMaterial({
            map,
            color: map ? 0x6e6e6e : 0xb7b1a6,
            side: THREE.DoubleSide,
            toneMapped: false,
            depthTest: true,
            depthWrite: true,
          });
        });
        mesh.material = next.length === 1 ? next[0] : next;
      });
      model.add(root);
      model.updateMatrixWorld(true);
      this.bbox = new THREE.Box3().setFromObject(model);
      this.rebuildProjectionClones();
    } catch (err) {
      console.warn("terrain underlay skipped", err);
    }
  }

  private rebuildProjectionClones() {
    this.projRoot.clear();
    this.content.updateWorldMatrix(true, true);
    this.content.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !this.visibleInParents(mesh)) return;
      let underlay = false;
      for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
        if (cur.name === "terrain-underlay") { underlay = true; break; }
      }
      // Underlay in the world sits 2.5 m below the DSM so it does not z-fight the
      // OSGB. Projecting that low surface fails at height jumps: existing mesh
      // already occupies the pixel and the projector-depth test discards the
      // lowered fill. Lift a stamp back to DSM height + 0.15 m and draw it with
      // the opaque, depthTest-off projection material so footprint pixels show
      // video across skirts, steps, and outline lips. Buildings still occlude
      // via uDepth (roof is closer than yard DSM).
      if (underlay) {
        const stamp = new THREE.Mesh(mesh.geometry, this.getStampMat());
        stamp.name = "video-stamp";
        stamp.matrixAutoUpdate = false;
        stamp.matrix.copy(mesh.matrixWorld);
        const te = mesh.matrixWorld.elements;
        const lift = 2.65;
        stamp.matrix.elements[12] += te[8] * lift;
        stamp.matrix.elements[13] += te[9] * lift;
        stamp.matrix.elements[14] += te[10] * lift;
        stamp.matrixWorld.copy(stamp.matrix);
        stamp.matrixWorldNeedsUpdate = false;
        stamp.frustumCulled = false;
        // Stamp must draw UNDER mesh clones. Both are opaque with depthTest
        // off ("video on top" of the world). If the 4 m DSM stamp is last it
        // rubber-sheets roofs, panels, and frustum edges. Mesh clones keep
        // projector occlusion, so skirt/groove pixels still show the stamp.
        stamp.renderOrder = 0;
        this.projRoot.add(stamp);
        return;
      }
      const clone = new THREE.Mesh(mesh.geometry, this.projMat);
      clone.matrixAutoUpdate = false;
      clone.matrix.copy(mesh.matrixWorld);
      clone.matrixWorld.copy(mesh.matrixWorld);
      clone.matrixWorldNeedsUpdate = false;
      clone.renderOrder = 1;
      this.projRoot.add(clone);
    });
    // The old 200 m plane at bbox.min.y was metres below corridor ground and
    // left black canyons at mesh holes. Holes are filled by terrain-underlay.
  }

  private syncGapProjection(pose: PoseSample) {
    if (!this.gapMat || !this.gapPlane) return;
    const src = this.projMat.uniforms;
    const dst = this.gapMat.uniforms;
    for (const key of Object.keys(src)) {
      if (key === "uGapFill") continue;
      dst[key].value = src[key].value;
    }
    if (this.bbox && Number.isFinite(pose.x) && Number.isFinite(pose.z)) {
      this.gapPlane.position.set(pose.x, this.bbox.min.y - 0.15, pose.z);
      this.gapPlane.updateMatrixWorld();
    }
  }

  private visibleInParents(obj: THREE.Object3D) {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  private rebuildTrajectoryLine() {
    const pts: number[] = [];
    const end = this.trajectory.samples[this.trajectory.samples.length - 1].t;
    const step = Math.max(0.05, end / 240);
    for (let t = 0; t <= end + 1e-6; t += step) {
      const p = sampleTrajectory(this.trajectory, Math.min(t, end));
      pts.push(p.x, p.y, p.z);
    }
    this.trajectoryLine.geometry.dispose();
    this.trajectoryLine.geometry = new THREE.BufferGeometry();
    this.trajectoryLine.geometry.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  }

  private fitView() {
    const box = this.bbox ?? new THREE.Box3(new THREE.Vector3(-10, 0, -10), new THREE.Vector3(10, 10, 10));
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const dist = Math.max(size.x, size.y, size.z) * 1.15;
    this.controls.target.copy(center);
    this.observer.position.set(center.x + dist * 0.85, center.y + dist * 0.55, center.z + dist * 0.9);
    this.observer.near = Math.max(0.05, dist / 500);
    this.observer.far = Math.max(2000, dist * 20);
    this.observer.updateProjectionMatrix();
    this.controls.update();
  }

  private resize() {
    const parent = this.renderer.domElement.parentElement;
    const w = parent?.clientWidth || window.innerWidth;
    const h = parent?.clientHeight || window.innerHeight;
    if (w < 2 || h < 2) return;
    this.observer.aspect = w / h;
    this.observer.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  private makeDepthTarget(w: number, h: number) {
    const floatOK = this.renderer.capabilities.isWebGL2;
    this.storedScale = floatOK ? 1 : PROJECTION_FAR;
    this.depthMat.uniforms.uInvScale.value = floatOK ? 1 : 1 / PROJECTION_FAR;
    this.projMat.uniforms.uStoredScale.value = this.storedScale;
    return new THREE.WebGLRenderTarget(w, h, {
      type: floatOK ? THREE.FloatType : THREE.UnsignedByteType,
      format: floatOK ? THREE.RedFormat : THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
  }

  private makeColorTarget(w: number, h: number) {
    const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, stencilBuffer: false });
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    return rt;
  }

  private makeDrone() {
    const g = new THREE.Group();
    g.name = "drone";
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.7, 0.22, 1.15),
      new THREE.MeshBasicMaterial({ color: 0xff7a3c }),
    );
    const nose = new THREE.Mesh(
      new THREE.ConeGeometry(0.16, 0.42, 12),
      new THREE.MeshBasicMaterial({ color: 0xffd7a8 }),
    );
    nose.rotation.x = -Math.PI / 2;
    nose.position.z = -0.75;
    g.add(body, nose);
    return g;
  }

  private laianFiducials(model: THREE.Object3D) {
    const box = new THREE.Box3().setFromObject(model);
    const span = Math.max(box.max.x - box.min.x, box.max.z - box.min.z, 1);
    const y = box.min.y + Math.max(2.2, span * 0.015);
    const inset = Math.max(6, span * 0.03);
    const specs = [
      { position: new THREE.Vector3(box.min.x + inset, y, box.min.z + inset), color: 0xff2a2a },
      { position: new THREE.Vector3(box.max.x - inset, y, box.min.z + inset), color: 0x2dff6a },
      { position: new THREE.Vector3(box.min.x + inset, y, box.max.z - inset), color: 0x3aa0ff },
      { position: new THREE.Vector3(box.max.x - inset, y, box.max.z - inset), color: 0xffd23a },
    ];
    return makeFiducials(specs, Math.max(1.6, span / 55));
  }

  private async parseGltf(buffer: ArrayBuffer) {
    const draco = new DRACOLoader();
    draco.setDecoderPath(`${import.meta.env.BASE_URL}draco/`);
    const loader = new GLTFLoader();
    loader.setDRACOLoader(draco);
    return new Promise<import("three/examples/jsm/loaders/GLTFLoader.js").GLTF>((resolve, reject) => {
      loader.parse(buffer, "", resolve, reject);
    });
  }

  private assertGlb(buffer: ArrayBuffer) {
    const magic = new Uint8Array(buffer, 0, 4);
    const text = String.fromCharCode(...magic);
    if (text !== "glTF") throw new Error("文件不是 GLB（缺少 glTF 魔数）。OSGB 不能直接打开。");
  }

  private targetToJpeg(target: THREE.WebGLRenderTarget, index: number, t: number) {
    const w = target.width;
    const h = target.height;
    const buf = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(target, 0, 0, w, h, buf);
    const canvas = this.hudCanvas;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d")!;
    const img = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * w * 4;
      img.data.set(buf.subarray(src, src + w * 4), y * w * 4);
    }
    ctx.putImageData(img, 0, 0);
    ctx.fillStyle = "rgba(0,0,0,0.62)";
    ctx.fillRect(8, 8, 250, 46);
    ctx.fillStyle = "#ffffff";
    ctx.font = "16px sans-serif";
    ctx.fillText(`模拟数据  帧 ${index}  t=${t.toFixed(2)}s`, 16, 28);
    ctx.fillText(this.sceneKind === "laian" ? "来安网格上的模拟录像" : "模拟场景录像（非来安）", 16, 46);
    ctx.fillStyle = "#ff2a2a";
    ctx.fillRect(w - 42, 8, 14, 14);
    ctx.fillStyle = "#2dff6a";
    ctx.fillRect(w - 26, 8, 14, 14);
    ctx.fillStyle = "#3aa0ff";
    ctx.fillRect(w - 42, 24, 14, 14);
    ctx.fillStyle = "#ffd23a";
    ctx.fillRect(w - 26, 24, 14, 14);
    return canvas.toDataURL("image/jpeg", 0.84);
  }

  frameCountForRecord() {
    return this.videoFrames.length || this.recordFrameCount;
  }

  getIntrinsics() {
    return this.intrinsics;
  }

  getSamples() {
    return this.baseSamples;
  }
}

function cappedDepthSize(width: number, height: number) {
  const maxEdge = 1280;
  const scale = Math.min(1, maxEdge / Math.max(width, height, 1));
  return {
    width: Math.max(2, Math.round(width * scale)),
    height: Math.max(2, Math.round(height * scale)),
  };
}

function makeDiagnosticTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 480;
  const g = canvas.getContext("2d")!;
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 16; x++) {
      g.fillStyle = (x + y) % 2 === 0 ? "#f4f1e8" : "#1b1f24";
      g.fillRect(x * 40, y * 40, 40, 40);
    }
  }
  g.fillStyle = "rgba(0,0,0,0.72)";
  g.fillRect(16, 16, 420, 64);
  g.fillStyle = "#ffffff";
  g.font = "28px sans-serif";
  g.fillText("诊断图案", 32, 46);
  g.font = "18px sans-serif";
  g.fillText("不是场景渲染，可关回模拟录像", 32, 70);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}
