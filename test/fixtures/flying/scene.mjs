/**
 * FS-05A — Flying SkyWake: local Three.js scene fixture (visor).
 *
 * Reproducible embedded scene: a Three.js r188 scene, a perspective camera and a
 * piece mesh. Three.js is loaded from the local package directory named by the
 * FS_THREE_PACKAGE environment variable (set by the runner); no absolute paths
 * are stored in the repo and no dependency is added to the engine.
 *
 * Instrumentation only observes: this module builds the scene graph and never
 * presses, types, focuses or moves anything.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Directory of the local three.js package (r188). Required; set by the runner. */
const PACKAGE =
  typeof process !== "undefined" && process.env?.FS_THREE_PACKAGE
    ? String(process.env.FS_THREE_PACKAGE)
    : typeof window !== "undefined" && window.FS_THREE_PACKAGE
    ? String(window.FS_THREE_PACKAGE)
    : "";

if (!PACKAGE) {
  throw new Error("FS_THREE_PACKAGE is not set: point it at the local three.js package directory");
}

const THREE = await import(pathToFileURL(join(PACKAGE, "build", "three.module.js")).href);

/** The two zones between which the arm moves the piece. */
export const ZONES = Object.freeze({
  A: { x: -2, y: 0, z: 0 },
  B: { x: 2, y: 0, z: 0 },
});

/** The piece the arm carries: a box mesh whose name is "piece", resting at A. */
export function createPiece() {
  const geometry = new THREE.BoxGeometry(0.6, 0.6, 0.6);
  const material = new THREE.MeshStandardMaterial({ color: 0x4e79a7 });
  const piece = new THREE.Mesh(geometry, material);
  piece.name = "piece";
  piece.position.set(ZONES.A.x, ZONES.A.y, ZONES.A.z);
  return piece;
}

/** Perspective camera looking at the origin. */
export function createCamera() {
  const camera = new THREE.PerspectiveCamera(75, 640 / 480, 0.1, 1000);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  return camera;
}

/** The local scene: scene, camera and the piece at zone A. */
export function createScene() {
  const scene = new THREE.Scene();
  scene.name = "fs-scene";
  const camera = createCamera();
  const piece = createPiece();
  scene.add(piece);
  return { scene, camera, piece };
}

export { THREE };
