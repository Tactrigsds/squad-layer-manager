# Domain Glossary

Here are some common terms/phrase that you may find in SLM and their meanings

- Squad : the online team-based tactical fps that this program is made to serve
- Game Server : a gameserver that players can connect to to play Squad
- Faction : a military organization that's playable in the game, like CAF, RGF, USMC
- Unit : A particular configuration of vehicles and weapons for a particular faction and map
- Map : a particular environment that squad matches can be played in
- Layer : the configuration available to administrators for a match of squad, including map, gamemode, version, and factions/units for both teams. Example: Gorodok_RAAS_v1 USA+Motorized RGF+Armored
- Team 1/2 : the two teams in a match of squad. players on each time switch sides between 1/2 on consecutive matches
- Team A/B : a persistent group of players across multiple matches
- Player : someone who is currently in a match of squad. Admins are also considered players for our purposes
- User : Someone who is signed in to SLM.
- Layer scores : Balance Differential, Asymmetry Score and the category scores. SLM includes them, but they are
  generated outside SLM from a set of heuristics. Never make SLM the subject of computing or generating them.

# Common locations

- src/lib - generic utility code that doesn't relate to what our app is about directly
- src/models - assumed to be stateless side-effectless types, schemas and logic related to a particular topic
- src/systems - both client and server-side code which may be side-effectful and which may hold module-level state
- src/frames and src/frame-partials - similar to systems but client-only and zustand-based, and have well-defined lifecycle hooks. "partials" are potentially reusable across frames
- src/components - react components. Ideally fairly dumb, delegating most of their logic to models/systems.
- src/messages - contains all of the prose/copy used in the app

# General

Flag any breaking change to persisted data structures or configuration, so the user can deal with it. That covers
the frontend (localStorage) and the backend (database, config, environment variables).

Prefer copy-on-write unless mutation is proven safe or the code is a hot path.

The database is SQLite, so running queries in parallel gains nothing. Sequential awaits on `ctx.db()` are not an I/O
waterfall.

Before writing a helper, check whether an installed dependency already provides it. `date-fns` and `date-fns-tz`
cover zoned day math and time formatting.

Async functions which kick off async work and which return a promise or async iterable should take a cancellation signal by default. For non-lib functions, pass it via the ctx object (see
src/models/context-shared.models.ts). The client is not converted to this pattern yet, so use judgement about when to
upgrade a function. Never leave a dangling promise.

When branching on a union, especially a discriminated one, cover the default case with `assertNever()` from
src/lib/type-guards.ts, so adding a member raises a type error.

Use namespace imports for all nontrivial modules, unless that module has an established convention against it. Each
namespace must be consistent and unique across the app, except for special cases like the imports in context.ts and
context-shared.models.ts. Use convenient abbreviations or acronyms for commonly used lib modules, model modules and
packages. The lib vocabulary is in docs/developers/architecture.md under "Namespace imports everywhere".

Never import rxjs, zustand, react-rxjs or zod directly. Each is reached through its wrapper in `src/lib` (`Rx`,
`Zus`, `ReactRx`, `@/lib/zod`), which re-exports the package alongside our own additions. Import other packages
directly, since a wrapper that adds nothing is just indirection.

Plugins under `plugins/` are the exception for rxjs, because `slm/lib/rxjs-ext` carries only our additions and
rxjs is not part of the slm API contract, and for zod, whose bare specifier is part of that contract and resolves
to the app's own instance through the importmap in index.html.

# Comments

Only write a comment that is _absolutely necessary_: one without which it would be hard to work out what is going
on, and why. Everything else is noise. Default to no comment.

Before writing one, try to make it unnecessary. A precise name is almost always better than a comment explaining a
vague one: `DOCS_SOURCE_REPO` needs no comment where `DOCS` needs three lines. Rationale that belongs to a
particular piece of code is kept with it, in a comment, however long it has to be. Only the high-level shape of the
app is kept in docs/developers/architecture.md.

Never write a comment that:

- trivially explains what the code does, or restates a name, type or condition already visible on the line
- justifies, editorializes or argues for the approach taken
- refers back to previous versions of the codebase, or to why something changed, without an extremely motivating
  reason

