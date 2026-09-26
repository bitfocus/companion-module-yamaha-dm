# Architecture — Mixer Hierarchy Contract

Status: **Active design note.** The hierarchy and placement rules below describe
the current implementation and the intended boundary for future console
families.

This document defines the target class hierarchy and the contract of the
abstract `Mixer` base, so that new console families (TF, CL/QL, …) can be
added without touching the generic layer. It is the driving document for
the restructuring; every refactor step must be traceable to a line here.

---

## Target hierarchy

```
Mixer                        (abstract — the full module contract)
└─ DM                        (DM-family protocol: MMSXLIT/EEVT/hash handshake)
   ├─ DM3   / DM3S           (DM3-specific: chinfo layout, ModelConfig, meter map)
   ├─ DM7   / DM7C / DM5 / DM5C
   │                         (DM7-family chinfo layout, ModelConfig, meter map)
   └─ EditorServer           (DM-family feature: emulate a mixer for Yamaha Editor)
      ├─ DM3Editor / DM3SEditor
      └─ DM7Editor / DM7CEditor

└─ TF                        (TF-family protocol)
   ├─ TF1 / TF3 / TF5 / TFRack
└─ CLQL                      (CL/QL-family protocol)
```

Rule of placement (applies at every level):

- **Mixer** — everything the module needs to operate, declared as the
  contract. Protocol-neutral machinery is concrete here; anything
  transport-, wire-, or schema-specific is abstract.
- **Family (DM, TF, …)** — only functionality common to every model in
  the family.
- **Model (DM3, DM7, …)** — only the differences between models: identity,
  channel/bus layout, wire quirks, meter block maps.

If a piece of code would need an `if (model === …)` or `if (family === …)`
branch, it is at the wrong level.

**Promotion rule (no repetition):** self-contained does not mean
duplicated. Any function or data type shared by two or more models is
written once as a *concrete* (non-abstract) member of the family class
(e.g. shared DM3/DM3S/DM7/DM7C/DM5/DM5C logic lives in `DM`). Any logic shared
by two or more families is written once as a concrete member of
`Mixer`. A leaf class contains only what genuinely differs — the
existing `ModelConfig` pattern (one handshake implementation in DM,
per-model data supplied by the children) is the template. Where models
differ only in data, the child supplies data; where they differ in
behaviour, the child overrides a method.

## Current DM-family implementation notes

DM model classes supply model-specific preset configuration through
`getPresetConfig()`. Shared preset construction remains in `presets.ts`:
DM3/DM3S provide interval-based Tap Tempo, while DM7/DM7C/DM5/DM5C provide the
BPM-based action and its options. `UpdatePresets` has no model-selection
branch. The preset is named `Tap Tempo` and belongs to `Utilities`.

DM5 and DM5C currently reuse the DM7 protocol, schema, channel decoding, meter,
and preset implementation. DM3S reuses the DM3 implementation, and DM7C
reuses the DM7-family implementation except for its model identity.

Channel-library transfer wire differences are kept in the model implementations:
DM7-family metadata/status acknowledgment and sequential content requests live
in `DM7.ts`; DM3 metadata/content-range behavior (including pipelined ranges)
lives in `DM3.ts`. `DM.ts` provides shared packet reassembly and cache handling.

The Console Type dropdown is registry-driven by `MODEL_VARIANTS`, in this
order: DM3, DM3S, DM7, DM7C, DM5, DM5C, TF1, TF3, TF5, TF-Rack.

MMSXLIT and hash1 caches are shared by compatible families rather than stored
per display model: DM3/DM3S use `DM3`, DM7/DM7C/DM5/DM5C use `DM7-5`, and
TF1/TF3/TF5/TF-Rack use `TF`. In Editor mode, the MPRO ProductName is rewritten
for the selected model when the shared DM7-family blob is sent.

Definitions are rebuilt behind the initial-sync barrier. A new connection
waits until the expected initial MMSXLIT function data has been received and
parsed, then performs one action, feedback, and preset rebuild. Later live
changes still use the normal debounced rebuild path.

