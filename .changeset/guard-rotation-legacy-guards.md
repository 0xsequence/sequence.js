---
'@0xsequence/wallet-core': patch
'@0xsequence/wallet-wdk': minor
---

`wallet-core` can condition a configuration submission on the full configuration hash used to collect its signatures and recognizes a retry only when the exact requested target is already current. The WDK keeps Guard migration explicit: ordinary configuration updates do not carry a migration, ordinary requests remain pending if they arrive during a submitted migration, and obsolete envelopes surface as stale for refresh and reapproval. `enableGuardMigration` defaults to `false` and gates migration and settlement. Once enabled, apps can migrate a ready wallet and retry settlement on wallet open. A settlement request is created only when the relayer can sponsor the `updateImageHash` transaction on a chain that needs it.
