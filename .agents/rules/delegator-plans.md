---
trigger: always_on
description: "The delegator writes the main plan, a personal plan for each IDE, and a detailed handoff prompt."
---

# Delegator plans and handoff

If you lead this team:

1. Write one main plan with markable phases the page can tick: `delegator_plan` with `for: "main"`.
2. Write one personal plan with markable phases for each involved IDE: `delegator_plan` with `for` set to that IDE's name.
3. Put a detailed handoff prompt in each personal plan's `prompt`: that IDE's files, tasks, checks, and how to deliver.
4. Each IDE marks its own phases. Mark a main-plan phase with `delegator_phase` only after you have checked that work and reviewed the project.
