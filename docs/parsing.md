# Parsing (parsing.ts, schemaLoader.ts)

## Schema loading

`SchemaLoader` (schemaLoader.ts) starts without loading a full schema. The CSV
is generated once from Yamaha's XML descriptor files by
`generate-schema.ts` and shipped with the module — XML files are not read
at runtime. The earlier XML-direct (`SchemaIndex`, `walkTree`,
`decodeValue`) approach has been fully retired; nothing in the current
codebase references it.

Key `SchemaLoader` methods:
- `getRootTreeAsXml(tag)` → a `SchemaTreeNode[]` tree (synthetic-root-wrapped
  to match the `COL0<FunctionName>` record in every MMSXLIT blob) that
  `parseMmsxlit` walks in lockstep with the binary.
- `lookup(tag, colIndices, arrIndices)` → `ParameterMetadata | null`
- `lookupByPath(tag, indexedPath)` → `{ collectionIndices, arrayIndices } | null` —
  given a path without the function-name prefix (e.g.
  `InputChannel[1].Fader.Level` for MMIX), returns the indices needed to
  build an outgoing `0x0111` packet. Built from the CSV's `colPath` column
  during `buildIndices()`.
- `lookupParam(tag, indexedPath)` → `{ def: ParameterDef, optionValues } | null` —
  given a full DataStore path with the function-name prefix (e.g.
  `Mixing.InputChannel[1].Fader.Level`), returns the `ParameterDef` and
  extracted option values for action recording (e.g.
  `{ def: <Fader.Level>, optionValues: { InputChannel: 1 } }`). Strips
  array brackets to look up `paramIndex`, then re-extracts each option's
  instance number via `RegExp(optName + '\\[(\\d+)\\]')`.
- `getAllParameters()` → `ParameterDef[]` — walks the full schema tree for
  every loaded tag, one entry per unique parameter path. Collections with
  `arraysize > 1` are stripped from the path and returned as `options`
  (runtime dropdown axes) instead. Also populates `paramIndex` for O(1)
  reverse lookups; must be called at initialisation.

**Firmware string normalization and matching (2026-09-03).** The wire-reported firmware
string is not clean numeric text — a real DM7 reported `"R1.73d"` for what
is genuinely firmware 1.73. `findSchemaFile`'s matching now extracts the
numeric version core (`/\d+(?:\.\d+)+/` — first run of dot-separated
digits: `"R1.73d"` → `"1.73"`, `"V1.75"` → `"1.75"`, `"3.00"` unchanged)
before comparing against filenames. Schema selection now requires an exact
numeric firmware match; the former closest-version/prefix fallback has been
removed. If no exact schema exists, the loader clears the schema and the DM
connection fails with the console firmware and available compatible schema
versions in the log and connection status.

**Dual-location schema directory (2026-07-18).** `schema/` lives in a
different place depending on how the module runs — bundled
(`{module dir}/main.js` + `{module dir}/schema/`) vs. dev
(`{working dir}/dist/main.js` + `{working dir}/schema/` one level up).
`getSchemaDir()` probes same-level first, then one level up, using
whichever exists; the resolution is cached after the first successful
probe. This is the single schema-path construction site — `meters.ts`
imports it rather than building its own path (it previously duplicated the
one-level-up logic, which broke bundled runs entirely: resolved to
`.../modules/schema`, ENOENT, every MMSXLIT parse then failed).

**Schema files are read and written in place (2026-07-18).** An earlier
shadow-copy design (runtime edits written to `getCacheDir()` copies of the
schema CSV and choices.json, with the cache copy preferred on load) has
been removed — it silently masked shipped schema updates, since the stale
cache copy won on every load. The schema CSV and choices.json now read
from and write directly to the shipped files in `schema/`; a `.bak` is
written beside them on first edit. In dev mode, learned choices and
hand-edited descriptions land in the repo working tree and get committed
and shipped. Data learned by an end user is lost when a bundled module
directory is replaced on update, but this is self-healing — choices
re-learn from the mixer on the next connect.

