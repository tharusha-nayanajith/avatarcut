# AvatarCut command reference

Run commands as `npm run avatarcut -- <command>`. `<id>` is the project id from `new` (for example `p95416c24685c`). Scene numbers are 1-based, as `storyboard` shows them.

## Steps

`tts` → `timing` → `research` → `beats` → `sourcing` → `review` (the gate) → `avatar` → `render`.
Use `run <id> --from <step> [--to <step>]` to run part of it. Running an earlier step resets the later ones.

## Making and running

| Command | What it does |
|---|---|
| `doctor [--json]` | Checks before a run. Exits 4 if the AWS sign-in failed, 1 if another check failed. |
| `characters` | Lists presenter characters. `character --name ... --portrait ... --voice-service ...` makes one. |
| `new <script> --character <id> [--aspect 16:9\|9:16] [--budget <usd>] [--avatar-mode api\|manual] [--json]` | Creates a project. Takes the default product unless `--product <title>` (with `--product-url`, `--product-image`) or `--no-product` is given. |
| `run <id> --detach [--json]` | Starts the run in the background and returns the pid and log path. |
| `wait <id> --timeout 40 [--since <logOffset>] [--json]` | Returns when the run ends or needs the user, or after the timeout (exit 7). |
| `status [<id>] [--json]` | Shows the state, the stage, each step, the scenes needing attention, the cost and `next`. With no id it lists every project. |
| `logs <id> [--tail 50] [--follow]` | Shows the run log of every run, from the CLI, a background run or the web app. |
| `stop <id>` | Stops the run and everything it started (Codex, Muse, ffmpeg). Ask the user first. |
| `storyboard <id> [--json]` | Lists the scenes, for the review. |
| `approve <id> --detach` | **Only after the user says approve.** Runs avatar and render. `--no-run` only approves. |
| `costs <id> [--json]` | The cost ledger. |

## Fixing scenes

| Command | Use |
|---|---|
| `retry <id> --failed --detach` | Sources again every scene that failed or needs attention. |
| `retry <id> --scene 4 12 --detach` | Sources those scenes again. Picture scenes get new pictures; presenter scenes get a new side picture. The approval and the review result are kept, and the render runs again. |
| `scene set <id> <scene> --image <file>` | Uses the user's own picture (.png .jpg .webp) or clip (.mp4 .mov .webm). On a presenter scene it replaces the side picture. Costs nothing. |
| `motion <id> --beat <scene>` | Animates a still scene with the motion provider. This is paid. |
| `motion <id> --beat <scene> --import <clip>` | Uses a clip the user made, for example in Muse, as that scene's animation. The flash frames are trimmed. Costs nothing. |

After a fix to a finished video, run `run <id> --from render --detach` (paid on Lambda) to render it again. Tell the user the cost first.

## HeyGen packs (manual avatar mode)

In manual mode, the presenter's lines are cut into audio packs of about 1 minute, and the user makes one HeyGen video per pack.
The packs are written as soon as the scenes are planned (the log says "HeyGen packs ... are ready now"), while the pictures are still being made. Give the user the audio files right then, so the HeyGen videos are made during sourcing instead of after approval.

1. `avatar-packs <id> --json` lists each pack, its audio file (absolute path) and whether its video has arrived. Give the user the audio files.
2. The user saves the HeyGen videos in a folder, named by pack number: `pack-03.mp4`, `3.mp4` or `Pack 3 final.mp4`.
3. `avatar-clip-all <id> <folder> --dry-run` shows which file goes to which pack. Check it with the user.
4. `avatar-clip-all <id> <folder> --detach` imports them all and starts the render once every pack has its video. If the files have no numbers but are in order, use `--in-order`.

`avatar-clip <id> <pack> <video>` gives one pack's video. Use `avatar-packs <id> --mode api|manual` to switch the mode.

## Product (the plug and card)

The plug scenes show the product: title, picture and a QR code of its page. With no product, the plug is not drawn, and the render warns about it.

- Save the default once: `product set --default --title "<title>" --url "https://<real page>" --image <card.png>`. Every new project gets it.
- For one project: `product set <id> --title ... --url ... --image ...`. This marks the render as needing to run again.
- `--style card|corner|poster` sets the look, and `--always` shows the plug even without plug scenes.
- `product show [<id>] [--json]` and `product clear [<id>] [--default]`.
- Placeholder pages (example.com, localhost) are refused. Ask the user for the real page; never make one up.

`cta` is another name for `product`.

## Lambda and AWS

- The render runs on Remotion Lambda in the configured region (`ap-southeast-2`) using the named AWS profile set in `render.lambda.profile`.
- The sign-in is checked when a run starts (and by `doctor`). When it has expired, the user signs in with the command shown in `next.command` (for example `aws login --profile <profile>`).
- `lambda fetch [renderId] [--project <id>] [--out <file>]` downloads a finished render after the CLI closed mid-render. With no id it takes the newest tracked render. Use it before rendering again, since a new render costs money.
- `lambda status` is read-only. `lambda setup` and `lambda teardown` create or delete paid AWS resources: never run them without the user's OK.
- The function memory default is 3008 MB.
- Each finished picture, clip and presenter take is uploaded to S3 in the background while the run goes on, so the render only checks them. If that upload fails, the run notes it once and the render uploads the files itself. Nothing to do.

## Housekeeping

- `clean [--json]` lists leftover temp files: avatarcut temp folders, half-written files, Muse scratch and old Codex picture copies. `clean --yes` deletes them. **Only with the user's OK, after showing the list.**
- `settings show`, `settings set <dotted.key> <value>`.
- Codex pictures use `codex.imageModel` and `codex.imageEffort`, isolated from the user's own Codex config. Change them only if the user asks.
- `ui` opens the web app. It shares the run lock with the CLI, so a project can't run in both at once.
