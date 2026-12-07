# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.

## Status labels

The issue list page shows only open or closed, so every open issue also carries **exactly one** status label that says
where it stands (2026-12-07, user decision). Agents keep it current: when the state changes, swap the label in the same
step (`gh issue edit <n> -R Command1264/Gleaner --remove-label "<old>" --add-label "<new>"`). Remove the status label when
closing the issue.

| Label | Meaning | Typical triage role |
| --- | --- | --- |
| `狀態：待評估` | Not yet looked at, or scope and value still unclear | `needs-triage` |
| `狀態：等妳決定` | Options are laid out; waiting for the user to choose or approve | `needs-info` |
| `狀態：可以開始` | Decided and specified; anyone may pick it up | `ready-for-agent` / `ready-for-human` |
| `狀態：進行中` | A branch or PR is open for it | — |
| `狀態：等驗收` | Merged or deployed; waiting for the user's acceptance test before closing | — |
| `狀態：暫緩` | Deliberately parked (waiting on an outside change, low priority) | — |

When a skill applies a triage role, also set the matching status label. `wontfix` issues are closed, so they get no
status label.