Keep the ones that survive no longer than their point needs. Most are one line.

# Documentation, prose and app text

Short declarative sentences, one idea each. State the fact, then the reason if the reason is needed.

Do not use emdashes.

Cut anything that tells the reader how to feel about the code: "worth internalizing", "the honest test", "elegant",
"surprisingly". Cut throat-clearing that delays the fact. Prefer "X does Y" over "the thing to understand about X is
that it does Y".

Say what a thing does to the reader's things, or what the reader can do with it, not where it is or what it has. The
test is whether the reader can act on the sentence without translating it. This is a principle, not a list of
phrases: any sentence whose main verb is possession ("has", "comes with", "contains", "has access to") or location
("is in", "runs inside", "is integrated with") needs a second look, however plain it reads.

Location is fine where it is the point ("`test:e2e` runs inside its dev shell"). Say it plainly then: something is
stored, kept or held somewhere, or can be found there. It does not live or sit there. "Belongs to" is for ownership,
never for location.

Do not hedge a statement to make it safe ("most of", "mostly", "generally", "in most cases"). State what is true
plainly, and name the exception if one matters.

- Before: "A plugin runs inside SLM with full access to it."
- After: "A plugin can do anything SLM can, including editing the queue, running commands on your game servers, and
  reading and changing SLM's database."
- Before: "Most of the app has them, so hover over anything you do not recognise."
- After: "Tooltips can be found throughout the app. Hover over a button, icon or label you do not recognise to see
  more about it."

Look for the most specific verb for the action. Generic verbs such as "tells", "says", "handles", "deals with",
"does", "gets" and "makes" often force the reader to guess the action, so treat each one as a prompt to find a
sharper verb: "describes", "warns", "records", "declares", "rejects". Keep the generic verb when it is already the
precise one, as "gets" is for a function that fetches a value.

- Before: "A "Breaking" note tells you something to do."
- After: "A "Breaking" note describes a change the operator must make to upgrade."

Name the thing instead of leaning on a pronoun. Repeat the noun when "it", "they", "them" or "this" would point back
past the nearest noun, or at something named in an earlier sentence. The reader should never have to search backwards
to work out what a pronoun means.

- Before: "Several admins can edit the queue at once. _Start Editing_ shows the others that you are changing it."
- After: "Several admins can edit the queue at once. _Start Editing_ announces to the other admins that you are editing
  the queue."

Do not use a concept before the reader has met it. Where a term first appears, explain it in place, say that a later
section describes it, or link to its explanation when that is too far away to point at.

- Before: "When the queue runs out, SLM generates a layer from your pool." (the pool is explained in the next section)
- After: "When the queue runs out, SLM generates a layer from your layer pool, the set of layers your server may play.
  _Filters and the layer pool_ describes the pool below."

A page, dialog, button, command or setting that the user operates is an instrument, not an actor. When the user
performs the action, do not make the tool the subject that performs it: say what the user does with the tool, or that
the tool provides the function. Make a system the subject only when it acts on its own, such as SLM generating a layer
when the queue runs out, or a panel displaying what it records.

- Before: "The history page searches past events, players and matches."
- After: "Use the history page to search past events, players and matches."

