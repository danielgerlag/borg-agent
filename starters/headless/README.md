# Standalone Borg harness

Copy this directory anywhere with Node 22 or later and npm. All Borg dependencies are pinned to the published 0.1.0 packages. This project has its own lockfile and needs no workspace links, Electron, credentials or cloud account.

```sh
npm ci
npm start
```

The program prints `Hello, Borg!` after an offline model calls a greeting tool and receives its result. The assertion and timeout make `npm test` a smoke test. Only installation needs registry access.

Edit `main.ts` to change the distribution, model or tool. The stores in `plugins.ts` keep everything in memory and are suitable for examples only. Use a durable config store and an OS-backed secret store for real data.

The repository's development API has advanced to 0.2. When upgrading, update all three package versions together, adjust the engine and distribution ranges, and change `context.persistence` to `context.capability("borg.persistence", "^1")`.
