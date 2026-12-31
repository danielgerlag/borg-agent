# Usage retention

The ledger accumulates process-lifetime token and currency totals as each record arrives. It keeps the newest 2,048 detail records under a 2 MiB UTF-8 JSON budget. Larger records still count toward the totals. The separate recent-run cache holds up to 4,096 summaries in order of last usage. Constructor options `maxRecords`, `maxRecordBytes` and `maxRunTotals` tune these limits.

Hosts connecting loop usage should pass the snapshot lookup as the second argument to `subscribeRuns`. Late usage then continues the previous tally for active, finalizing and retained loops even after cache eviction. Once both the snapshot and recent-run total expire, the ledger returns zero for that run until new usage arrives. New charges are still attributed to the original run ID and included in lifetime totals. Detail records contain accounting metadata and follow their own retention window after session deletion.