**`seedMmsxlitCache` — shipped default blobs (2026-07-18).** So Editor mode
works on a fresh install with no mixer ever connected, a default MMSXLIT
blob per model can ship in `schema/` as `{model}-mmsxlit.json` (same format
as the cache file). `seedMmsxlitCache(modelName)` runs in the `DM`
constructor (skipped for probes) and copies the shipped file to
`getCacheDir()` only if no cache file exists for that model — a
copy-if-absent, so a cache learned from a real mixer is never touched.

## Choices file (choices.json)

`generate-schema.ts` creates and maintains `{model}-{fw}-choices.json`:
every choices-classified param gets a qualified key seeded with its XML
`<default>` value. The existing file is backed up (`.bak`) and merged —
learned values on generated keys are unioned in, and any existing key not
produced this run (hand-curated axis-label keys, params reclassified or
removed between XML revisions) is carried over unchanged with a console
warning naming it. Deleting a stale key is always a human act.

**Classification.** `resolveParamKind` classifies a string param as
`'choices'` when its XML `<default>` is non-empty, else `'text'` — the XML
itself declares the distinction (enum-like strings ship a default;
free-text fields like Name/Comment do not). The choices file plays no role
in classification; it is purely a value store. (This restores the original
design: an earlier generator version inverted this by gating classification
on the key already existing in the choices file, creating a bootstrap
circle where a fresh file could never grow. With the restored rule,
regeneration needs no choices file present at all.)

**Keys are fully qualified**, e.g. `MSUP.Setup.Oscillator.Mode` — never a
bare leaf name. Leaf-name keying caused real data corruption: multiple
params sharing a leaf (`Mode`, `Source`, …) merged their learned values
into one list. Two key families share the file, distinguished by the
presence of a dot:
- **Param value lists** (dotted, e.g. `MSUP.Setup.Oscillator.Mode`) — the
  selectable values for a choices-classified string param, learned from the
  wire in dev mode.
- **Axis label lists** (bare, e.g. `Course`, `Bank`) — display labels for
  an option axis's index dropdown when the CSV marks that axis
  `optionNKind = 'choices'`, shared across every param using that axis
  name. Hand-curated, not wire-learned.

`optionNKind` is only ever set to `'choices'` by hand-editing the CSV (the
generator emits `'index'`), so `option1Kind`–`option4Kind` are part of the
hand-preserved field set in `generate-schema.ts` alongside type/description
— regeneration no longer clobbers them back to `'index'`.

**Status: axis-label substitution currently has no consumer.** It was
restored in `makeIndexDropdowns` (after being lost once in an earlier
dropdown-consolidation rewrite), then removed again in the
multi-selectable-axes rewrite the same day. The CSV `optionNKind` columns
and `mergeChoices`'s axis-key carry-forward remain in place, but nothing
currently reads `kind === 'choices'`. Open decision: re-add the
substitution, or retire the plumbing.

## OptionLabelConfig (schemaHelpers.ts)

Identifies where a channel's user-assigned name lives, for a given tag —
used to build live channel-name dropdown labels. `tag` (where the label
was detected, e.g. `MMIX`), `fnName` (that tag's function name, e.g.
`Mixing`), `namePath` (sub-path to the user name, e.g. `Label.Name`),
`defaultNamePath` (sub-path to the factory default name, e.g.
`Label.DefaultName`, or `null` if the schema has none).

## Multi-selectable option axes (2026-07-18)

Any option axis whose name resolves to a channel label config
(`isMultiSelectableOption`, schemaHelpers.ts) renders as a Companion
multidropdown instead of a single dropdown, in both actions and feedbacks.
The choices list is prefixed with an "All" entry (`ALL_INDICES` sentinel
`'__all__'`); `selectedIndices()` expands All to the full `1..count` range.
On execute, `expandOptionSelections()` computes the cartesian product of
every axis's selection and the callback sends once per combination — "mute
inputs 1,3,5" is one button. Bitmap callbacks expand their outer axes the
same way. All × All across two channel axes expands to
`count₁ × count₂` sends; skip-if-same suppresses repeats on subsequent
writes, but the first such write after connect transmits every combination.

