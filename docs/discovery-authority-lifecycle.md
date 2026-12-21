# Discovery authority: lifecycle prerequisite

This is the lifecycle prerequisite for FAC-477/FAC-478, not the source-authority endpoint or
search implementation. Source permission, authenticated transport, independent Blueprint binding,
and old-schema refusal at the future authority boundary still require their own implementation.

Constructing an Overseer now prepares local storage and runtime objects without migrating storage,
resuming agent turns, or delivering pending user updates. All fifteen existing native entrypoints,
including hooks, persistent restore and alarms, await the same initialization promise. Initialization
runs the existing migrations under `blockConcurrencyWhile`, preserves their order, reads the existing
alarm, prepares unread tracking, and starts the existing recovery paths before the ordinary call
continues. A migration failure rejects the call; the platform resets the object and a later ordinary
call retries in the next incarnation. Initialization does not replace an existing recovery alarm.

User construction still reconstructs local notification counts and subscribers from storage, but
does not deliver notifications or arm alarms. Ordinary methods await single-flight recovery
scheduling. Scheduling failures reject the call and permit a later call to retry. Notification
delivery remains background work with the existing failure logging and retry alarm. The pure
`whoamiIfExists` method does not initialize recovery and cannot create an unknown account. The two
configuration-only helpers, `inferWorkOrigins` and `attentionAuthority`, also remain synchronous and
do not initialize recovery; ordinary methods using them already await initialization.

Pending recovery is not cancelled or consumed by a storage-only wake. Existing durable alarms
remain responsible for recovery without user traffic. No scheduler, migration, deployment setting,
source binding, discovery definition, index job or embedding is added here. The forthcoming
authority path must reject migration-needed storage and must not call ordinary entrypoints to
obtain metadata. Calling `whoami`, native open or a normal listing would still initialize recovery.

The native RPC methods `startGatekeeperHook`, `deliverCodeModeText`, and symbol `restore` now return
promises; `deliverAgentCallback` already returned a promise. Native RPC callers already observe
promise/pipelined results. User `syncWorkspaceOutputs`, `isBlueprintPinned` and `getBlueprint` now
return promises too; the direct backfill caller awaits `syncWorkspaceOutputs`. Methods that already
returned promises retain their return shape. No client/server public API or capability is added.

Runtime tests cover legacy storage remaining unchanged on construction, subsequent normal
migration, cold storage reads with interrupted agents and pending updates, subject lookup with a
pending notification outbox, retained alarms, concurrent initialization, and retry after failed
User recovery scheduling. Migration, notification, hook, persistent restore and durable agent
recovery suites provide regression coverage. This prerequisite alone establishes no source grant
or endpoint authentication guarantee.
