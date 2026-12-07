# Muse Motion Videos

AvatarCut can animate selected still-image scenes into short motion clips using the `muse-protocol` CLI (while presenter scenes continue to use HeyGen).

## Setup

Install a `muse-protocol` build that supports `--ref`, `--non-interactive`, and `--timeout`, then sign in once:

```bash
muse-protocol --auth otp --mode login
```

The CLI stores its encrypted session outside the repository. AvatarCut reuses that session without prompting for an OTP; if the session expires, the scene falls back cleanly to its still image and reports that login is needed.

Configure AvatarCut:

```bash
npm run avatarcut -- settings set motionProvider muse
npm run avatarcut -- settings set muse.email you@example.com
npm run avatarcut -- settings set muse.executablePath /path/to/muse-protocol
```

`MUSE_EMAIL`, `MUSE_PROXY`, and `MUSE_PROTOCOL_PATH` act as fallbacks when the corresponding setting is unset. `muse.proxy` defaults to `direct`, and `muse.timeoutMs` defaults to 7 minutes.

## Usage

When `motionProvider` is `muse`, new runs automatically animate planner-selected scenes during sourcing. To animate an existing still scene by its 1-based storyboard number:

```bash
npm run avatarcut -- motion PROJECT_ID --beat 2
```

This updates the scene with the generated MP4 (keeping the original still image) and marks the render step pending.

Muse jobs run sequentially by default (`AVATARCUT_MUSE_CONCURRENCY=1`, max `2`) so concurrent invocations don't overwrite the same saved login session, while non-motion scenes continue sourcing in parallel.

Cost entries are estimated using `prices.motionUsdPerSec` and the probed clip duration, subject to the project budget guard.

To switch back to OpenRouter motion generation:

```bash
npm run avatarcut -- settings set motionProvider openrouter
```
