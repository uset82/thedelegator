/**
 * FS-05C — Flying SkyWake: virtual arm fixture.
 *
 * Virtual arm that carries the scene's piece between zones A and B and opens /
 * closes its gripper. It only transforms the scene graph; it never presses,
 * types, focuses or moves anything. Instrumentation only observes.
 */
import { ZONES } from "./scene.mjs";

/** Gripper states. */
export const GRIPPER_OPEN = true;
export const GRIPPER_CLOSED = false;

/** A virtual arm: current zone, gripper state and the piece it holds (if any). */
export function createArm() {
  return {
    zone: "A",
    gripper: GRIPPER_OPEN,
    holding: null,
  };
}

/** Move the arm to a zone ("A" or "B"). */
export function moveTo(arm, zone) {
  if (!(zone in ZONES)) throw new Error(`unknown zone: ${zone}`);
  arm.zone = zone;
  return arm;
}

/** Close the gripper on the piece at the arm's current zone. */
export function closeGripper(arm, piece) {
  if (piece.parent === null) throw new Error("the piece is not in the scene");
  arm.gripper = GRIPPER_CLOSED;
  arm.holding = piece;
  return arm;
}

/** Open the gripper, releasing any held piece where it rests. */
export function openGripper(arm) {
  arm.gripper = GRIPPER_OPEN;
  arm.holding = null;
  return arm;
}

/** Apply the arm state to the piece: it rests at the arm's zone and moves with
 * the arm while the gripper is closed. */
export function applyArm(arm, piece) {
  const zone = ZONES[arm.zone];
  piece.position.set(zone.x, zone.y, zone.z);
  return piece;
}