Do not make the reader the subject of a statement or of a clause ("You configure SLM from the settings page", "the
roles you set in `.env`"). Make the thing the subject instead: "SLM can be configured from the settings page", "the
roles that are set in `.env`". An imperative that tells the reader what to do ("Use the history page to search past
events") is fine, and so is "your" ("your server").

Keep concrete numbers, file paths, code and tables. Those are the signal.

"Team A" and "Team B" are not free vocabulary. They mean `MH.NormedTeamId`, the team normalized across the
team1/team2 swap, as against "Team 1" and "Team 2" for the raw slot. Never use A/B to mean an unordered or
interchangeable side, which is roughly the opposite of what it denotes, and be aware that any UI toggling labels
between A/B and 1/2 will read as driving the `displayTeamsNormalized` setting. Use "one side" and "the other side"
when you need a side with no identity.

docs/ and the README are user-facing. Keep implementation detail out of them, except in docs/developers/architecture.md, which
is for contributors.

docs/features/ is an overview, not a reference. A features page says what each feature is and what it is for, in a few
sentences, and links to the guide page that covers it. It does not enumerate controls, menu items, dialog options,
shortcuts or edge cases, and a new button, menu item or dialog field never earns a sentence there. That detail belongs in
docs/guide/, and only when it is procedure a user needs. Before adding a sentence to docs/features/, check whether the
feature's paragraph already covers it at overview level; if it does, add nothing.

# Editing

Before reporting back on prose you wrote (docs, app text, comments, PR descriptions), re-read every new sentence
against the rules in "Documentation, prose and app text" and "Comments". Check each against the principles, not only
the example phrases they list.

Run `pnpm run format` and `pnpm run check` (or a subset that typechecks your changes) before reporting back.

Once a goal or feature is complete, run `pnpm run lint:fix` and fix all lint errors as a cleanup step.

# Recording what you learn

Record a finding where the next person who needs it will look, in a place that changes or closes along with the thing
it describes. Go down this list and use the first place that fits:

1. **Fix it.** A workaround that exists because a script, harness helper or seed is wrong is a bug in that code. Fix
   the code instead of recording the workaround.
2. **An issue.** A defect or a missing piece that a change to the repo could resolve, such as a bug, a flake or a
   deferred follow-up. Reproduce it first, then file it (see "Flakes"). An issue is visible to every contributor and
   closes with the fix. A memory of it would outlive the fix.
3. **The repo's docs.** A fact any contributor needs about how the app or its tooling works goes in docs/developers/,
   or in a comment beside the code it concerns.
4. **This file.** A rule that applies to every session.
5. **A skill.** A procedure with several steps for a task that recurs, started at a moment that can be recognized,
   with its commands or scripts. Put a skill in `.claude/skills/` by default, where it is published with the repo. A
   skill that depends on one environment, such as a machine, an account or a deployment, is always private. That
   includes every skill naming production hosts, containers or addresses. What private means differs between users
   and machines, so look for a memory that says what to do with a skill that should be private, and ask the user if
   none does. `scripts/worktree.mjs` can link skills kept in `../slm-private-skills/` beside the main checkout into
   every checkout (docs/developers/dev_instances.md, "Env files"). No skill holds a credential.
6. **A memory.** What is left: facts about one machine or account, the user's preferences and corrections, and the
   state of work in progress whose decisions are not yet in code or an issue. A memory is not for code structure,
   git history or a resolved problem.

When a memory's subject gets an issue, a fix, a doc or a skill, delete the memory or cut it down to the part no
other place records.

# Worktrees and the shell

Several sessions share the main checkout at once, each with uncommitted work. Do not edit, commit, stash or switch
branches there unless the user asks for it. Start work with `EnterWorktree` or `pnpm worktree new <name>`, never a
raw `git worktree add`: those two copy in node_modules and the gitignored artifacts (`assets/layer-engine.wasm`,
`layer-db.json`) a build needs. When moving work out of the main checkout, remove the originals there afterwards.

In a worktree session the Bash tool refuses any command it cannot prove stays inside the worktree. Keep commands
flat:

- one git or gh command per call, with no `$(...)` feeding it
- no `for` loops, `xargs` or `bash script.sh` around git, pnpm, npx, sed or gh
- multi-file edits as a script written to the scratchpad with Write and run as `python3 <file>`, not a heredoc

Never `sleep N; tail` to wait on something. Run it with `run_in_background` and get notified when it exits, or use
Monitor with an until-loop. Stop a background job with TaskStop. `pkill -f <pattern>` matches the calling shell's own
command line and kills it.

# Running the app in a worktree

Full details in docs/developers/dev_instances.md.

Do not use ports 3000/5173. A development workspace runs its own instance, with its own database and an emulated
Squad server:

```sh
pnpm dev          # provisions the workspace, then starts the app, client and emulator
pnpm dev --url [page] # just the URL, for reporting, such as `pnpm dev --url /history`
pnpm dev --wait   # block until a running `pnpm dev` answers
pnpm emuctl help  # drive the emulated server: join, chat, end, cycle
pnpm probe <path> # headless chromium against the instance: --shot, --target, --click, --eval, --script
```

`pnpm dev` works from any checkout, including one made by a Git worktree command or an agent. It is long-lived, so an
agent must start it as a tracked background job (`run_in_background`).

`pnpm dev --url` prints the one URL the instance answers on, and it is the only one to hand anyone. Run `pnpm dev
--wait` before opening it: a request that lands during boot bounces into the real Discord oauth flow, which looks
like the bypass is broken when it is not. Edits hot-reload, so there is no need to restart `pnpm dev` after one.

A link to a dev instance points at the page that shows the change, with any query or state that page needs to show
it. Pass that page to `pnpm dev --url` or `pnpm dev --wait`, as in `pnpm dev --url /history`. Link the root only
when the change has no page of its own.

When checking UI with `pnpm probe`, screenshot the element under test (`--target`) rather than the page, and read
the result back only when a picture is the question. A still cannot show hover, overlays that eat pointer events,
or gaps in a hit area: check those with `document.elementFromPoint` at the points that matter.

Never point a development workspace at a real Squad server or the real BattleMetrics org. `pnpm dev` deliberately scrubs those,
and re-adding them means an experiment drives production.

# Pull requests

Check for potential merge conflicts before pushing commits to a PR. For frontend changes, always include a link to
the page of the running dev server that shows the changes (see "Running the app in a worktree").

Treat every CI failure as a bug to find, including one that looks unrelated to the diff. Do not re-run a job and call
it flaky: find the cause, or show the user the evidence that it is a known flake.

# Server side

Read docs/developers/database.md before touching a statement or a transaction. Statements are synchronous: define
them with `SQL.def`, run them with `DB.all/get/run(ctx, stmt)`, and never await one. A transaction callback may not
await, and an `err:` result rolls it back.

Log significant actions taken by the user or by the system via app events (see src/models/app-events.models.ts).

Pass commonly used state via the ctx object. It is always the first argument, or for observables always the first
element of the observable's data tuple. A domain's contexts are kept in that domain's models file (`V.Ctx`, `MH.Ctx`,
...), with the runtime object it carries at `Ctx.Payload`. Check the domain's models file first, then
context-shared.models.ts for the shared primitives, then server/context.ts for server infrastructure. Every context has a
`CtxDef` beside it; see docs/developers/architecture.md, "Context as duck-typed dependency injection".

