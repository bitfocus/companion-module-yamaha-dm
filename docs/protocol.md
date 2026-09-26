# Yamaha DM-family Protocol

This document describes the confirmed TCP/UDP communication protocol between
Yamaha DM-family mixers and control clients. The current implementations cover
DM3/DM3S, DM7/DM7C, DM5/DM5C, and the TF family uses the same general Yamaha
Editor/MMSXLIT mechanisms where applicable.

**Sources (in order of reliability):**
- XML descriptor files from Yamaha DM/TF editor installations — authoritative for parameter structure
- pcap captures from official Yamaha Editor sessions — authoritative for wire format
- Original reverse-engineered protocol notes (`protocol_original.md`) — reference only, contains errors

---

## Discovery

UDP broadcast on port **54330**. The client broadcasts a `YSDP` request to the
subnet broadcast address (e.g. `192.168.1.255`). The mixer replies directly to
the client's IP.

Note: other Yamaha devices (e.g. stageboxes) also broadcast on this port using
the `_ypa-scp` search string. Filter on `_ypax-dm` to identify DM-family
mixers.

### Request

```
bytes 0–3:   "YSDP"
bytes 4–5:   payload length (uint16 BE)
bytes 6+:    payload
  00 04 [client IP, 4 bytes] 00 00 00 00 00 00 00 00 00 00 00 00
  [client MAC address, 6 bytes]
  08 [5f 79 70 61 78 2d 64 6d]   "_ypax-dm"
  00 [length]
    [06] [59 61 6d 61 68 61]     "Yamaha"
    [04] [44 4d 33 53]           "DM3S" / "DM7C"  (model being searched for)
    [0a] [59 61 6d 61 68 61 20 44 4d 33 00]  "Yamaha DM3" / "Yamaha DM7"
```

### Reply

```
bytes 0–3:   "YSDP"
bytes 4–5:   payload length (uint16 BE)
bytes 6+:    payload
  [status]   0x80 = available, 0x81 = connection limit reached
  04 [mixer IP, 4 bytes] 00 00 00 00 00 00 00 00 00 00 00 00
  [mixer MAC address, 6 bytes]
  08 [5f 79 70 61 78 2d 64 6d]   "_ypax-dm"
  00 [length]
    [06] "Yamaha"
    [04] "DM3S" / "DM7C"   (model identifier — use to select XML set)
    [04] "Y001"             (unit ID — user-assignable, e.g. Y000/Y001/Y002, used to distinguish
                            multiple devices of the same model on the same network)
    [0a] "Yamaha DM3" / "Yamaha DM7"  (mixer display name)
```

**Display name vs. model identifier — these can genuinely differ.** A real
DM7 unit's reply showed `model identifier = "DM7C"` while its `display name =
"Yamaha DM7"` — two separate fields describing the same physical unit
differently, not a contradiction or a mislabeled unit. The model identifier
(`rawModelStrings` in `models.ts`) is the wire-level value used for
model-class dispatch; the display name is only shown to the user. Both `DM7`
and `DM7C` are confirmed-real, separate physical model variants (`models.ts`,
`confirmed: true` on both) — this was resolved only after checking actual
capture bytes rather than assuming the two fields would agree.

### Model detection without discovery (manual IP entry)

YSDP discovery reveals `rawModel` before any TCP connection is attempted, so
`deriveModelFromRawModel()` can silently pick the correct class for
discovered devices. Manual IP entry has no such step — there is no broadcast
reply to read a model from. The module makes a minimal schema-free MPRO
connection first, then uses the probed identity to select the model and exact
firmware schema.

`probeMmsxlitProperty()` (`parsing.ts`) resolves this without needing any
schema at all: it walks a raw `MPRO` MMSXLIT blob's own self-described record
structure directly and extracts model, manufacturer, firmware, and protocol. This works
because `ProductName` has been confirmed to be the very first leaf field in
`Property > Specification > Unit > ProductName` in every real MPRO structure
examined (DM3, DM7, DM7C) — despite the two model lines' MPRO schemas
otherwise diverging substantially starting at the *second* field (DM7 has a
`BaseModel` field DM3 lacks; different slot naming; DM7 has an extra
`Configuration.Unit` section DM3 doesn't).

`DMProbe.getModelName()` returns the sentinel string `"DETECT"` (not a real
model id) — `SchemaLoader`'s constructor eagerly tries to load a CSV for
whatever model name it's given, and no `DETECT-*.csv` exists, which is
expected: the probe walks the raw MMSXLIT structure directly
(`probeMmsxlitProperty()`, see parsing.md) and never touches the schema.
`SchemaLoader` logs this specific case at debug rather than error
(2026-07-20) to avoid alarming log noise on every manual-mode connection
attempt; a genuinely missing schema for a real model id still logs at
error.

`DMProbe` (`DM.ts`) is a minimal `DM` subclass used only for this detection —
it reuses `DM`'s real connect/handshake machinery rather than a separate
hand-rolled client, with `getModelConfig()` deliberately returning empty
`functionTags` so it never subscribes to anything beyond `MPRO` before a real
model-specific instance takes over. `probeDmModel()` connects, races
detection against a 10s timeout, and always disconnects afterward regardless
of outcome. `main.ts`'s manual-IP flow calls this unconditionally on every
connection attempt. As of 2026-07-20 the config's model dropdown is hidden
entirely in manual-mixer mode (`isVisibleExpression` restricts it to
`connectionMode == 'editor'`) — it plays no role in a normal manual
connection. It still exists as a last-resort in-code fallback
(`this.config.model`, whatever value the field last held — from a prior
Editor-mode session or an earlier successful auto-detection) for the rare
case where detection genuinely fails on a manual connection with no
previously known model; if that also has no value, the connection fails
outright with a status message telling the person to check the mixer is
powered on and reachable, since there is no visible field to correct in
that mode.

**Firmware version is read from the same collection, on every connection
(not just manual/probe), and used the same way model detection uses
ProductName.** `MPRO.Property.Specification.Unit.FirmwareVersion` sits
alongside `ProductName` in that structure. Once the real model-specific `DM`
instance takes over from `DMProbe` and subscribes normally, `Property` is
the first function subscribed and its MMSXLIT dump carries both fields.
Bug fixed 2026-07-20: the schema-reload trigger
(`SchemaLoader.updateFirmwareVersion`) only fired from the live-packet
ingestion path (`storeIncomingValue`) — but `FirmwareVersion`, like
`ProductName`, always arrives via the bulk MMSXLIT path
(`DM.handleMmsxlit`), which had no such trigger. The check is now present on
both paths (see network.md's "Firmware version detection" note), so the
correct firmware-specific schema CSV loads automatically as soon as the
Property dump is parsed, mirroring how model detection already worked.

---

## TCP Connection

Port **50368**. The DM3, DM7, and DM5 families use the same packet framing and
handshake structure, with model-specific schema and parameter-path details
described below.

---

## Packet Format

All TCP packets share a fixed 8-byte header.

```
bytes 0–3:   tag — 4 ASCII characters, null-padded (e.g. "MMIX", "MFX\0")
bytes 4–7:   payload length — uint32 big-endian
bytes 8+:    payload
```

### Root List (payload format)

All control packets use this payload structure:

```
byte  0:     0x11  (root list marker)
bytes 1–4:   payload byte count (uint32 BE)
bytes 5–6:   flag / payload type (uint16 BE) — see Payload Types below
byte  7:     0x01 = initiating side of exchange
             0x10 = acknowledging side (final)
byte  8:     property count
bytes 9+:    properties
```

### Property Encoding

Each property begins with a 1-byte type descriptor:

```
type byte = (fieldType << 4) | fieldSize

fieldType:
  0x0 = fixed length
  0x1 = unsigned integer
  0x2 = signed integer
  0x3 = string

fieldSize: bytes per item

