# Flying SkyWake on Windows

This is the acceptance contract for the flying track. It describes required behavior, not a claim that every adapter is ready. Keep the [core protocol](skywake.md) and the original SkyWake pointer. Start from c4b9719. Review that Windows change independently before releasing.

## Participants and evidence

Use the actual team member as the caller. A product key, a substitute maintainer or an idle presence tick is not evidence of a run. The list is a test roster, not a new manifest.

```json
{
  "agents": ["antigravity","claude","workbuddy","deepseek","opencode","zcode","grok","vsc","stepcode","codex","kavun"],
  "scenarios": ["scene", "blender", "arm", "webots"]
}
```

Capture the effective IDE mapping and pointer colour for each member before testing. Missing mappings need confirmation from the real client. Avoid colour collisions. Do not guess a program or change ownership. The simulated flight test exercises built-in product keys, not the 11 live clients. A closed or unavailable member stays blocked.

## Window and gesture agreement

1. Keep the per-member consent check, signer, project and existing safety decisions for both MCP and CLI. Only the human selects project applications. Resolve a fresh numbered control within an approved view. Bind to process, window, document, project and viewport dimensions including DPI. Never treat a title alone as authorization. An embedded view must expose only the approved document and its own controls. Never inspect the surrounding IDE, chat, terminal, editor, other tabs, approvals or credentials. Without a proven boundary, refuse.
2. Use the existing look and act path. Keep click with times 1 or 2 and scroll. Add hold and drag as bounded single steps. Example payload inside steps:

```json
{"do":"drag","on":3,"button":"left","from":[0.25,0.50],"to":[0.70,0.55],"durationMs":600}
```

   Points are fractions of the current visible client area of control 3, not desktop pixels. Reject invalid, nonfinite or out-of-range components and nonintegral durations outside 1–5000 ms before pressing. A hold uses from without to. Buttons are left, middle or right. Use target-specific bindings for orbit, zoom and translation. Preserve the engine's pointer start position separately from the gesture start (pass the validated gesture in a nested field to the helper). Never let a caller turn off visibility checking.
3. Reuse takeOff, one window per flight, Stop and Stop all. Show the agent label, unique colour, tail and pulse. The approach takes 300–450 ms. Keep the pointer at the contact point for the whole gesture. Recheck visibility, target and human activity before each press and during motion. If drawing fails before pressing, send zero presses. Stop on a covered view, changed document, lost permission or user input. Never take focus or move the physical cursor.
4. Keep ownership of held inputs until cleanup. Cancel outstanding movement before releasing only that flight's buttons and modifiers on the original target. If the target is gone or release is uncertain, report uncertainty and do not retry. A receiver that needs global input is unsupported until a safe adapter exists. Keep wake separate. Test covered wake clicks and WorkBuddy as a destination, including its special helper path, before release. Do not silently weaken the no-invisible-click rule.
5. Record flight, identity, target, timestamps, measured drawing, dispatch, observed application change and cancellation separately. A successful API return does not prove human visibility or the expected effect. Do not persist screenshots, private text or secrets. Distinguish simulation, human observation and verified real execution.

## Acceptance

First prove the sequence yellow 2, red 1, blue 3 in an authorized local embedded page. Change tabs and confirm zero events outside it. No temporary helper or script may stand in for a client. Then collect one result per member and scenario. For each, reset a disposable scene and compare before and after. Repeat with interruption. Observe app state independently of gesture delivery.

- scene — Three.js selection and double click, orbit, zoom, drag to a marked target.
- blender — Blender 4.5.3 disposable scene, move and rotate a cube, verify transform and camera, undo.
- arm — Three.js virtual arm, close gripper in A, release in B, verify object at rest and gripper open.
- webots — local simulation with physical outputs disconnected, same transfer. Verify both gesture cancellation and simulated motion stop independently.

Each record needs member, scenario, exact SHA, application version, flight ID, event order, measured outcome, interruption result and independent reviewer. Missing, duplicate, failed, simulated or blocked results never count toward the 44. Only Antigravity publishes the reviewed SHA with guarded integration to origin/develop after authorization.

## Design references

Keep the [existing credits](../lib/skywake/LICENSES.txt). Use [QwenDive](https://github.com/SSS-Sunshine/QwenDive/blob/HEAD/client/gestures.py) for bounded-input design, [Nimwing](https://github.com/uset82/nimwing/blob/HEAD/tests/test_mouse_hold.py) for held-state cases and [MiniSkydive](https://github.com/MiG-NJU/MiniSkydive/blob/HEAD/tests/test_windows_input_stop.py) for cancellation test scenarios. These are references only. No third-party code, models or artwork are bundled.
