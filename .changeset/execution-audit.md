---
"@borg-agent/kernel": minor
---

Replace ExecutionSecurityService.initialize with an explicit paged auditStoredContexts maintenance operation. Kernel startup no longer reads historical contexts. Reads validate both the schema and storage identity.