Fixed property:   type(1 byte) + data(fieldSize bytes)
Dynamic property: type(1 byte) + itemCount(4 bytes, uint32 BE) + data(itemCount × fieldSize bytes)
```

**Confirmed type bytes:**

| Byte | Type     | Notes |
|------|----------|-------|
| 0x11 | uint8    | |
| 0x12 | uint16   | |
| 0x14 | uint32   | also used for all boolean values on both DM3 and DM7 |
| 0x21 | int8     | |
| 0x22 | int16    | |
| 0x24 | int32    | wire encoding always 4 bytes even when XML type is int16_t |
| 0x31 | string   | itemCount includes null terminator |

**XML type → wire encoding:**

All scalar values, regardless of their XML `type` attribute, are transmitted as
4-byte values on the wire in `0x0111` parameter change packets. The XML type
describes the value range and semantics only.

**`bit` type (DM7 only):** In `0x0111` packets, `bit` params are encoded as
`uint32` (0 or 1), identical to DM3's `uint8_t` booleans. In the **MMSXLIT
payload**, `bit` params are **bit-packed**: consecutive `bit` siblings at the
same tree level share one byte (LSB first — bit 0 = first sibling, bit 1 =
second, etc). The PR schema record for each `bit` param reports `prItemSize=0`
— the packed byte is not attributed to any individual param; its presence is
implied by the parent COL0 `colDatasize`. DM3 uses `uint8_t` instead of `bit`
and has no packing.

---

## Payload Types (flag field, bytes 5–6)

| Flag   | Direction     | Name             | Description |
|--------|---------------|------------------|-------------|
| 0x0101 | PC → Mixer    | HashRequest      | Request function subscription |
| 0x0104 | Both          | CompleteSignal   | End of hash exchange step |
| 0x0110 | Both          | HashReply        | Send hash during subscription |
| 0x0111 | Both          | ParameterChange  | Set or broadcast a parameter value |
| 0x0114 | Both          | MmsxlitDump      | Bulk state dump after subscription. Mixer→PC on connect; PC→Mixer when Editor syncs its state to the mixer. Same binary format in both directions. |
| 0x0201 | Both          | SceneAnnounce    | Scene/library bank announcement with filename and count |
| 0x0203 | Both          | SceneData        | Scene/library data payload (contains embedded MMSXLIT) |
| 0x0205 | Both          | SceneDataEnd     | Scene write confirmed, new filename |

### Partial MMSXLIT updates

In addition to full function snapshots, a mixer may send a `0x0114` MMSXLIT
blob rooted at a nested collection after a channel change. For example, an
MMIX update can contain only `InputChannel` and an MPRC update can contain
only `InputPort > HeadAmp`, rather than the full `Mixing` or `Processing`
root. The partial blob describes the subtree schema and payload but does not
necessarily carry the collection instance index.

MMIX input-channel partials include the channel label in the payload and can
be resolved from values such as `ch 8` or `ch 9`. MPRC input-port partials do
not necessarily contain a port number; their instance must come from related
parameter-change context or a subsequent full refresh. The module preserves
the last known full state when an instance cannot be resolved.
| 0x0301 | Both          | EevtCall         | EEVT method call |
| 0x0401 | Both          | LibraryAnnounce  | DS_A/DS_B/DL_*/DL_U announce |
| 0x0402 | PC → Mixer    | LibraryRequest   | PC requests library content (DM7) |

---

## Tag → Function Mapping

These tables are the complete `mms_*.xml` inventories from
`xml_cache/DM3/v3.00` and `xml_cache/DM7/v1.75`. A tag is **Confirmed** only
when the mixer has returned a matching function response. `MFX` occupies a
four-byte wire field as `MFX\0`.

### DM3

| Function name | XML file | Tag | Status |
|---|---|---|---|
| Backup | `mms_Backup.xml` | `MBKU` | Experimental (unconfirmed, not subscribed) |
| Calibration | `mms_Calibration.xml` | `MCAL` | Confirmed |
| ConsoleSetup | `mms_ConsoleSetup.xml` | `MCST` | Confirmed |
| ConsoleStatus | `mms_ConsoleStatus.xml` | `MCSS` | Confirmed |
| Diagnostics | `mms_Diagnostics.xml` | `MDIG` | Confirmed |
| FX | `mms_FX.xml` | `MFX` | Confirmed |
| Fading | `mms_Fading.xml` | `MFAD` | Experimental (unconfirmed, not subscribed) |
| Meter | `mms_Meter.xml` | Unknown | Unknown |
| Mixing | `mms_Mixing.xml` | `MMIX` | Confirmed |
| PresetInfo | `mms_PresetInfo.xml` | `MPST` | Confirmed |
| Processing | `mms_Processing.xml` | `MPRC` | Confirmed |
| ProjectInfo | `mms_ProjectInfo.xml` | `MPRJ` | Confirmed |
| Property | `mms_Property.xml` | `MPRO` | Confirmed |
| SceneInfo | `mms_SceneInfo.xml` | `MSCN` | Confirmed |
| SceneList | `mms_SceneList.xml` | `MSCL` | Confirmed |
| SceneStatus | `mms_SceneStatus.xml` | `MSCS` | Confirmed |
| Security | `mms_Security.xml` | `MSEC` | Confirmed |
| Setup | `mms_Setup.xml` | `MSUP` | Confirmed |
| StaticSetup | `mms_StaticSetup.xml` | `MSTA` | Confirmed |
| Status | `mms_Status.xml` | `MSTS` | Confirmed |
| Volatile | `mms_Volatile.xml` | `MVOL` | Confirmed |

### DM7

| Function name | XML file | Tag | Status |
|---|---|---|---|
| Backup | `mms_Backup.xml` | `MBKU` | Experimental (unconfirmed, not subscribed) |
| Calibration | `mms_Calibration.xml` | `MCAL` | Confirmed |
| ConsoleSetup | `mms_ConsoleSetup.xml` | `MCST` | Confirmed |
| ConsoleStatus | `mms_ConsoleStatus.xml` | `MCSS` | Confirmed |
| ConsoleVolatile | `mms_ConsoleVolatile.xml` | Unknown | Unknown |
| Diagnostics | `mms_Diagnostics.xml` | `MDIG` | Confirmed |
| FX | `mms_FX.xml` | `MFX` | Confirmed |
| Fading | `mms_Fading.xml` | `MFAD` | Experimental (unconfirmed, not subscribed) |
| Meter | `mms_Meter.xml` | Unknown | Unknown |
| Mixing | `mms_Mixing.xml` | `MMIX` | Confirmed |
| Overlay | `mms_Overlay.xml` | Unknown | Unknown |
| PremiumRack | `mms_PremiumRack.xml` | `MPR` | Confirmed |
| PresetInfo | `mms_PresetInfo.xml` | `MPST` | Confirmed |
| PresetList | `mms_PresetList.xml` | `MPSL` | Confirmed |
| PresetStatus | `mms_PresetStatus.xml` | `MPSS` | Confirmed |
| Processing | `mms_Processing.xml` | `MPRC` | Confirmed |
| ProjectInfo | `mms_ProjectInfo.xml` | `MPRJ` | Confirmed |
| Property | `mms_Property.xml` | `MPRO` | Confirmed |
| RemoteInfo | `mms_RemoteInfo.xml` | Unknown | Unknown |
| SceneInfo | `mms_SceneInfo.xml` | `MSCN` | Confirmed |
| SceneList | `mms_SceneList.xml` | `MSCL` | Confirmed |
| SceneStatus | `mms_SceneStatus.xml` | `MSCS` | Confirmed |
| Security | `mms_Security.xml` | `MSEC` | Confirmed |
| Setup | `mms_Setup.xml` | `MSUP` | Confirmed |
| StaticSetup | `mms_StaticSetup.xml` | `MSTA` | Confirmed |
| Status | `mms_Status.xml` | `MSTS` | Confirmed |
| Volatile | `mms_Volatile.xml` | `MVOL` | Confirmed |

**Experimental tags (MBKU/MFAD):** named in `EXPERIMENTAL_FUNCTION_TAGS`
(`protocol.ts`) but never included in any model's `functionTags` — never
subscribed, never confirmed against a real mixer. Two other candidate tags
seen in earlier investigation (`MSSU`, `MPIN`) have since been removed from
the codebase entirely; they no longer appear anywhere.

**MCST (ConsoleSetup):** The DM7 Editor does not subscribe to MCST, but the
DM7 mixer supports it. When subscribed, the DM7 responds with `0x0101 rr=0x10`
(ACK of our HashRequest) and `0x0104 rr=0x10` (subscription confirmed). It does
not send an MMSXLIT dump.

### Observed but not needed for control

| Tag                    | Purpose                              |
|------------------------|--------------------------------------|
| `EEVT`                 | Method calls (KeepAlive etc.)        |
| `DS_A`, `DS_B`         | Scene bank A/B data (0x0401/0x0402 announce, 0x0203 payload via d000/d010) |
| `DL_A`, `DL_B`, `DL_D`| Library bank data (DM3)              |
| `DL_U`                 | Library data (DM7)                   |
| `d000`–`d040`          | Scene/library data channels: d000=SceneA, d010=SceneB, d020=LibraryA, d030=LibraryB, d040=LibraryDante |

---

## Handshake and Subscription Sequence

Confirmed from pcap captures (Yamaha Editor) for DM3. Identical between models.

Property (`MPRO`) is always negotiated first and alone. All other functions
are subscribed together in a batch after Property completes.

```
1. PC → Mixer   tag  0x0101  reqReply=0x01   [str: functionName, uint8: 0x80]
2. PC → Mixer   tag  0x0110  reqReply=0x01   [uint8: 0x00, str: functionName,
                                               bytes(16): hash1, bytes(16): pcClientHash]
   Note: steps 1 and 2 are sent back-to-back immediately — the PC does NOT
   wait for the mixer's reply before sending its 0x0110.
3. Mixer → PC   tag  0x0110  reqReply=0x01   [uint8: 0x00, str: functionName,
                                               bytes(16): hash1, bytes(16): mixerClientHash]
4. Mixer → PC   tag  0x0104  reqReply=0x01   []
5. PC → Mixer   tag  0x0104  reqReply=0x01   []   (subscribe request — sent proactively,
                                                    NOT gated on step 4 — see note below)
