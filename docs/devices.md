# Work on a PC and a laptop

Pair two devices, agree on separate tasks while connected and continue the confirmed work offline. Either device can initiate a sync. Neither needs to stay online. **A lost connection never releases a task.**

Device sync exchanges reservation events, delivery and review records, and measured usage with attribution metadata. It does **not** move Git objects, files, IDE sessions, credentials or raw logs. Transfer code separately through the project's approved Git workflow. Never execute a command supplied by a peer. Derive the required tests from the trusted local plan and inspected source.

## Prepare each device

OmAI keeps the assignment bus on one trusted machine. Use the same coordinator version, checkpoint active sessions and reconcile them before pairing. Both operators pin `--authority=pc` in this example. Both machines must agree on this ID for sync. The authority issues grants and reconciles results. It can be powered off during already confirmed work. Use a stable author alias in `OMAI_DEVICE_AUTHOR` across devices. Deleting a key, ledger or peer record is not an unpairing procedure.

Use Git, Node.js 22.15+ with `node:sqlite` and the same trusted TheDelegator version on both machines. Keep a single project root per device with the same project ID, manifest and agreed Git history. Use the existing registered worktrees. A public snapshot and a private checkout can have different commit IDs even when files look alike.

Start PowerShell in the managed project's primary checkout. Resolve the CLI once per shell, adjusting the path to your trusted installation. The full command for a checkout with the CLI at its root is `node bin/delegator.mjs device status`. Choose an existing private local exchange directory outside Git and `.delegator/` on each host. Each output file needs a fresh name.

```powershell
$cli = (Resolve-Path -LiteralPath '../thedelegator/bin/delegator.mjs').Path
$exchange = (Resolve-Path -LiteralPath (Read-Host 'Private local exchange directory')).Path
```

Keep `.delegator/` private and ignored by Git. Never copy it between hosts or synchronize it with a cloud folder. Use distinct device IDs. Run each initialization command only on the machine indicated.

```powershell
# PC
node $cli device init --id=pc "--out=$exchange/pc.json"
# Laptop
node $cli device init --id=laptop "--out=$exchange/laptop.json"
```

Exchange only the two public card files. To export a fresh copy of the PC card, use `node $cli device card "--out=$exchange/pc-copy.json"`. Compare the **complete fingerprint** from the other device's own display through an independent trusted channel. A fingerprint copied from the incoming file alone proves nothing.

```powershell
# PC, after receiving laptop.json
$pin = Read-Host 'Verified laptop fingerprint'
node $cli device pair "--file=$exchange/laptop.json" "--fingerprint=$pin" --authority=pc
# Laptop, after receiving pc.json
$pin = Read-Host 'Verified PC fingerprint'
node $cli device pair "--file=$exchange/pc.json" "--fingerprint=$pin" --authority=pc
```

Stop on an unexpected fingerprint, project mismatch or existing different peer. Preserve the original identity and ledger for reconciliation.

## Exchange updates

Choose one transport each time the steps below call for a sync. Check `node $cli device status` on both machines after the exchange.

**Private LAN.** Substitute the listener's actual numeric private address and an approved unused port. Start the listener first and run the client promptly. Each listener handles one exchange. For a same-host check, use `127.0.0.1`. Keep the dashboard, MCP and chat hub local.

```powershell
# PC
node $cli device listen --host=192.168.1.20 --port=42420
# Laptop
node $cli device sync --host=192.168.1.20 --port=42420
```

**File transfer.** Export on the sender, move only the sealed file to the receiver's local staging area and import there. Repeat in reverse with a fresh filename to return votes and acknowledgments. Generate a new export after an interrupted exchange. Replaying an old envelope can fail even when its contents are unchanged.

```powershell
# Sender
node $cli device export "--out=$exchange/pc-to-laptop-01.json"
# Receiver, after transfer
node $cli device import "--file=$exchange/pc-to-laptop-01.json"
```

