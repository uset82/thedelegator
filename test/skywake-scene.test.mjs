/**
 * FS-05A / FS-05C — Flying SkyWake: scene and arm fixtures.
 *
 * Observation only: these tests build the local Three.js scene and drive the
 * virtual arm. They never press, type, focus or move anything and touch no
 * window. Skipped when FS_THREE_PACKAGE is not set (the local three.js package
 * directory, set by the runner).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync } from "node:fs";

const PACKAGE = process.env.FS_THREE_PACKAGE ?? "";

/** The local three.js package (r188), loaded only when the runner set FS_THREE_PACKAGE. */
let sceneMod;
let armMod;
let THREE;
if (PACKAGE !== "" && existsSync(join(PACKAGE, "build", "three.module.js"))) {
  sceneMod = await import("./fixtures/flying/scene.mjs");
  armMod = await import("./fixtures/flying/arm.mjs");
  THREE = await sceneMod.loadThree(PACKAGE);
}

const { createScene, ZONES } = sceneMod ?? {};
const {
  createArm,
  moveTo,
  closeGripper,
  openGripper,
  applyArm,
  GRIPPER_OPEN,
  GRIPPER_CLOSED,
} = armMod ?? {};

function skipUnless(t) {
  if (!sceneMod) {
    t.skip("FS_THREE_PACKAGE points at a local three.js package with build/three.module.js");
    return true;
  }
  return false;
}

function near(p, x, y, z, msg = "", eps = 1e-6) {
  assert.ok(
    Math.abs(p.x - x) < eps && Math.abs(p.y - y) < eps && Math.abs(p.z - z) < eps,
    msg || `position ${p.x},${p.y},${p.z} is not ${x},${y},${z}`,
  );
}

test("FS-05A scene is reproducible: camera, scene and piece at zone A", (t) => {
  if (skipUnless(t)) return;
  const first = createScene(THREE);
  const second = createScene(THREE);
  assert.ok(first.scene instanceof first.scene.constructor, "scene exists");
  assert.ok(first.camera instanceof first.camera.constructor, "camera exists");
  assert.equal(first.camera.fov, 75);
  const names = first.scene.children.map((c) => c.name);
  assert.ok(names.includes("piece"), "the piece is in the scene");
  assert.equal(names.filter((n) => n === "piece").length, 1, "exactly one piece in the scene");
  assert.ok(first.scene.children.some((c) => c.type === "AmbientLight"), "ambient light present");
  assert.ok(first.scene.children.some((c) => c.type === "DirectionalLight"), "directional light present");
  near(first.piece.position, ZONES.A.x, ZONES.A.y, ZONES.A.z, "piece starts at zone A");
  assert.equal(second.piece.position.x, ZONES.A.x, "rebuilding the scene reproduces the same piece position");
});

test("FS-05C transformation: the arm carries the piece from A to B", (t) => {
  if (skipUnless(t)) return;
  const { scene, piece } = createScene(THREE);
  const arm = createArm();
  assert.equal(arm.zone, "A");
  assert.equal(arm.gripper, GRIPPER_OPEN);
  assert.equal(arm.holding, null);
  closeGripper(arm, piece);
  assert.equal(arm.gripper, GRIPPER_CLOSED);
  assert.equal(arm.holding, piece);
  moveTo(arm, "B");
  assert.equal(arm.zone, "B");
  applyArm(arm, piece);
  near(piece.position, ZONES.B.x, ZONES.B.y, ZONES.B.z, "piece rests at zone B after the transformation");
  assert.equal(scene.children.indexOf(piece) >= 0, true, "piece stays in the scene");
});

test("FS-05C open gripper at B: gripper open, piece stays at B", (t) => {
  if (skipUnless(t)) return;
  const { piece } = createScene(THREE);
  const arm = createArm();
  closeGripper(arm, piece);
  moveTo(arm, "B");
  applyArm(arm, piece);
  openGripper(arm);
  assert.equal(arm.gripper, GRIPPER_OPEN, "gripper is open");
  assert.equal(arm.holding, null, "nothing is held");
  near(piece.position, ZONES.B.x, ZONES.B.y, ZONES.B.z, "piece stays at zone B when the gripper opens");
});

test("FS-05C interruption: closing, moving back to A and applying returns the piece to A", (t) => {
  if (skipUnless(t)) return;
  const { piece } = createScene(THREE);
  const arm = createArm();
  closeGripper(arm, piece);
  moveTo(arm, "B");
  applyArm(arm, piece);
  near(piece.position, ZONES.B.x, ZONES.B.y, ZONES.B.z);
  // Interruption: go back to A and re-apply.
  moveTo(arm, "A");
  applyArm(arm, piece);
  near(piece.position, ZONES.A.x, ZONES.A.y, ZONES.A.z, "piece is back at zone A after interruption");
});

test("FS-05C guards: unknown zone throws and closing a closed gripper is idempotent", (t) => {
  if (skipUnless(t)) return;
  const { piece } = createScene(THREE);
  const arm = createArm();
  assert.throws(() => moveTo(arm, "C"), /unknown zone/);
  assert.throws(() => moveTo(arm, ""), /unknown zone/);
  closeGripper(arm, piece);
  closeGripper(arm, piece);
  assert.equal(arm.gripper, GRIPPER_CLOSED);
  assert.equal(arm.holding, piece);
});