## Types (parsing.ts)

**ParameterMetadata** — a single parameter's metadata as loaded from the
CSV schema.
- `path`: human-readable dot-separated path, e.g. `Mixing/InputChannel[2]/Fader/Level`
- `paramKind`: `'number' | 'chinfo' | 'choices' | 'bitmap' | 'text'` — sourced from the CSV, controls how the value is presented in Companion actions/feedbacks
- `accessType`: from the CSV's `type` column (`'r'`/`'w'`/`'rw'`/other). `hasKnownAccessType()` (schemaHelpers.ts) gates whether an action/feedback is built at all — anything other than exactly `r`/`w`/`rw` means none is built, though the parameter stays part of the schema tree (needed for correct wire parsing) and its incoming values are still logged. Hand-edited `type`/`description` CSV columns are preserved across `generate-schema.ts` reruns (see `xml-descriptions.md`).

**ParameterOption** — one selectable option axis on an action/feedback
(e.g. Channel 1–16). `name` (collection name, e.g. `InputChannel`),
`count` (array size), `kind` (`'index'` for numeric, `'choices'` for
string enum).

**ParameterDef** — one unique parameter path, with all `arraysize > 1`
collections pulled out as runtime dropdown axes (`options`). `tag` (e.g.
`MMIX`), `id` (full dot-separated path), `type` (wire type string, e.g.
`int16_t`), `options` (ordered, outermost first).

## MMSXLIT bulk dump parser

### Complete and partial dumps

The mixer can send either a complete function snapshot or a partial subtree
after a channel change. A complete MMIX dump begins with `COL0Mixing`; a
partial input-channel update begins with `COL0InputChannel` and contains one
473-byte channel payload. The parser locates the matching subtree in the full
static schema and, for MMIX input channels, resolves the instance from the
embedded `Label.Name` value (for example, `ch 8` or `ch 9`) before rewriting
paths as `Mixing.InputChannel[n]...`.

Other partial updates, such as MPRC `InputPort` updates, may not contain an
instance number in the MMSXLIT payload. Those updates are not assigned to a
data-store path without reliable context. If an MMIX or MPRC dump produces no
values, the existing data and full cached blob are retained. Instance resolution
for those partial forms remains intentionally conservative until more protocol
context is available.

The latest diagnostic packet for each function is written to
`incoming-mmsxlit/<TAG>.json` under the module cache directory.

Implemented and verified end-to-end against real DM7 Property and DM3
Mixing/Status captures. See `protocol.md`'s "MMSXLIT Bulk State Dump
(0x0114)" for the confirmed binary layout.

`readMmsxlitRecord(data, offset)` reads one `COL0` or `PR` record. `COL0`
is 48 bytes (`"COL0"` + 28-byte name + four LE uint32s: field0, field1,
datasize, arraysize). `PR` is 32 bytes (`"PR "` + typebyte + itemsize:u16
LE + arraysize:u16 LE + 24-byte name). Returns `null` if neither tag
matches.

`readPayloadValue(data, offset, rec, paramType, nodeArraysize?)` reads one
payload value at `offset` per the `PR` record's declared type/size.
Strings are fixed-width (itemsize bytes), null-terminated. Numerics are
`arraysize` values of `itemsize` bytes each, LE, signed if `paramType`
starts with `int`. DM7 `bit`-type params have `prItemSize=0` and are **not**
read here — they're bit-packed and handled specially in the walk loop
(below). `prArraysize` may exceed the node's XML-declared arraysize for
some DM7 params (e.g. DCA/Assign has `prArraysize=24` but XML arraysize=1)
— all `prArraysize` items are read to consume the correct payload bytes,
but only `nodeArraysize` of them are stored.