The DM handshake begins with a schema-free MPRO probe. It extracts model and
firmware from self-describing MMSXLIT data, then loads only an exact
firmware-compatible schema. If none is available, the connection fails and
reports the console firmware and available compatible schema versions.
Schema indexing yields between rows so large schemas do not starve the
network and Companion event loops.

---

## Layer 1 — `Mixer` (abstract base)

Lives in `mixer.ts` (replaces the current `types.ts`).

### 1a. Abstract members — each family MUST implement

Connection / transport:

```ts
protected abstract openConnection(): Promise<void>
protected abstract closeConnection(): Promise<void>
protected abstract sendRaw(packet: Buffer, quiet?: boolean): Promise<void>
protected abstract onPacketReceived(packet: Buffer): void
```

Identity:

```ts
protected abstract getModelName(): string      // 'DM3', 'TF5', …
protected abstract getFamilyName(): string     // 'DM', 'TF', 'CLQL'
```

Parameter I/O (the queue and fade engine call these; families translate
to their own wire format):

```ts
public abstract sendParameterChange(target: ParamTarget, value: WireValue,
                                    controlId?: string): Promise<void>
protected abstract lookupStoredValue(packet: Buffer): WireValue | null
protected abstract storeIncomingValue(packet: Buffer): void
```

Companion definition building (ModuleInstance delegates to these; all
schema knowledge stays inside the family):

```ts
public abstract buildActionDefinitions(): CompanionActionDefinitions
public abstract buildFeedbackDefinitions(): CompanionFeedbackDefinitions
public abstract buildVariableDefinitions(): CompanionVariableDefinition[]
public abstract readVariableValues(): CompanionVariableValues
```

Channel identity (used by generic UI code such as the channel-select
action; families that lack a concept return null):

```ts
public abstract decodeChannel(raw: number): DecodedChannel
public abstract buildChannel(type: ChannelType, num: number,
                             stereoIndex?: number): number | null
```

### 1b. Concrete shared machinery — implemented ONCE in Mixer

These are protocol-neutral today and must stay that way. They interact
with families only through the abstracts above.

| Subsystem            | Current location            | Notes |
|----------------------|-----------------------------|-------|
| `DataStore`          | parsing.ts:777              | Generic tag+path → value store. Moves to its own file; Mixer owns the instance. |
| Outgoing/incoming `Queue` | queue.ts               | Mixer owns it; its `getStoredValue`/`storeValue` callbacks route to the abstracts in 1a. |
| Fade engine          | DM.ts:915–1056              | Pure interpolation math. Extracted to `fades.ts`; sends each step through `sendParameterChange`-style hook. |
| Action-recorder timing | DM.ts:568–605 + 687–706 (duplicated) | Becomes one concrete `recordWithTiming(actionId, options, dedupeKey)`. |
| Rebuild debounce     | DM.ts:330–336               | Concrete `scheduleRebuild()` → calls the abstract build* methods and pushes to Companion. |
| Connection watchdog  | DM.ts:863–885               | Generic reset/stop timer helpers with configurable timeout; families decide what "activity" and "keepalive packet" mean. |
| Status / variable / feedback plumbing | types.ts:26–52 | The existing `updateStatus`, `setVariableValues`, `checkFeedbacks` wrappers stay. |
| Generic actions      | actions.ts (`kill_queue`, `set_useTiming`) | Family `buildActionDefinitions()` merges Mixer-provided generic actions with its own. |

### 1c. Explicitly NOT in Mixer

- Discovery (see Family registry below — discovery runs before any
  mixer instance exists, so it cannot be an instance method).
- Any wire encoding/decoding, hash caches, MMSXLIT parsing, schema
  loading — all family-specific.

---

## Layer 2 — Family registry (`models.ts`, expanded)

`main.ts` must contain zero family knowledge. It consults one registry:

The registry owns the model metadata and constructor pairings needed
before an instance exists. `MODEL_VARIANTS` is the single source for
configuration labels, raw discovery strings, schema fallbacks, and
mixer/editor constructors. The family lookup is derived from that list:

