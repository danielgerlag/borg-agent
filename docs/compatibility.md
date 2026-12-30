# Public API and release policy

The public packages are `@borg-agent/contracts`, `@borg-agent/plugin-sdk` and `@borg-agent/kernel`. They ship together. The public surface includes package entry points, exported types, wire schemas, plugin activation rules, permissions and documented runtime behavior. Private workspace packages and deep imports are internal.

## Compatibility

A breaking change removes or renames a public export, narrows accepted input, adds a required field or permission, changes a wire format incompatibly or invalidates previously supported behavior. Before 1.0 use a minor bump for breaking changes. From 1.0 use a major bump. Use minor releases for backward-compatible features and patch releases for compatible fixes.

Mark a deprecated API with `@deprecated`, name its replacement and give a migration example in the changeset. Keep it for at least one subsequent minor release and 90 days, whichever is longer. Remove it only at a breaking boundary. An urgent security fix may shorten this window with the impact and migration documented in the changelog. This policy begins with the 0.2 API transition.

`KERNEL_VERSION` tracks the package. `KERNEL_API_VERSION` identifies the plugin contract, including on a development branch preparing the next version. The loader checks `engines.borg` before loading a plugin. A distribution's `kernel` field uses the same rule. Use a full range like `^0.2.0` for 0.2.x. A 0.1-only plugin cannot activate on 0.2. Use `||` only after testing each generation. The shared parser accepts exact versions, caret and tilde ranges, wildcards and space-separated comparisons. Capability versions are independent. For example, `^1` requests a compatible version of a service.

## Migrating from 0.1

1. Update both manifest and plugin definition to `engines: { borg: "^0.2.0" }`. Update the distribution's kernel range as well.
2. Move desktop imports to `@borg-agent/plugin-sdk/desktop`. Replace direct optional calls such as `context.http.fetch` with `context.capability("borg.http", "^1").fetch`. Keep the corresponding permissions. Resolve required services during activation. For optional services handle `CapabilityError` with code `unavailable` separately from permission or version errors.
3. Supply providers via `createKernel({ modules, ... })`. The kernel no longer exports the desktop implementations. See the [embedding guide](../packages/kernel/README.md) for lifecycle, models, result policy and loop strategies.
4. Test the new ranges and a failure case with missing permissions or providers. The [standalone starter](../starters/headless/) tracks the published 0.1 packages until a compatible release is available.

## Review and release

Run `pnpm changeset` for any PR touching a public package. Use `pnpm changeset --empty` for work with no consumer impact. Write a short migration note for breaking changes. CI checks the PR diff for a new changeset and compares the built declarations against [API reports](api/). Run `pnpm api:update` to refresh them. Reports include types reached through each subpath. Review the diffs and wire snapshots together.

Before a release, review `pnpm changeset status`. In a dedicated version PR, run `pnpm changeset version`, align the kernel version constant with the new package version, refresh the lockfile and reports, and inspect the three generated changelogs. Run `pnpm test:starter` to check the published packages in isolation. Run the full tests, pack each package from a clean build with `pnpm --filter @borg-agent/kernel pack` and the analogous commands for the SDK and contracts, and test the tarballs in an isolated project. Verify that no dependency uses a workspace specifier. Publishing requires separate approval and follows the [publishing guide](../CONTRIBUTING.md#publishing-to-npm).
