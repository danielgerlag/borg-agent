# Docs

The product is plugins. Start here if you are adding a feature.

| File | Mode | Use it for |
| --- | --- | --- |
| [compatibility.md](compatibility.md) | Policy | Plugin engine versions, migration, API reports and changesets |
| `architecture.md` | Explanation | Why Borg is a host plus plugins, the inventory, and the kernel boundary |
| `plugin-api.md` | Reference | What a plugin may call on `@borg-agent/plugin-sdk` |
| `../packages/kernel/tla/README.md` | Verification | TLA+ models and TLC invariants for the kernel security protocols |
| `../init-spec.md` | Brief | Locked decisions. Do not re-litigate them here |
| `research/hivemind.md` | Research | HiveMind as UX source, not as architecture |

If you want something a user can see, configure, or turn off, write a plugin. Do not add it to `packages/kernel`.
