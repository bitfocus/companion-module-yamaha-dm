# Copilot Instructions

These rules apply to all code generation and edits in this project.

## Project Context

This is a Bitfocus Companion v4/v5 module for Yamaha DM3 / DM7 digital mixers.
Protocol behaviour is documented in `docs/network.md`, `docs/parsing.md`,
`docs/queue.md`, and `docs/protocol.md`. Those documents are the authoritative
source of truth — do not contradict them.

## Rules

### Language & Runtime

- TypeScript only — no plain JavaScript files
- Target Node.js 22 (the Companion v5 runtime)
- ESM modules throughout (`"type": "module"` in `package.json`)
- Strict TypeScript — no `any` types; every value, parameter, and return type must be explicitly typed
- Use modern TypeScript/Node.js conventions throughout

### Style

- **Tab indentation** (Companion's ESLint enforces tabs — never spaces)
- Single quotes for strings
- No semicolons
- `camelCase` for variables, functions, and method names
- `PascalCase` for classes, interfaces, and type aliases
- Follow Companion's ESLint rules exactly — do not suppress lint warnings

### Architecture

- Mirror the four protocol documents in code: `network.ts`, `parsing.ts`, `queue.ts`, and a `protocol.ts` (types/constants)
- All protocol constants (ports, flags, magic bytes, tag strings) must come from `protocol.ts` — never inline magic numbers or strings elsewhere
- All actions, feedbacks, and presets must be derived from the mixer's own XML schema files — nothing hard-coded unless there is no schema-driven alternative

### Class Hierarchy

- `Mixer` — abstract base class; defines the full public interface: `connect()`, `disconnect()`, `sync()`, `send()`, `receive()`, `onReady()`, etc.
- `DM` — abstract class extending `Mixer`; shared implementation for all Yamaha DM-series mixers (handshake, keepalive, MMSXLIT handling, queue integration)
- `DM3` — concrete class extending `DM`; DM3-specific config and overrides
- `DM7` — concrete class extending `DM`; DM7-specific config and overrides
- Use `abstract` methods in TypeScript for any method that child classes must implement
- No business logic in `Mixer` — only interface contracts and shared utilities

### Companion API

- Target **Companion API 2.0** (`@companion-module/base` ESM, Node 22, `"moduleResolution": "nodenext"`)
- The module entry point must use a **default export** — `runEntrypoint` has been removed
  ```ts
  export default class ModuleInstance extends InstanceBase<MyTypes> {}
  export const UpgradeScripts = [...]
  ```
- `InstanceBase<T>` expects a type extending `InstanceTypes` (`config`, `secrets`, `actions`, `feedbacks`, `variables`) — not a plain config object
- Use the Companion logger for all output — `this.log('debug' | 'info' | 'warn' | 'error', message)`
- Use all appropriate log levels: `debug` for wire-level tracing, `info` for state transitions, `warn` for recoverable issues, `error` for failures
- `setVariableDefinitions` takes an **object** keyed by variable ID — not an array
  ```ts
  this.setVariableDefinitions({ level: { name: 'Fader Level' } })
  ```
- `setVariableValues`, `updateStatus`, `setActionDefinitions`, `setFeedbackDefinitions` — call through the `Mixer` base class wrappers
- `checkFeedbacks('feedbackId')` — always pass at least one ID; use `checkAllFeedbacks()` only when no specific ID is known
- `parseVariablesInString` has been removed — Companion parses variables in fields automatically
- Use `isVisibleExpression` (string expression) — the function-based `isVisible` property is no longer supported
- Action/feedback `subscribe` has been removed — use only `callback` (with `previousOptions`) and `unsubscribe`
- `optionsToIgnoreForSubscribe` → replaced by `optionsToMonitorForSubscribe` (allowlist)
- Use `CompanionActionDefinition`, `CompanionFeedbackDefinition` — `SomeCompanionActionDefinition` does not exist in API 2.0
- `imageBuffer` in feedbacks must be a base64-encoded string (`.toString('base64')`)
- Preset definitions use the new `setPresetDefinitions({ structure, presets })` two-argument form
