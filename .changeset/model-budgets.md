---
"@borg-agent/kernel": minor
"@borg-agent/plugin-sdk": minor
---

Add configurable aggregate request and held-output limits to the model gateway. Providers receive byte and part limits on the dispatch permit so they can stop buffering oversized streams immediately.
