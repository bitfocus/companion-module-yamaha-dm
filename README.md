# companion-module-yamaha-dm

See [HELP.md](./companion/HELP.md) and [LICENSE](./LICENSE).

## Getting started

Install the module through Companion, select the Yamaha mixer model if disconvered, or enter the mixer’s IP address. The module discovers the mixer schema during connection and then registers the controls supported by that mixer.

Enable dev mode for additional protocol logging and schema/choice diagnostics.

## Revision History

### v0.2.5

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
