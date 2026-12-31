---
"@borg-agent/kernel": patch
---

Drain loop execution closes, tool policies and subscriber deliveries before plugin shutdown. Await `LoopManager.shutdown()` to observe completion or a bounded drain timeout.