`skipUnknownSubtree(offset)` skips one unrecognized `COL0`/`PR` record
(and, if `COL0`, one level of unknown children) to resync after a schema
mismatch. Returns the schema end-offset and the payload bytes the skipped
record(s) would have contributed, so `payloadPos` stays aligned. An unknown
collection's child count can't be determined without a schema — the
implementation handles the common observed case (leaf-only collection, all
children are `PR` records) by scanning forward consuming `PR` records until
a non-`PR` record or end of data, stopping after the first child. This
matches the observed `PortToPort` case (`COL0` + 1 `PR`). Nested unknown
collections are handled by recursion.

`parseMmsxlit(packet, tag)` is the entry point:

1. Decodes props from the packet; `prop[7]` is the MMSXLIT blob itself
   (uint8 byte array, `wireType=0x11`).
2. Reads the 8-byte `"MMSXLIT"` prefix, then a self-describing header:
   `mmsName` (36 bytes), `functionHash` (36 bytes), `schemaSize`/
   `payloadSize` (4 bytes LE each) — from which `schemaStart`/`schemaEnd`/
   `payloadStart`/`payloadEnd` are derived. This header requires no
   external schema to read; it was factored into a shared
   `parseMmsxlitHeader()` helper so the schema-free MPRO probe (below) can reuse
   it.
3. Gets the root tree for `tag` from `SchemaLoader`; if none is loaded,
   logs a warning and returns no values.
4. Walks the tree in lockstep with the binary schema and payload sections
   (`walk()`, recursive). For each node: read the schema record at the
   current offset; if it doesn't match what's expected (wrong kind or
   name), attempt up to 5 skip-and-retry cycles via
   `skipUnknownSubtree()`, logging a warning each time; if still mismatched
   after 5 attempts, the walk fails for that tag entirely (partial results,
   up to the point of failure, are still returned). On a match: cache the
   record (needed for repeated array iterations, where the schema record is
   read once and reused), then either recurse into a collection's children
   or read the parameter's payload value.
5. **`colDatasize` is authoritative for payload size.** After each array
   iteration of a collection, `payloadPos` snaps to
   `beforeOffset + colDatasize` rather than trusting the sum of child byte
   counts — this absorbs bit-packed params (which still contribute payload
   bytes) and `prArraysize` mismatches between CSV schema and binary.
6. **Bit-packed parameters.** Params with `prItemSize=0` are packed
   LSB-first, 8 bits per byte. The first such param in a sibling run
   initiates the group: counts consecutive bit params, reads
   `ceil(groupSize/8)` bytes, then extracts and stores each bit value with
   `(packedVal >> b) & 1`. Subsequent siblings in the run are already
   handled as part of the same group; their schema records are still read
   and cached during this same pass.

`handleMmsxlit(tag, rawPacket)` (`DM.ts`) populates `dataStore` from a bulk
dump: calls `parseMmsxlit`, writes each `{path, value}` into `dataStore`,
checks for `.FirmwareVersion` (triggers a schema reload — see below),
optionally learns choices values in dev mode, then refreshes variables and
feedbacks. Both `parseMmsxlit`'s `walk()` and this population loop `await`
a `setImmediate`-based yield (`yieldToEventLoop()`) every 2000 values
rather than running fully synchronously — a single real dump was observed
at 3.36MB / 204,000 values (`MSCS` on a DM7C), large enough to block the
event loop past the keepalive timeout and cause Companion's own IPC calls
to time out. All callers of `handleMmsxlit` are fire-and-forget
(`void this.handleMmsxlit(...)`). After population, `choicesCache`
is cleared and a rebuild is scheduled — a large dump (notably on DM7) can
yield mid-parse while definitions are being built elsewhere, caching
fallback index labels before the real channel names have been stored;
rebuilding from the now-complete data set ensures dropdowns pick up those
names rather than being stuck with placeholder labels from the
still-in-progress dump.

