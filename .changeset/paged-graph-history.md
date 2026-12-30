---
"@borg-agent/plugin-sdk": minor
"@borg-agent/kernel": minor
---

Support keyset pagination in plugin stores. Config store providers should apply the optional page limit and exclusive cursor in UTF-8 key order before reading values.
