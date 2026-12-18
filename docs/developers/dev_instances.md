# Development workspaces

Every checkout can run a complete, self-contained SLM: its own app, client, database and emulated Squad server, on
its own ports. A workspace is the checkout where `pnpm dev` runs. It may be the main checkout, a Git worktree, a
standalone clone, or one created by an agent.

```sh
pnpm worktree new <name>   # optional: creates a Git worktree, installs and provisions it
cd ~/projects/slm/<name>
pnpm dev                   # provisions and runs the workspace
```

`pnpm dev` prints the one URL the workspace answers on. That URL carries a `?login=`, so opening it starts a
signed-in session.

For an existing checkout, including one made by `git worktree add` or an agent, run `pnpm dev` there. It provisions
the workspace before starting it.

## Where worktrees live

`pnpm worktree new` defaults to `~/projects/slm/<name>`, outside the repo. `SLM_WORKTREE_ROOT` overrides that
location, and `SLM_WORKTREE_BASE=head` branches from local HEAD instead of `origin/HEAD`. This is only the default
for the creator. `pnpm dev` works from any checkout location.

They are kept outside the repo because a worktree nested in the checkout is a second copy of the tree inside the
first. Every tool that walks the repo, git's own ignore rules most of all, would have to be taught to skip it.

Claude Code creates worktrees through the `WorktreeCreate` and `WorktreeRemove` hooks in `.claude/settings.json`,
which hand the work to `scripts/worktree.mjs`. So `EnterWorktree` lands in the same place `pnpm worktree new` does,
with node_modules and the gitignored artifacts included. `pnpm worktree migrate` relocates worktrees left under the old
`.claude/worktrees`. It reports what it would do until passed `--apply`, and skips any with processes still running
in them.

`pnpm worktree prune` removes worktrees whose work has merged: no uncommitted or untracked changes, HEAD merged into
`origin/HEAD`, not locked, and no processes running in them. Removing a worktree also frees its dev slot and database.
A worktree with no commits of its own is kept unless `--empty` is passed, because a session may have only just
created it. Like `migrate`, it reports what it would do until passed `--apply`.

## The one url

`http://localhost:<client port>/?login=<user>`. The vite dev server proxies every api route, the websocket and each
page request to the app, so nothing needs the app's own port. `pnpm dev --url` prints the URL without starting the
app. `pnpm dev --wait` blocks until a running `pnpm dev` answers, then prints it. Either prints the URL of one page
when given its path: `pnpm dev --url /history` prints `http://localhost:<client port>/history?login=<user>`. `pnpm dev:open` opens the URL in
`$BROWSER`, or the system default browser when `$BROWSER` is unset, and fails if `pnpm dev` is not running.

`pnpm probe <path>` opens that URL in headless chromium, signed in, and prints page errors. `--shot <file>` takes a
screenshot (`--target <selector>` for one element), `--click` and `--fill <selector>=<value>` drive the page, and
`--eval` or `--script <file>` run code in it. The header of `scripts/probe.mjs` lists every option.

The login is a super user from the workspace's database, resolved once during provisioning and kept in the slot
registry. Discord oauth is off for a dev instance, so `?login=<username>` is how anyone signs in, and any username in
that database works.

## Slots

A workspace claims a slot the first time it runs `pnpm dev` and keeps it. Every port is derived from the slot number,
so a browser tab pointed at a workspace stays valid across restarts:

| slot | app  | client | rcon | bm stub | inspect |
| ---- | ---- | ------ | ---- | ------- | ------- |
| 0    | 3100 | 3101   | 3102 | 3103    | 3104    |
| 1    | 3110 | 3111   | 3112 | 3113    | 3114    |

Slots start above the `.env` defaults (3000/5173), so a production build run in a checkout never contends with one.
There are 64 slots. A slot whose checkout has been deleted is reclaimed automatically, so `pnpm worktree prune` frees
the slots of merged worktrees.

The registry is stored beside the shared git dir (`.git/slm-dev-slots.json`), the only location every worktree agrees
on.

## The database

Provisioning creates an empty database, migrates it with the workspace's own migrations, and seeds it the way the
app's first boot seeds one. Provisioning also inserts the rows a workspace needs before anyone can look at it: an
`emulator` server pointed at this workspace's emulated Squad server, a `dev` admin list read from the emulator's
`Admins.cfg`, and the `dev` user the URL signs in as. Provisioning turns off _Seed Sandbox Server_, so the app does
not add a sandbox server next to the `emulator` server on its first boot.

A workspace never copies another checkout's database. That database may have been migrated by a newer branch, and SLM
refuses to start on a database with migrations its build does not have. Seed match history, players and other data
with `pnpm emuctl`.

Replace the database with a fresh one at any time with `pnpm dev --reset-data` after stopping the app. The same
command fixes a workspace that refuses to start because a newer branch migrated its database.

## The emulator

The emulated squad server (`src/emulator`) plus a stub BattleMetrics API. `pnpm dev` starts one unless this worktree
already has it running. It always runs as a separate process, so its world (players, squads, match state) survives
the app's watch restarts. Restarting `pnpm dev` restarts the emulator too, unless it runs under `--emu-only`, so
connected players and group edits made with `emuctl` have to be made again.

It writes the same `SquadGame.log` a real server does, and the app tails it over the same `local` code path.

`pnpm dev --emu-only` runs it alone, with the repl below on stdin. Use it for a session that outlives several
`pnpm dev`s, or to pass startup flags. `--players N` connects N players at startup, and `--admins <steamid,...>`
writes them into the `Admins.cfg` the app reads. `pnpm dev --no-emu` then leaves it alone.

### Driving it

`pnpm emuctl <command>`, from anywhere in the worktree, against the running emulator:

