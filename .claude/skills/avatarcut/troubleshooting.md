# AvatarCut troubleshooting

Common runtime errors and their fixes. When a run stops, read `next` in `status <id> --json` first: it usually names the exact fix.

| Error or symptom | Cause | Fix |
|---|---|---|
| `The AWS sign-in for profile <name> does not work (...)`, exit 4 | The AWS login session expired. Checked when the run starts and before rendering. | The user runs the sign-in command from `next.command` (`aws login --profile <name>`), then runs again. |
| `stopped before the run: codex: Codex is not signed in` or `muse: Muse is not signed in` | Preflight found a signed-out tool before spending anything. | The user runs `codex login`, or signs in to Muse with `muse-protocol --mode login`. Then run again. |
| `warning, codex plan limit: 9x% of the weekly limit used` | Codex is close to its ChatGPT plan limit. | Tell the user. The run continues; if the limit is hit, sourcing stops and failed scenes can be retried after reset. |
| A rerun of `beats` is fast | Each planning chunk is cached under `beats/plan-cache` until the step finishes, so a retry only replans failed chunks. | Expected. |
| `Codex has hit its ChatGPT plan usage limit (it resets at ...)` | The image run reached the plan limit. Sourcing stops immediately instead of failing every scene. | Report the reset time. After reset, run `retry <id> --failed --detach`. |
| Many scenes say `no OpenRouter key` | No OpenRouter key is configured, so Codex is the only image engine with no paid fallback. | Expected when running without OpenRouter. |
| `codex exited with ...` / out of memory / machine slows down | Too many concurrent Codex sessions. | Codex images run 3 at a time (or 2 with under 3 GB free memory). Set `AVATARCUT_CODEX_IMAGE_CONCURRENCY=1` to throttle. Stopping a run kills its full process tree. |
| `codex produced a broken picture` | A truncated PNG/image (missing end marker). | Automatically rejected and retried. If a scene stays broken: `retry <id> --scene N`, or `scene set <id> N --image <file>`. |
| Muse clip missing, or "returned text, no video" | Muse occasionally answers without a video clip. | Retried once automatically. `status` lists still scenes as `not_animated`. Use `motion <id> --beat N` (paid) or `motion <id> --beat N --import <clip>`. |
| Muse uses the wrong account | An older `MUSE_EMAIL` environment variable. | `settings.json` (`muse.email`) takes precedence; env vars are used only when settings are empty. |
| `plug scenes exist but the project has no product; the plug is not drawn` | The project has no product configured. | `product set <id> --title ... --url ... --image ...`, then re-render. For future projects, set a default with `product set --default ...`. |
| `"https://example.com/..." is a placeholder` | A placeholder product URL was provided. | Provide the real destination URL. |
| `this project is already running (pid ..., from ...)`, exit 6 | Another run (CLI or web UI) holds the project lock. | Follow with `wait <id>` or stop with `stop <id>`. |
| State `interrupted` | Process exited mid-step (restart or closed terminal). | Run `next.command` to resume from the incomplete step. |
| State `stopped`, exit 3 | The user stopped the run. | Resume only when requested. |
| `EBUSY` on `voice.mic.mp3` or another file | The file is open in another program (media player or browser preview). | Close the file/preview and re-run `next.command`. |
| Low disk space (`doctor` shows `fail` for disk) | Temp folders, npm cache, or old Codex generated image copies. | Run `clean` to inspect candidates and `clean --yes` to remove them. |
| Lambda render out of memory | The deployed Lambda function had too little memory. | Default is 3008 MB. Redeploy with `lambda setup --yes` if resized. |
| CLI closed mid-render on Lambda | The render continues on AWS. | Run `lambda fetch --project <id>` to download the completed MP4 without re-rendering. |
| `steps.json` or `beats.json` corruption | Interrupted write mid-crash (mitigated by atomic writes + `.bak` backups). | Do not edit JSON files manually; inspect or restore via CLI. |
| `Stopped to protect your budget`, exit 5 | The project's USD budget ceiling was reached. | Inspect `costs <id>` and raise the project budget if desired. |
