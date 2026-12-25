# OSM Mode Specification

## Purpose

Describe the current OpenSpec Methodology (`OSM_MODE`) configuration. Work/Code tool profile and security mode are separate settings.

## Requirements

### Requirement: Current mode resolution

The engine SHALL support `off` and `balanced` through the resolver in `osm.ts`.

#### Scenario: Configured mode

- **WHEN** `OSM_MODE` is nonempty and valid (`off` | `balanced`)
- **THEN** that mode SHALL be used.
- **WHEN** `OSM_MODE` is invalid
- **THEN** the resolver SHALL warn once and fall back to `balanced`.
- **OTHERWISE** `balanced` SHALL be the default fallback.

### Requirement: Capability controls

`off` SHALL narrow the default tool set. `balanced` SHALL leave explicit tool selection intact while still respecting profile, `allowedTools`, management packages and trusted security checks.

#### Scenario: Capability ceiling remains

- **WHEN** `balanced` is selected
- **THEN** profile, explicit `allowedTools`, selected management packages and trusted security checks SHALL still apply
- **AND** `allowAllTools` metadata SHALL NOT be interpreted as all registered tools being universally authorized.

### Requirement: Budget effects follow actual callers

Documentation SHALL distinguish multiplier helpers from active request limits.

#### Scenario: Normal chat

- **WHEN** a normal chat run starts
- **THEN** its cumulative `RequestBudget` SHALL remain unbounded by default
- **AND** multiplier table fields SHALL NOT imply an automatic finite total-token/iteration cap.

Work tool-output defaults are multiplied by 1/2 for `off`/`balanced`. Code uses its independent default of 65536 characters. `getOSMCompressRatio` returns the configured ratio unchanged.

## Source map

[Mode resolution/config](../../../src/core/osm.ts), [tool output limit](../../../src/core/agent-loop/tool-output-limit.ts), [context factory](../../../src/core/agent-context/factory.ts), [chat](../../../src/api/http/routes/chat.ts).