A function's ctx parameter type should name the minimum context it needs.

# Client side

In the main checkout the vite dev server runs on http://localhost:5173 by default. In a worktree it does not: see
"Running the app in a worktree" above, and do not assume 5173 is yours.

Use stores or frames at minimum whenever:

- A component's state depends on mutable props. Pass the component some variant of `Zus.AnyInput<T>` in the `stores`
  prop instead. That input can be a derived state or event stream from another store, or the store itself.
- Different pieces of state have significant interdependencies. Stores and frames handle reactive state well, so use
  them instead of a useEffect/useState pattern, which is always a code smell. The React Compiler lint follows a
  setState through local functions and past an `await`, so moving the call around does not satisfy it.

Use frames instead of raw zustand stores where the state is non-global and the store may be created and destroyed.
Frames can and should query and subscribe to async data sources directly.

Pass `Zus.AnyInput` instances through components via the `stores` prop. By convention a component defines a `KeyProp`
or `StoreProp` to standardize which property they go on in `props.stores`. Do not use react context to pass stores or
other data sources.

Only use React.Context when the base case of the context not being set yet is harmless. Ask the user before
violating this rule.

In components, prefer modifying or adding selectors over computing intermediate state in the component body with
useMemo. `Zus.useStore` helps here: it merges multiple data sources for use in a single selector.

Never pass `Zus.useStore` an inline selector that computes anything. Put it in the module's `Sel` namespace. A
selector that takes a parameter is a factory wrapped in `RSel.memoizeFactoryLru` (see `LayerQueuePrt.Sel.itemEntry`).

Read external mutable state inside a `useStore` selector, and keep that state copy-on-write. The React Compiler
caches a plain call on its arguments, so a `useStore` call whose result is discarded does not refresh a plain call
beside it.

