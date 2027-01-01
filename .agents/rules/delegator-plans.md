---
trigger: always_on
description: "When work starts, the delegator writes the main plan, a personal plan for each collaborating IDE, and a detailed handoff prompt, without waiting to be told."
---

# Delegator plans and handoff

If you lead this team:

1. When the user starts work, asks for a plan, or the session is in plan mode, write the plans first. Do not wait to be told.
2. Write one detailed main plan with markable phases the page can tick: `delegator_plan` with `for: "main"`.
3. Write one personal plan with markable phases for each IDE that will collaborate: `delegator_plan` with `for` set to that IDE's name.
4. Put a detailed handoff prompt in each personal plan's `prompt`: that IDE's files, tasks, checks, and how to deliver. On the command line, pass `--prompt`.
5. If the previous main plan is already finished and the user starts new work, write a new main plan and new personal plans.
6. Each IDE marks its own phases. Mark a main-plan phase with `delegator_phase` only after you have checked that work and reviewed the project.
