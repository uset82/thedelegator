/**
 * FS-05A — Flying SkyWake: local Three.js scene fixture (visor).
 *
 * Reproducible embedded scene: Three.js r188, a perspective camera, lighting, and a
 * piece mesh named "piece" that the virtual arm moves between zones A and B.
 *
 * Environment: FS_THREE_PACKAGE names the local three.js package directory
 * (r188) — set by the runner. In Node it is a file path; in a browser it is an
 * HTTP base URL served by the runner's loopback server on a port outside
 * 4141..4160. No absolute paths are stored in the repo; no node:* builtin is
 * imported at module level, so the same file loads in Node unit tests and in a
 * browser tab.
 *
 * Instrumentation only observes: pointer handlers react to user gestures and
 * never press, type, focus or move anything themselves.
 */

export const ZONES = Object.freeze({
  A: { x: -2, y: 0, z: 0 },
  B: { x: 2, y: 0, z: 0 },
});

export const GRIPPER_OPEN = true;
export const GRIPPER_CLOSED = false;

let _three = null;
let _threeLoading = null;
let _packageBase = "";

/** Load Three.js from the local package: a file path in Node, an HTTP URL in a browser. */
export async function loadThree(packageDir) {
  if (_three) return _three;
  if (_threeLoading) return _threeLoading;
  _packageBase = String(packageDir ?? "").replace(/\/+$/, "");
  const url =
    typeof window !== "undefined" && window.location && window.location.protocol.startsWith("http")
      ? `${_packageBase}/build/three.module.js`
      : null;
  if (url) {
    _threeLoading = import(url);
  } else {
    const { pathToFileURL } = await import("node:url");
    const { join } = await import("node:path");
    _threeLoading = import(pathToFileURL(join(_packageBase, "build", "three.module.js")).href);
  }
  _three = await _threeLoading;
  return _three;
}

/** The piece the arm carries: a box mesh named "piece", resting at zone A. */
export function createPiece(THREE) {
  const geometry = new THREE.BoxGeometry(0.6, 0.6, 0.6);
  const material = new THREE.MeshStandardMaterial({ color: 0x4e79a7 });
  const piece = new THREE.Mesh(geometry, material);
  piece.name = "piece";
  piece.position.set(ZONES.A.x, ZONES.A.y, ZONES.A.z);
  return piece;
}

/** Perspective camera looking at the origin. */
export function createCamera(THREE, aspect = 640 / 480) {
  const camera = new THREE.PerspectiveCamera(75, aspect, 0.1, 1000);
  camera.position.set(0, 0, 5);
  camera.lookAt(0, 0, 0);
  return camera;
}

/** The local scene: scene, camera and the piece at zone A, with lighting. */
export function createScene(THREE) {
  const scene = new THREE.Scene();
  scene.name = "fs-scene";
  scene.add(new THREE.AmbientLight(0x404040, 1));
  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.position.set(2, 4, 3);
  scene.add(light);
  const camera = createCamera(THREE);
  const piece = createPiece(THREE);
  scene.add(piece);
  return { scene, camera, piece };
}

/** Browser-only: renderer, OrbitControls (orbit, zoom, drag/pan) and pointer
 *  handlers (selection on click, move the piece between zones A and B on
 *  double click, toggling the gripper). Never initiates input of its own. */
export async function createBrowserScene({ container, packageDir } = {}) {
  if (!container) throw new Error("createBrowserScene needs a container element");
  const THREE = await loadThree(packageDir);
  const { OrbitControls } = await import(`${_packageBase}/examples/jsm/controls/OrbitControls.js`);

  const canvas = document.createElement("canvas");
  canvas.id = "fs-scene";
  container.appendChild(canvas);

  const status = document.createElement("div");
  status.id = "fs-status";
  status.style =
    "position:absolute;left:10px;top:10px;color:#fff;font:14px sans-serif;" +
    "background:rgba(0,0,0,0.5);padding:6px 10px;border-radius:4px;pointer-events:none;user-select:none;";
  container.appendChild(status);

  const width = container.clientWidth || 640;
  const height = container.clientHeight || 480;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const { scene, camera, piece } = createScene(THREE);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let zone = "A";
  let gripperOpen = true;

  function updatePiece() {
    piece.position.set(ZONES[zone].x, ZONES[zone].y, ZONES[zone].z);
    piece.material.emissive.setHex(gripperOpen ? 0x000000 : 0x222200);
    status.textContent = `Zone: ${zone} · Gripper: ${gripperOpen ? "open" : "closed"}`;
  }
  updatePiece();

  function hit(event) {
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    return raycaster.intersectObject(piece, true);
  }

  canvas.addEventListener("pointerdown", (event) => {
    const hits = hit(event);
    if (hits.length) {
      piece.material.emissive.setHex(0x333333);
    } else {
      piece.material.emissive.setHex(gripperOpen ? 0x000000 : 0x222200);
    }
  });

  canvas.addEventListener("dblclick", (event) => {
    if (!hit(event).length) return;
    zone = zone === "A" ? "B" : "A";
    gripperOpen = !gripperOpen;
    updatePiece();
  });

  window.addEventListener("resize", () => {
    const w = container.clientWidth || 640;
    const h = container.clientHeight || 480;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });

  function animate() {
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(animate);
  }
  animate();
}

if (typeof window !== "undefined" && document) {
  (async () => {
    try {
      await createBrowserScene({ container: document.body, packageDir: window.FS_THREE_PACKAGE || "" });
    } catch (err) {
      console.error("FS-05A scene failed to start:", err);
    }
  })();
}
