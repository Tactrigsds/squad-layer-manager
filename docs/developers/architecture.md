# Architecture and coding style

The shape of SLM and the patterns that recur throughout it. It is a guide, not a specification. Where the code and this
document disagree, the code wins. Individual modules document their own quirks in-code.

[CLAUDE.md](../../CLAUDE.md) states the rules that this document gives the reasoning for.

## Contents

- [The shape of the thing](#the-shape-of-the-thing)
- [Cross-cutting conventions](#cross-cutting-conventions)
- [Server-side patterns](#server-side-patterns)
- [Client-side patterns](#client-side-patterns)
- [ODSM: optimistic distributed state](#odsm-optimistic-distributed-state)
- [The domain layer](#the-domain-layer)
- [The layer engine (rust/wasm)](#the-layer-engine-rustwasm)
- [Messages and locales](#messages-and-locales)
- [Data and persistence](#data-and-persistence)
- [Plugins](#plugins)
- [Observability](#observability)
- [Testing](#testing)
- [Browser support](#browser-support)

## The shape of the thing

One single-tenant TypeScript process serving a React SPA, talking to one or more game servers over RCON and their
log files. Persistence is a local SQLite database in WAL mode (better-sqlite3 + drizzle), on one connection held for
the life of the process. There is no external datastore.

Two Rust components are kept alongside the TypeScript:

- **The query engine**, compiled to wasm and run in both the server and the browser. Squad's layer set is ~730k
  map/gamemode/faction/unit combinations, too many to filter row-by-row in JS at interactive speed and too many to
  page over the wire.
- **The server agent**, an optional binary installed next to a game server. It streams that server's logs to SLM and
  proxies its RCON, so SLM never holds the RCON password and never needs to reach the RCON port. It is not required
  to run SLM. See [server_agent.md](../guide/operations/server_agent.md).

The tree, in layering order:

| Directory            | What it holds                                                    |
| -------------------- | ---------------------------------------------------------------- |
| `src/lib`            | Generic utilities with no domain knowledge.                      |
| `src/models`         | Framework-agnostic domain: zod schemas, pure reducers, encoding. |
| `src/systems`        | The feature layer. Suffix marks where it runs.                   |
| `src/server`         | Process bootstrap, context types, db, env, oRPC wiring.          |
| `src/frames`         | Client state containers with a lifecycle.                        |
| `src/frame-partials` | Composable slices of client frame state.                         |
| `src/components`     | React components. Presentation, plus a lot of bespoke editors.   |
| `src/routes`         | TanStack Router route definitions.                               |
| `src/emulator`       | A fake Squad server. Backs the test suites and sandbox servers.  |
| `test`               | Integration and e2e suites.                                      |

The layering is `lib` -> `models` -> `systems` -> `components`/`routes`, and it describes **runtime imports only**.
`import type` erases at compile time, so it cannot create a cycle, and the codebase uses upward type imports freely. An
upward value import deserves a second look. The handful that exist are debts rather than precedent.

`src/lib` is stricter. It imports only other `src/lib` modules and installed packages, type imports included, and
`pnpm run lint` rejects anything else. Lib code that needs something from the app takes it as an argument, as
`AsyncResource` takes the `OtelModule` it opens spans through.

### The `.server` / `.client` / `.shared` suffix

Every file in `src/systems` declares which side of the wire it runs on. `*.server.ts` runs in node only and may
import `src/server/*`; `*.client.ts` runs in the browser only; `*.shared.ts` runs in both.

`layer-queries.shared.ts` shows why `shared` matters. It is the single implementation of every layer query in the app:
it executes server-side for RPC callers and inside a browser Web Worker for the layer table UI, both against the same
wasm engine. The client does not call a thin API over a server-side query layer. It runs the query layer itself.

Systems otherwise pair up across the wire (`layer-queue.server.ts` / `layer-queue.client.ts`), sharing types through
`src/models`.

## Cross-cutting conventions

### Namespace imports everywhere

Nontrivial modules are imported as namespaces, with a short abbreviation that is **globally consistent across the
app**. `import * as F from '@/models/filter.models'` means `F` is the filter model in every file that uses it.
Likewise `L` (layer), `LC` (layer-columns), `LQY` (layer-queries), `SM` (squad models), `CS` (context-shared), `C`
(server context), `SLL` (shared-layer-list).

Each module has _only_ one alias, so a reader who knows the abbreviations can read any file quickly. `pnpm run lint`
rejects a second alias for a module, and an alias that already names another module. The lib vocabulary:

| namespace                        | module                                                        |                                                    |
| -------------------------------- | ------------------------------------------------------------- | -------------------------------------------------- |
| `Arr` `Obj` `Str` `Gen`          | `array-utils` `object-utils` `string-utils` `generator-utils` | free functions over a builtin                      |
| `MapUtils` `SetUtils` `ZodUtils` | `map-utils` `set-utils` `zod-utils`                           | no good abbreviation, so none is invented          |
| `Prom`                           | `promise-utils`                                               | promises, abort signals, mutex acquisition         |
| `StateChecks`                    | `state-checks`                                                | development and e2e checks on client state         |
| `DomTable`                       | `dom-table`                                                   | table bodies whose rows react does not render      |
| `Rx`                             | `rxjs`                                                        | rxjs itself, plus our own operators under `Rx.Ext` |
| `Zus`                            | `zustand`                                                     | zustand itself, plus our store helpers             |
| `ReactRx`                        | `react-rxjs`                                                  | react-rxjs itself, plus the first-emit guard       |
| `ItemMut`                        | `item-mutations`                                              |                                                    |
| `GCtx`                           | `generic-ctx`                                                 | contexts with no domain knowledge                  |
| `Find`                           | `subtree-find`                                                | ctrl+F over one subtree                            |
| `Dom`                            | `dom`                                                         | building dom nodes by hand                         |
| `CssRules`                       | `css-rules`                                                   | merging two Tailwind-compiled sheets in order      |
| `TZ`                             | `time-zones`                                                  | wall-clock times in a named IANA zone              |
| `KB`                             | `keybinds`                                                    | key binding tables, and the check for clashes      |

Modules exporting a data structure rather than free functions (`lru-map`, `one-to-many-map`) are outside the
convention.

**Libraries we extend are wrapped, not imported.** rxjs, zustand and react-rxjs are each reached through exactly one
module in `src/lib`, which re-exports the package alongside our own additions, so there is no per-file choice between
two spellings of the same thing. Everything else is imported directly, because a barrel that adds nothing is
indirection.

### Result codes instead of exceptions

The dominant error convention is a returned discriminated union tagged with a `code` field, not a thrown error:

```ts
{ code: 'ok', data: ... }
{ code: 'err:filter-not-found' }
{ code: 'err:permission-denied', ... }
```

Error codes are namespaced by colon (`err:invalid-op:different-user`). Exceptions are reserved for genuine bugs and
for aborts.

Both routes are instrumented. The choice is about handling. An error code is part of the return type, so the compiler
forces every caller to acknowledge it, and `assertNever` forces them to widen when a new code appears. A thrown error is
invisible to the signature, and is caught, or not, at whatever distance the nearest `catch` happens to be.

### `assertNever` on every union

Every `switch` over a discriminated union ends in `default: assertNever(x)` from `src/lib/type-guards.ts`, so adding
a variant turns into a compile error at every site that must cover it. The domain layer has 30+ discriminated
unions, and this is the main mechanism keeping them honest.

### Schema-first models

The zod schema is declared first and the type derived from it (`export type X = z.infer<typeof XSchema>`), near
universally. House conventions:

- `.prefault(...)` rather than `.default(...)`, so defaults are themselves validated.
- `.describe(...)` / `.meta({description})` are **UI**, not only documentation. The settings page renders a
  schema-driven form from them, and the in-app editors render them as tooltips via the generated JSON schema.
- `z.preprocess` is treated as a hazard and banned outright in `GlobalSettings`.
- No `z.brand()`. Nominal-ish typing is done informally through type aliases.

## Server-side patterns

### Context as duck-typed dependency injection

There is no DI container. A `ctx` object is threaded as the **first argument** to essentially every server function, and
capabilities are expressed as intersection types over a branded base. A function declares the **minimal** intersection
it needs:

```ts
async function doThing(ctx: C.Db & USR.Ctx & CS.AbortSignal, ...) { ... }
```

Callers build up context by spreading. A signature becomes a precise, checked statement of what a function touches.
For observables, the same rule applies with the ctx as the first element of the emitted tuple.

**A domain's contexts are kept in that domain's models file.** `V.Ctx` is the vote context, `MH.Ctx` the match-history
one, reached under the same namespace as the rest of that domain, with the runtime object it carries at
`Ctx.Payload`. Three modules stay general rather than domain-owned. `src/lib/generic-ctx.ts` (`GCtx`) holds the
contexts with no domain knowledge (abort signal, logger, span links, deferred work), so code in `src/lib` can take
them. `src/models/context-shared.models.ts` (`CS`) re-exports all of `GCtx` and adds `ServerId`, and is the leaf every
context composes on. `src/server/context.ts` (`C`) holds server infrastructure with no domain models file, plus the
composition root `ManagedServer`.

**Contexts are types, so they erase.** Each therefore has a **def** beside it, following the `XSchema` convention,
giving something to merge, project and check at runtime:

```ts
export type Ctx = CS.Ctx & { vote: Ctx.Payload } & CS.ServerId
export const CtxDef = CD.defCtx<Ctx>()(['vote'], { name: 'vote', extends: [CS.ServerIdDef] })
```

The key tuple is checked against the type: a missing, extra or duplicated key is a compile error naming the
offender. `extends` is what keeps composition from reporting false collisions. `CD.select([...])` projects exactly
those keys out of a wider ctx, which is how a handler avoids carrying context it should not.

### spanOp: the unit of server work

Server functions of any significance are wrapped in `spanOp`, so read this before reading any of them:

```ts
export const dispatchOp = C.spanOp('dispatchOp', { module }, async (ctx, op, opts) => { ... })
```

`spanOp` declares "this is one unit of server work". It returns a function with the same signature, so call sites are
unaffected. It gives the unit four things: it is traced and timed, it logs itself once with a consistent shape, its
outcome is classified (succeeded, threw, or returned an error code), and it can **declare** mutexes to hold for its
duration rather than acquiring them by hand.

Declared mutexes make `spanOp` structural as well as observational. `durableSub` is the RxJS counterpart for long-lived
pipelines, with the same treatment plus error recovery.

Code in `src/lib` cannot import the server, so it opens spans through the `OtelModule` it is handed.
`module.spanOp(name, opts, cb)` is `spanOp` with `module` filled in, and `module.child(name)` narrows the module to a
named part of it. `createModule` in `src/server/instrumentation.ts` builds every module, which is how the server's
`spanOp` reaches lib code such as `AsyncResource`.

### ManagedServer: one live game server

`ManagedServer` is a large intersection representing everything about one running Squad server: rcon, vote, layer queue,
match history, teamswaps, settings, cleanup and an abort signal.

Four patterns hold it together, and each recurs elsewhere:

- **Cleanup tasks are held on the ctx.** Every subsystem's `init*` pushes its own teardown on at the moment it creates
  the thing needing teardown, so nothing maintains a separate destructor that drifts from the setup function. Tasks
  are heterogeneous (a function, a `Subscription`, a mutex, an `AbortController`) and run FILO, with per-task errors
  caught. The same primitive runs at process level for shutdown.
- **Every managed server owns an AbortController**, combined with the caller's signal. The signal stops anything
  watching it. The cleanup array disposes what needs an explicit call.
- **Lifecycle transitions are serialized per server** under one non-reentrant mutex, so the codebase splits each
  operation into a locking entry point and an unlocked `*Locked` internal. Acquiring the lock twice in one call
  stack self-deadlocks, which is the trap when adding a lifecycle operation.
- **Streams resolve the managed server on every tick, not once**, so a crashed and restarted game server heals
  itself instead of leaving every client's subscription silently dead.

### Cancellation, resources and locks

Async functions take cancellation via `ctx.signal` (`CS.AbortSignal`), not a separate parameter. Signals come from
four sources and compose with `anySignal`: the oRPC middleware (per-call), the managed server (per-server), fastify
(per-request), and the process-level shutdown signal.

`AsyncResource` (`src/lib/async-resource.ts`) is a TTL cache for an async value with push-based observation, and the
backbone of every polled thing: admin lists, server info, roster, layer status. It caches the _promise_, so
concurrent callers dedupe onto one fetch, and it keeps a background refetch loop alive only while an observer
exists.

Mutexes are **declared, not acquired**, via the `mutexes` option on `spanOp` and `durableSub`. Underneath,
`src/lib/nodejs-reentrant-mutexes.ts` uses `AsyncLocalStorage` to make re-acquiring a held mutex a no-op rather than
a self-deadlock, and sorts multiple acquisitions into a stable global order so overlapping mutex sets cannot
deadlock. The `IsolatedSubject` family exists because of this: they re-enter the root async context before emitting,
so a subscriber does not inherit the publisher's mutex ownership.

Three mechanisms defer work until an enclosing critical section fully ends:

| Mechanism            | Runs after                | Typical use                                                   |
| -------------------- | ------------------------- | ------------------------------------------------------------- |
| `DB.afterCommit`     | the outermost commit      | don't broadcast a change a rollback would undo                |
| mutex `releaseTasks` | a mutex set fully unlocks |                                                               |
| `ctx.deferred`       | an ancestor awaits it     | best-effort background work, kept inside the ancestor's scope |

### oRPC over a WebSocket

All client-server communication is oRPC over a **single WebSocket**, not HTTP. The router is a flat object of
per-system subrouters, each built from `getOrpcBase(module)`, which installs two middlewares. The first wraps the
handler in `spanOp` and narrows the connection-level signal down to the individual call. The second enforces the
procedure's declared access (see below). Input is validated before either runs.

Site access (`site:authorized`) is checked once, at the HTTP upgrade. The ctx object minted there lasts for the
lifetime of the socket and is reused for every RPC over it. Everything past site access is checked per call.

Db access is deliberately **not** middleware. Handlers attach a db explicitly.

### Declared access

Every entry point states what it requires, as data, in one place per kind of entry point:

| Entry point           | Declaration                                                   |
| --------------------- | ------------------------------------------------------------- |
| oRPC procedure        | `PROCEDURE_ACCESS` in `src/models/procedure-access.models.ts` |
| page                  | `PAGE_ACCESS` in `src/systems/page-access.client.ts`          |
| in-game command       | `access` on each `declareCommand` in `command.models.ts`      |
| Discord slash command | `SLASH_COMMANDS` in `discord.server.ts`                       |
| plugin procedure      | `.meta({ access })`, required when the router registers       |
| plugin command        | `access` on the command declaration                           |

The procedure and page manifests are keyed by router path and route id, and typed against them, so adding either
without an entry is a type error.

A declaration is an `RBAC.Access`:

- `none` declares there is nothing to check, and why: `public`, `self` (keyed to the caller) or `filtered` (the handler
  narrows its answer row by row).
- `req` is checked before the entry point runs, from its input alone.
- `in-handler` is checked by the entry point itself, because it depends on state it has to load. Its optional
  `before` is checked up front all the same.

A requirement is an `RBAC.Req`: a tree of `perm`, `view-server`, `timeout`, `settings-write` and the other leaves,
joined by `any` and `all`. It is data, so the same value is evaluated by the server's middleware, by the client to
decide whether to offer an action (`RbacClient.useAccess`), and by the unit test that checks every entry refuses a
user holding nothing. A denial names each unmet leaf.

On the client, a subtree that is hidden or replaced on a denial goes inside `<RequireAccess>`, which mounts it only
when access is held, so its hooks and queries never run for a user who would be refused. A control that stays
rendered and is only disabled reads `RbacClient.useAccess` instead. Both take a procedure path, a page, or a
requirement of their own.

The middleware answers a refused call with the denial as its output, and records a refused mutation as a
`SLM_PERMISSION_DENIED` app event. A refused stream yields the denial and holds, rather than ending, because the client
resubscribes to a stream that ends. An open stream is re-checked whenever the caller's permissions are invalidated:
losing access replaces what it sends with the denial, and regaining it ends the stream so the resubscription
succeeds. The client's type for each checked procedure includes the denial (`PA.ClientRouter`), so every caller has
to handle it.

A server-side entry point outside oRPC that does what a procedure does on the caller's behalf checks that
procedure's entry with `Rbac.tryDenyProcedureAccess`, so the two cannot drift.

### The MCP server and the REST API

`/mcp` and `/api/v1` serve oRPC procedures to callers holding a bearer token: a personal access token, or an OAuth
access token (`api-tokens.server.ts`). Neither has a router of its own. `PROCEDURE_EXPOSURE` in `src/models/procedure-exposure.models.ts` holds an entry for every
procedure, like `PROCEDURE_ACCESS`: a description that exposes it, or `Expose.no(reason)`. `RESOURCES` in the same file
places each exposed procedure on a REST resource and verb, and a type check requires each `{param}` in a path to be a
field of the bound procedure's input. `rest-api.server.ts` refuses to start if an exposed procedure has no resource.

`exposed-api.server.ts` resolves the table against the router at startup and calls a procedure with oRPC's `call`
and its path, so the procedure's own middleware runs: the layer data check, its access entry and the denial app event.
A token's context is the one a websocket connection carries, without the websocket, and with a `wsClientId` of the form
`api:<tokenId>:<random>` that is never registered as a connected client. Server streams take the caller's context
(`SquadServer.stream$`) rather than looking up a connected session, so they serve both kinds of caller.

Every token carries an `AT.Grant`. A call's context holds it as `apiGrant`, and `Rbac.getRbacForDiscordUser` narrows
the user's permissions by it (`RBAC.narrowToGrant`), so every check made during the call, in a handler or out, sees
the narrowed set. A read-only grant is refused at `ExposedApi.invoke` for any procedure whose exposure kind is `write`.

`oauth.server.ts` makes SLM the OAuth 2.1 authorization server for both endpoints: discovery metadata, dynamic client
registration, the authorization code grant with PKCE, rotating refresh tokens and revocation. Its consent page is the
`/oauth/authorize` route of the web app, which answers through the `oauth` procedures. Grants are stored in
`oauthGrants`. Authorization codes are kept in memory for a minute.

An MCP tool over a stream answers with the stream's first value. REST answers a `GET` on a stream with server-sent
events unless `?snapshot` asks for the first value. An `err:*` result maps to an HTTP status in `outcomeOf`.

An MCP tool's input schema must be an object, or clients reject the whole tool list. `mcp.server.ts` merges a union of
object inputs into one object, and offers any other input as `{ input }`, unwrapping it on the call. The app refuses to start, and the
docs build fails, if a tool schema is still not an object.

Outputs are written by `ApiJson.stringify` (`src/models/api-json.models.ts`), which names layers by layer text rather
than dense ids, since an API caller cannot load the layer data a dense id is relative to. It finds dense ids by field
name (`layerId`, `layerIds`, `<x>LayerId`, `<x>LayerIds`), so a new output needs nothing as long as its layer id
fields follow that convention. An exposure entry's `layerIdKeys` names any field that does not.

A new procedure needs an exposure entry, and if it is exposed, a resource and an `API_VERSION` bump. A procedure that
edits through an op protocol, such as `layerQueue.dispatchOp`, is left out, and a granular procedure that applies and
saves in one call (`layerQueue.addItems`) is exposed in its place.

**The SLM API is versioned by hand, the way the plugin API is.** `API_VERSION` in
`src/models/procedure-exposure.models.ts` is the semver of what `/mcp` and `/api/v1` offer, apart from the version of
SLM and from the plugin API's `API_VERSION`. Every response from either endpoint carries it in an
`SLM-API-Version` header, set on the raw response in fastify's `onRequest` hook so that hijacked replies carry it too.
`slm_version` and `GET /api/v1/version` return it as `apiVersion`, and the OpenAPI description gives it as
`info.version`.

A breaking change moves the major, an addition the minor, and a fix the patch:

- major: a tool, endpoint or field is removed or renamed, an input becomes required or narrower, a field of an answer
  becomes optional, nullable or another type, a closed union in an answer gains a member, a call needs a new
  permission, or a path, method, status or meaning changes.
- minor: a new tool or endpoint, a new optional input or accepted value, a new field in an answer, a new `err:*` code,
  or a deprecation.
- patch: behavior or a schema brought in line with what is documented, when no client relies on the old behavior.

The docstring on `API_VERSION` lists the full rules. `src/exposed-api-report.md` is a generated snapshot of every MCP
tool's input schema and annotations and of every REST operation and shared schema in the OpenAPI description, without
descriptions. `pnpm exposed-api:report` regenerates it and refuses to write unless `API_VERSION` moved: any changed line
needs a bump, and a removed line needs a breaking one. The diff is judged against origin/main's copy, so a branch bumps
once. CI and the pre-push hook run `pnpm exposed-api:report:check`. SLM declares no schema for answers, so a change to what a
call answers with is review's to catch, and needs a bump by hand.

## Client-side patterns

Most of the client's state is neither global nor local. It belongs to "the server dashboard you currently have open",
which is created and destroyed as you navigate. Frames hold that state.

### Stores, frames, partials

**A zustand store** is the primitive, used directly for app-global singletons: selected server, public settings,
presence.

**A frame** is a reference-counted, keyed, lazily-created and torn-down zustand store, managed by a singleton
`FrameManager`. `setup()` runs once per instance and subscribes to async sources directly (oRPC observables, piped
through RxJS), writing results back with `set()`. There is no separate "async state" concept. Instances are keyed by
deep equality, so structurally-equal inputs share one instance, and release is refcounted with a
`FinalizationRegistry` backstop.

```ts
const frameKey = useFrameLifecycle(SquadServerFrame.frame, {
	input: SquadServerFrame.createInput(props.serverId),
})
useFrameTeardownOnUnmount(frameKey)
return <ServerDashboard stores={FRM.toProp(frameKey)} />
```

A key belongs to whoever called `ensureSetup`, and `dropKey` stops it resolving even when other keys keep the instance
alive. The dashboard drops its key when it unmounts while the nav bar and presence hold their own, so a window opened
with the dashboard's key would otherwise render from a dead key. Anything rendering from a borrowed key registers with
`frameManager.onBeforeRelease(key, ...)`. The callback runs just before the key stops resolving, whether by its own drop
or by the instance being disposed. It runs ahead of the abort signal and cleanup tasks. Draggable windows do this
through `dependsOn` on their `WindowDefinition`: `frameDependency(props.stores.squadServer)` closes the window at that
moment. `frameDependency` is one `WindowDependency`. Anything else a window cannot outlive can implement the same shape.

**A frame-partial** (`src/frame-partials/*.partial.ts`) is not a frame. It is a module exporting a slice type, an
`init*(args)`, and its own `Sel`/`Actions`, which a real frame composes by intersecting the types and calling
`init*` from `setup()`. This is how a large frame stays modular without every slice needing its own FrameManager
entry.

### Zus

`src/lib/zustand.ts` is the client's central abstraction. Its key type unifies a raw zustand store, a frame instance
key, a react-query options object and a react-rxjs `StateObservable`:

```ts
type AnyInput<T> = AnyStore<T> | QuerySource<T> | StateObservable<T>
```

Everything downstream accepts `AnyInput`, so a component does not know which of the four it was handed.

`Zus.useStore` is the sanctioned read path in components, and `Zus.getState` is its non-subscribing counterpart
outside render. Both are overloaded the same way: one input returns its state, N inputs plus a trailing selector
calls `selector(...states)`. Merging several sources into one selector is the intended way to derive state:

```ts
// in a component: subscribes, and re-renders when the derived value changes
Zus.useStore(ConfigClient.Store, UPClient.Store, Sel.clientPresence)

// in an event handler: reads once, subscribes to nothing
const presence = Zus.getState(ConfigClient.Store, UPClient.Store, Sel.clientPresence)
```

The two call shapes match, so moving a selector between render and handler code is a mechanical edit.

Every `useStore` call that names the same sources and the same selector function shares one subscription. A change
to the sources runs that selector once, and React hears about it only in the components whose result changed. A
module-level selector therefore costs one run per change however many components read it, and a per-item selector
from `RSel.memoizeFactory` costs one run per item without passing through React. An inline selector is a new
function each render, so it gets a subscription of its own and resubscribes when it changes. Query sources and
`useStore_Susp` keep a subscription per call.

#### Slices

A frame composes several partials into one store, and every `set()` replaces the store's root object. A selector over
the whole store therefore runs on every set, whichever partial made it. A slice names the top-level keys a group of
selectors reads, so that a selection runs only when one of those keys changes:

```ts
// in the partial: typed against the store once, and spanning one key or several
export const Slice = Zus.slice<Store>()('queue')

export namespace Sel {
	// the selector's state is typed Pick<Store, 'queue'>, so reading another key is a type error
	export const layerList = Slice.select((store) => store.queue.rbSession.localState.list)
	export const isModified = Slice.createSelector([mutations], ItemMut.hasMutations)
}

// a selector reading several partials names all of their keys
const QueueSlice = Zus.slice<Store & ChatPrt.Store>()('switchRequests', 'chat')
```

A module declares every slice it builds selectors from, and names other partials' keys against their store types
rather than importing their `Slice`. Frames and partials import each other in cycles, so another module's exports can
still be undefined while a module loads. The same goes for another module's selectors in a module-level input array:
wrap them in a lambda (`(s) => ChatPrt.Sel.players(s)`).

`Slice.select`, `Slice.createSelector`, `Slice.createDeepSelector` and `Slice.createListSelector` attach the slice's
keys to the selector they return. The keys describe the selector's first source. Any further sources it takes are
watched whole. A selector without keys runs on every change to its sources. `Zus.useShallow` and
`Zus.useDeep` keep the keys of the selector they wrap; any other wrapper drops them.

Each source keeps one subscription, with its listeners indexed by key. A set compares the old and new value of each
key that some selection reads, and notifies only the selections reading a key that changed.

#### State checks

`src/lib/state-checks.ts` runs checks that cost too much for production. They run in development, and in every e2e
test, whose fixture switches them on before the app loads:

- A slice selector that reads a key outside its slice throws, and logs a `[state-check]` error. The e2e fixture fails
  the test on one.
- `RSel.memoizeEach` recomputes every result it reuses and logs a `[state-check]` error when the two differ.
- A selection whose selector returns a new value equal to its last one logs a `[state-stability]` warning, once per
  selector. That is wasted renders rather than a wrong value, so it fails nothing.

`Zus.toObservable(store)` converts any store into an `Observable<[state, prev]>`, which is how frames drive RxJS
pipelines from zustand state, and how ODSM side effects react to prev/next diffs.

### Sel and Actions

Every stateful client file exports two namespaces:

- **`Sel`** holds pure selectors, memoized with `reselect`, and built from the partial's slice where the store is a
  frame. Per-item selectors should index, not scan: one O(N) pass building a `Map` plus an O(1) lookup beats each
  item's selector walking the list, which is O(N^2) on every change and shows up in a profiler as recompute rather
  than re-render.

`RSel` offers three selector creators. They differ in how a recomputed result is compared with the last one:

| creator              | result kept when                       | for                                                 |
| -------------------- | -------------------------------------- | --------------------------------------------------- |
| `createSelector`     | never; inputs are compared instead     | results that change only when their inputs do       |
| `createListSelector` | every element is the same by reference | arrays of state values, primitives or memoized rows |
| `createDeepSelector` | the whole result is deeply equal       | small objects built fresh on every run              |

A list of objects built per element, such as an enriched player row, keeps its elements stable through
`RSel.memoizeEach`, keyed on the element's source object, and goes through `createListSelector`. A deep compare of a
roster-sized list walks every row on every change. The creators memoize results on their inputs only, one entry per first input, held weakly when that input is an
object (`RSel.anchoredMemoize`). A closed frame's entries are freed along with its state, and several open frames
reading one selector keep an entry each. reselect's default `weakMapMemoize` holds every primitive input it has seen
for the life of the app.

- **`Actions`** holds every user-initiated operation. An action takes `stores` (a `KeyProp`) as its first argument
  and resolves the concrete store itself. Actions must not close over component state.

Components pass `stores: SomeFrame.KeyProp`, built by `FRM.toProp`. React context is not used for stores. Frame
instances are refcounted per consumer, and context would hide who keeps an instance alive and who only reads it.

### Component rules

Conventions from CLAUDE.md, each with a specific reason:

- **Never export non-components from a `.tsx` file.** It breaks hot module replacement. Hence the `*.helpers.ts`
  files next to components.
- **Avoid controlled inputs** (do not set `value`); debounce anything that would re-render often.
- **Prefer adding a selector over `useMemo` in the component body.**
- **`useEffect`/`useState` interdependence is a code smell.** Use a frame instead.
- React Compiler is on, and memoizes against stable mutable objects. Derive render data from React state or a
  selector, never from a mutable object whose identity does not change with its contents.
- **Never hardcode a z-index.** Take an offset from `src/models/zindex.models.ts` via `useZIndex(ZI_OFFSETS.<BAND>)`. The
  bands are relative to the nearest enclosing `BaseZIndexContext`, so a popover opened inside a dialog lands above
  that dialog without either callsite knowing about the other.
- **One overlay per list, not per item.** A closed Radix ContextMenu or DropdownMenu is about fifteen fibers and a
  document keydown listener, and a closed Select renders every one of its items. A list delegates right-click and
  long-press to its body and opens one shared menu with the target it reads off the element hit (`PlayerTable` in
  `teams-panel/player-table.tsx`, and the feed below). `Tooltip` keeps its state machine in a plain object
  (`use-follow-tooltip.ts`) and mounts its node only while open, so a closed one costs three hooks.

### Keyboard shortcuts

Every shortcut SLM binds is declared in `src/models/keybinds.models.ts` (`KEYS`), with the scope types it binds in. The
browser's, sonner's and CodeMirror's shortcuts are declared beside them. A handler never decides whether a key is its
own: `src/systems/keybinds.client.ts` (`KBClient`) dispatches each key to the binding that answers it.

**Scope types are static.** Each type names the types it can sit within, and can be `isolated` (keys pressed in it
never reach the scopes around it, as in a dialog or a window), `modal` (a key with nothing focused goes to the topmost
open one), or a `leaf` that holds no other scopes (a text field). A type that `extends` another is that type too, so
`<DialogContent kbScope={…}>` with a specialized dialog type still answers submit. `src/lib/keybinds.ts` checks the
table: two bindings clash when they share a key on either platform and a key could reach both. The one closer to the
key may take the other's keys only by naming it in `shadows`, as a text field's own undo shadows the editor's.
`keybinds.models.test.ts` fails CI on a clash, a stale `shadows` entry, or a CodeMirror key bound around an editor and
left undeclared. A development build checks the table on startup.

**Scopes are opened at runtime.** A component calls `KBClient.useScope(type, handlers)` and puts the handle's `ref` on
its element. The handlers are one object keyed by binding id, typed to the bindings the type answers, so a scope cannot
register a binding twice or one its type does not answer. The scope a component renders inside, read from
`KBClient.Context`, is its parent, which follows a dialog or popover back to its opener through a portal. A development
build checks each parent against the table when the scope mounts. `DialogContent`, `PopoverContent`, the alert and
headless dialogs, draggable windows and the history page open their scopes themselves. A menu, select or sheet opens
none, and passes keys to the scope it was opened from (`useInheritAttrs`), so an open menu never swallows a shortcut. A
region rendered without React marks its element with `typeAttrs(type)` and registers its type's handlers once with
`handleType`, as the feed does.

**One listener dispatches.** It listens on the document in the bubble phase, so every focused control, React handler
and CodeMirror keymap has the key first, and a key one of them claims with `preventDefault()` is left alone. Otherwise
the dispatcher walks the scopes around the key's target, innermost first, and asks each in turn:

- a browser or library binding stops the walk and leaves the key to its owner
- a button binding (submit, undo, redo) clicks the button the scope marks with `KBClient.buttonAttrs(id)`, so a
  disabled button blocks the key as it blocks the mouse
- any other binding runs the scope's handler, which can return `false` to pass the key outward

The walk ends at an isolated scope. A key pressed with nothing focused goes to the topmost open modal scope, or else to
a hovered scope whose type takes hovered keys (a find region), or else to the scope last pressed or focused in. Scopes
that are hidden or closing are skipped. Held keys repeat only bindings declared `repeat`.

In a development build an observer listens before everything else, and warns about a declared key that something
stopped before the dispatcher saw it, or claimed without declaring a binding that explains it.

To add a shortcut, declare it in the table, then register its handler on the scope that answers it. A key that only
reaches the focused control, such as Enter in an input, is not declared.

Escape is not declared yet. Radix answers it in the capture phase for the topmost dialog, popover or menu, and nine of
our own handlers settle the rest by listener phase and `stopPropagation`. It moves to the dispatcher in one change:
each overlay will register a dismiss binding, and Radix's own will be turned off through `onEscapeKeyDown`.

### Send markup, not data, where the client only displays it

Where the client displays a result and does nothing else with it, the server sends the result as html rather than as
data for the client to render. The client inserts the markup without turning data into nodes, and a row's template runs
in one place.

Anything the client needs from an element after it is inserted is written onto the markup as a data attribute: the
player a context menu is for, the window a name opens and its argument, the match a tooltip describes, the key a
results row expands by. Delegated handlers (`feed/interactions.ts`) read the attributes off the element hit at
interaction time, so the client keeps no per-row state. `feed/render-context.ts` declares every attribute
(`MENU_ATTR`, `WINDOW_ARG_ATTR`, `ROW_EVENTS_ATTR`, ...) and the helpers that write them.

Data the client uses beyond displaying a row still travels as data. A matches page sends its `MH.MatchDetails` beside
its markup, because tooltips and the events under an expanded row resolve their match against them. Writing a whole
match onto every row that names it would repeat it many times per page.

The history page applies this to every result type. `history.query` renders events with the feed's row templates
(`feed/rows.tsx`), and players and matches with `history/templates.tsx`, all on the server, and returns them as
`rowsHtml`. The page inserts the strings into a list or a table body. Expanding a results row fetches more markup,
which `interactions.ts` inserts into the row's panel. `format: 'wire'` is the exception: the player details window
asks for events as data, because it interleaves past events with live ones.

A view that keeps changing its data on the client needs the data. The live activity feed receives events over a
subscription and appends a row for each, so it builds its rows on the client, as the next section describes.

### Consider the dom api over react on very hot render paths

React pays for every fiber it creates. In a dialog the cost is noise. In a list that mounts hundreds of rows in one
update, it dominates: opening a past match in the activity feed mounts ~600 rows and ~10,000 nodes at once, which
react spent ~200ms on and the browser spends ~35ms on. On a render path that hot, build the nodes with the dom api
instead.

The approach fits rows that react buys nothing for: no state, no props that change after mount, no children that
reorder. The feed's rows are inert jsx templates with no hooks or handlers (`feed/rows.tsx`, `feed/atoms.tsx`).
`feed/static-render.ts` walks a template straight to dom nodes, and `feed/feed-list.tsx` appends them. Interaction
works as it does for server markup: one delegated handler per kind of interaction (`interactions.ts`) and one shared
radix instance per overlay (`dom-overlays.tsx`), rather than one react root per name.

A history result is the same kind of row list, running to thousands of events, so the history page builds no rows on
the client at all. The server renders the same templates to html, and the browser parses each
page of markup in one pass. Rows offscreen are held behind `content-visibility: auto`, so the browser lays out only
the rows in view. The activity feed and the history page draw a row from the same template, so a row looks the same
in both.

### Live tables

The player tables and the layer table show rows that change while they are on screen: a kill changes two players'
stats, a click selects a row, a sort or a join reorders them. `DomTable.Body` (`src/lib/dom-table.ts`) keeps react
out of those updates. The body owns one `<tr>` per row, and `components/dom-table-body.tsx` renders each row's cells
into it through a portal.

- A selector produces the rows, already filtered and sorted (`TeamsPanelPrt.Sel.teamRows`,
  `LayerTablePrt.Sel.pageRows`). The table subscribes to it with `Zus.selection` and `Zus.useWatch`, which run the
  selector outside react and hand each new result to `body.setRows`.
- `setRows` compares rows by identity, by key. A row whose object changed re-renders its own cells. A reorder moves
  `<tr>` elements with `insertBefore` and renders nothing. Only an added or removed row re-renders the table
  component, to add or drop a portal. Rows must therefore keep their identity while unchanged (`RSel.memoizeEach`).
- State that shows only as styling, such as selection or a saved swap, is a flag. `setFlag` writes attributes to the
  rows whose state changed. `RowCheckbox` renders no checked state: `DomTable.writeCheckbox` writes it, and a checkbox
  that mounts later reads it back off its `<tr>`.
- Row attributes the handlers and tours read are written by the body's `decorate` function, not by react. Clicks,
  drag-to-select and the context menu are delegated to the `<tbody>`, and find their row with `DomTable.rowKeyOf` or
  a data attribute.
- `DomTable.sortRows` and `DomTable.toggleSort` replace a table library's sorting. A sort is `{ id, desc }[]`, and each
  id names a sort key rather than a column, so a sort can use a key no column shows (`squadStats`).

The header stays ordinary react: it changes only with the sort, the filters and the visible columns.

### Feed and history rows

The ambient state a row is built against (which server, how teams are labelled, the active player grouping) is a
`RenderCtx` (`feed/render-context.ts`). Its identity determines whether a row is stale.

`feed/atoms.tsx` builds a player, a squad, a team, a layer and a timestamp. The react components of the same names
(`PlayerDisplay`, `SquadDisplay`, `TeamFactionDisplay`, `MapLayerDisplay`, `ShortLayerName`) mount those atoms, so a
react view and a feed row draw the same markup. `feed/rows.tsx` holds a template for every row type. A plugin event
that its plugin renders itself is the exception: the plugin's renderer is a react component, so `feed-list.tsx`
portals it into a placeholder row. Templates take their text from `I18n.ambient`, which the server points at the
viewer's locale while it renders a page.

Every top-level row carries its event's id (`data-dom-row`), plus the ids of any events it folds in. A row selection
(`selection.ts`) is two of those ids, dragged from the rows' time gutter and painted back on as an attribute, so it
survives a feed rebuilding its rows. Its ends resolve by containment, so a link from the activity log still finds
them on the history page where a warn burst was grouped differently. The history page keeps the selection in its
url as `sel`, beside the query rather than in it, and loads pages until both ends are in when a link is opened.

A selection as text has one builder, `row-text.ts`, which walks the same row templates as `static-render.ts`. The
activity log runs it over the events it holds. History rows reach the browser as markup with no events behind them,
so the history page asks the server (`history.selectionText`), and the discord listener (`history-links.server.ts`)
calls the same function to quote a linked selection.

The history url itself answers as plain text or csv when asked (`contentType`, or an Accept header preferring one, with
the param winning). Events come as text: the url's selection if it has one, else one page from its `cursor`. Players and
matches come as a text table or csv, one page by `page` (see `result-table.ts`). Either way the next page's url is in a
`Link: rel="next"` header. In dev, vite's middleware hands `/history` to fastify before its own spa fallback can answer
it (see vite.config.ts).

Everything that queries history needs `history:query`, and checks it where it enters: the rpc procedures, the url's
raw forms, and the discord listener (see `History.denyUnlessHistoryQuery`).

### Charts

Charts are written in-house. `src/lib/chart.ts` (`Chart`) holds the geometry as pure functions (a nice integer axis,
stacking a row of series values, projecting a value onto pixels), and the components in `src/components/charts` render
SVG from it. The data a chart draws (`Chart.Series`, `Chart.Row`) is built by a selector, so a chart component holds
nothing but its own hover state.

A chart option object is a second, untyped description of state we already model. The one chart in the app used a few
hundred kilobytes of echarts to draw two stacked bars. All we need of a charting library is a scale, a stack and a tick.

Hover tooltips on a chart use `TrackingTooltip` (`src/components/ui/tracking-tooltip.tsx`), which follows the pointer
instead of anchoring to a trigger: chart segments and legend swatches are too small and too dense for Radix to anchor to
one at a time. The caller owns which target is hovered and passes the content for it. Passing `null` closes it. Movement
is written to the node's transform from a pointermove listener, so following the pointer never re-renders React.
Placement maths (which side of the pointer, clamped to the viewport or a boundary element) is in `src/lib/floating.ts`
(`Flt`).

## ODSM: optimistic distributed state

`src/lib/odsm.ts` (Optimistic Distributed State Machine) keeps collaboratively edited state coherent across the server
and every connected client. It reconciles two admins editing the queue at once when one of them has 80ms of latency.

The state machine is defined **once**, in a `.ts` model shared by both sides, as a pure
`Reducer<Op, State, SideEffect>`. It runs in three places against three different base states: the client applies an
op optimistically the instant you perform it, the server applies the same op authoritatively, and the client
reconciles its guess against the server's replay. Ops are deterministic, so the two normally agree. The library has
no I/O, no transport and no zustand, which is why the same file backs both sides.

A client session carries a **synced** timeline, what the server has confirmed, alongside a **local** one, what you
are looking at.

Before touching a reducer:

- **Rejection throws `RejectedError`**, and it is all-or-nothing for the batch, since ops handed in together are
  dependent. This is the one place the codebase deliberately throws rather than returning a result code, because it
  has to unwind an arbitrarily deep reducer.
- **Rejection means different things depending on where the op came from.** A rejected client-authored batch is
  dropped entirely and never sent. A batch that arrives over the wire keeps its ops in history for coherence but
  leaves state untouched.
- **The same op is replayed against several base states.** This is why reducers must be pure, and why side effects
  are _returned_ rather than performed. For the same reason a side-effect handler must never have reduced state
  threaded into it: react to the resulting state via store subscriptions instead.
- Op history is **bounded**, so it is a reconciliation buffer, not an audit log. Durable history is the app-events
  subsystem's job.
- **Client update handlers run inside the watch's retried region**, through the `apply` option of `RPC.observe`.
  An update the handler cannot apply restarts the watch, and the `init` that follows replaces the state the lost
  update would otherwise have left diverged.

Three state machines are built on it today, each as a model/server/client trio:

| Machine                      | Model (reducer)                          | Server                                | Client                                      |
| ---------------------------- | ---------------------------------------- | ------------------------------------- | ------------------------------------------- |
| Shared layer list, the queue | `src/models/shared-layer-list.models.ts` | `src/systems/layer-queue.server.ts`   | `src/frame-partials/layer-queue.partial.ts` |
| Team swaps                   | `src/models/teamswaps.models.ts`         | `src/systems/teamswaps.server.ts`     | `src/frame-partials/teamswaps.partial.ts`   |
| User presence                | `src/models/user-presence.models.ts`     | `src/systems/user-presence.server.ts` | `src/systems/user-presence.client.ts`       |

The layer queue is the fullest example. Presence is the outlier: its client half is held in a plain global store rather
than a frame partial, because presence is app-global.

A rotation's items run on the same shared layer list. `src/systems/rotation-edit.server.ts` keeps one SLL session per
rotation being edited, accepts a whitelist of the queue's client ops, and writes the list to the `rotations` table on
save. `LL.ListHost` names what a list belongs to, a server or a rotation. The list editor, the layer pickers and
`LayerQueuePrt` take a host, and `ListHostPrt` (`src/frame-partials/list-host.partial.ts`) carries what each host
supplies: its settings, its repeat rules and its item statuses. Server-only parts of a row, such as vote state and the
next-layer badge, render only for a server host.

A rotation that has not been created yet, on `/rotations/new`, has the host `new-rotation`. No server session holds its
list: `LayerQueuePrt` applies its ops to the local session and never sends them, as the filter editor does for a filter
that has not been created yet. Its client is present in the `new-rotation` place, so the add-layers and vote dialogs
open on it the way they open on a saved rotation's page. Create sends the list with the rotation's details.

### Undo and redo

Nothing can be taken back out of an ODSM timeline, so undo is a new op that reverses an earlier one, sent like any
other edit. Each client keeps its own stack (`src/lib/undo-stack.ts`) and undoes only its own edits. Every replica
sees the undo, and the server needs no notion of history beyond what the op carries.

The two editors build the reversing op differently, because only one of them can trust the client with it:

- **The filter draft** inverts on the client. `FE.invertOps` turns a batch into the ops that reverse it, computed
  against the state before the batch. An inverse names what it restores in full, so it overwrites another user's
  later edit to the same node and nothing else. `insert-subtree` exists so a deleted node comes back under its own
  ids.
- **The shared layer list** reverts in the reducer. The server refuses a client add that carries another user's note,
  and re-stamps the tags on any item a client adds, so a client cannot put a deleted item back itself. Instead the
  reducer keeps a `RevertRecord` per user op: the top-level items the op replaced or removed, found by reference since
  no item is mutated in place. A `revert` op names op ids, and every replica restores the same items from its own
  records. Redo is a revert of the revert. Records outlive a save, so an edit stays undoable after it, and the reducer
  refuses a revert of another user's op.

An undo can return an item to how it was saved, so the reducer clears a highlight once its item matches the saved list
again.

A client relies on ODSM to apply its ops in the order it sent them, and an undo depends on that: a queue revert that
lands before the op it reverts finds no record. oRPC handles each websocket message on its own, so a dispatch handler
takes its session's lock before its first await. The queue's handler awaits permission and pool checks before
`dispatchOp` takes the queue lock, so it first takes a lane per client (`src/lib/ordered-lanes.ts`) that holds each
client's ops in arrival order.

Each editor opens a keybinding scope, and its Undo and Redo buttons answer the keys, as _Keyboard shortcuts_ above
describes.

## The domain layer

### Entities

An entity is a named thing that users create, share and edit, such as a filter or a rotation. Entities share one
pattern, so the server, the client and plugins treat each entity alike. Rotations follow the pattern most closely,
and a new entity copies their shape:

- **Model.** `rotations.models.ts` declares the entity (`RotationSchema`), what a create accepts
  (`NewRotationSchema`), what a patch may change (`MetaPatchSchema`, `UpdatePatchSchema`) and the row mapping
  (`toRow`). The id is a readable slug derived from the name (`idFromName`), so urls, commands and plugin code can
  name a rotation.
- **Owner and contributors.** An owner is a user, a plugin or the system (`F.FilterOwner`), stored in mutually
  exclusive columns under a check constraint. Contributors are users or roles, stored in tables of their own
  (`rotationUserContributors`, `rotationRoleContributors`). RBAC infers a role from each (`rotation-owner`,
  `rotation-user-contributor`, `rotation-role-contributor`), and those roles grant permissions scoped to the one
  rotation (`rotations:write`, `rotations:manage`). A global permission (`rotations:write-all`) covers every rotation.
  A write that changes an owner or a contributor invalidates the cached permissions of the users it affects.
- **Access.** Every procedure declares its access in `procedure-access.models.ts` (see
  [Declared access](#declared-access)). Reads are public. A write requires the scoped permission, resolved from its
  input (`RBAC.getWritePermReqForRotation`). A procedure checks access in its handler only when its input cannot name the
  requirement: adding a contributor depends on the rotation's owner.
- **One write path.** `rotation.server.ts` exports one function per write (`createRotation`, `updateRotation`,
  `deleteRotation`, `cloneRotation`, `addContributor`, ...). The orpc router and the plugin API
  (`plugin-api/systems/rotation.ts`) call the same functions, so a plugin's write lands the way an admin's does. Each
  write runs its read-modify-write in a transaction, then emits the mutation and records an app event
  (`SLM_ROTATION_CHANGED`, `SLM_ROTATION_CONTRIBUTOR_CHANGED`) against its actor.
- **Change streams.** `rotationMutation$` carries every committed write. Clients subscribe to `watchChanges` for
  summaries of every change and to `watchRotation` for one rotation in full. `watchChanges` opens with `subscribed` on
  every subscription, so a client that reconnects refetches what it missed.
- **Unbounded listing.** Nothing holds every rotation. Lists, pickers and change streams carry a `Summary` without the
  items, the index page searches page by page with a cursor (`SearchInputSchema`, `SearchPage`), and only an open
  rotation is sent in full. Filters predate this, and every client holds every filter in full. A new entity follows
  rotations.
- **References.** The server refuses to delete an entity that something still uses. Repeat rulesets show the hook:
  `rotation.server.ts` registers the rulesets its rows point at with `Settings.registerRepeatRulesetUsers`, and a
  delete of a ruleset in use fails with `err:repeat-ruleset-in-use`.
- **Client.** `rotation.client.ts` wraps the procedures in react-query options and invalidates whatever a change
  touches. A page that edits a rotation is a frame (`rotation-editor.frame.ts`). Index pages share their controls
  (`entity-index.tsx`, `contributors-popover.tsx`).
- **Shared drafts, where several users edit at once.** A rotation's items are a shared draft (`rotation-edit.server.ts`)
  that reuses the queue's list session and [ODSM](#odsm-optimistic-distributed-state), and a save writes the draft
  to the rotation. Fields outside the draft save as soon as they change.

### Events: three distinct things with similar names

- **server events** are SLM's domain events derived from game server input (`NEW_GAME`, `PLAYER_CONNECTED`,
  `MAP_SET`). High volume, low level.
- **app events** (`app-events.models.ts`) are SLM's **audit log**: one entry per user- or system-initiated action,
  with an actor and a `causeId` naming the app event that caused this one. Every app event type starts with `SLM_`,
  so no app event shares a type with a server event (`drizzle/enums.ts` checks it). A server event's `source` can point back
  at the app event that caused it, which is what lets a warnAll's N `PLAYER_WARNED` events collapse into one
  readable feed entry.
- **pending events** (`pending-events.models.ts`) is the **state machine that produces server events** out of raw
  input.

`pending-events.models.ts` is the most intricate module in the codebase. Read it in full before touching it. It
reconciles two unreliable, differently-lagged views of the same reality, a tailed log file and periodic RCON roster
polls, ordering them into a single event stream while mutating the live roster. It also owns expectation-based
attribution: an action arms an expectation before issuing the RCON command, so the resulting event can be stamped with
its cause. It is pure (`init` + `on*` transitions) and the most heavily tested module in the codebase.

Every roster change is a named event, and a match's events replay to its roster with nothing from outside the match.
A `NEW_GAME` carries the roster the match starts with: after a roll, the players who stayed connected, with no team
or squad; after a lost connection, nobody. While rolling or syncing, pending events drops roster changes, so the
first teams poll after the boundary or a reconnect is diffed against the roster a replay holds (`persistedTeams`)
and every difference is emitted flagged `resync`. `ROSTER_SYNCED` closes the batch, and until it lands
`getCurrTeams` reports the roster as unsettled. On boot, `seedPersisted` rebuilds `persistedTeams` from the current
match's stored events, so rejoining that match resyncs against it. Matches stored before this carry a `RESET` with
the whole roster instead, which every replay still reads.

### Settings

Almost all configuration is runtime-editable settings in the database, not config files, so hosts get a smooth
upgrade path via database migrations with limited manual intervention.

Two schemas: `GlobalSettingsSchema` (one document: RBAC, commands, layer generation, message shorthands,
broadcasts, vote and queue tunables) and `ServerSettingsSchema` (per server: connections, admin list sources, queue,
nav links). `PublicServerSettingsSchema` is the latter minus `connections`, and **that omission is the security
boundary**, not a display convenience.

RBAC is stored _inside_ global settings so it is admin-editable. Roles carry flat permission expressions plus
path-restricted grants that the flat grammar cannot express. Permissions are computed fresh per request and merged
into a traced list where every grant records which role granted it, so the UI and the audit log can both explain
why someone has access.

### Layers

The doc comment on `L.LayerId` describes the id model: the dense and canonical text forms, when a dense id stays
valid, and where each form is used. This section covers how the model is implemented. Preprocess enforces that no
layer, faction or unit name holds `:`, `+` or whitespace, which canonical text relies on.

The `Layer` string itself (the name the game server speaks, e.g. `Gorodok_RAAS_v1` or supermod's
`SU_Sanxian_Invasion_v2`) is canonical and comes from the source export. Resolution is a catalog lookup over
`mapLayers`, never string reconstruction, because mod naming follows no parseable convention. Each layer belongs to a
source (`data/sources/`, see docs/guide/operations/layer_data.md) whose collection the Collection column names, which
is how filters and pools single a source out. Ids carry no abbreviations, so a layer later layer data drops or renames
still parses from its text.

A dense id is the layer index in the high bits, and in the low bits the layer's cell in its option grid, whose rows are
the layer's distinct team-1 faction/unit sides and whose columns are its team-2 sides. Every grid for one layer data
version uses the same low-bit width, sized to the largest grid, so an id decodes with a shift, a division and two table
reads and stays under 2^30, where JS keeps integers unboxed. Ids ascend in the table's row order, and the engine maps
one to its row through a per-pattern cell table without searching. `LC.denseIdLayout` is the layout's only definition.
When a host loads the engine, `LA.patternRowCells` computes every pattern row's cell from it and hands the cells to the
engine, which only indexes them. A table and layer data that do not belong together fail there, on a row with no cell.

Ids are dense in memory and over the socket, and canonical text at rest:

- **Over the socket**, a socket names the hash of the layer data its page loaded, and the server refuses everything
  but the config to a socket on any other (`C.LayerDataSession`), so both ends always read one id as one layer. The
  page reloads when refused. A page whose route sets `layerData: false` in app-routes.ts loads no layer data, and its
  socket names `AR.NO_LAYER_DATA` instead. The server lets that socket call only the procedures in
  `PA.WITHOUT_LAYER_DATA`, none of which carry layer ids. `main.tsx` picks the client entry by route, so a popout
  page (the server console, a layer's details) runs without the router and the systems it does not use.
- **At rest**, rows read through the same schema they are written with (`z.encode` on app events and rotations), or through a
  targeted encoder where the schema cannot encode (server events, the saved queue), and plain text columns convert
  explicitly (`L.readStoredLayerId`, `L.toLayerText`). Filters keep the layers they select as canonical text.
- `StoredLayerIds` rewrites ids history still holds in an older format into canonical text, once per layer data, while
  the layer data can still read their abbreviations.

The set of columns is not fixed: `layer-columns.models.ts` combines base columns with server-configurable extra columns
into an `EffectiveColumnConfig`, and downstream query state is memoized against that object, so the same columns
must always produce the same object.

## The layer engine (rust/wasm)

`layer-engine/` is Rust compiled to wasm. It queries a table of all known layer combinations and implements filtering,
sorting, paging, distinct values, result summaries and weighted random selection. **One module serves both hosts:** the server and the
browser's query worker load the same `.wasm`. It is immutable for its lifetime. That makes caching evaluated bitsets
safe and shipping the same engine to both sides practical.

**Nothing is stored per row.** Rows are layer-id order, which groups them into one contiguous block per layer, and a
block's rows are the cross product of that layer's faction/unit availability. That makes the row space highly redundant,
and the store exploits it: a layer's own columns are held once per block (928 of them), the per-team columns once per
distinct availability pattern (314, shared by every block that repeats one), and the score columns once per (layer,
faction, unit) side record (8313). 2.7M rows cost 13 MB rather than 246 MB.

Two arrays carry the whole shape, and everything else is a lookup off them:

```
block_row_start[b]..block_row_start[b + 1]          the rows of block b
pattern_row_start[p] + (row - block_row_start[b])   the pattern row behind `row`, where p = block_pattern[b]
```

**Scans walk blocks, not rows.** A predicate on a layer's own column is evaluated once per block and its whole row range
set at once. One on a per-team column is evaluated once per distinct pattern and replayed across every block sharing it.
Only the score scopes go row by row. Blocks the candidate has already excluded are skipped whole. Any path that walks
matched rows in order (sorting, distinct, generation) carries a `BlockCursor` instead of resolving each row's block
independently. `store.value` binary-searches the block table, and a naive port would reintroduce that cost per row.

Result summaries (per-value counts, ranges) take the same shortcut further. A block the filter keeps whole adds its
pattern's value counts, or its own cached min/max, without visiting a row. Both caches fill on first use. The client
fetches a summary in parts, one worker request each, so that a page query sent meanwhile runs between parts.

`ColData` is how a scan asks _how_ a column varies before it enters its loop, and `Reader` resolves a column down to
the slices it reads. Both exist so the per-row work never re-examines a column spec.

Three things shape working on it:

- **The ABI is deliberately primitive**, with no wasm-bindgen. The host allocates, writes bytes into linear memory,
  calls in, and reads the response back out. Requests and responses are JSON.
- **All semantic lowering is done in TypeScript.** `models/layer-engine.models.ts` compiles the filter AST down to a small
  IR of primitive comparisons over column indices and encoded values, inlining referenced filters recursively, so
  the IR handed to Rust is always self-contained.
- **The evaluator is three-valued**, tracking true and unknown as separate bitsets so SQL null semantics survive
  negation. A two-valued port would let nulls through every negated comparison, which is the bug class that makes
  the engine disagree with the pool the UI displays.

**Vehicle filters are virtual columns.** `Vehicle_1/2` and `VehicleType_1/2` have column defs (`table: 'virtual'`)
but no artifact column. Preprocess merges every source's per-unit vehicle records into canonical query vehicles
(`models/vehicles.models.ts`), ships the tables in layer-data, and writes two artifact columns `UnitRecord_1/2`
holding the Units record each team resolved to. Lowering rewrites a vehicle predicate into unit-record membership:
value list, to canonical vehicle ids, to the unit records whose composition contains any of them, to one `in_vals`
per team over `UnitRecord_1/2`. The engine never learns what a vehicle is. Anything that addresses artifact columns
directly (whole-layer selects, sorting, distinct/possible-value queries, table display) must skip virtual columns.

**Value selectors group by collection.** Every picker whose options are layer vocabulary (maps, layers, gamemodes,
factions, units, alliances, vehicles, vehicle classes) is grouped by collection, via `LC.collectionGroups()`.
`LC.collectionForEnumValue` derives the collection by walking the catalog: layer configs place maps, layers and
gamemodes, availability entries carry it to factions, alliances and units, and resolved unit records carry it on to
vehicles. A value used by several collections is assigned to the default one.

Grouping is a combo box feature, not a filter-editor one: give either combo box a `groups` list and options carrying
a `group` key. Two or more groups with selectable options turn on a tab strip (Tab and Shift-Tab cycle it) whose
first tab shows every group at once and prefixes each row with its group, since a filtered list scatters rows away
from any heading. A selection always carries its prefix, in chips and trigger text alike, because it is read with no
tab or heading beside it. `renderGroupPrefix` replaces the badge or, given `false`, drops prefixing so headings carry
the grouping instead. Options the other active filters have already excluded keep sorting behind every group.

The browser runs the engine for everything the UI does, so the server's copy exists for a few narrow jobs: queue
autogen, the force-write pool check, backburner template probes and one route. The server loads it at boot and never
drops it, because loading costs considerably more resident memory than holding it does.

The data it reads is a versioned pair of artifacts. See [layer_data.md](../guide/operations/layer_data.md).

## Messages and locales

Every string a person reads is kept in `src/messages/<domain>.messages.ts`, read through a `<Domain>_Msgs` namespace
that mirrors the domain's models alias. The tree is isomorphic, and the same message feeds an in-game RCON broadcast
and the web app's preview of that broadcast, so it must not import anything node-only.

`Msgs.def` takes the shape that fits. Most messages are a plain string. One that takes arguments declares an ICU
pattern plus a mapping from its own parameters to that pattern's values, so the call site keeps an ordinary typed
signature:

```ts
export const close = Msgs.def('Close')
export const addLayers = Msgs.def('{count, plural, =0 {Add Layers} one {Add # Layer} other {Add # Layers}}', (count: number) => ({ count }))
```

A message with more than a string to say returns a **target map** instead, whose shared logic is kept in the factory's
closure. The targets are `text`, `toast`, `richText`, `confirm`, `warn` and `broadcast`. A message offers whichever it
has something sensible to say on, and the compiler rejects the others.

Messages are **keyed by their own English**, so no message declares an id. Two messages whose English is identical but
whose translations differ are told apart by a `context`, which is part of the key and never rendered. The English
template and translations are kept in `src/messages/locales/`. Generated compiled catalogues are kept out of source
control.

**Patterns are compiled, not parsed.** The development and build hooks resolve each pattern's structure ahead of time
into `<locale>.compiled.json`, which `src/messages/icu.ts` defines and walks. A message with no arguments compiles to
its own text and is left out of the file entirely, so 1,314 of 1,696 resolve by handing the key back. Nothing parses ICU
at runtime. Holding a parsed AST and its formatter per message cost 2.4 MB, against 170 KB for the compiled form.

**A message interpolates its arguments only if the extractor saw it.** One defined where the extractor does not read, a
test file for instance, renders its pattern verbatim until it registers a compiled form of its own. `pnpm i18n:lint`
holds that guarantee across `src`, and the unit suite validates the generated catalogue.

English is not registered the way other locales are. `@/messages/i18n` carries it built in, so no boot path can miss
it, and value formatting (`{n, number}`, `{d, date}`) is rejected at build time: format the value at the call site
and interpolate the result, as `src/messages/format.ts` does.

**Who supplies the locale depends on who is reading.** In the browser there is one viewer per tab, so the locale is
ambient and negotiated once at startup. `warn` and `broadcast` render for a game server and one of its players rather
than for whoever is looking at the web app, so they are handed a locale explicitly. The browser also sets `<html lang
dir>` from it, and the CSS relies on that. Layout uses logical properties (`ms-*`, `inset-s-*`, `text-start`), `pnpm
lint` rejects physical ones, and `:lang()` rules in `theme.css` adjust casing, tracking, line height and fonts per
script.

**Pseudo-locales show what a translation would break.** Development builds carry `en-XA`, which pads every message by
about 40% and accents it, and `ar-XB`, the same text right to left. Pick one from the language menu. A message still
in plain English under `en-XA` is not going through the messages system.

**Settings describe themselves.** A setting's name, description and option names are zod metadata beside the field,
`.meta(SDoc.of({ label: t('Log File'), description: t('...') }))` (see `src/models/schema-docs.models.ts`). They
survive `z.toJSONSchema`, so the settings form, its table of contents and the YAML editor's hover all read the same
text. A unit test fails on any setting without a label. Mark a subtree `opaque` when it is edited as one value.

## Data and persistence

better-sqlite3 + drizzle, WAL mode. The schema is deliberately small, because most structured state is stored in JSON
columns rather than being normalized. Most of those columns are **superjson**, not plain JSON, which is what lets bigints
(Discord snowflakes), Dates and Maps round-trip. [database.md](database.md) describes how server code reads and writes
the database: statements, definitions, transactions and the checks on them.

**Checkpoints, backup snapshots and vacuuming run on a worker thread** (`src/server/db-maintenance.worker.ts`) with
its own connection. On the main connection, sqlite checkpoints inside whichever COMMIT pushes the WAL past
`wal_autocheckpoint`, which stalls the event loop for the length of a write-back and an fsync. The main connection
still checkpoints once the WAL reaches 10,000 pages, as a backstop, and at sqlite's default of 1,000 while the worker is
down. A snapshot is `VACUUM INTO`, so a backup leaves out the free pages. Writes stay on the main connection: a write
from any other connection makes the main connection wait for its lock, synchronously. The one exception is vacuuming.
The database runs with `auto_vacuum=INCREMENTAL`, and once more than 10 MB of pages are free the worker hands them back
to the filesystem 128 pages at a time, which holds the write lock for a couple of milliseconds per step. A database
created before this was switched over by one full `VACUUM`, which `applyPendingMigrations` runs under its exclusive
lock (`src/server/migrate.ts`).

**Transactions are synchronous.** better-sqlite3 is one synchronous connection, so a statement never yields, and a
`DB.transaction` callback may not await. Nothing else can run between a transaction's statements, so it needs no lock.
Work that waits, such as an rcon command, goes before the transaction or after it, and in-memory state that mirrors a
write changes in `DB.afterCommit`. Async flows that read, wait and then write hold a mutex across the whole flow instead.

**Migrations** use a custom runner (`src/server/migrate.ts`, `pnpm db:migrate`) that merges the `.sql` files
drizzle-kit generated up to 0007 with the hand-written `.ts` migrations after them into one filename-ordered sequence.
Two constraints shape it:

- **Migrations are frozen in time.** A `.ts` migration receives only the raw driver and must not import from the rest of the
  codebase, so a later refactor can never retroactively change what a historical migration meant. `superjson` is the one
  exception, and is how a JSON column is read and written. See `src/migrations/_template.ts`.
- **The prod server is bundled**, so `.ts` migrations cannot be globbed at runtime and are statically imported
  through `src/migrations/registry.ts`.

Schema changes are hand-written `.ts` migrations too. drizzle-kit's snapshot stopped at 0007 and no longer matches
`drizzle/schema.ts`, so `drizzle-kit generate` is not used.

**Secrets** are read from a mounted `.env.secrets` file rather than `process.env`, switched by `secret: true` in the
env schema's `.meta()`. Connection secrets are sealed at the db boundary only, and always plaintext in memory.

## Plugins

[writing_plugins.md](writing_plugins.md) and [plugin_ui.md](plugin_ui.md) describe what a plugin author writes and
what a plugin can do. This section describes only how the host implements that contract. Where a guide already states
a behaviour, the section links to it rather than repeating it.

**The surface.** A plugin imports the core only through the `slm/*` alias, which resolves to the curated entry files in
`src/plugin-api/`. Each entry names its exports explicitly, so nothing joins the contract by accident. Lifecycle and
host-wiring functions (`setLayerData`, `registerQueryClient`, row conversion, `persistAppEvent`) stay reachable in
core and absent from the entries. A few entries add plugin-shaped adapters instead (`slm/plugin/*`, `AppEvents.emit`).
One tsconfig path covers tsc, tsx and the rolldown server bundle. Vite and vitest carry a hand-written alias.

**The plugin way is the core way.** A plugin receives a real ctx (`P.Ctx`) and uses the same idioms core systems do:
`durableSub` pipelines, `Cleanup.Tasks`, watch streams. A plugin api function is a thin adapter over the core
function that does the same job, so a plugin's write lands the way an admin's does. The guide's
[server entry](writing_plugins.md#the-server-entry) lists the ctx.

**Lifecycle.** The host (`src/systems/plugins.server.ts`) moves a plugin through inactive → activating → active →
stopping, or errored, serialized behind one mutex. An activation failure lands the plugin in `errored` and never fails
the boot. ESM cannot unload, so deactivation tears down subscriptions and registrations and leaves the module graph in
memory.

**Sources.** A builtin is registered statically in `plugins/builtins.server.ts` (server) and `plugins/builtins.ts`
(client), and is built into the app bundle. A packaged plugin is a directory under `PLUGINS_DIR` holding a
`plugin.json` and the prebuilt esm bundles it names. In dev, every other directory under `plugins/` is loaded from
source: `tsx watch` on the server, vite's own module graph on the client, which is where a plugin's HMR comes from. The
client discovers through a virtual module rather than a glob guarded on `import.meta.env.DEV`, since a glob's imports
are real and survive into a build. [Packing and publishing](writing_plugins.md#packing-and-publishing) and
[The dev loop](writing_plugins.md#the-dev-loop) describe both from the author's side.

**Shared packages.** A package's bundles import `slm/*` and the shared packages in
`models/plugin-api-shim.models.ts` (rxjs, zod, drizzle-orm, react, react-dom) as bare specifiers. The host resolves
each to a generated shim module re-exporting its own instance: on the server through a `module.registerHooks`
resolver, in the browser through the import map in `index.html` and the `/plugin-api/*` route. The export names come
from `models/plugin-api-exports.models.ts`, generated beside the API report, since the server serves the browser's
shims but cannot import the client entries to enumerate them. In dev, a plugin repo's own `node_modules` can hold a
second copy of a shared package. Vite's `resolve.dedupe` and the server's resolve hook, installed before discovery
imports any manifest, send those imports to the host's copy. `plugin:pack` refuses CommonJS because a CommonJS
module's `require()` of an external stays a runtime call, and the browser has no `require`.

**Module urls.** Every bundle url carries its content hash, so a refreshed package is a new module and the server
loads a clean graph. A packaged plugin's server bundle url also carries an activation counter, so starting a stopped
plugin evaluates a fresh graph rather than re-running `activate()` against what the previous run left behind. A
builtin's modules are in the app bundle, so its module scope lasts for the process. Nothing is reclaimed either way:
Node's module map has no eviction, and V8 drops the compilation cache only under a GC it never runs on its own.
[Things that will bite you](writing_plugins.md#things-that-will-bite-you) states the consequences for an author.

**Telemetry.** The host builds each plugin an otel module named `plugin:<id>` (`PLG.moduleName`) and hands it over as
`ctx.module`. The prefix is the whole separation: it is the tracer and log scope, it prefixes every
`spanOp`/`durableSub` name, and it lands as `slm.module.name` on the plugin's records. `spanOp` reads id and version
off `ctx.plugin` through `CONTEXT_ATTR_MAPPING`, so `slm.op.duration` is groupable by plugin rather than by string
prefix. Source, declared api range and current status are recorded on two host gauges, `slm.plugin.info` and
`slm.plugin.status`, joined on `slm.plugin.id`, rather than stamped onto every series a plugin emits. Plugins get no
meter of their own yet. `spanOp` already gives every op rate, error and duration.

**Persistence.** Per-plugin migrations follow the contract of core `.ts` migrations and are ledgered in
`_plugin_migrations`. The runner diffs `sqlite_master` around each migration and rejects DDL outside the plugin's
`p_<id>_` prefix. Config is stored in the `plugins` table in encoded (`z.input`) shape, validated by the manifest's
zod schema, and rendered by the same schema-driven settings form as every other setting.

**JSDoc documents the surface**, on the declaration rather than the `slm/*` entry. A docblock above an
`export ... from` reaches nobody, since TypeScript resolves a re-export to its original. Declarations are documented
where a plugin author would otherwise guess wrong (the team1/team2 <-> A/B normalization, what `getRecentMatches`
holds, `dispatchOp` going through the same path as the web client), and left alone where the name already states it.

**The contract is versioned by hand, and a change to it is caught mechanically.** `src/plugin-api/api-report.md` is a
generated snapshot of every export reachable through the `slm/*` entries, with values carrying their resolved
signatures. `pnpm api:report` regenerates it and refuses to write unless `API_VERSION` moved: any changed line needs a
bump, and a removed line needs a breaking one. Which component moves is chosen by the author, following the rules in
the `API_VERSION` docstring (`src/models/plugins.models.ts`). The diff alone cannot decide that, since a new union
member or a new field breaks plugins in one direction and not in the other. The diff is judged against origin/main's
copy, so a branch bumps once. CI and the pre-push hook run `pnpm api:report:check`, which fails on a stale report or
a missing bump. The report records exports and signatures, not the internal structure of named types. Reshaping a
model type without renaming it, or changing behavior alone, is review's to catch, and the report diff flags the PR as
touching the plugin API at all. [API versions](writing_plugins.md#api-versions) describes
how a manifest's range is matched.

**Plugin rpc.** A plugin's router is never mounted on the core router, which is frozen at module evaluation. Both
plugin clients are oRPC clients over a custom link that tunnels through the generic `plugins.rpcCall` and
`plugins.rpcStream` procedures, and the streaming one keeps `stream$`'s re-projection, so a server coming back
self-heals the stream. [Your own rpc](writing_plugins.md#your-own-rpc) describes the author's side.

**Client anchors.** `Slots.register` mounts a component at a host-placed anchor point, each wrapped in an error
boundary. `Decorations.register` contributes data (tint, badge, title) that the host styles itself.
[Plugin UI](plugin_ui.md) lists the anchors.

## Observability

OpenTelemetry (traces, metrics, logs) plus pino, with a local VictoriaMetrics + Grafana stack in `observability/`.
One store per signal, read back over PromQL, the Jaeger API and LogsQL.

Almost all of it arrives through **`spanOp`**, which is why there is very little manual instrumentation anywhere.
One call produces a span, a structured log line and an op-duration histogram sample.

**`durableSub`** is its RxJS counterpart, and it **owns all error handling**: neither a failing source nor a
torn-down task ever reaches the subscriber. These are always-on server pipelines subscribed with a bare
`.subscribe()`, where RxJS's default of an uncaught error killing the subscription would take down the process.

## Testing

**Unit tests are reserved for code that is both complex and self-contained.** Everything else is covered by integration
and e2e tests, which target the tricky codepaths rather than trying to walk all of them. A unit test over trivial or
tightly-coupled code mostly pins the implementation in place, so it costs refactoring freedom without catching much.

| Suite                   | What it does                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `pnpm test`             | vitest unit tests.                                                                                              |
| `pnpm test:integration` | Boots the **real app** as a child process (ephemeral db and ports) against the emulator, one app per test file. |
| `pnpm test:e2e`         | Builds the engine and client bundle, then drives that app with Playwright, on chromium.                         |
| `pnpm test:e2e:firefox` | The `@firefox`-tagged subset of the same suite, on gecko. See [Browser support](#browser-support).              |
| `pnpm test:e2e:webkit`  | The `@webkit` and `@iphone` subsets, on webkit. See [Browser support](#browser-support).                        |

Neither heavy suite needs an external service, because the emulator stands in for one.

Both are dominated by two costs. **Booting apps:** a fixture is a whole server process and a run boots dozens, so
both suites bundle the server once with rolldown rather than loading its module graph through tsx on every boot, and
a file whose tests differ only in starting state re-arranges one running app between them (test/harness/rearrange.ts).
**Waiting on the app:** the app learns the roster from a polled `ListPlayers` and the match from a tailed log, so a
test that acts in-game has to wait for it to catch up. Tests ask the app instead of waiting out an interval: the
control socket's `sync-roster` fetches the roster at once and answers when the event pipeline holds it, and
`ingest-status` reports how far the pipeline has read the log. `queue-settled` answers once the queue has taken up
what the pipeline reported, such as the next layer the server held when the app connected, so that an edit made
after it is not overwritten. In the browser, src/systems/readiness.client.ts marks
`<html>` with `data-ready` and `data-app-ready` as the client finishes starting. Poll interval, worker count and
per-boot cost all trade against each other, so none should be changed without re-measuring the whole suite.

## Browser support

The floor is in `src/browser-support.ts`: chrome 111, firefox 128, safari 16.4. It is tailwind 4's own floor,
below which the emitted stylesheet does not work at all. Two things read it.

**`build.target`** in `vite.config.ts`, so syntax the floor cannot parse is lowered rather than shipped.

**`pnpm check:compat`**, which reads the _built_ client and reports platform features missing from a browser we claim to
support. iOS Safari is held to the desktop Safari floor, because MDN records the two separately. The Docker build runs
the check after building the client, so an unexplained hit fails CI. It reads `dist/` rather than `src/` because most of
the shipped code is dependencies (radix, dnd-kit, codemirror, react), and that is where most misses are. A source-level
lint would never see any of it. The javascript is minified by then, so it matches three ways: free identifiers (a name
with no binding in any enclosing scope, which is what separates the real `Highlight` from rxjs's own `Observable`),
`A.b` where `A` is one of those, and member names distinctive enough that only one interface in all of MDN's data
declares them. The css is parsed properly, so properties, at-rules and selectors are exact.

A hit is not necessarily a defect. A library that feature-detects before calling looks identical to one that does not,
and a minified member name can collide with an unrelated one. Every hit is therefore either fixed or listed in `ALLOWED`
in the script **with the reason it is safe**, and the check fails on an `ALLOWED` entry that no longer appears, so the
list cannot go stale.

### Firefox

The `firefox` project in `playwright.config.ts` runs the tests tagged `@firefox`: the ones that lean on pointer-driven
drag and drop, portalled overlays, and the layer table. Its timeouts are several times chromium's, because gecko runs
the query engine several times slower than blink does, on identical wasm.

The first explanation for that gap was wrong.

Most of the original gap was **our** bug, not gecko's. The engine's distinct-values query tested membership by scanning
the vector it was building, which is O(rows x distinct values): 2.7M rows against 928 values for the `Layer` column, and
the layer-select filter menu asks for twelve such columns before it can render. Blink absorbed it at around a second;
gecko took ten. A set fixed it for both. The profile went flat in the number of values, which shows the quadratic term
is gone. Firefox's e2e suite went from 2.7 to 1.6 minutes, chromium's from 3.2 to 2.2.

On the same O(rows) scan gecko is still **~4-5x slower** than blink (~95ms a column against ~20ms). Startup is not
affected: fetching, inflating and parsing the artifact takes ~2.6s on both. Profile a slow firefox query for an
algorithmic cause before blaming the engine. The filter menu's twelve separate full-table passes are the next thing to
look at.

The only behavioural difference found so far is in drag and drop, where dnd-kit needs the pointer to rest over a drop
target for a few animation frames before a release commits it. Chromium tolerates a move-then-release. Firefox does not,
at any timeout. `test/harness/drag.ts` holds the pointer over the target for those frames, and every drag in the suite goes through it.

### WebKit and iOS

Every browser on iOS runs on WebKit. Two projects in `playwright.config.ts` run on it. `webkit` runs the tests tagged
`@webkit` on a desktop viewport: the `@firefox` set, less one test that seeds OPFS from the page, which Playwright's
WebKit refuses. `iphone` runs the tests tagged `@iphone` (test/e2e/phone.test.ts) with an iPhone's viewport, touch input
and user agent. JavaScriptCore runs the query engine about as fast as blink does, so both keep chromium's timeouts. CI
runs both in the test image after the main suite.

Playwright's WebKit build links against Ubuntu's libraries, which a nix shell does not supply. Where it cannot launch,
`pnpm test:e2e:webkit` runs `playwright run-server` in Playwright's own image on the host network and points the tests
at it through `PW_WEBKIT_WS_ENDPOINT`.

Neither project is iOS. The keyboard, the home-screen app, Discord sign-in from it and the memory limit that gets a
background page killed are untested, and need a real device.

Safari before 26 has no `FileSystemFileHandle.createWritable`, so the layer artifact is never written to OPFS there and
every page load downloads it. `check:compat` misses this: another interface declares a member of the same name, so
the name alone does not identify it.

### Idle tabs and the layer engine

A phone suspends a hidden page and kills it when memory runs short. The layer engine holds 19 MiB of wasm memory for
the 2.5M-row pool, and a wasm memory never shrinks while its instance lives, so the query worker drops the instance
while nobody is using it. Measured in chromium, that is two thirds of what the worker holds: its JS heap, mostly the
layer data, is another 10 MiB, and a dashboard page's own heap is about 60 MiB.

Each tab reports to the query worker whether it is active. A tab hidden for five minutes, or visible and untouched for
ten, is idle, and on a touch-first device a hidden tab is idle at once. A second after every connected tab is idle, the
worker drops its engine. The drop is a scheduler barrier, so it never lands under a running query. The next query
rebuilds the engine from the OPFS copy of the artifact, or downloads it where there is none. The worker keeps its layer
data and filters, so a rebuild needs nothing from the tabs. `data-layer-engine` on `<html>` reads `held` or
`released`.