```ts
export interface MixerFamily {
  id: string                                  // 'DM'
  createDiscovery(cb: DiscoveryCallbacks): FamilyDiscovery | null
}

export interface FamilyDiscovery {
  start(): void
  stop(done?: () => void): void
}
```

- Dropdown choices, raw-model matching, schema fallback, and
  mixer/editor pairing are derived from `MODEL_VARIANTS`.
- `main.ts` selects the explicitly named `DEFAULT_MIXER_FAMILY` for
  model-independent probing and discovery services, and uses
  `familyForModel()` for model-specific construction.
- Adding a model requires one registry entry containing its metadata and
  constructor pair; adding a new protocol family requires a family entry.

---

## Layer 3 — `DM` (family)

Keeps, unchanged in behaviour: connection state machine, hash-request /
hash-reply / complete-signal handshake, MMSXLIT receive+cache+parse,
EEVT handling, `SchemaLoader` usage, `Hash1Cache`/`MmsxlitCache`,
YSDP discovery implementation, YMDP meter plumbing, keepalive packet
format, `ModelConfig` mechanism.

Gains (moved down from today's "generic" files, because they are
DM-schema-specific):

- Action/feedback/variable generation from schema CSVs — the bodies of
  today's `UpdateActions` / `UpdateFeedbacks` / `UpdateVariableDefinitions`
  become the DM implementations of `buildActionDefinitions()` etc.
  (they currently hardcode `MMIX`, chinfo maps, `TAG_TO_FUNCTION`,
  fader-off semantics at top level — actions.ts:236–246 and friends).
- `EditorServer` remains a DM-family branch.

Loses (moved up to Mixer, per 1b): fade engine, recorder timing, rebuild
debounce, queue ownership, DataStore ownership, watchdog scaffolding.

---

## Layer 4 — Models (DM3 / DM7 / …)

**Each model class is a complete, self-contained definition of that
mixer.** All data and behaviour specific to the model lives inside the
class (or its file): identity (`getModelName()`), `ModelConfig`, chinfo
encode/decode, meter block map / meter factory, editor counterpart.
Nothing about a DM3 lives anywhere except DM3.ts.

Consequences:

- `MODEL_VARIANTS` is the pre-instantiation model registry. Each entry
  contains the display label, raw model string, schema fallback, and
  mixer/editor constructors.
- Near-identical models (DM3S, DM7C, DM5, DM5C) remain thin registry variants
  or subclasses overriding
  only what differs — locality is preferred over line count here, but
  the promotion rule applies: the moment two model classes would carry
  the same function or type, it moves up to `DM` and the children keep
  only their differing data.
- TypeScript constraint: abstract *static* members are not supported
  (open request since 2019, microsoft/TypeScript#34516 / #57797, still
  unimplemented as of TS 6.0, Apr 2026). Identity is therefore exposed
  through abstract instance getters, which the compiler does enforce;
  anything needed before instantiation comes from the family's class
  list (Layer 2).

---

## Consequences for current files

| File | Fate |
|------|------|
| mixer.ts | The real contract + shared machinery |
| main.ts | Thin shell: lifecycle, config, registry lookups only |
| DM.ts | Sheds generic subsystems upward; keeps DM protocol |
| actions.ts / feedbacks.ts / variables.ts | Become DM-family implementation modules behind the build* abstracts |
| models.ts | Family registry plus the pre-instantiation model metadata and constructor pairings |
| parsing.ts | DataStore and caches split out (prerequisite work) |
| packet.ts, queue.ts, network.ts, protocol.ts, schemaLoader.ts, meters.ts, generate-schema.ts | Protocol and schema internals; packet framing is shared by the TCP clients |

## Coding standard for the refactor: accessors over bare fields

Confirmed boundary (2026-07-17):