6. Mixer → PC   tag  0x0114  (MMSXLIT bulk state dump — not sent by all functions, see below)
7. PC → Mixer   tag  0x0104  reqReply=0x10   []   (ACK of mixer's step 4)
8. Mixer → PC   tag  0x0104  reqReply=0x10   []   (mixer's ACK of PC's step 5 —
                                                    this is the per-function "done" signal)
```

**Steps 1, 2, and 5 are sent back-to-back immediately as a single burst** —
confirmed from Editor capture for both DM3 and DM7. The PC does not wait for
any mixer reply before sending all three. Step 7 (ACK of the mixer's step 4)
is sent in response to step 4 whenever it arrives, independent of step 5/8.

**Per-function completion signal:** step 8 (mixer's `0x0104 rr=0x10`, its ACK
of the PC's proactive step-5 subscribe) is the reliable signal that this
function's subscription is complete — confirmed present for every subscribed
function across multiple DM7 captures, **regardless of whether that function
also sends a `0x0114` dump** (step 6 is optional/variable — see MMSXLIT
delivery section). Readiness (all functions subscribed) should be based on
receiving step 8 for every function, not on `0x0114` dump count.

### DM7 extra properties on HashRequest and CompleteSignal

On DM7, both the `0x0101` HashRequest (step 1) and the proactive `0x0104`
CompleteSignal (step 5) carry **two extra trailing properties** not present
on DM3:

```
prop N:   uint16  0x0000
prop N+1: string  functionName (repeated)
```

DM3's `0x0101` has `propCount=2` (`[string functionName, uint8 0x80]`, 27
bytes for "Mixing"); DM7's has `propCount=4` (46 bytes), with the same two
base props plus the extra `[uint16:0, string functionName]`.

DM3's proactive `0x0104` (step 5) has `propCount=0` (9 bytes total); DM7's has
`propCount=2` (28 bytes for "Mixing"), carrying `[uint16:0, string functionName]`.

Without these extra properties, DM7 does not properly progress through the
function-subscription batch (confirmed from capture comparison — without them
the mixer stops responding after the first subscribed function).

After the MPRO handshake completes (steps 1–7 for Property):

```
9.  PC → Mixer   EEVT  0x0301  reqReply=0x01  "SetClientType"  args: "TYPE:Editor SYNCDIR:2"
10. Mixer → PC   EEVT  0x0301  reqReply=0x10  "SetClientType"  (ACK)
11. Mixer → PC   EEVT  0x0301  reqReply=0x01  "onSetClientType"  args: ""
12. PC → Mixer   EEVT  0x0301  reqReply=0x10  "onSetClientType"  (ACK)
```

**The PC sends SetClientType — not the mixer.** The mixer replies with an ACK
followed by `onSetClientType`. Receiving `onSetClientType` is the trigger for
the PC to start the batch function subscriptions.

### Hash values

**hash1** is the MD5 hash of the function's XML descriptor file. The PC sends it
proactively in step 2. The mixer echoes it back in step 3 to confirm the XML
version matches. The PC must send the correct known hash1 value — the mixer uses
it to determine whether to include the client in parameter-change broadcasts.

Known hash1 values (confirmed from pcap):

| Function    | DM3                                | DM7                                |
|-------------|------------------------------------|------------------------------------|
| Property    | `3a7c8d4c85f89f1eaa834f96630cec3d` | `0a96643503027cd98bf5c28113156a19` |
| Mixing      | `ed006ac2863e2ef2549fb3e2f832b59f` | `bdf128f8fb7ab1fe35bf56c33b8adb00` |
| Processing  | `d1c621cef543ecf9015cb70ac47e2c85` | `e4d164569577f0da986cfdf6a8b14d7a` |
| FX          | `222d21540ca6ea03b7ba9a1516db37e4` | `2be0f445cb296b3fa519876e2b1f0e8c` |
| Setup       | `904a209d643b41d3aa1210556800fabb` | `1a4b63e59e94d62505f71763bf618b83` |
| Volatile    | `bbb70f20e2d1dfa138f05b4993fb87a1` | `4072d6a21cc256860fc9c7946c545855` |
| Status      | `e2a40e15bd2213ba2da8ee9f9b4ca9da` | `9e389707b432bbead95fba90bef2332d` |
| SceneList   | `34f8de2039cf7651a6db7f159202865d` | `0c6223f2fe8b5b930cad85ef7c1b2731` |
| SceneStatus | `865cba150ed9d5db9f52f8aa6ae418f6` | `48016da01b845f36c3906f728f451d0d` |
| ConsoleSetup| `66767bd81e287b51d5c694072b67a84d` | `66767bd81e287b51d5c694072b67a84d` |
| PremiumRack | n/a                                | `595c2f01335851577ae88e674abc6364` |
| PresetList  | n/a                                | `288c24635feff075853939b8d216ed1f` |
| PresetStatus| n/a                                | `435abf5ed8d0201af529ee7063211355` |

Note: The MMSXLIT binary header (bytes 44–79) also contains a hash string for
the same function. This MMSXLIT-stored hash is the MD5 of `MMSXLIT[88:88+fieldA]`
and is confirmed by computation. It is **not** the same value as hash1 above for
all functions — they are separate fields serving separate purposes.

**mixerClientHash** is a 16-byte session value sent by the mixer in step 3.

**pcClientHash** is a 16-byte value sent by the PC in step 2. It must differ
from mixerClientHash. Sending all 0x00 bytes satisfies this as long as the
mixer generates a non-zero value (confirmed in practice).

### MMSXLIT delivery is variable — separate readiness from definition building

**The previous version of this table (a fixed per-model "which functions send
0x0114" list) was incorrect.** Confirmed from multiple DM7 Editor captures of
separate sessions: the *set* of functions that send a `0x0114` dump varies
between sessions/console states. Observed on DM7:

- Always observed: Property (MPRO), PresetList (MPSL), PresetStatus (MPSS),
  and usually Status (MSTS).
- Sometimes observed sending a dump: Volatile (MVOL).
- Usually NOT observed sending a dump: Mixing, Processing, FX, Setup, SceneList,
  SceneStatus, PremiumRack, ConsoleSetup (on DM3, ConsoleSetup does send a dump).

On DM3, all 9 subscribed functions (Mixing, Processing, FX, ConsoleSetup, Setup,
Volatile, Status, SceneList, SceneStatus) were observed sending a dump in a
full-sync capture — but given the DM7 variability, this should not be assumed
fixed either.

**Implication:** `0x0114` is opportunistic initial-state data, processed when
it arrives and not used to decide whether the TCP connection itself is ready.
The current definitions barrier uses the expected model-configured function
tags with actually-issued subscriptions' `0x0104 rr=0x10` subscription ACKs, while also allowing any received
MMSXLIT dumps to finish parsing, before building actions, feedbacks, and
presets. This prevents definitions from being generated repeatedly against a
partially populated store while allowing functions that acknowledge a
subscription without returning a dump. Functions that do return dumps remain
opportunistic initial-state data; they are parsed when received.

---

## ParameterChange Packet (0x0111)

Used for both setting a parameter (PC → Mixer) and receiving state updates
(Mixer → PC). The mixer broadcasts all parameter changes to all connected
clients regardless of who initiated the change. No application-level ack is
sent — it is fire-and-forget in both directions.

**Property layout (the property indices are shared; the preamble and magic
identify the connection role):**

| Index | Type          | DM3 value                        | DM7 value |
|-------|---------------|----------------------------------|-----------|
| 0     | uint8 / uint16 preamble | role-dependent; normally `0x00` | role-dependent; normally `0x0000` |
| 1     | string        | function name (e.g. "Mixing")    | same |
| 2     | string        | function name (repeated)         | same |
| 3     | uint16        | tree depth                       | same |
| 4     | uint32[depth] | collection indices (0-based child order) | **string** — slash-separated path below function root (e.g. `"InputChannel/Fader/Level"`) |
| 5     | uint32[depth] | array indices                    | same |
| 6     | uint32        | `0xa0` client → mixer             | `0xa1` mixer → Editor |
| 7     | any           | value                            | same |

**DM3 — Tree index rule:** collection index = 0-based child order in the parent
`<collections>` block in the XML file. Array index = which element when `arraysize > 1`.

**DM7 — String path rule:** prop[4] is a null-terminated string with `/` as
separator (e.g. `"InputChannel/Fader/Level"`). prop[5] carries the array indices
as uint32[depth] as on DM3. The depth in prop[3] equals the number of segments
in the path string.

The preamble and magic are connection-role details, not model identifiers:
client → mixer uses a `uint16` preamble and magic `0xa0`; mixer → Editor uses
a `uint8` preamble and magic `0xa1`. DM3, DM7, DM5, and their variants use the
same role mapping. The EditorServer therefore overrides the base DM value
when it emulates the mixer side.

**Example: DM3 fader level, InputChannel 2**
```
MMIX  flag=0x0111  reqReply=0x01
  prop[3] uint16      = 3          (depth)
  prop[4] uint32[3]   = [0, 15, 0] (InputChannel[0] → Fader[15] → Level[0])
  prop[5] uint32[3]   = [1, 0, 0]  (channel 2, 0-based)
  prop[6] uint32      = 0xa0       (client → mixer role magic)
  prop[7] int32       = -9200      (÷100 = -92.00 dB)
```

**Example: DM7 fader level, InputChannel 1** (confirmed from live capture)
```
MMIX  flag=0x0111  reqReply=0x01
  prop[0] uint16      = 0x0000     (client → mixer preamble)
  prop[1] string      = "Mixing"
  prop[2] string      = "Mixing"   (repeated)
  prop[3] uint16      = 3          (depth = 3 path segments)
  prop[4] string      = "InputChannel/Fader/Level"
  prop[5] uint32[3]   = [0, 0, 0]  (channel 1, 0-based array indices)
  prop[6] uint32      = 0xa0       (client → mixer role magic)
  prop[7] int32       = -8800      (÷100 = -88.00 dB)
```

**Example: DM7 Volatile parameter** (confirmed from pcap)
```
MVOL  flag=0x0111  reqReply=0x01
  prop[0] uint16      = 0x0000
  prop[1] string      = "Volatile"
  prop[2] string      = "Volatile"
  prop[3] uint16      = 4
  prop[4] uint32[4]   = [13, 0, 0, 0]  (integer indices — observed in some DM7 packets)
  prop[5] uint32[4]   = [1, 0, 0, 0]
  prop[6] uint32      = 0xa0
  prop[7] uint32      = 63045632
```
Note: integer index format (uint32[]) has been observed in pcap captures for some
DM7 functions (MVOL, MPRO). The string-path format has been confirmed for MMIX
live firmware. Both formats use the same prop indices.

---

## Parameter Value Encoding

Parameter definitions are in the `mms_*.xml` files. All metadata is in child
elements, not XML attributes.

```xml
<parameter name="Level" type="int16_t" arraysize="1">
  <minimum>-32768</minimum>   <!-- raw wire value -->
  <maximum>1000</maximum>     <!-- raw wire value = +10.00 dB -->
  <default>-32768</default>   <!-- raw wire value = -inf -->
  <step>1</step>
  <unit>dB</unit>
  <nominal>0</nominal>        <!-- raw wire value = 0.00 dB -->
  <scaling>100</scaling>      <!-- display value = raw ÷ scaling -->
  <kind>27</kind>             <!-- UI hint, table not yet documented -->
</parameter>
```

**Display value** = raw wire value ÷ `<scaling>`. If `<scaling>` is absent,
no division applies.

**XML `bit` type (DM7):** A plain boolean. In `0x0111` packets, wire encoding
is `uint32`, value 0 or 1 — identical to any other scalar. In the **MMSXLIT
payload**, `bit` params are **bit-packed**: consecutive `bit` siblings at the same
level share one byte (LSB first — first sibling = bit 0, second = bit 1, etc).
The PR schema record for each `bit` param reports `prItemSize=0`; the packed byte
is accounted for by the parent COL0 `colDatasize`. See parsing.md for the walk
algorithm. DM3 uses `uint8_t` instead and has no packing.

**Wire type vs XML type:** All scalars are transmitted as 4-byte values on the
wire regardless of the XML `type` attribute. Use the XML type only for
range/scaling/display purposes.

---

## MMSXLIT Bulk State Dump (0x0114)

Sent by the mixer after a function subscription (not all functions — see
"MMSXLIT delivery is variable" above). Contains initial state values for that
function.

**Wrapper structure (confirmed from DM3 and DM7 captures):** the `0x0114`
packet's root list is shaped like a `ParameterChange` (`0x0111`) packet —
9 properties, where props 0-6 mirror the `0x0111` layout (function name ×2,
depth, collection/array indices, magic constant) and **the actual MMSXLIT
blob is prop7**, a `uint8` byte array (`wireType=0x11`) whose data begins with
the `"MMSXLIT\0"` magic string described below. (An earlier version of this
doc incorrectly described the MMSXLIT blob as the packet's sole/first property.)

All numeric values *inside* the MMSXLIT blob (prop7's data) are
**little-endian**, unlike the rest of the protocol which is big-endian.

**Timing:** All MMSXLIT dumps arrive within approximately 120ms of the batch
subscription request on DM3. On DM7, large dumps (e.g. Setup's MMSXLIT can be
~580KB when present) may span many TCP segments and take longer.

### Compact Editor MMSXLIT status response

During Editor→module synchronization, the Editor may follow a full `0x0114`
state transfer with a compact `0x0114 rr=0x10` packet containing one `uint32`
property instead of the normal nine-property wrapper. DM7 captures show this
form as a 26-byte packet with status value `0x80000002`. It is a valid protocol
status response, not a truncated MMSXLIT blob. The module records the raw
packet and status, retains the existing full state, and does not send it
through the MMSXLIT schema parser.

```
prop7 data (the MMSXLIT blob), all fields little-endian:

Header (88 bytes):
  Magic (8 bytes):           "MMSXLIT\0"
  MMS name (36 bytes):       function name, null-padded  e.g. "Property"
  Function hash (36 bytes):  hash string, null-padded (see note below — this
                              hash is computed from the schema section, distinct
                              from hash1 used in the handshake)
  Schema size (4 bytes, LE uint32):  size in bytes of the schema section
                              that immediately follows (offset 88)
  Payload size (4 bytes, LE uint32): size in bytes of the value payload section
                              that follows the schema section. Matches the XML
                              root <function ... datasize="..."> attribute.

Schema section (Schema size bytes, starts at offset 88):
  A recursive tree mirroring the XML <collections> tree exactly, wrapped in a
  synthetic root node named after the function (e.g. "COL0Property",
  "COL0Mixing"). Each node is written ONCE regardless of its arraysize — i.e.
  a collection with arraysize=16 (e.g. InputChannel) has a single COL0 record,
  followed by its children's records once (not 16×).

  COL0 record (collection, 48 bytes):
    "COL0" + name (28 bytes, null-padded)        — 32 bytes total
    field0 (4 bytes, LE uint32)                  — purpose unconfirmed
    field1 (4 bytes, LE uint32)                  — purpose unconfirmed
    datasize (4 bytes, LE uint32)                — matches XML collection's
                                                    datasize attribute
    arraysize (4 bytes, LE uint32)               — matches XML arraysize attribute
    [children follow recursively, in XML document order]

  PR record (parameter, 32 bytes):
    "PR " (3 bytes) + typebyte (1 byte)
    + itemsize (2 bytes, LE uint16)              — bytes per array element
    + arraysize (2 bytes, LE uint16)             — matches XML arraysize attribute
    + name (24 bytes, null-padded)

Payload section (Payload size bytes, starts immediately after the schema):
  A flat sequence of values in the same tree-walk order as the schema. For a
  parameter, the payload contributes itemsize × arraysize bytes. For a
  collection with arraysize > 1, its children's payload values repeat
  arraysize times in sequence (confirmed: DM7 Property's CommSession,
  arraysize=16, contributes 33 bytes/iteration × 16 = 528 bytes). String
  values are fixed-width (itemsize bytes), null-terminated.

  Confirmed end-to-end against a real DM7 Property dump (1616-byte schema +
  773-byte payload, 88-byte header, 42 schema records), a real DM3 Mixing
  dump (25744-byte schema matching mms_Mixing.xml exactly, 4272 values
  extracted with zero schema-walk errors), and a real DM7 Mixing dump
  (22864-byte schema + 309618-byte payload, 148921 values extracted including
  channel names, fader levels, EQ, dynamics for 120 input channels).
```

**Undocumented schema elements (firmware ahead of XML):** at least one DM3
function (`Status`/`MSTS`) contains a schema node not present in
`mms_Status.xml` — an extra collection `PortToPort` (one `uint8_t` parameter,
`HAAvailability`) inserted under `Dante`, immediately before `Config`.
Confirmed from a DM3 capture (`COL0PortToPort` + `PR HAAvailability`, 80 bytes
total, schema-relative offset 2960 / absolute offset 3048). The parser
recovers from this by detecting the schema-record mismatch, skipping the
unrecognized COL0+PR pair (including its 1-byte payload contribution), and
resuming the walk — the remainder of `Status` (`Config`, `DanteInformation`,
`DDM`, `TestRecPlayer`, etc.) parses correctly afterward. A small (~15 byte)
residual payload-accounting discrepancy remains for `Status` specifically,
not yet root-caused, with no effect on extracted values (the final field,
`TestRecPlayer/Error`, parses correctly).

---

## KeepAlive

**Both sides send KeepAlive independently.**

**PC → Mixer:** Confirmed from DM7 Editor capture: the PC sends KeepAlive
roughly **every ~1 second**, continuously from connection start (during the
handshake) through steady-state — not every 4 seconds as a previously-cited
MixingStation doc claimed. The mixer's own KeepAlive cadence is also ~1s.
The mixer closes the TCP connection if it doesn't receive a KeepAlive from the
PC within ~10 seconds. `KEEPALIVE_TIMEOUT_MS` was widened from 10000 to 20000
on the module side, since a real disconnect was observed where our own sends
stayed perfectly on-time throughout but the mixer itself went silent for just
over 10s before resuming — a genuinely slow mixer response, not a blocked
event loop on our end. 20s gives more tolerance for that without meaningfully
delaying detection of an actually-dead connection.

**Mixer → PC:** The mixer also sends KeepAlive (every ~1 second, confirmed from
Editor capture). The PC must reply. If no KeepAlive is received from the mixer
within the expected interval, the connection should be treated as lost.

```
PC → Mixer:   EEVT  0x0301  reqReply=0x01
  [uint32: 0, uint32: 0, str: "KeepAlive", str: ""]

Mixer → PC:   EEVT  0x0301  reqReply=0x01
  [uint32: 0, uint32: 0, str: "KeepAlive", str: ""]

PC → Mixer:   EEVT  0x0301  reqReply=0x10   (reply to mixer's KeepAlive, identical props)
```

**Burst behaviour:** immediately after the function-subscription batch
completes (around `onSetClientType`/subscription time), the mixer was observed
sending a large burst (100+) of queued `KeepAlive rr=0x01` packets back-to-back
in a single TCP read — likely a backlog flushed once the mixer finishes
processing the subscription batch. This is normal; each should be replied to
individually (rr=0x10) as usual.

**Receive-timeout robustness:** large `0x0114` dumps (or any large transfer)
can span many TCP segments. The keepalive receive-timer should be reset on
every raw TCP chunk received, not only on fully-framed packets — otherwise a
single large dump arriving over several seconds can trip the receive timeout
even though the connection is healthy and actively transferring data.

Two fixes applied for this: (1) `handleMmsxlit` now resets the keepalive
timer at its own start, so beginning to process a dump counts as proof of
life even if no new socket chunks arrive again until it finishes; (2)
`parseMmsxlit`'s walk and the subsequent dataStore-population loop both now
yield to the event loop (`setImmediate`) every 2000 values processed, instead
of running fully synchronously. A single dump was observed at 3.36MB /
204,000 values (`MSCS`), enough on its own to block the event loop past the
old 10s timeout — yielding periodically lets real incoming socket data (and
Companion's own IPC calls, which were separately timing out with `Call timed
out` errors during the same blocking window) get processed throughout a large
parse rather than only between dumps.

---

## EEVT Method Calls

The `EEVT` tag carries method calls in both directions.

**Property layout:**

| Index | Type   | Value |
|-------|--------|-------|
| 0     | uint32 | 0 |
| 1     | uint32 | 0 |
| 2     | string | method name |
| 3     | string | arguments (space-separated KEY:VALUE pairs) |

**Methods observed in captures:**

| Method               | Direction     | Args                                         | Notes |
|----------------------|---------------|----------------------------------------------|-------|
| KeepAlive            | Mixer → PC    | (empty)                                      | PC must reply; sent every ~1 second (confirmed from capture) |
| SetClientType        | PC → Mixer    | TYPE:Editor SYNCDIR:2                        | PC sends after MPRO completes; enables parameter-change broadcasts |
| SetClientType ACK    | Mixer → PC    | TYPE:Editor SYNCDIR:2                        | Mixer acknowledges (rr=0x10) |
| onSetClientType      | Mixer → PC    | (empty)                                      | Mixer confirms; triggers PC to start batch function subscriptions |
| RequestSelectedCH    | Both          | (empty)                                      | |
| ChangeSelectedCH     | Mixer → PC    | CHINFO:[decimal] CHINFO2:[decimal]           | Selected channel/mix changed — see CHINFO format below |
| RequestMeter         | PC → Mixer    | see Metering section                         | |
| RecallScene          | PC → Mixer    | NUMBER:A21                                   | Scene number format: bank letter + slot number |
| onRecalledScene      | Mixer → PC    | STATUS:Start\|End NUMBER:A21                 | Sent twice — once at start, once at end |
| onSetWarningMessage  | Mixer → PC    | ID:WMID_RECALLED_SCENE MESSAGE:SCENE #A21 Recalled | Display notification |
| UpdateSelectedScene  | Mixer → PC    | (empty)                                      | Sent after recall completes |
| NotifySyncStatus     | Both          | SCN0INI:N SCN0REQ:N SCN1INI:N SCN1REQ:N LIB0INI:N ... | Background sync progress counter; counts down to 0 |

### ChangeSelectedCH — CHINFO format

`CHINFO` and `CHINFO2` arrive as **ASCII decimal strings** (e.g. `"202113024"`),
not as 4 raw binary bytes — must be parsed with `parseInt()` before decoding.
Once parsed to a number, the bytes have independent meaning:

| Bits    | Byte | Meaning |
|---------|------|---------|
| 31-24   | top  | Channel type: `0x0C` = Input Channel, `0x10` = Mix, `0x14` = Matrix, `0x18` = Stereo |
| 23-16   | 3rd  | Channel number — **0-based** (add 1 for 1-based channel number) |
| 15-0    | low  | `0x0000` for Input/Mix/Matrix; `0x0001` for Stereo |

`CHINFO2` was constant (`201326592` / `0x0C000000`) across all captures
so far — likely relates to console split mode; not yet decoded.

**DM7 confirmed encoding** (from ChangeSelectedCH log, channels 1-60 + Mix/Matrix/Stereo):

| Type        | bank (bits 31-24) | index (bits 23-16) | low bytes | Decode |
|-------------|-------------------|--------------------|-----------|--------|
| Input CH n  | `0x0C`            | `n - 1` (0-based)  | `0x0000`  | `ch = byte2 + 1` |
| Mix n       | `0x10`            | `n - 1` (0-based)  | `0x0000`  | `n = byte2 + 1` |
| Matrix n    | `0x14`            | `n - 1` (0-based)  | `0x0000`  | `n = byte2 + 1` |
| Stereo      | `0x18`            | stereo index 0-3   | `0x0001`  | index → ST A L/R, ST B L/R |

**DM7 Stereo bus index mapping:**

| byte2 | Label  |
|-------|--------|
| 0     | ST A L |
| 1     | ST A R |
| 2     | ST B L |
| 3     | ST B R |

**Examples (DM7):**

| CHINFO      | Hex          | Type          | Channel |
|-------------|--------------|---------------|---------|
| 201326592   | 0x0C000000   | Input Channel | 1       |
| 201392128   | 0x0C010000   | Input Channel | 2       |
| 268369920   | 0x10000000   | Mix           | 1       |
| 270532608   | 0x10270000   | Mix           | 40      |
| 335544320   | 0x14000000   | Matrix        | 1       |
| 402653185   | 0x18000001   | ST A L        | —       |
| 402718721   | 0x18010001   | ST A R        | —       |

---

## Recorder (Transport / PlayList EEVT methods, confirmed)

Confirmed via two pcap captures of the iPad Recorder screen (iPad → DM3):
`DM3_iPad_Play_Tracks.pcapng` (folder navigation + first playback pass) and
`DM3_iPad_Play_Tracks-2.pcapng` (playback-only pass, verified at the raw
byte level against the `0x31`-string length prefixes in the wire format —
see below). All commands are echoed back verbatim by the mixer within
1-2ms of send, consistent with the standard EEVT confirmation pattern.

**Two separate EEVT methods, not one:**

| Method      | Direction  | Purpose |
|-------------|------------|---------|
| `PlayList`  | PC → Mixer | Folder navigation only |
| `Transport` | PC → Mixer | Playback control only |

**`PlayList` args:**

| Command          | Args                                          | Notes |
|------------------|------------------------------------------------|-------|
| `ChangeDirectory`| `DIRNAME:[folder name] NUMBER:[int]`           | Fires only on navigating *into* a folder — opening the Recorder screen and the folder-browser UI itself generate no wire traffic |

**`Transport` args (all confirmed with the `OPERATE:` prefix — verified by
matching each string's wire length-prefix byte against its actual encoded
length in `DM3_iPad_Play_Tracks-2.pcapng`):**

| Command       | Args                                    | Notes |
|---------------|------------------------------------------|-------|
| `Play`        | `FILENAME:[escaped name.mp3]`            | Confirmed working via live hardware test (not pcap) 2026-07-21: `NUMBER:` is unnecessary — `FILENAME:` alone is sufficient, and plain `OPERATE:Play` behaves identically to `OPERATE:SmartPlay`. The pcap capture only ever showed `SmartPlay` with `NUMBER:` attached (see below); `Play` without `NUMBER:` was not itself captured on the wire, but Andy confirmed it works on real hardware, so it's what the module now sends |
| `PlayOrPause` | (empty)                                  | Single toggle command — not separate Play/Pause verbs |
| `SetPosition` | `NUMBER:[seconds]`                       | Scrubbing the position slider is not one message: it generates a `PlayOrPause` (auto-pause) → `SetPosition` → `PlayOrPause` (auto-resume) three-message bundle automatically |
| `Stop`        | (empty)                                  | |
| `Next`        | (empty)                                  | Skip-to-next is its own dedicated operation, not stop+play-next |
| `Prev`        | (empty)                                  | Confirmed 2026-07-21 in `DM3_iPad_Play_Tracks-2.pcapng` — symmetric with `Next`. Note the short form `Prev`, not `Previous` |

**`FILENAME:` escaping.** Spaces in the filename are backslash-escaped on
the wire — confirmed byte-for-byte:
`FILENAME:01\ -\ The\ Lamb\ Lies\ Down\ On\ Broadway.mp3` and
`FILENAME:05\ -\ In\ The\ Cage.mp3`. Only space-escaping has been observed
and confirmed so far; escaping of other special characters (backslash
itself, colon, etc.) is unconfirmed — no such filenames have been captured.

**`NUMBER:[idx]` field.** What the pcap actually showed was
`SmartPlay FILENAME:[name] NUMBER:[idx]` with a confirmed 0-based track
index (track 1 → `NUMBER:0`, track 5 → `NUMBER:4`, no suffix character).
Live hardware testing then showed the mixer accepts the simpler
`OPERATE:Play FILENAME:[name]` with no `NUMBER:` at all, and that `Play`
and `SmartPlay` are functionally interchangeable. The module now sends the
simpler form; the `NUMBER:`/`SmartPlay` behavior above is left documented
as pcap ground-truth in case a future case needs it (e.g. disambiguating
duplicate filenames across folders).

**Companion implementation:** single combined `eevt.recorder` action
(`actions.ts`) with a dropdown for Play / Pause-Resume / Stop / Next /
Previous / Seek. Filenames are passed through `escapeRecorderFilename()`
(space → `\ `) before being sent. Folder navigation
(`PlayList`/`ChangeDirectory`) is not yet implemented as an action.

---

## Metering

### DM3

The DM3 broadcasts YMDP meter packets on UDP port 54330 continuously —
including before any client connects. This is a network-wide broadcast stream
that any device on the subnet receives without requesting it.

**Unicast Level Meter (optional):** If the PC sends `RequestMeter`, the DM3
additionally sends a unicast YMDP stream directed specifically to the PC's IP.
The unicast stream starts only after `RequestMeter` is received. Without it,
the module can still receive meter data from the broadcast stream.

The unicast stream runs for `duration` ms (10,000 = 10 seconds) then stops.
The PC must re-send `RequestMeter` before the duration expires to keep it
running — confirmed from captures showing re-requests every ~10 seconds.

```
EEVT  0x0301  reqReply=0x01
  [uint32: 0, uint32: 0,
   str: "RequestMeter",
   str: "metertype:unicast operation:start target:all interval:30 duration:10000"]
```

`interval` and `duration` are in milliseconds (both confirmed from captures).

The module exposes this as the `Request Unicast Metering` configuration option.
When enabled, it sends the `RequestMeter` EEVT after the mixer becomes ready
and renews it every 8 seconds, before the 10-second request duration expires.
It also listens for the resulting unicast YMDP stream on UDP port `50272`.
The option is disabled by default; the existing multicast listener on
`239.192.0.164:50240` remains active.

`target:all` is the only observed value — no evidence of selective channel or pickpoint targeting exists in any capture or reference material. All 98 blocks are always delivered regardless.

### DM7

DM7/DM7C meters use the same YMDP framing and UDP ports as DM3, but the meter
block type byte is not the DM3 `0x80`/`0x81`/`0x82` value. In the observed DM7C
stream, the high byte of the block ID selects the schema entry and the low byte
selects the normal (`0x00`) or peak-hold (`0x01`) variant. Gain-reduction points
are identified from the meter schema. The DM7 multicast group is
`239.192.0.168`; DM3 uses `239.192.0.164`.

### YMDP Meter Packet (UDP)

```
bytes  0–3:   "YMDP"
bytes  4–7:   mixer IP address
bytes  8–11:  0x00000000
bytes 12–15:  model string, null-padded (e.g. "DM3\0")
bytes 16–19:  counter (uint32 BE)
bytes 20+:    meter blocks
```

### Meter Block Format

Confirmed from pcap (Editor_Connecting_to_DM3_and_full_Sync_-_Unicast_Metering.pcapng):

```
byte  0:     meter type
               0x80 = level
               0x81 = level peak hold
               0x82 = gain reduction
               0x00 = unknown (observed on block 0x5100 only)
bytes 1–2:   block ID (uint16 BE)
byte  3:     pad (always 0x00)
bytes 4–7:   data length (uint32 BE)
bytes 8+:    meter data — 1 byte per meter point
               display dBFS = value − 126
               (0x00 = −126 dBFS, 0x7e = 0 dBFS)
```

Note: the previously documented header was 7 bytes — the pad byte at position 3 was missing. The correct header is 8 bytes, confirmed from full packet parse of 98 blocks (1386 bytes total payload, all blocks accounting cleanly).

### DM3 Meter Block IDs

DM7 note (2026-07-19): the DM7-5 meter schema (DM7-5-meters.json) is
IDENTICAL to the DM3's for all shared channel types — same pickPoints and
same block ids — so the same PEAK_HOLD_BLOCK_IDS set is applied to both
models. However this survey is DM3-pcap evidence; 0x81 peak-hold streams on
a real DM7 are NOT yet live-verified (test: peak marker on any strip preset
while connected to the DM7). Peak hold (0x81) exists ONLY for the 20 block
ids listed with [81] below —
`PEAK_HOLD_BLOCK_IDS` in feedbacks.ts mirrors this list exactly, and the
Peak Hold checkbox is hidden (isVisibleExpression) for pick points without
a 0x81 stream; previously it was shown everywhere and silently fell back
to 0x80 level. All 98 blocks confirmed from pcap. Format: `[type][id] description (length)`

```
Input channels CH1–16 (16 bytes each):
[80][0000] pre-gain input
[80][0100] pre-HPF input
[81][0101] pre-HPF peak hold
[80][0200] post-PEQ
[80][0300] Dyn1 sidechain input
[82][0400] Dyn1 GR
[80][0500] Dyn1 output
[80][0600] Dyn2 sidechain input
[82][0700] Dyn2 GR
[80][0800] Dyn2 output
[80][0900] pre-fader
[81][0901] pre-fader peak hold
[80][0a00] post-fader
[81][0a01] post-fader peak hold

Stereo In L+R (2 bytes each):
[80][0b00] pre-EQ          [80][0c00] post-EQ
[81][0c01] post-EQ peak hold
[80][0d00] pre-Leveler     [80][0e00] Leveler output
[82][0f00] Leveler GR      [80][1000] pre-Ducker
[80][1100] Ducker output   [82][1200] Ducker GR
[80][1300] pre-fader       [80][1400] post-fader
[81][1401] post-fader peak hold
[80][1500] post-on         [81][1501] post-on peak hold

FX Return 1LR + 2LR (4 bytes each):
[80][1600] pre-EQ          [80][1700] post-fader
[81][1701] post-fader peak hold
[80][1800] pre-EQ (FX2)    [80][1900] post-fader (FX2)
[82][1a00] GR              [80][1b00] output
[80][1c00] post-fader      [82][1d00] GR
[80][1e00] output          [80][1f00] pre-fader
[81][1f01] pre-fader peak hold
[80][2000] post-fader      [81][2001] post-fader peak hold

Mix 1–6 (6 bytes each):
[80][2100] input           [81][2101] input peak hold
[80][2200] post-PEQ        [80][2300] post-GEQ
[80][2400] Dyn2 sidechain  [82][2500] Dyn2 GR
[80][2600] Dyn2 output
[80][2700] pre-fader       [81][2701] pre-fader peak hold
[80][2800] post-fader      [81][2801] post-fader peak hold

Matrix 1–2 (2 bytes each):
[80][2900] input           [81][2901] input peak hold
[80][2a00] post-PEQ        [80][2b00] post-GEQ
[82][2c00] GR              [80][2d00] output
[80][2e00] pre-fader       [81][2e01] pre-fader peak hold
[80][2f00] post-fader      [81][2f01] post-fader peak hold

FX Send 1–2 (2 bytes each):
[80][3000] pre-fader       [81][3001] pre-fader peak hold
[80][3100] post-fader      [81][3101] post-fader peak hold

Main LR (2 bytes each):
[80][3200] input           [81][3201] input peak hold
[80][3300] post-PEQ        [80][3400] post-GEQ
[80][3500] Dyn2 sidechain  [82][3600] Dyn2 GR
[80][3700] Dyn2 output
[80][3800] pre-fader       [81][3801] pre-fader peak hold
[80][3900] post-fader      [81][3901] post-fader peak hold

[80][3e00] unknown (2 bytes)
[80][3f00] unknown (2 bytes)
[80][4000] unknown (2 bytes)
[80][4100] unknown (2 bytes)

[80][4200] Monitor         (2 bytes)
[80][4300] CUE/PAFL        (2 bytes)
[80][4400] Oscillator      (1 byte)
[80][4500] unknown         (2 bytes)
[80][4600] unknown         (2 bytes)
[80][4700] RTA             (31 bytes)

[80][4800] unknown         (16 bytes)
[80][4900] unknown         (18 bytes)
[80][4a00] unknown         (16 bytes)
[80][4b00] unknown         (16 bytes)
[80][4c00] unknown         (16 bytes)
[80][4d00] unknown         (2 bytes)
[80][4e00] unknown         (2 bytes)
[80][4f00] unknown         (4 bytes)
[80][5000] unknown         (4 bytes)
[00][5100] unknown, type=0x00 (16 bytes)
```

Blocks 0x3e00–0x4100 and 0x4500–0x5100 are present in every packet but not yet identified. Lengths are confirmed from pcap.

---

## Scene Recall and Store

### Scene Numbering

Scene slots are addressed by bank letter + slot number, e.g. `A21` = Bank A,
slot 21. Bank A = `DS_A` / `d000`, Bank B = `DS_B` / `d010`. Slot numbers are
1-based in the args string but map to 0-based indices in `mms_SceneList.xml`
(`Bank[0].Info[20]` for slot A21).

### Scene Recall

Initiated by the PC via EEVT. The mixer broadcasts the new parameter state via
`0x0111` packets after recall completes.

```
1. PC → Mixer   EEVT  RecallScene            args='NUMBER:A21'
2. Mixer → PC   EEVT  onRecalledScene        args='STATUS:Start NUMBER:A21'
3. Mixer → PC   EEVT  onSetWarningMessage    args='ID:WMID_RECALLED_SCENE MESSAGE:SCENE\ #A21\ Recalled'
4. Mixer → PC   EEVT  UpdateSelectedScene    args=''
5. Mixer → PC   [flood of 0x0111 parameter changes for all values affected by recall]
6. Mixer → PC   EEVT  onRecalledScene        args='STATUS:End NUMBER:A21'
```

### Scene Store

The store sequence involves a read-modify-write of the scene bank data. The
scene payload uses the `0x0203` flag and contains an embedded MMSXLIT structure.

```
1. PC → Mixer   DS_A   0x0402   [str: 'SceneA', str: filename]       request bank A data
2. Mixer → PC   DS_A   0x0401   [str: 'SceneA', str: filename]       announce bank A
3. Mixer → PC   d000   0x0201   [str: 'SceneA', str: filename, uint32: count=240]
4. Mixer → PC   d000   0x0203   [full MMSXLIT payload — all 240 scenes' SceneInfo]
5. PC → Mixer   d000   0x0203   [updated MMSXLIT payload with new/modified SceneInfo]
6. Mixer → PC   d000   0x0205   [str: 'SceneA', str: new filename]   write confirmed
7. Mixer → PC   d000   0x0201   [str: 'SceneA', str: new filename]   broadcast updated state
8. Mixer → PC   d000   0x0203   [updated MMSXLIT — new state broadcast to all clients]
```

The `0x0203` payload contains a compound binary structure:

```
#YAMAHA MBDF Scene\0    (36 bytes, padded)
model string            (36 bytes, e.g. "DM3")
firmware version        (4 bytes LE)
session hash            (16 bytes)
#MMS FIELD\0            (12 bytes)
Scene\0                 (18 bytes, padded)
datasize (LE uint32)
#MMSXLIT SceneInfo\0    (embedded MMSXLIT for mms_SceneInfo.xml)
#MMS FIELD\0
Mixing\0
datasize (LE uint32)
#MMSXLIT Mixing\0       (embedded MMSXLIT for mms_Mixing.xml, hash=ed006ac2...)
```

The `SceneInfo` MMSXLIT maps directly to `mms_SceneInfo.xml`:

| Field          | Type      | Notes |
|----------------|-----------|-------|
| ProductName    | string    | e.g. "DM3" |
| ProductSubName | string    | |
| DataType       | uint8_t   | |
| Protect        | uint8_t   | 0=unprotected |
| Title          | string    | max 64 chars |
| Comment        | string    | max 128 chars |
| OwnerName      | string    | max 32 chars |
| TimeStamp      | Year/Month/Day/Hour/Minute/Second | |
| DataFormat     | string    | e.g. "TF" |
| TF.Target      | uint32_t  | focus/target bitmask |
| Fading.FadeTime| uint16_t  | ÷10 = seconds |
| Fading.On      | uint8_t   | |
| Fading.InputChannel.On | uint8_t ×16 | per-channel fading enable |
| Fading.StInChannel.On  | uint8_t ×2  | |
| Fading.FxRtnChannel.On | uint8_t ×4  | |
| Fading.Mix.On          | uint8_t ×6  | |
| Fading.Matrix.On       | uint8_t ×2  | |
| Fading.FxBus.On        | uint8_t ×2  | |
| Fading.Stereo.On       | uint8_t ×2  | |

### NotifySyncStatus

Both sides send `NotifySyncStatus` during the background library sync that
follows connection. It counts down to zero as data transfer completes.

```
args: SCN0INI:N SCN0REQ:0 SCN1INI:N SCN1REQ:0 LIB0INI:N LIB0REQ:0 LIB1INI:0 LIB1REQ:0 LIB2INI:0 LIB2REQ:0
```

`SCN0INI` = scenes remaining in Bank A, `SCN1INI` = scenes remaining in Bank B,
`LIB0INI` = library presets remaining. All count down to 0 when sync is complete.
The module can ignore these — they are informational only.

### Library Exchange (DS_A / DS_B / DL_U / DL_A / DL_B / DL_D)

Confirmed via real DM7 and DM3 sessions. Happens after normal function
subscriptions and uses two flags not used anywhere else in the protocol:

```
FLAG_LIBRARY_REQUEST  = 0x0402
FLAG_LIBRARY_ANNOUNCE = 0x0401
```

Sequence (all within ~33ms in the real capture):

```
Editor → Mixer:  LIBRARY_REQUEST (0x0402) for DS_A, DS_B, DL_U
Editor → Mixer:  LIBRARY_ANNOUNCE (0x0401) for DS_A
Mixer  → Editor: LIBRARY_ANNOUNCE (0x0401) for DS_A   (near-simultaneous, unprompted)
Editor → Mixer:  LIBRARY_ANNOUNCE (0x0401) for DS_B, DL_U
Mixer  → Editor: LIBRARY_ANNOUNCE (0x0401) for DS_B, DL_U
```

The real mixer sends its own `LIBRARY_ANNOUNCE` **unprompted**, within
milliseconds of connecting — it does not wait to be asked. This matters: a
server-mode implementation (`EditorServer`) that only replies to
`LIBRARY_REQUEST` and never announces first is missing half the expected
behavior. Before this was implemented, Editor would wait out its own internal
timeout (~2 minutes) for the announce that never came before proceeding
anyway.

Packet structure — 3 props for `DS_A`/`DS_B`, identical shape for `DL_U`:

```
prop[0]: uint32 = 0
prop[1]: uint32 = 0xf0 (240)
prop[2]: string = name (see table below)
```

These two uint32 values and the name string are fixed/well-known per tag, not
mixer-specific data — reproducing them is replaying a known protocol
constant, not fabricating mixer state.

| Tag    | name string | Likely meaning |
|--------|-------------|-----------------|
| `DS_A` | `SceneUA`   | DM7 scene bank A |
| `DS_B` | `SceneUB`   | DM7 scene bank B |
| `DL_U` | `LibraryU`  | DM7 general library |
| `DL_A` | `LibraryA` | DM3 library bank A |
| `DL_B` | `LibraryB` | DM3 library bank B |
| `DL_D` | `LibraryDante` | DM3 Dante library |

Editor's own reply to the mixer's announce (rr=`RR_ACKNOWLEDGER`) echoes the
same 3 props plus a 4th, empty string prop — this appears to be a pure
acknowledgment and doesn't require any further reply.

#### Channel-library file transfer

The channel-library files are transferred through `d020`, not through the
normal MMSXLIT function subscriptions. `0x0201` carries file metadata and
`0x0203` carries file content. The observed metadata properties are namespace,
filename, and advertised size; content requests add a byte offset and range
length. DM3 responses contain a byte-array payload at property 5 and a
trailing `uint16` status at property 6.

DM7 and DM3 use different content-request sequences. On DM7, the Editor replies
to each file's `0x0201` metadata announcement with a `0x0201` file request and
the echoed `NotifySyncStatus` in one TCP write, then explicitly requests the
first `0x0203` content range at offset 0, length `0x800`. Subsequent ranges are
requested sequentially at offsets `0x800`, `0x1000`, and so on. Omitting that
initial offset-zero request can desynchronize the range stream and leave a gap.

The DM3 Editor instead queues every content range immediately after its
metadata request. A 7472-byte file uses ranges `0`, `2048`, `4096`, and `6144`,
with the last range 1328 bytes. Sending those requests sequentially after each
response causes the DM3 to send an early zero-length end marker. The module
therefore keeps the DM3 pipelined behavior separate from DM7's sequential
range exchange. See [chLibrary.md](chLibrary.md) for the file cache and recall
implementation.

---

## Known Unknowns

| Item | Status |
|------|--------|
| `kind` attribute value table | Undocumented — editor source needed |
| MMSXLIT full parse spec | **Resolved.** Full schema (COL0/PR tree) and payload structure confirmed and implemented — see "MMSXLIT Bulk State Dump" above. Remaining open items: `field0`/`field1` in COL0 records (purpose unconfirmed, unused by parser); ~15-byte payload-accounting discrepancy specific to `Status`/MSTS (no effect on extracted values) |
| `StaticSetup` function tag | **Resolved:** `MSTA`, confirmed by the mixer's matching `0x0110` reply and MMSXLIT dump |
| `0x80` property type byte (IPv4) | Listed in original reverse-engineered notes as `0x8\|0: IPv4 Address` — never observed in any TCP control channel capture; may only apply to YSDP or other contexts |
| RTA source encoding | A `ChangeSelectedCH` EEVT carries `CHINFO`/`CHINFO2` args. DM7 CHINFO encoding is now confirmed (see below). RTA source encoding via CHINFO remains unconfirmed. |
| `Status`/MSTS `PortToPort` | Undocumented schema element present in DM3 firmware's MMSXLIT dump but absent from `mms_Status.xml` — see MMSXLIT section above. Parser skips it via generic resync; XML should be updated if/when an updated definition is available |
| MMSXLIT `field0`/`field1` (COL0 records) | Two uint32 LE fields per COL0 record, purpose unconfirmed. Not required for parsing (schema walk driven by XML tree order), but may encode byte offsets useful for validation/skip-ahead |
| RequestMeter `duration` units | Confirmed milliseconds from two pcap captures — PC re-sends RequestMeter every ~10s matching the 10000ms duration |
| `PresetList`/`PresetStatus` schema mismatch | On DM7C, `PresetList.User`'s real wire data has `PEQ`/`GEQ`/`FX`/`REVX`/`HQ_PITCH` collections where the schema expects a single `Focus` collection. Parser's resync recovers through the first 5 mismatches then gives up (`schema walk failed for MPSL`). Not fixed — needs a corrected `mms_PresetList.xml`/`mms_PresetStatus.xml` or a fresh pcap of the real structure |
---

## Implementation Notes

### protocol.ts — Constants
All protocol constant values are confirmed from pcap captures. Import from `protocol.ts` — never inline these values elsewhere.

- **Wire type bytes** (property encoding): `WIRE_UINT8=0x11`, `WIRE_UINT16=0x12`, `WIRE_UINT32=0x14`, `WIRE_INT8=0x21`, `WIRE_INT16=0x22`, `WIRE_INT32=0x24`, `WIRE_STRING=0x31`
- **Parameter-change role constants** (prop[6] of 0x0111):
  `PARAMETER_CHANGE_MAGIC_CLIENT_TO_MIXER=0xa0` and
  `PARAMETER_CHANGE_MAGIC_MIXER_TO_EDITOR=0xa1`. These values are selected by
  connection role, not by mixer model.
- **YSDP_HEADER_LENGTH=6**: TCP uses HEADER_LENGTH (8 bytes); YSDP uses a uint16 length field, so 6 bytes total header
- **YSDP_TARGETS**: one broadcast entry with empty model/name fields; the mixer
  replies to the generic `_ypax-dm` request and the reply's model string is
  used for model selection.
- **hash1 is NOT listed in constants** — it is supplied by the mixer (0x0110
  HashReply, step 3 of the handshake), cached by compatible family/firmware
  via Hash1Cache (see parsing.md), and is never hardcoded or computed by the PC
- **LOG_KEEPALIVE**: set to true to include EEVT keepalive packets in the debug log (disabled by default — too noisy)
- **FUNCTION_TO_TAG / TAG_TO_FUNCTION**: maps between XML function names (e.g. `Mixing`) and 4-char wire tags (e.g. `MMIX`). Tags shorter than 4 bytes (MFX, MPR) are null-padded to 4 bytes on the wire by `buildPacket()`

### packet.ts — Wire-format builders
Used by both `DM.ts` (client) and `editor.ts` (server). All packet construction for the handshake, EEVT, and parameter-change layers lives here.

- **buildPacket(tag, payload)**: wraps a payload in the 8-byte tag+length header
- **buildRootList(flag, rr, props)**: builds a Root List payload (the body of every packet)
- **buildParameterChangePacket** prop layout (0x0111):
  `[0]=uint8(0)` `[1]=fnName` `[2]=fnName` `[3]=depth` `[4]=colIndices` `[5]=arrIndices` `[6]=magic` `[7]=value`
- **encodeByteArray**: encodes a raw byte buffer as a WIRE_UINT8 array property
- **buildEevtReply**: flips the rr byte to RR_ACKNOWLEDGER — used for KeepAlive and handshake replies
- **getPacketTag**: extracts the 4-char ASCII tag from a packet, stripping null bytes
- **clearTimer / clearInterval_**: safe timer/interval cancel helpers — no-op if null
- **splitPackets**: extracts complete TCP packets from a receive buffer and returns the incomplete remainder. Mixer and Editor TCP receivers share this framing logic.

### mixer.ts — Mixer abstract base class
Defines the full public interface with no business logic. All Companion API calls go through protected wrappers — children must never access `this.instance` directly.

Runtime values learned from the mixer are kept in the module's data store or
file caches as appropriate. Hash1 and MMSXLIT caches are stored under the cache
directory rather than in the user-facing instance configuration.

### config.ts — Module config
- **Live device list**: devices found by the continuous YSDP scan. Never persisted.
- **MAC-based auto-reconnect**: the MAC address of the last connected device is persisted. When the same hardware is found via YSDP (even at a new IP), the module reconnects automatically.
- **Config change handling**: only rebuilds actions/feedbacks when model or mode actually changes. The connection sequence defers the first rebuild until the initial sync barrier completes, then coalesces it into one build.
- **Editor → mixer mode switch**: resets the device selection so the module scans rather than immediately connecting to a stale IP.
- **Manual mode**: connects directly without YSDP for the connection, but keeps scanning for dropdown updates. The configured IP is published as `mixer_ip`; product, manufacturer, firmware, and protocol are published from MPRO MMSXLIT. MAC, unit ID, and mixer name are published only from YSDP discovery.
- **Placeholder device**: if the saved device value isn't in the discovered list yet (e.g. mid-scan), a placeholder is added so Companion doesn't show `??` in the dropdown.
- **Continuous YSDP discovery**: runs from startup until a device is connected or the module is destroyed. Each new reply updates the dropdown via `saveConfig → getConfigFields()`.

### actions.ts — Action building
- **Wire type map**: maps XML type strings to wire type bytes for building outgoing 0x0111 packets
- **Fader -∞ sentinel**: `FADER_OFF_RAW = -32768` is the protocol sentinel for fader off (not a real dB value). The UI presents -∞ as a distinct step below the audible range (`FADER_AUDIBLE_MIN = -138 dB`). The display minimum is -139, which renders as -∞. `clampValues` ensures expression-mode values below -139 clamp to -139.
- **Relative actions**: for relative value changes, the current raw value is read from DataStore. If the current value is `FADER_OFF_RAW` and the offset is negative, the value stays at -∞. Otherwise, `FADER_OFF_RAW` is treated as the audible floor for arithmetic, then snapped back if the result falls below the floor.
- **choices.json loading**: loads from one family file (`DM3-choices.json`, `DM7-5-choices.json`, or `TF-choices.json`); choice data is shared across firmware versions and model variants within that family
- **choice entries**: ordinary equal-id string choices remain compact on disk; entries with custom labels or numeric ids use `{id, label}` objects. Both forms are normalized in memory, and numeric ids are preserved when actions are sent.
- **choice axis labels**: indexed dropdowns marked `optionNKind: "choices"` use the bare axis key from the family choices file, while unmarked axes retain generated labels such as `Tempo 1`.
- **chinfo channel choices**: built from the same list as the `eevt.select_channel` action

### schemaHelpers.ts — Shared action/feedback utilities
Previously duplicated between `actions.ts` and `feedbacks.ts`. All functions are pure — no Companion or mixer dependencies.

- **FADER_OFF_RAW = -32768**: raw protocol sentinel for fader -∞
- **FADER_OFF_STEP = -139**: UI step displayed as -∞ (one below lowest audible dB)
- **FADER_AUDIBLE_MIN = -138**: lowest audible dB; display values below this map to `FADER_OFF_STEP`
- **labelSourceMap / LABEL_SOURCE_MAP**: loaded from `schema/labelSourceMap.json`. For send-bus axes (`ToMix`, `ToMatrix`, `ToFX`), labels come from the target channel type rather than the axis name itself — resolved via this map. Always shows `"prefix: custom"` so the user sees both the slot ID and the name. Uses the XML default name when available, otherwise falls back to `"OptionName N"`.
- **detectOptionLabelConfigs**: scans all loaded schema parameters to discover label paths per option axis. Detects any sub-path containing `label` ending with a name variant. No paths are hardcoded. Stores the authoritative tag/fnName so labels are always looked up in the right function.

### variables.ts — Variable definitions
All variables come from MPRO (`mms_Property.xml`). Values are read from DataStore only — never assigned directly. Each definition includes the DataStore tag+path it reads from (path matches `getAllParameters()` output — synthetic root wrapper stripped).

- **recwait**: module state variable (not DataStore-driven). Registered in variable definitions but set directly by `DM.ts`.

### feedbacks.ts — Feedback building
- **EEVT feedbacks**: returns the currently selected channel label (e.g. `CH 1`, `MIX 3`). User assigns this to a local variable for use in expressions/triggers.
- Feedback subscription callbacks trigger tag subscription on first call (idempotent via `subscribeTag`).
- chinfo decode: uint32 decoded to channel picker string (e.g. `input:4`) for comparison.

### DM3.ts — CHINFO encoding
All values confirmed from ChangeSelectedCH captures. All channel types use shift=20: `channel index = (chinfo >> 20) & 0xFF`. Bank is identified by the 28-bit constant: `chinfo & 0xF00FFFFF`.

| Bank | Signature | Idx base | Formula |
|---|---|---|---|
| None/unpatched | 0x00000000 | — | Raw value is zero |
| Input CH | 0x000316C9 | 0xC0 | ch = idx - 0xBF (CH1=idx 0xC0…) |
| Mix bus | 0x200280BC | 0x40 | ch = idx - 0x3F (MIX1=idx 0x40…) |
| Matrix bus | 0x3006800C | 0x80 | ch = idx - 0x7F (MAT1=idx 0x80…) |
| Stereo bus | 0x300A80B8 | 0x40 | ST L=0x40, ST R=0x41 |
| ST IN | 0x100F7609 | 0x40 | ST IN=0x40 |
| FXRTN | 0x100B110C | 0x80 | FXRTN1=0x80, FXRTN2=0x82 (step 2) |
| FX bus | 0x30000000 | 0xC0 | FXBUS1=0xC0, FXBUS2=0xC1 |
| Input insert out | 0x10000001 | 0x3B | CH1 Insert Out=idx 0x3B… |
| USB input | 0x00000000 (also observed with low bit set) | 0x16 | USB1=idx 0x16… |

Encode: `chinfo = BANK_SIGNATURE | (idx << 20)` where `idx = ch + IDX_BASE - 1`

### DM7.ts — CHINFO encoding
Confirmed from ChangeSelectedCH log, all channel types.

Bank byte (bits 31–24): `0x0C`=Input, `0x10`=Mix, `0x14`=Matrix, `0x18`=Stereo
Index byte (bits 23–16): 0-based. `byte0 = 0x01` for stereo bus channels, `0x00` for all others.

| Channel | byte2 range |
|---|---|
| Input CH n | n - 1 (CH1=0x00 … CH120=0x77) |
| Mix n | n - 1 (MIX1=0x00 … MIX48=0x2F) |
| Matrix n | n - 1 (MAT1=0x00 … MAT12=0x0B) |
| Stereo | 0–3 (ST A L=0, ST A R=1, ST B L=2, ST B R=3) |

### main.ts — Module entry point
- **Live device list**: maintained in memory, never persisted. Updated on each YSDP reply.
- **MAC auto-reconnect**: MAC of last connected device remembered before clearing selection. Used to auto-reconnect when the same hardware reappears via YSDP at a new IP.

### upgrades.ts — Config migrations
No active migrations. The config is current. `UpgradeScripts` is an empty array.

### meters.ts — Meter class architecture

`Meter` (abstract base) owns a dedicated UDP socket on port 50240 joined to the
model-family multicast group (`239.192.0.164` for DM3/TF and `239.192.0.168`
for DM7). The discovery socket on port 54330 handles YSDP only.
`startMeter()`/`stopMeter()` are called from `main.ts` on connect/disconnect.

`loadMeterSchema(model)` reads the family file `DM3-meters.json`,
`DM7-5-meters.json`, or `TF-meters.json`. The JSON is keyed by `blockId` —
the YMDP block ID high byte, which is the pick point index confirmed from pcap
captures and MixingStation protocol reference. Each entry has `blockId`,
`channelType`, `pickPoint`, `isGR`, `scaling`, `unit`, `min`, `max`.

`processPacket(data)` parses each block's 8-byte header: `rawType(1) + bidHi(1) + bidLo(1) + pad(1) + length(4)`. Looks up `bidHi` in the schema map. DM3 dispatches the wire type directly; DM7 normalizes the block ID variant and schema entry to the same logical level, peak-hold, and GR types. Callbacks are keyed by `"bidHi:logicalRawType:channelIndex"`.

`isGR` flag in each entry drives rawType selection (`0x82`) in the feedback — no name matching needed.

`PEAK_HOLD_BLOCK_IDS` in `feedbacks.ts` lists block IDs that have confirmed peak-hold (`lo=0x01`) variants from pcap.

`generate-schema.ts --meter mms_Meter.xml` uses `DM3_BLOCK_MAP` (static,
pcap/MixingStation confirmed) as the source of block IDs and pick point
ordering. XML provides parameter metadata (scaling, unit, min, max). Output is
the family meter file, independent of firmware.
