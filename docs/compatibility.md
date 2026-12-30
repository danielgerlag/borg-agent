# Public API and release policy

The public packages are `@borg-agent/contracts`, `@borg-agent/plugin-sdk` and `@borg-agent/kernel`. They ship together. The public surface includes package entry points, exported types, wire schemas, plugin activation rules, permissions and documented runtime behavior. Private workspace packages and deep imports are internal.

## Compatibility

A breaking change removes or renames a public export, narrows accepted input, adds a required field or permission, changes a wire format incompatibly or invalidates previously supported behavior. Before 1.0 use a minor bump for breaking changes. From 1.0 use a major bump. Use minor releases for backward-compatible features and patch releases for compatible fixes.

During alpha, change APIs directly and update the bundled plugins, distributions, tests and documentation in the same PR. There is no required deprecation window, compatibility shim or migration guide.

`KERNEL_VERSION` tracks the package. `KERNEL_API_VERSION` identifies the plugin contract, including on a development branch preparing the next version. The loader checks `engines.borg` before loading a plugin. A distribution's `kernel` field uses the same rule. Use a full range like `^0.2.0` for 0.2.x. A 0.1-only plugin cannot activate on 0.2. Use `||` only after testing each generation. The shared parser accepts exact versions, caret and tilde ranges, wildcards and space-separated comparisons. Capability versions are independent. For example, `^1` requests a compatible version of a service.

## Review and release

Run `pnpm changeset` for any PR touching a public package. Use `pnpm changeset --empty` for work with no consumer impact. Identify breaking changes in the changeset. CI checks the PR diff for a new changeset and compares the built declarations against [API reports](api/). Run `pnpm api:update` to refresh them. Reports include types reached through each subpath. Review the diffs and wire snapshots together.

Before a release, review `pnpm changeset status`. In a dedicated version PR, run `pnpm changeset version`, align the kernel version constant with the new package version, refresh the lockfile and reports, and inspect the three generated changelogs. Run `pnpm test:starter` to check the published packages in isolation. Run the full tests, pack each package from a clean build with `pnpm --filter @borg-agent/kernel pack` and the analogous commands for the SDK and contracts, and test the tarballs in an isolated project. Verify that no dependency uses a workspace specifier. Publishing requires separate approval and follows the [publishing guide](../CONTRIBUTING.md#publishing-to-npm).

## Standalone starter release check

After building the three public packages, run `pnpm test:candidate`. This compiles and runs `starters/headless/candidate` in a temporary project with the local package tarballs and checks that each public package resolves only to its archive. Linux CI and the publish workflow run this before release. Keep `pnpm test:starter` pinned to the published packages.

After all three coordinated versions are available on npm, copy the two candidate TypeScript files over their counterparts in `starters/headless`. In that directory run `npm install --save-exact @borg-agent/contracts@VERSION @borg-agent/plugin-sdk@VERSION @borg-agent/kernel@VERSION` with the released version. Commit the updated manifest and lockfile with the sources after both smoke tests pass. Use the candidate directory for the next development API.
