import * as THREE from "three";
import type { Intrinsics } from "../math/types";
import type { PoseSample } from "../math/types";
import { cameraMatrixWorldColumnMajor } from "../math/pose";
import { projectionMatrixFromK } from "../math/projection";

export const PROJECTION_NEAR = 0.3;
export const PROJECTION_FAR = 400;

export function applyPoseToCamera(
  cam: THREE.PerspectiveCamera,
  pose: Pick<PoseSample, "x" | "y" | "z" | "yaw" | "pitch" | "roll">,
  K: Intrinsics,
  near = PROJECTION_NEAR,
  far = PROJECTION_FAR,
) {
  const world = cameraMatrixWorldColumnMajor(pose);
  cam.matrixAutoUpdate = false;
  cam.matrix.fromArray(world);
  cam.matrixWorld.fromArray(world);
  cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
  cam.matrixWorldNeedsUpdate = false;
  const P = projectionMatrixFromK(K, near, far);
  cam.projectionMatrix.fromArray(P);
  cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
  cam.near = near;
  cam.far = far;
  cam.updateMatrixWorld(true);
}