- **Accessors** (`get`/`set`) for state with invariants — clamping,
  validation, conversion — or a side effect that must never be skipped.
  The setter carries the rule/side-effect so no call site can bypass or
  repeat it. First candidates in current code: `recWait` (replaces the
  `setUseTiming()`/`getRecWait()` pair; setter also refreshes the
  `recwait` variable), `selectedChannel`/`selectedChannelId` getters,
  `stereoChoices` getter, fader values where the setter enforces the
  `-32768` sentinel / `-139` floor rules instead of per-action clamping.
- **Methods** remain correct for: operations that take parameters
  (accessors cannot), anything async (TS accessors cannot be `async` —
  network sends stay methods), and action verbs (`connect()`,
  `startFade()`).
- **Plain fields** remain acceptable for values with no invariant and
  no side effect — no ceremonial accessors.

This standard is also to be added to INSTRUCTIONS.md so it applies
beyond the refactor.

## Refactor sequencing (each step verified before the next)

0. ✅ DONE (2026-07-17): skip-if-same-value check implemented in
   `DM.sendParameterChange` (before the optimistic dataStore write —
   NOT in `Queue.enqueueOutgoing` as first planned: the pre-write
   precedes enqueue, so a queue-side check would match its own value
   and skip everything). `getStoredValue` joins the dead-machinery
   removal list. See queue.md "SKIP-IF-SAME".
1. Extract `DataStore`, caches, and fade engine into their own files
   (no behaviour change — pure moves).
   - ✅ DataStore → dataStore.ts (2026-07-18, byte-identical move)
   - ✅ Hash1Cache/MmsxlitCache → caches.ts (2026-07-18, moved with store
     interfaces and loggers)
   - ✅ fade engine → fades.ts (2026-07-18, FadeEngine class behind a
     3-callback seam: getStartRaw/sendStep/sendFinal; interpolation math
     verified identical; DM.startFade delegates with unchanged signature)
2. Create `mixer.ts` with the full contract; make `DM` implement it
   while everything still behaves identically.
   - ✅ 2a (2026-07-18): types.ts renamed to mixer.ts (pure move of the
     Mixer class; dead ModelConfig/DecodedProp re-exports removed)
   - ✅ 2b (2026-07-18): lifted into Mixer as concrete members:
     `dataStore` (single ownership), recorder timing state
     (wasRecording/lastRecordTime/MAX_RECORD_DELAY_MS),
     `resetRecordTimer`, and the consolidated `recordIfRecording()` —
     replaces BOTH duplicated recording blocks in DM (parameter +
     EEVT select-channel), preserving the reset-even-when-lookup-fails
     semantics via a null-returning payload builder. Mixer declares
     `protected abstract get recWait()`; DM implements the accessor
     pair with the variable-refresh + feedback side effects in the
     setter (first application of the accessor standard — the old
     setRecWait/getRecWait method pair is gone; actions.ts and
     feedbacks.ts updated to property syntax).
   - ✅ 2c (2026-07-18): Queue and FadeEngine instances now owned by
     Mixer, wired to four new abstracts implemented by DM:
     trySendNext(), storeIncomingValue(), sendFadeStep(),
     sendParameterChange(). startFade() and killQueue() moved to Mixer
     as concrete delegates. Dead machinery deleted (step 6 executed
     early): cancelSendTimer + DM no-op, getStoredValue,
     peekOutgoingControlId, controlId end-to-end, SEND_TIMEOUT_MS,
     and EditorServer's vestigial setImmediate self-confirm block.
     Note: sendParameterChange keeps the DM-shaped signature
     (tag/fnName/colIndices/arrIndices) — generalising to a ParamTarget
     shape is deferred until a second family exists (evidence-first).
   - ✅ 2d (2026-07-19): rebuild debounce and timer scaffolding lifted.
     Mixer owns scheduleRebuild() (500ms debounce, REBUILD_DEBOUNCE_MS)
     calling new abstract rebuildDefinitions(); plus generic
     resetWatchdog/stopWatchdog and startPeriodicSend/stopPeriodicSend
     helpers — ALL timer state (rebuild/watchdog/periodic) now lives
     only in mixer.ts. DM implements rebuildDefinitions (old
     rebuildCompanionDefinitions) and rewires keepalive onto the
     helpers. EditorServer's duplicate scheduleRebuild debounce and
     verbatim-duplicate keepalive-send body are deleted — its override
     is now just rebuildDefinitions(), its recv timeout uses
     resetWatchdog with named EDITOR_RECV_TIMEOUT_MS (was a bare
     10000), and the ceremonial startEditorKeepaliveSend delegate is
     gone. Remaining contract abstracts (identity, definitions
     building, channels) follow in steps 3-5.
