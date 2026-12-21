---
name: sages
description: List, inspect, create, and remove sages (lasting chats), acolytes (sages under a lead sage), and Envoys (task workspaces) with the `bb sages` CLI. Use when the user asks about their sages, acolytes, or Envoys, wants to create one, or refers to one by name. Sages are not specialists; do not use `bb specialists` for them.
---

# Sages

A sage is a tuned chat with a name, a one-line topic, standing instructions,
and one chat that never ends: each message the user sends runs in a fresh
thread that sees summaries of the whole chat. The Sages page in the BB sidebar
and the `bb sages` command read and write the same records.

An acolyte is a sage under a lead sage, focused on one part of the lead's
work. It inherits the lead's instructions and memory, so give it only
instructions about its focus. Acolytes cannot have acolytes.

Sages are not specialists. A specialist (`bb specialists`) is a one-shot agent
preset; when the user asks for a sage or an acolyte, use `bb sages`.

## Commands

| Command | Effect |
| --- | --- |
| `bb sages list` | Show every sage with its id and topic. |
| `bb sages show <sage-id>` | Show one sage, its instructions, and the size of its chat. |
| `bb sages create <name> [--topic <text>] [--instructions <text>] [--project <project-id>] [--lead <sage-id>]` | Create a sage. Quote values that have spaces. `--project` assigns the project its turns start in; get ids from `bb project list`. `--lead` makes it an acolyte of that sage. |
| `bb sages send <sage-id> (<message> \| --message-file <path>)` | Send a sage a message: a fresh turn, or into the running one. |
| `bb sages lead <sage-id> <lead-id\|none>` | Make a sage an acolyte of a lead, or its own lead again. |
| `bb sages remove <sage-id>` | Delete a sage and its whole chat. This cannot be undone. |

Add `--json` to any command when the output drives code.

## Rules

- Run `bb sages list` first and use the ids it prints; never guess an id.
- Limits: name 80 characters, topic 200, instructions 3500.
- `bb sages send <sage-id> --message-file <path>` sends a sage a message; it
  answers in its own chat, not in yours. Write the message to a file first
  (`cat > <path> <<'EOF'`); `--message-file -` does not read stdin, because
  plugin commands run in the bb daemon and never see the caller's stdin. When the user @mentions a sage, its id is in
  the mention.
- `bb sages list` shows active acolytes (sages under a lead sage) indented
  under their lead, marked `↳`. To create a lead with acolytes, create the
  lead first, then create each acolyte with `--lead <lead-id>` from the
  output. `bb sages lead <sage-id> <lead-id|none>` moves a sage under a lead
  or back out. Removing a lead removes its acolytes too.
- Remove a sage only when the user asks for that sage by name: removal deletes
  its chat for good.


## Envoys

An Envoy owns one task from a chat of its own (shown on the Sages page). It does
the work in lanes: visible BB threads, each in a fresh worktree, one per repo or
PR, each with its specialists as child threads. Envoys from before lanes are one
thread each.
Create one only when the user asks for an Envoy or explicitly chooses that workflow.
Sages and Acolytes already delegate to specialists; do not automatically replace that
with Envoy creation.

- `bb sages envoy --help` prints every Envoy command and flag. Sages use their
  `sage_envoy` tool instead of the CLI to create one, and never put a return route
  or thread id in its task: reporting back is built in.
- Inside an Envoy started by a sage: report a blocker or a decision you need with
  the `envoy_report` tool, only while the user is not in the conversation. Never
  `bb thread tell` a sage's thread; its turn threads are archived after each turn.
- `bb sages envoy list [--json]` and `show <id>` inspect tasks, with their lanes'
  threads and PRs. Use returned ids.
- `bb sages envoy tell <id> <message>` brings a message into an Envoy's chat as a
  new turn: how a sage answers its report. Message a lane's thread directly only
  when the user asks to steer that lane. Inside a lane, use the `envoy_tell` tool
  instead to message and wake its Envoy.
- `bb sages envoy create --project <project-id> --task <directive>` starts the
  Envoy's chat; `--project` is the default project for its lanes. Optional: `--name`, `--issue` (full https issue URL),
  `--request-id` (reuse for deduplication).
  Prefer the New Envoy UI when machine/model/permissions need selection.
- `bb sages envoy park|resume|complete|cancel <id>` manages task lifecycle. Park
  preserves workspace/chat and PR follow-up. Complete preserves PR follow-up;
  cancel stops attached readiness checks and handoff agents. These commands do not
  delete files.
- `bb sages envoy pr <id> <full-github-pr-url>` attaches an existing task PR.
  A lane (or an older Envoy's thread) can instead call `envoy_attach_pr` immediately after
  opening its draft PR. The details dialog can detach a PR or watch it again.
- `bb sages envoy recover <id>` finds an existing thread after an interrupted
  creation response; it does not resend ambiguous spawns. A definite rejected
  launch can be relaunched; an unthreaded task can also be cancelled. Retry known agent or
  workspace failures in the native task thread.
- `bb sages envoy regenerate-title <id>` replaces the Envoy's name with BB's
  generated title for its task (an older Envoy's thread, or its chat's first
  turn) and prints it. The details dialog's Regenerate button does the same.
  Envoy ids may be given as any unique prefix.

For a project listed in Sages' `envoyPreparedProjects` setting, use its dedicated
base-checkout project ID in `--project`. Creation first fast-forwards the clean default
branch and runs the configured `envoyInstallCommand`, if any, then creates a worktree
at that exact commit. Preparation failures block launch; correct the
cause and `recover`. Do not reset/stash the source or bypass preparation. New worktrees
still need their own dependencies: follow repository setup instructions and the
Envoy's launch instructions before editing or validating. Other projects use native BB setup.

Use specialists for appropriate work. All new PRs
must open as drafts. Never mark ready without the user's explicit request. The Envoy
owns its PR end to end: when a Ready-PR handoff specialist is chosen in the Sages
settings, attaching a PR creates a watcher automation owned by the Envoy
(`Envoy PR watcher: <url>`). Once the PR is marked ready, the watcher messages the
Envoy with `[PR ready] …`. The Envoy hands off once with `specialist_handoff`.
The watcher sends `[PR update]` directly to that specialist for new comments,
reviews and failed checks, or to the lane if the specialist is unavailable.
It stops on merge or close. Do not hand off for the Envoy. With no specialist chosen, attached
PRs get no watcher. `gh` must be installed and authenticated on the BB server's machine.

Parking, completing, cancelling, or archiving an Envoy deletes its watchers; resuming
recreates them. Complete saves the final output and archives the Envoy's thread
(with its child threads and worktree); resume brings it back. Automated messages
cannot resume parked/completed tasks; a user message resumes those tasks.
Cancelled tasks require Resume. Parking keeps the Envoy's handoff worker running;
cancelling stops it.