Large usage histories travel in pages. Repeat exchanges in both directions while either side reports `hasMore` or `ackPending`. Pending measurements can be sent again without adding the same event twice. During a partition, the [local dashboard](../README.md#project-token-dashboard) only knows the last received peer measurements. Keep each machine's native IDE logs on that machine.

## Reserve work before disconnecting

For OmAI, **issue proposals only on the canonical side**, against a real, current TheDelegator assignment. Check the authorized owner, task, branch, prerequisites, phase gates, exact base commit, write paths and local test requirements. Check for existing work on both machines. A reservation cannot create an assignment, expand a lane or approve a gate.

Prepare a private `grant.json` in the issuer's exchange directory. This fictional example illustrates the complete schema. Replace every value with verified project data. Set `prerequisitesConfirmed` to true only after the checks above.

```json
{
  "taskId": "EXAMPLE-01",
  "assignmentId": "example-assignment",
  "revision": 1,
  "deviceId": "laptop",
  "agent": "builder",
  "authorId": "author-one",
  "branch": "feature/example",
  "baseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "paths": ["src/example/**", "test/example.test.mjs"],
  "tests": ["Verify the example using the approved local test suite"],
  "prerequisitesConfirmed": true
}
```

Use repository-relative files or a directory ending in `/**`. Keep separate tasks, assignments, branches and paths for concurrent work. Use stable author IDs across IDEs and devices so that changing tools cannot disguise authorship.

1. The issuer runs `node $cli device propose "--file=$exchange/grant.json"` and syncs. The proposal counts as the first vote.
2. The other device inspects the full pending proposal, local Git base and scope. Set `$id` to the full returned `reservationId`. If `canConfirm` is true and everything matches, run `node $cli device confirm "--id=$id"`. To reject a pending proposal, the other device runs `node $cli device withdraw "--id=$id"`.
3. Sync back and verify the same confirmed reservation on both devices. Resolve conflicting proposals before starting. Repeat for each independent task needed offline. Never reserve dependent tasks whose prerequisites are still open.

For a task assigned to the second device, send its confirmation back to the proposer and return the acknowledgement. The owner can initiate a sync to the listening proposer to receive the acknowledgement in its reply. For file exchange, use a fresh envelope for each direction. Without the acknowledgement the work remains unavailable to CONTINUE.

## Continue on the assigned device

Switch to the assigned IDE's registered worktree before running `continue`, `start`, `checkpoint`, `release` or `deliver`. The first start requires a clean branch at exactly `baseSha`. Keep a private session ID for this conversation and reuse it across turns. Never post it in an issue or a handoff. The examples use the fictional grant above. You can set `OMAI_DEVICE_AUTHOR` or `DELEGATOR_DEVICE_SESSION` in the local process instead of passing `--author` or `--session`.

```powershell
Set-Location -LiteralPath (Read-Host 'Assigned IDE worktree')
$session = [guid]::NewGuid().ToString('N')  # once, only if this conversation has no session
$owner = @('--agent=builder', '--author=author-one', "--session=$session")
node $cli device continue @owner
$id = Read-Host 'Full eligible reservation ID'
node $cli device start "--id=$id" @owner
```

On each **CONTINUE**, reuse the session, check `first` and verify the task against the local plan. Pass `first.reservationId` to `start`. The shorter `first.id` is the task ID. Require a confirmed start before edits. Resume only your own working session. If no work is eligible, retain the checkpoint and report the missing prerequisite. A disconnected peer or an unknown session gives no takeover permission.

Commit only scoped work. Record a checkpoint at a clean commit. Run the approved checks against the exact delivery commit and retain commands, results and untested scope for project review.

```powershell
node $cli device checkpoint "--id=$id" @owner
# Only after every required test passed on the delivery commit
$tests = Read-Host 'Exact test command'
$untested = Read-Host 'Scope left untested'
$summary = Read-Host 'Delivery summary'
node $cli device deliver "--id=$id" @owner --result=passed "--tests=$tests" "--untested=$untested" "--summary=$summary"
```

Use `failed` or `not_run` when appropriate. After delivery, return to `device continue` for other confirmed work. Sync when connected.

**To hand off unfinished work**, checkpoint and stop editing. Only the owning session can explicitly yield with `node $cli device release "--id=$id" @owner --yielded=true`. Sync the release and follow the project's transfer rules. A successor requires the next revision, the released checkpoint as `baseSha`, both votes and inspection of the full predecessor commit. Add `"--inspected=$checkpointSha"` to the successor's start command. Quarantined late deliveries require reconciliation.

## Review after reconnecting

The independent reviewer works on the other device. Sync, obtain the exact delivered Git object through the approved channel, then check the assignment, parentage, full diff, lane and test results locally. Rerun the required tests. Verify the reviewer is independent of every author of the task, including earlier revisions. Use the current reservation ID and full 40-character delivery SHA.

```powershell
Set-Location -LiteralPath (Read-Host 'Independent reviewer IDE worktree')
$id = Read-Host 'Reviewed reservation ID'
$sha = Read-Host 'Locally verified delivery SHA'
node $cli device review "--id=$id" --agent=reviewer --author=author-two "--sha=$sha" --verdict=accepted --verified=true
```

Use `changes_requested` for a verified defect. Keep missing evidence pending. Sync the verdict. Corrections use the existing reservation, original session and a fresh tested commit. For OmAI, reconcile with the canonical delivery and independent review process, then recheck D7 and the authorized integrator's scope before any integration. Device acceptance alone grants no merge, publication or release authority.

## Reconcile an OmAI delivery

On the canonical machine the assigned issuer can use `issue ID` before proposing a reservation. The steward can publish views with `sync`. A device delivery binds a hash of the command, result, untested scope, summary and commit to the receipt. The text stays on the authoring device in `.delegator/devices/<evidenceHash>.json`. Share it through an approved private handoff. Inspect it locally. Never pipe received text into a shell.

After syncing, bring the exact commit to the assigned branch through the approved private Git process. From the author's registered IDE checkout on the canonical machine, verify the clean HEAD, assignment revision, scope, tests and result. Supply the author alias, canonical session and identical evidence. For example, a passing delivery uses this command.

```powershell
node $plan reconcile $taskId $sha passed $tests $untested $summary "--session=$session"
```

A retry reuses the delivery. The independent reviewer on the other device verifies the commit, casts a provisional device verdict and syncs it. The designated reviewer checks the canonical delivery ID, prerequisites and tests on the canonical machine before using the normal `decide` command with the matching reviewer alias and verdict. This is the formal review. Retain failed evidence and correct the original assignment. A partial sync can record the reservation before a usage write fails. Inspect both statuses and retry with a fresh envelope.

**Validation limit.** A same-host test cannot establish connectivity or permissions on a physical PC and laptop. A physical two-machine run remains unverified. Check pairing, a round trip in each direction and matching reservation state on the actual devices before relying on offline work.
