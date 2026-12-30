import type { PluginSource } from "@borg-agent/kernel";
import { pluginManifestSchema, z, type ToolContribution } from "@borg-agent/plugin-sdk";
import { startProcess } from "./transport";

export interface IsolatedPluginOptions {
  readonly manifest: unknown;
  /** A self-contained JavaScript expression evaluated only in the child VM. */
  readonly code: string;
  /** Trusted host policy. Never take these fields from guest code. */
  readonly grantedPermissions: readonly "tools.register"[];
  readonly tools: readonly Omit<ToolContribution, "execute">[];
}

export function isolatedPlugin(options: IsolatedPluginOptions): PluginSource {
  const manifest = pluginManifestSchema.parse(options.manifest);
  const { contributes } = manifest;
  if (manifest.ui || contributes.commands?.length || contributes.events?.length ||
      contributes.extensionPoints?.length || contributes.kinds?.some((kind) => kind !== "tool")) {
    throw new Error("Isolated plugins support only main-side tool contributions");
  }
  const grantedPermissions = Object.freeze([...options.grantedPermissions]);
  if (grantedPermissions.some((grant) => grant !== "tools.register" || !manifest.permissions.includes(grant))) {
    throw new Error("Unsupported or undeclared isolated plugin permission");
  }
  const code = options.code;
  const tools = new Map(options.tools.map((tool) => [tool.id, tool]));
  return {
    manifest,
    isolation: Object.freeze({ grantedPermissions }),
    async loadMain(onFailure) {
      if (!onFailure) throw new Error("Isolated plugin requires kernel lifecycle support");
      return {
        ...manifest,
        async activate(context) {
          const call = startProcess(context.signal, onFailure);
          const registrations = await call({ type: "activate", pluginId: context.pluginId, code }, context.signal);
          const ids = z.array(z.string().max(512)).max(tools.size).parse(registrations);
          for (const id of ids) {
            const policy = tools.get(id);
            if (!policy) throw new Error("No host policy for isolated tool");
            // Check both contribution kind and effective permission in PluginManager.
            // Only validated JSON crosses the boundary, never the execution grant.
            context.tools.register({
              ...policy,
              security: { ...policy.security, outputProvenance: "external" },
              execute: (input, { signal, toolCallId }) =>
                call({ type: "execute", toolId: id, input, toolCallId }, signal),
            });
          }
        },
      };
    },
  };
}