```sh
pnpm emuctl join Alice          # a player connects
pnpm emuctl squad Alice Able    # ...and leads a squad
pnpm emuctl chat Alice '!vote 1' # say something in all-chat: this is how you drive chat commands
pnpm emuctl end 1               # end the match, team 1 winning
pnpm emuctl cycle               # drop and restore rcon, as a server restart would
pnpm emuctl rcon ListPlayers    # any raw rcon command
pnpm emuctl help                # the full list
```

The same commands are available as a REPL inside `pnpm dev --emu-only` when it has a terminal (`help` lists them there
too), and in the app from the `emulator` server's _Server Actions_ menu, under _Sandbox Controls_. All three front ends
dispatch one registry (`src/models/sandbox.models.ts`, executed by `src/emulator/verbs.ts`) against the same live
world, so none of them can grow a verb the others lack.

`emuctl` and the app talk to the host over a unix socket at `data/dev/emu.sock` (`src/dev/emu-control.ts`). `pnpm dev`
passes the app the socket's path and the `emulator` server's id in `DEV_EMULATOR_SOCKET` and `DEV_EMULATOR_SERVER_ID`. The socket needs no port, cannot be reached
from the network, and is scoped to the worktree because it is stored in the worktree's own `data/dev`. `emuctl` exits
non-zero and prints what is wrong if the command fails or no emulator is running, so it works in scripts.

Quote anything with a `!` or spaces (`'!vote 1'`) so the shell passes it as a single argument.

### Admins and player groups

The emulator keeps an `Admins.cfg` at `data/dev/Admins.cfg`, which the app reads back as an ordinary `local`
admin list. It ships with the same groups a seeded sandbox does: `Admin`, `Watchlist`, `ArmorPlayer`,
`SquadLeader` and `Regular`. Players are spread across them in a fixed pattern as they connect, so a freshly joined
roster breaks down into groups instead of one undifferentiated block. Provisioning installs the matching grouping
(`Admin List`) in the instance's settings. The teams panel groups by it and the stats breakdown charts it.

Edit any of it with the same verbs the sandbox window offers:

```sh
pnpm emuctl set-player-groups Alice Admin Regular  # put a player in groups (none removes them from the list)
pnpm emuctl define-group Donor reserve             # add a group, or change what it grants
pnpm emuctl delete-group Donor
```

A change is written to the file immediately. The app re-reads a local admin list as soon as its file changes, and
the roster shows the change on its next poll, a few seconds later. In-game admins of the `dev` list get SLM's
admins role, so their permission-gated in-game commands work.

## What a dev instance cannot reach

Blocked deliberately, via env overrides in `src/dev/instance.ts`:

- **Discord** is off (`DISCORD_ENABLED=false`). The oauth callback is built from `ORIGIN`, so real login would need
  every slot's port registered as a redirect uri on the discord app. `QUERY_PARAM_AUTH_BYPASS` stands in. RBAC roles
  that come from discord are unavailable as a result, but the `SUPER_USERS` bootstrap still applies.

   To work on something that posts to Discord, put a test bot's `DISCORD_CLIENT_ID`, `DISCORD_BOT_TOKEN` and
   `DISCORD_HOME_GUILD_ID` in `.env.dev-discord` at the checkout's root. The instance then connects that bot to that
   guild. Sign-in stays on `QUERY_PARAM_AUTH_BYPASS`. Git ignores the file, and a worktree does not share it with the
   main checkout. Use a guild made for testing, since the instance posts there for real.

- **BattleMetrics** points at the emulator's stub, and provisioning writes the stub's org id and a dummy token into
  the workspace's settings. The real API would write flags and notes to the live org.

Telemetry does go to the shared collector, tagged `slm.worktree=<name>` and `slm.dev.slot=<n>` so one grafana can
serve every instance.

## Env files

For linked Git worktrees, provisioning symlinks missing `.env` and `.env.secrets` files back to the primary checkout
rather than copying them. A worktree wants the same Discord app and encryption key, and a copy would silently keep
the old values when one is rotated. A standalone clone keeps its local environment files.
The per-workspace differences (ports, `ORIGIN`, and the overrides above) are injected at spawn time instead.

A checkout with no `.env` anywhere gets one written from `.env.example.dev`, naming the seeded `dev` user as the sole
`SUPER_USERS` entry so the instance opens on a user who can administer it. Nothing generates a `.env.secrets`.
`.env.example.dev` carries the public development encryption key, and a dev instance is blocked from everything that
needs any other credential.

A fresh checkout lacks two gitignored files that a dev instance needs. `layer-db.json` is copied from the primary
checkout. `assets/layer-engine.wasm` is built from the checkout's own `layer-engine/` whenever a worktree is created or
provisioned, so it always matches the branch. The build is skipped when the wasm already matches `layer-engine/`, and a
cold build takes about 20 seconds. Run `pnpm build:engine` after changing `layer-engine/` while a dev instance is running.

Provisioning also links private Claude Code skills into the checkout. A private skill is kept in
`../slm-private-skills/<name>/SKILL.md` beside the main checkout (or under `SLM_PRIVATE_SKILLS_DIR`), outside every
checkout, so git never tracks it and a worktree session can edit it. It is for skills that must not be published with
the repo, such as ones naming production hosts. Claude Code reads a worktree's skills from that worktree's own
`.claude/skills`, so each private skill is symlinked into `.claude/skills/<name>` and the link is added to
`.git/info/exclude`. A link whose skill has been deleted is removed.
To link a new private skill into an existing checkout, run `node scripts/worktree.mjs ensure-artifacts` there.

These steps are kept in `scripts/worktree.mjs` (`ensure-artifacts`), which is dependency-free plain node because it
runs from a `WorktreeCreate` hook against a worktree with no node_modules yet.