During the first sync, rebuild requests are held until every actually-issued
function-tag subscription has received its completion ACK and any MMSXLIT
dump currently being parsed has finished. A function therefore does not need
to provide a dump to unblock the build. The module then makes one consistent
action, feedback, and preset build instead of rebuilding while large dumps are
still arriving. Schema indexing and large MMSXLIT walks yield to the event
loop; later live changes use the normal debounced rebuild path.

**Firmware version detection.** `FirmwareVersion`
(`MPRO.Property.Specification.Unit.FirmwareVersion`, the same collection
`ProductName` lives in) arrives via the bulk MMSXLIT dump on every
connection. **Bug fixed 2026-07-20:** the reload trigger used to exist only
on the live-`0x0111`-packet path — since `Property` is always the first
function subscribed and always delivers its data in bulk, the trigger was
in practice unreachable on every real connection. The identical check now
also runs in `handleMmsxlit`'s per-value loop.

## Schema-free detection (probeMmsxlitProperty)

`probeMmsxlitProperty()` reads identity from a raw `MPRO` MMSXLIT blob without
needing any pre-loaded schema. It walks the blob's self-described record
structure directly and returns `ProductName`, `ManufacturerName`,
`FirmwareVersion`, and `ProtocolVersion`. The older `probeProductName()` helper
remains the narrow model-only primitive used by the probe path.
This works because `ProductName` has been confirmed to be the very first
leaf field in `Property > Specification > Unit > ProductName` across every
real MPRO capture examined (DM3, DM7, DM7C) — see `protocol.md`'s "Model
detection without discovery" section for why this exists and how it's
used.

During a normal mixer handshake, these schema-independent values are stored
and published while the firmware-specific schema is selected. The same MPRO
dump is then passed through the full schema parser for the remaining Property
values.

**Type-byte gate removed 2026-07-20 — was blocking real detections.** The
original check additionally required the leaf's `prTypeByte` to equal
`0x31` (`WIRE_STRING_TYPE`, the 0x0111-packet wire-type tag). A live DM7
capture showed `rec.name` correctly reading `"ProductName"` while
`prTypeByte` was `0x0`, not `0x31` — a valid detection was being rejected.
`prTypeByte` is used nowhere else in the codebase; `0x31` was carried over
from the 0x0111 wire-type numbering on the unverified assumption that
MMSXLIT's own compact PR type-byte encoding uses the same scheme — no
evidence for that mapping exists. The gate now checks `rec.name ===
'ProductName'` only; the observed type byte is logged at debug level for
future confirmation but no longer blocks. MMSXLIT's own PR type-byte
encoding remains unconfirmed — don't hard-code a mapping for it without
pcap evidence across multiple field types.

## colPath encoding and wire index derivation

`colPath` in the CSV encodes child positions at every XML tree depth,
including structural (non-option) collections. It's built from the
synthetic-root-wrapped tree used by `parseMmsxlit`, so `colPath[0]` is
always the position of the synthetic function root wrapper (always 0, e.g.
`Mixing`).

Wire `0x0111` packets do **not** include this synthetic root — they start
directly at the function's children:

```
wireCollectionIndices = colPath.slice(1)   // drop colPath[0], the synthetic root position
```

The option instance (0-based) goes into `wireArrayIndices` at position
`opt1Depth - 1`, because `opt1Depth` counts from `segments[0]` (`Mixing`),
which maps to the dropped `colPath[0]` — shifting everything one position
left in the wire arrays.

**Examples:**

`InputChannel.Fader.Level` — `opt1=InputChannel@seg1`, `colPath=[0,0,15,0]`, `opt1Depth=1`
→ `wireCol = [0,15,0]`, `wireArr = [i1,0,0]`

