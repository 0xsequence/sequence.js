---
'@0xsequence/wallet-wdk': minor
---

`legacyGuardAddresses` lets existing wallets keep using a configured older guard. New wallets use `guardAddresses`. `enableGuardMigration` defaults to `false` and gates explicit migration, automatic replacement during non-logout configuration updates, and settlement. Once enabled, apps can migrate a ready wallet and retry settlement on wallet open. A settlement request is created only when the relayer can sponsor the `updateImageHash` transaction on a chain that needs it.