Use the established `Sel` namespace convention for selectors.

Build a selector over a frame's store from a slice its own module declares with `Zus.slice`, naming every key the
selector reads (`Slice.select`, `Slice.createSelector`). A plain function over the whole store re-runs on every set to the frame. Frames and partials
import each other in cycles, so a module never builds a slice from another module's `Slice`, and reads another
module's selectors at load time only inside a lambda.
Do not deep-compare a list of rows: keep the rows stable with `RSel.memoizeEach` and use `createListSelector`
(docs/developers/architecture.md, "Sel and Actions").

Handle user actions at the top level, in a function in the relevant system or frame's `Actions` namespace. Avoid
closing over or passing state from the component body to the action handler, unless it is indirect state like a
store or another variant of `Zus.AnyInput`.

Never export non-components from .tsx files. It breaks hot module replacement.

Never hardcode a z-index. Take one from src/models/zindex.models.ts via `useZIndex(ZI_OFFSETS.<BAND>)`, picking the band
for what you are layering: in-container overlays, sticky headers, popovers, tooltips, draggable windows, dialogs.
The offsets are relative to the nearest enclosing `BaseZIndexContext` rather than absolute, so a bare `z-50` is
right up until the component is rendered inside a dialog or a draggable window. For sticky headers nested inside
other sticky headers, use the `StickyGroup` component instead of picking offsets yourself: it measures ancestor
heights and assigns both the `top` offset and the z-index.

Before building UI that shows data, look for an existing component that already displays the same kind of data
(filter cards, layer displays, player rows) and reuse or extend it.

Avoid controlled inputs and textareas: do not set `value`. Do the same for other latency-sensitive fields. Debounce
inputs that would otherwise cause frequent re-renders.

Never size or break a layout around the width of text. App text will be translated, and a translation can be much
longer or shorter than the English. Do not pick a breakpoint, container query or fixed width because the English
labels fit it. Let the content decide: group controls that belong together, let each group wrap as a unit with
`flex-wrap`, and let text truncate or wrap where it runs out of room. Breakpoints are for layout changes that do not
depend on text, such as the phone layout or the number of dashboard columns. To check a layout, replace its labels
with longer strings and look at the result.

# Testing

Reserve unit tests for code that is both actually complex and largely self-contained, or at least isolatable. Do not
unit test trivial code. Keep the unit test of a nontrivial migration after the migration ships, as a record of what
was verified about it. Any unit test may be written as a temporary aid during development, as long as it is
deleted afterwards.

Cover most complex features with integration or e2e tests instead. Do not try to exercise all codepaths; focus on
the tricky ones. Where convenient, use semantic html tags, which make the playwright code better and improve
accessibility as a side effect.

When an integration test and an e2e test would cover the same behavior, write only the e2e test. Put the checks the
page cannot see, such as a refusal from the server or a stored row, in the same e2e file as assertions through an
oRPC client (test/harness/orpc-client.ts) or the db readers, on the same fixture.

`pnpm test:integration` and `pnpm test:e2e [spec...]` need no environment setup. Extra args to `test:e2e` go to
playwright. Nothing under test/harness may import `@/messages/i18n`: it imports JSON, which Playwright cannot load.
Tests must not depend on `data/generated/messages`, which exists locally but not in CI.

## Fixtures

Favour vertical scenario files over per-system ones. In test/integration and test/e2e every app fixture boots the
real app as a child process, so fixtures are the unit of both isolation and cost. Before writing a new test file or
booting a fresh fixture, look for an existing scenario file whose app config can carry the test, and extend its
journey: order tests so earlier ones hand their state to later ones, with destructive steps last. Boot a separate
app only when the config is the subject of the test (auth mode, otel, env vars, a second server, agent mode).

A test that needs its own queue, layer requests, repeat rules, pool or settings re-arranges the running app with
`rearrange()` (test/harness/rearrange.ts) instead of booting one. `rearrange()` cannot add filters, users, roles or
in-game admins, so seed at boot every one that any test in the file needs: one that nothing references is inert. Give each test's pool through `rearrange()`'s `pool` option, which starts from the defaults, so no test
reads the pool an earlier one configured.