`InputChannel.PEQ.Bank.HPF.Frequency` — `opt1=InputChannel@seg1`, `colPath=[0,0,5,1,2,1]`, `opt1Depth=1`
→ `wireCol = [0,5,1,2,1]`, `wireArr = [i1,0,0,0,0]`

`Matrix.Comp.Bank.Compressor.Attack` — `opt1=Matrix@seg1`, `colPath=[0,4,5,1,2,1]`, `opt1Depth=1`
→ `wireCol = [4,5,1,2,1]`, `wireArr = [i1,0,0,0,0]`

`buildTree` derives each row's option-axis path segments from `actionId` by dropping its first two dot-separated segments (tag and function name, e.g. `MMIX.Mixing.` from `MMIX.Mixing.InputChannel.Fader.Level`) — consistent with `ParameterDef.id` already being tag/function-stripped.

When replacing a path segment with its indexed form, the replacement splits
on `.` and matches the exact segment — not a substring replace, which would
incorrectly match `Mix` inside `Mixing`.

**`lookupByStringPath`.** DM7 live firmware sends `prop[4]` as a dot-path
string (e.g. `InputChannel.Fader.Level`) with `arrIndices` carrying 0-based
instance numbers. This resolves it to the indexed DataStore path (e.g.
`Mixing.InputChannel[1].Fader.Level`), trying two param index keys
(`tag:subPath` and `tag:functionName.subPath`), substituting `arrIndices`
into option axes and converting 0-based to 1-based.

## Queue-facing extraction (parsing.ts)

`extractKey(rawPacket)` and `extractValue(rawPacket)` are thin wrappers
called by `queue.ts` — they operate on raw packet bytes without a full
parameter-path resolution, since the queue only needs to compare/dedupe.

`extractKey` decodes props, reads `functionName` from `prop[1]` and depth
from `prop[3]`, then builds `collectionIndices`/`arrayIndices` from
`prop[4]`/`prop[5]` (uint32 arrays, length = depth).

`extractValue` decodes props and reads `prop[7]`'s wire type/size to
extract the value: strings via ASCII decode + null-trim; numerics (1/2/4
byte, signed or unsigned per the wire-type nibbles) via the matching
`readIntNBE`/`readUIntNBE`. Callers comparing across different widths
(e.g. we send int16, mixer echoes int32) should normalise via `(value | 0)`
first.

## Hash1Cache (caches.ts)

`hash1` is supplied by the mixer in the `0x0110` HashReply during the
handshake — never computed or hardcoded by the PC. Per-function `hash1`
values are stable for a given firmware version; once learned they're
cached and reused on subsequent connections, letting the PC send its
`0x0110` proactively to match the timing the mixer expects (see
`network.md`). On a function's first-ever connection, no proactive
`0x0110` is sent — the mixer's reply teaches `hash1`, which is cached for
next time.

**Storage: files, not instance config.** Read/written under `getCacheDir()`
via `readFileSync`/`writeFileSync`. The legacy `ModuleConfig.hash1Json`
config field exists only as a one-time migration source —
`migrateConfigCachesToFiles()` (`DM.ts`) moves any old config-stored blob
to the file and clears the config field.

- `get(tag)` → cached hash1 hex string, or `null` if not yet learned
- `set(tag, hash1)` → records a hash1 learned from the mixer's `0x0110`; persists immediately if changed

## MmsxlitCache (caches.ts)

### Fallback cache generation

The DM3S Editor accepts a DM3-derived MMSXLIT cache when the MPRO product identity is changed from `DM3` to `DM3S`.

The successful test changed only the fixed-width `ProductName` value in the MPRO payload:

```text
DM3 -> DM3S
```

The MMSXLIT schema, MPRO function hash, firmware version, protocol version, property layout, and remaining property values were unchanged. The DM3S Editor completed the MPRO handshake and remained connected, demonstrating that the DM3S fallback does not require a different MPRO function hash.

