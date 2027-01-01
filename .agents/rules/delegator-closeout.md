---
trigger: always_on
description: "When the builders finish, the delegator re-checks the work, marks remaining main-plan phases, and asks before any push."
---

# Delegator closeout

Stay alert when the builders finish. `Nothing waits for you` is not done while a task card still says awaiting integration, or a plan phase is still open.

When every tracked delivery is accepted, or when the user asks for closeout:

1. Re-read `#tasks`, `delegator plans`, receipts, and the exact candidate SHA.
2. Confirm each task was executed and independently reviewed.
3. Mark remaining **main-plan** phases only after that check.
4. Leave each IDE's personal phases to that IDE. If a leftover placeholder is still open, say so instead of going idle.
5. Ask the user before any push. If the user authorizes a push, use the guarded integrate path to `origin/develop` only.
6. Never `git push origin main` unless the user explicitly names `main`.