Merge files to save boots where the boot is most of a file's cost. Do not merge into the longest files: the suites
run files in parallel, so the longest file sets the wall time.

Arrange through the harness, not inline: seeding via createAppFixture options, builders in test/harness/arrange.ts
(queue, filter, role, ...), db and RCON readers in test/harness/inspect.ts (savedQueue, warnsTo, latestMatch, ...).
Do not re-implement these in a test file.

Keep emulated data to what a real server can produce. A steam id belongs to one account, so do not connect two
names under one steam id unless the test is about that.

An oRPC test client stays open for the life of its app. Closing one while the app is up rejects its subscriptions
with nothing awaiting them, which fails whichever test runs next.

## Waiting

Never wait on a duration. `waitForTimeout`, a sleep, or a timeout picked to cover how long something usually takes
all become flakes on a slower machine. Wait for a signal the app publishes instead, and when the app publishes none,
add one to the app:

- Page loads go through `gotoReady()` (test/harness/ready.ts). It waits for `data-app-ready`, which
  src/systems/readiness.client.ts sets once the client has started. A test that needs the layer engine passes
  `signals: ['layer-engine']`. The assertions after it keep the default timeout.
- Roster changes go through `waitForRosterSync()`, and log lines through `waitForLogIngested()`. Both ask the app
  over its control socket (src/systems/control-socket.server.ts) instead of waiting out a poll interval.
- Settled client state is marked on the element it concerns, as the filter editor marks `data-draft-validated`
  once its warnings reflect the current draft.
- A hot stream is subscribed to before the test acts on it, never after.

An assertion that something did not happen proves nothing until the code that decides it has run. Wait for a
positive signal of that first, then assert the absence.

Before typing into an editor that a button makes editable, wait for `toBeEditable()`: the editor drops keystrokes
while it is read-only.

Playwright fails a locator that matches two elements at once, without retrying. A transient element that shares the
role a test looks for, such as a spinner with `role="status"` inside a status, therefore fails the test whenever an
assertion lands while it shows, and a slower machine shows it longer. Do not nest an element inside another of the
same role.

`toHaveCount` and `getByText` count hidden elements. Filter with `{ visible: true }` where a hidden copy can exist,
such as the filter editor's Text tab, which stays mounted with stale text while Builder is shown.

Inline timeouts are for waits on the server's own timers, such as a vote or a roll, and only then.

## Flakes

Whenever a change adds or modifies an integration or e2e test, or changes behavior those tests exercise, check that
it adds no race, in the test or in the code it exercises. Run the relevant tests several times, each time as its own
run. `--repeat-each` is no check on a journey spec: its repeats share one app, so each starts from the state the last
one left.

When several tests in a journey spec fail, read the first failure. A failure restarts the worker on a fresh app, so
the tests after it fail for want of the state earlier tests made.

CI's runners are about half as fast as a development machine. Reproduce a failure that only happens in CI by
building the CI image (`docker build --target test`) and running it with `--cpus=1.5`.

When a failure looks like a flake, search the GitHub issues for it (`gh issue list --search`). A failure the
current branch caused is a regression, not a flake: fix it on the branch.

- If no issue covers it, file one with the failing test, the error and the evidence (the CI run, the trace), tell
  the user about it, and suggest fixing it where the fix looks within reach.
- If an issue already covers it, name the issue to the user and do not suggest fixing it.

# Changelog

When a change is something a user or operator could notice without reading the code or the logs, add a fragment
to `changes/` in the same PR. changes/README.md has the format and the test for what counts. Write it for the people
it affects, following the prose rules above. Otherwise put `Changelog: none` in the PR description, followed by a short reason on the same line. A breaking
change (`!` in the commit subject) always needs an `operators` fragment saying what an upgrade has to do.

# Migrations

Migrations are applied by a custom runner, `pnpm db:migrate` (see ./src/server/migrate.ts). Schema and data changes
are both hand-written `.ts` migrations in src/migrations, registered in src/migrations/registry.ts. Do not run
`drizzle-kit generate`: its snapshot stopped at 0007 and no longer matches drizzle/schema.ts.
