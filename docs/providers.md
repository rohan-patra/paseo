# Providers

Write new providers as [plugins](../public-docs/plugins/providers.md). The adapters under `packages/server/src/server/agent/providers/` are existing integrations.

## Core and plugin

- A plugin owns the CLI transport, session state, catalog and capabilities. It needs no core manifest entry, factory or app icon map.
- The daemon owns executable resolution and applies the configured `command` and `env`.
- Keep vendor RPCs and SDK types inside the provider. Callers never learn which adapter they got.

## Turn lifecycle

- Close every loading timeline row before the turn's terminal event. A vendor can end a turn without completing its own items.
- A provider that accepts steering must discard unread steers on interrupt, or one of them resumes the stopped turn.
- A failed steer has an unknown outcome. Surface the error. Do not interrupt or retry.
- `AgentManager` serializes option, model, thinking and mode changes. Providers add no queue of their own.
- Never dedupe the transcript by text, or invent an ID that the provider owns.

## Cancellation

Some providers cancel a whole session, not one turn. A cancel still in flight then kills the next run. Own the stop boundary inside the provider.

- Track the cancel on the session, and let it outlive the stop that issued it.
- Hold the daemon's new prompts until the cancel settles. Leave permission and question answers outside that gate, or an auto-approve deadlocks the stop.
- If the cancel fails, refuse new runs. Nothing proved that the old one stopped.

## Tool policy

Never refuse an agent because its provider cannot take the tool policy. `AgentManager` answers the permission requests. A native hint to the provider only adds approvals. Narrowing what the provider offers belongs to `providerOptions`.

## Catalog

- A draft metadata lookup must not create a provider session. It shows up as an empty session in import history.
- A catalog failure never erases or replaces the user's saved provider or model.

## Processes

Record every helper process that can outlive a session in the managed-process registry, as soon as you spawn it. Cleanup starts from those records. Never sweep by process name.

## Installation and updates

An update runs the vendor's own command. Paseo adds no release lookup, verification or rollback. An update does exactly what the same command does in a terminal.

Never run a real updater in development, because it replaces your CLI. Use fake executables.

## Fixtures

Capture Pi extension fixtures from the real extension. Record the package, version, source commit, Pi version and capture date.

## Pi (fork)

### Turn identity requirement

Paseo treats Pi `agent_end` followed by `agent_settled` as terminal lifecycle authority. **Current Pi RPC does not support `runId`; Paseo does not depend on it or claim stale-run proof today.** Events remain causally ordered under existing protocol.

**Future-compatible upstream extension:** optional `runId: string` on `agent_start`, `turn_start`, `agent_end`, and `agent_settled`, stable for one Pi agent run and changed before next run. Paseo only compares terminal IDs when both `agent_end` and `agent_settled` provide one; mixed-version streams retain legacy handling. No timer fence is lifecycle truth.

### Extension UI requests

Pi RPC fire-and-forget extension UI requests are projected by the daemon onto existing portable `tool_call` timeline items with `plain_text` details, so every Paseo client can surface them without Pi-extension-specific client code. Notifications, titles, and editor drafts are one-shot items. Widget updates use stable call ids derived from their extension keys, allowing live clients and projected history to replace earlier values instead of accumulating refresh rows. `setStatus` updates are dropped because they are transient chrome; emitting them mid-turn would break reasoning adjacency and split one reasoning block. Keep Pi's internal marker notifications intercepted before this projection and strip terminal ANSI sequences before persistence.

### Shell call descriptions

When a shell tool's arguments carry a `description`, the daemon adds it as a `#` comment line above `detail.command`, because clients draw a shell call from its command and output alone. See `providers/shell-command-description.ts`. It covers Pi and the providers that use `toShellToolDetail`.