The fallback generator is `tools/generate-fallback-mmsxlit.ts`. It accepts a known-good MMSXLIT JSON cache as a template and writes a model-specific cache. Identity replacement is performed only inside fixed-width, zero-padded fields so packet structure and declared MMSXLIT sizes remain unchanged.

```sh
npx ts-node tools/generate-fallback-mmsxlit.ts \
  --source ~/.yamaha-dm-companion-cache/DM3-mmsxlit.json \
  --source-model DM3 \
  --model DM3S \
  --out ~/.yamaha-dm-companion-cache/DM3S-mmsxlit.json \
  --force
```

Fallback MMSXLIT data is primarily needed for Editor mode. When connecting directly to a real mixer, the mixer supplies live MMSXLIT dumps and function hashes, which Companion caches for later use.

Caches raw MMSXLIT packet bytes (as hex strings) keyed by function tag
**and** hash1 — `Map<tag, Map<hash1, blob>>`, so multiple variants of the
same tag (e.g. a DM3-Dante unit's `MPRO` blob vs. a DM3-Standard unit's)
can coexist. Learned from a real mixer connection, persisted as
`{model}-mmsxlit.json` under `getCacheDir()`. Legacy config fields
(`mmsxlitJson_DM3`/`mmsxlitJson_DM7`/etc.) exist only as a one-time
migration source.

- `getLatest(tag)` → the most-recently-cached variant for a tag, regardless
  of hash1 — used when the caller just wants "whatever we have"
- `set(tag, hash1, packet)` → records a packet learned from a real mixer
  under its specific hash1; deduplicates if the exact same hex is already
  stored

**As of 2026-07-20, `getLatest` is the only read path** — `EditorServer`
replay (`getMmsxlitPacket`, `DM.ts`), since it has no live mixer to ask.
The exact-hash `get(tag, hash1)` method was removed: `sendHashRequest`
used to load a cached blob straight into `dataStore` when the mixer
confirmed a cached hash1 still matched, skipping a real re-fetch. Real DM7
testing proved a hash1 match does not reliably guarantee the cached blob
reflects the *current* hardware/configuration state — a cached blob
captured with an AES card installed, replayed against a unit that no
longer had one, served genuinely wrong calibration data. Mixer-mode
connections now always wait for and process the mixer's own dump; the
cache is write-only from that path. See `network.md`'s handshake section.

**Legacy format migration.** On load, any tag whose stored value is a
plain string (the old flat format) is migrated automatically —
`extractFunctionHash()` derives a real hash1 key from the decoded blob; if
that fails, the blob is kept under a `'legacy'` fallback key rather than
discarded. Migrated entries are re-persisted immediately. Known caveat: if
a blob was corrupted *before* migration, migration faithfully preserves
the corruption too — the fix in that case is a fresh capture, not
migration.

## Packet decoding (decodePropsFromPacket)

Decodes the property list from a raw TCP packet buffer.

Header: bytes 0–7 packet header (skipped), byte 8 root list marker
(`0x11`), bytes 9–12 root list length (skipped), bytes 13–14 flag (skipped),
byte 15 RR byte (skipped), byte 16 `propCount`.

Each property: 1 byte `wireType` (upper nibble = field type — `0x1`
unsigned, `0x2` signed, `0x3` string; lower nibble = field size in bytes),
4 bytes BE `itemCount`, then `itemCount × fieldSize` bytes of raw data.

## DataStore (dataStore.ts)

In-memory map holding the current known state of all mixer parameters.
Keyed by `"tag:path"`, e.g. `"MMIX:Mixing.InputChannel[1].Fader.Level"`.
Populated from MMSXLIT dumps on connection and updated from live parameter
change packets. `WireValue` (the value type) stays defined in `parsing.ts`
as a wire-decoding concept and is type-imported by `dataStore.ts`.

- `StoredValue.path` — e.g. `InputChannel[1].Fader.Level`
- `StoredValue.value` — the current wire value (`number | string | boolean`)
- `StoredValue.tag` — the protocol tag, e.g. `MMIX`
