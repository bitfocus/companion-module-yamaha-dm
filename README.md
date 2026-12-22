# companion-module-yamaha-dm

See [HELP.md](./companion/HELP.md) and [LICENSE](./LICENSE).

## Getting started

Install the module through Companion, select the Yamaha mixer model if disconvered, or enter the mixer’s IP address. The module discovers the mixer schema during connection and then registers the controls supported by that mixer.

Enable dev mode for additional protocol logging and schema/choice diagnostics.

## Revision History

### v0.4.0

- Rivage v7.20 support (WIP)
- Fixed an issue where Omni HA gain had incorrect min/max values
- Fixed an issue where a mounted device's HA would disappear in the Editor when connected to the Companion Module.

#### v0.3.9

- Support for DM7 v2.02
- Cleanup and initial values retrieval improvements

#### v0.3.8

- Improve auto-detection of multiple mixers on the network
- More Source selection fixes (WIP)

#### v0.3.6

- Source selection fixes for DM3
- Support for DM3 v3.10

#### v0.3.5

- Fix Channel limited to <40 for meters
- Fix Source selections (WIP)

### v0.3.3

- Support for DM5 & DM7 Firmware v2.01

#### v0.3.2

- Fix tap tempo feedback and fader values

#### v0.3.1

- Improvements/Bug Fixes for Channel Library recall

#### v0.3.0

- Add recall channel library action (whew!)

#### v0.2.5

- Add support for DM3 v3.10
- Fix Metering for DM7/DM5 v2.0
- Change Tap Tempo indication to BPM on DM7/5

#### v0.2.4

- Make multiple-selected targets actions happen concurrently rather than sequentially

#### v0.2.2

- Add an ignore list for actions to not record when using the Action Recorder

#### v0.2.1

- Code fixups, support for DM7 v1.73, v1.74, v1.75 & v2.0 & DM5 v2.0

#### v0.1.6

- Add Additional Channel types to be used in places that use ChId (like custom fader layers)
  yarn bu
