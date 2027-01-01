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

/** Browser-only: renderer, inline orbit/zoom/drag controls and pointer
 *  handlers (selection on click, move the piece between zones A and B on
 *  double click, toggling the gripper). Never initiates input of its own.
 *  Imports only THREE (loaded by loadThree from a full URL), so no bare
 *  module specifier needs an importmap in a real browser.
 */
export async function createBrowserScene({ container, packageDir } = {}) {
  if (!container) throw new Error("createBrowserScene needs a container element");
  const THREE = await loadThree(packageDir);

  const canvas = document.getElementById("fs-scene") ?? document.createElement("canvas");
  if (!canvas.id) canvas.id = "fs-scene";
  if (!canvas.parentNode) container.appendChild(canvas);

  const status = document.getElementById("fs-status") ?? document.createElement("div");
  if (!status.id) status.id = "fs-status";
  status.style =
    "position:absolute;left:10px;top:10px;color:#fff;font:14px sans-serif;" +
    "background:rgba(0,0,0,0.5);padding:6px 10px;border-radius:4px;pointer-events:none;user-select:none;";
  if (!status.parentNode) container.appendChild(status);

  const width = container.clientWidth || 640;
  const height = container.clientHeight || 480;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const { scene, camera, piece } = createScene(THREE);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();

  // Minimal orbit/zoom/drag controls built on THREE only — no bare imports.
  const target = new THREE.Vector3(0, 0, 0);
  let state = null;
  const rotateSpeed = 0.002;
  const panSpeed = 0.0005;
  const zoomSpeed = 0.9;

  const rotateCamera = (deltaX, deltaY) => {
    const position = camera.position;
    const offset = position.clone().sub(target);
    const lat = Math.atan2(offset.y, Math.sqrt(offset.x * offset.x + offset.z * offset.z));
    const lon = Math.atan2(offset.x, offset.z);
    const newLat = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, lat - deltaY * rotateSpeed));
    const newLon = lon - deltaX * rotateSpeed;
    const radius = offset.length();
    offset.set(radius * Math.cos(newLat) * Math.sin(newLon), radius * Math.sin(newLat), radius * Math.cos(newLat) * Math.cos(newLon));
    position.copy(offset.add(target));
    camera.lookAt(target);
  };

  const panCamera = (deltaX, deltaY) => {
    const position = camera.position;
    const offset = position.clone().sub(target);
    const radius = offset.length();
    const lat = Math.atan2(offset.y, Math.sqrt(offset.x * offset.x + offset.z * offset.z));
    const lon = Math.atan2(offset.x, offset.z);
    const up = new THREE.Vector3(0, 1, 0);
    const forward = new THREE.Vector3(0, 0, -1).applyAxisAngle(up, lon).applyAxisAngle(new THREE.Vector3(1, 0, 0), lat);
    const right = new THREE.Vector3().crossVectors(up, forward).normalize();
    const worldForward = new THREE.Vector3().crossVectors(right, up).normalize();
    position.add(right.multiplyScalar(-deltaX * panSpeed * radius));
    position.add(worldForward.multiplyScalar(deltaY * panSpeed * radius));
    target.add(right.clone().multiplyScalar(-deltaX * panSpeed * radius));
    target.add(worldForward.clone().multiplyScalar(deltaY * panSpeed * radius));
    camera.lookAt(target);
  };

  const zoomCamera = (delta) => {
    const position = camera.position;
    const offset = position.clone().sub(target);
    const radius = Math.max(0.1, offset.length() * (1 - delta * zoomSpeed));
    offset.setLength(radius);
    position.copy(offset.add(target));
    camera.lookAt(target);
  };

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
    state = {
      button: event.button,
      startPointer: new THREE.Vector2(event.clientX, event.clientY),
    };
    canvas.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener("pointermove", (event) => {
    if (!state) return;
    const dx = (event.clientX - state.startPointer.x) / canvas.clientWidth;
    const dy = (event.clientY - state.startPointer.y) / canvas.clientHeight;
    if (state.button === 0) rotateCamera(dx, dy);
    else if (state.button === 2 || event.ctrlKey) panCamera(dx, dy);
    state.startPointer.set(event.clientX, event.clientY);
  });

  canvas.addEventListener("pointerup", (event) => {
    if (state) state = null;
    canvas.releasePointerCapture(event.pointerId);
  });

  canvas.addEventListener("pointercancel", () => { state = null; });

  canvas.addEventListener("dblclick", (event) => {
    if (!hit(event).length) return;
    zone = zone === "A" ? "B" : "A";
    gripperOpen = !gripperOpen;
    updatePiece();
  });

  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoomCamera(-event.deltaY * 0.001);
  }, { passive: false });

  window.addEventListener("resize", () => {
    const w = container.clientWidth || 640;
    const h = container.clientHeight || 480;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });

  function animate() {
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
