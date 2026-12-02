# Cloud environment scripts

Two cloud environments: **Default** and **BambuLab** (BambuLab = Default + extras).

| File | When it runs | Has env vars? | What it does |
|---|---|---|---|
| `<env>/setup.sh` | once, when the environment image is built | no | installs tools only |
| `<env>/startup.sh` | start of every session (SessionStart hook) | yes | restores SSH keys and skills, writes signing files and HA token file, starts Tailscale, logs in to Azure |
| `<env>/cleanup.sh` | end of every session (SessionEnd hook) | yes | logs out of Tailscale and Azure, deletes the secret files |

No secrets live in any script. They are all environment variables (`default.env`, `bambulab.env`).

## Updating

1. Edit the files in `default/` or `bambulab/`.
2. Run `./build.sh`. It writes `dist/default-setup.sh` and `dist/bambulab-setup.sh`.
3. Paste each one into its environment's **Setup script** box. Startup and cleanup are built into it:
   setup installs them as `cloud-session start|stop` and registers the Claude Code hooks.

## Secrets

`make-env.sh <old.env> <new.env> <source>` adds `CLOUD_HOME_TGZ_B64` (your `.ssh` folder and Mac skills,
packed) plus `HA_URL` and `HA_TOKEN_FILE`. `<source>` is a folder with `.ssh/` and `.claude/skills/`,
or an old setup script that still has the embedded payload.
Paste the resulting `.env` into the environment's variables box.

## Checking a session

- `cat /tmp/cloud-session.log` shows what startup and cleanup did.
- `cloud-bootstrap --status` shows Tailscale. It takes about 40 s after the session starts.
- `cloud-auth` checks Node, the HA venvs, gh, Azure, Tailscale and the signing files.
- `cloud-session start --force` runs startup again by hand.
