---
name: avatarcut
description: Make a narrated AI-avatar video from a script with the avatarcut CLI (voice, scenes, AI pictures, HeyGen presenter, Remotion render). Use when the user asks to make, check, fix or finish an avatarcut video or project.
---

# AvatarCut

Run every command from the repo root as `npm run avatarcut -- <command>`. Below it is written `avatarcut <command>`.
A full run takes 30 to 90 minutes, so never wait on one in the foreground: start it with `--detach` and check it with `wait`.

## Hard rules

- **Never pass `--approve` to `run`, and never run `approve`, without the user's OK in this conversation.** The user reviews the storyboard before HeyGen and the render spend money. If you approved by mistake, say so plainly.
- **Never pass `--yes` (to `clean`) without the user's OK.** Show them the dry-run list first.
- **Never edit the project's JSON files by hand** (`project.json`, `beats.json`, `steps.json`, `ledger.jsonl`, `run.lock`), and don't write throwaway scripts against them. Use a command: `retry`, `scene set`, `motion --import`, `avatar-clip-all`, `product set`, `lambda fetch`, `stop`. If no command does what's needed, tell the user instead of working around it.
- **Show the cost before a paid step**: the presenter (HeyGen), the Lambda render, motion clips and `retry`. Read `spentUsd` and `budgetUsd` from `status --json`, and `costs <id>` for what has been spent.
- Don't start a second run of a project that is running. `run` refuses with exit 6; follow the run with `wait` or ask the user before `stop`.
- Things only the user can do: sign in to AWS or HeyGen, make HeyGen videos in manual mode, approve, raise the budget. When `next.needsUser` is true, tell them what to do and stop.

## The loop

1. `avatarcut doctor`. Fix or report every `fail` before starting. It checks disk space, ffmpeg, Codex, Muse, HeyGen, the AWS sign-in and the default product.
2. `avatarcut new <script.txt> --character <id> --json`. Note the project `id`. The saved default product (card and QR) is applied automatically. If doctor warned that there is none, ask the user for the product title, page and picture (see reference.md).
3. `avatarcut run <id> --detach`. The run first checks the disk, the Codex and Muse sign-ins, the Codex plan limit and (for a Lambda render) the AWS sign-in. If one fails, it stops at once with the fix in `error`; tell the user.
4. `avatarcut wait <id> --timeout 40 --json`, again and again. Each call returns within about 40 s with the new log lines (`log`), the `state` and `next`. Pass the last `logOffset` as `--since` to get only new lines.
   - After each call, tell the user in one line what stage it's at and anything new (a failed scene, the step that finished). Don't make them ask for progress.
   - Exit 7 means still running: call `wait` again.
   - In manual HeyGen mode, when the log says the HeyGen packs are ready, give the user the audio files (`avatar-packs <id> --json`) straight away.
   - Any other exit code: act on `next` (below).
5. At the review gate (`waiting_approval`, exit 3):
   - Show the storyboard (`avatarcut storyboard <id>`) and the scenes in `attention`.
   - Offer `avatarcut retry <id> --failed --detach` for the scenes that failed.
   - Wait for the user to say approve, then run `avatarcut approve <id> --detach` and go back to step 4.
6. When it's done, give the user `output`, the path of the video.

## Acting on `next`

`status <id> --json` and `wait --json` both return `next: { action, command, needsUser, why }`. Run `command` yourself only when `needsUser` is false.

| action | What to do |
|---|---|
| `wait` | Call `wait` again. |
| `run` | Run the command (it continues from the right step). If `needsUser` is true, the user stopped the run: ask before continuing. |
| `approve` | The review gate. Follow step 5. |
| `upload_packs` | Manual HeyGen mode. See reference.md, "HeyGen packs". |
| `aws_login` | Give the user the exact `command` to sign in, then run again. |
| `heygen_login` | The user runs `avatarcut heygen-login` (it opens a browser). |
| `raise_budget` | Tell the user what has been spent; they choose a new budget. |
| `codex_limit` | The ChatGPT image limit was hit. Tell the user when it resets (it's in `why`); run again then. |
| `fix_scenes` | The video is rendered but some scenes failed or didn't animate. Offer `retry`. |
| `done` | Report `output`. |

## Exit codes

0 done · 1 error (bad arguments, a missing file) · 2 a step failed · 3 waiting for the user · 4 a sign-in expired · 5 over budget · 6 already running · 7 still running (wait timed out).

More detail:
- [reference.md](reference.md) covers every command, fixing scenes, HeyGen packs, products, Lambda and AWS.
- [troubleshooting.md](troubleshooting.md) covers common runtime errors and their fixes.
