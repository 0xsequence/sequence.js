---
'@0xsequence/sessions': patch
---

When a provider is available, prefer the newest saved signature proven valid on the target chain; for migrations, validate against the transactions digest. If validation is unavailable (for example, an undeployed signer or a provider failure), keep the newest unchecked signature as a candidate for later wallet-contract validation. If every candidate is proven invalid, preserve the newest as a last-resort candidate; selection does not certify it as valid. Failed Arweave reads are skipped, so an older candidate is used only if it can be loaded and is preferred by the validation result.