3. ✅ DONE (2026-07-19): discovery orchestration moved out of main.ts
   behind the family registry. `models.ts` grew a `MixerFamily`
   contract (`hasModel`/`createMixer`/`createEditor`/`createServices`/
   `probeModel`) and one `DM_FAMILY` implementation wrapping `Network`
   and `probeDmModel`; `main.ts` now only calls `familyForModel()` and
   `DEFAULT_MIXER_FAMILY` and holds zero DM-specific imports (no
   `DM3`/`DM7`/`Network`/`TCP_PORT` — grep-verified). `FamilyServiceCallbacks.onDeviceFound` replaces the
   raw `DiscoveryEvent`; discovery errors are surfaced through a new
   `onDiscoveryError(message)` with human-readable translation
   (`describeNetworkError` in models.ts) rather than the raw
   `Error.message`, and now reach `updateStatus(ConnectionFailure)` in
   main.ts — previously logged only, both for the discovery socket and
   for the meter socket, which didn't forward its bind error at all.
   Adding a TF family is now one `MixerFamily` entry — main.ts is
   unchanged. The registry now also owns the constructor pairings and
   pre-instantiation metadata needed by configuration and schema loading.
4. ✅ DONE (2026-07-20): actions/feedbacks/variables generation moved
   behind the build* abstracts. `mixer.ts` gained
   `buildActionDefinitions()`, `buildFeedbackDefinitions()`,
   `buildVariableDefinitions()` as public abstracts. `actions.ts` and
   `feedbacks.ts`'s `UpdateActions`/`UpdateFeedbacks` were made pure —
   renamed `BuildActionDefinitions`/`BuildFeedbackDefinitions`,
   returning `CompanionActionDefinitions`/`CompanionFeedbackDefinitions`
   instead of calling `self.setActionDefinitions`/
   `self.setFeedbackDefinitions` themselves (verified pure by
   assert-guarded exact-string replace — no other line in either
   ~600-line file could have changed); `variables.ts`'s
   `UpdateVariableDefinitions` similarly became `BuildVariableDefinitions`,
   dropping its `instance` parameter entirely since it no longer needs
   to call anything. `DM` implements all three as thin wrappers
   (`this.instance as unknown as ModuleInstance` cast, needed because
   the Build* functions close over `self.recordAction`/
   `self.checkFeedbacks`/etc. in returned callbacks — DM-family
   knowledge, correctly not part of the generic contract).
   `DM.rebuildDefinitions()` and `EditorServer.rebuildDefinitions()`
   both now call `this.instance.setActionDefinitions(this.buildActionDefinitions())`
   etc. directly, replacing the old duck-typed
   `inst.updateActions()/updateFeedbacks()` indirection through
   `ModuleInstance`. Those two methods on `ModuleInstance` are deleted
   entirely (grep-confirmed zero remaining callers); `updateVariableDefinitions()`
   is kept, since `main.ts`'s init flow calls it directly before any
   mixer exists. `setVariableDefinitions`'s manifest-generic type
   didn't structurally accept the plain `Record<string,{name:string}>`
   return through `Mixer`'s generic `TConfig`, unlike
   `setActionDefinitions`/`setFeedbackDefinitions` — resolved with the
   same narrow-interface cast pattern already used for `updatePresets`.
5. ✅ DONE: `MODEL_VARIANTS` owns the pre-instantiation model data and
   mixer/editor constructor pairings; the family class lookup is derived
   from the registry.
6. ✅ DONE early, folded into 2c (2026-07-18): all dead pacing
   machinery deleted.
