import {
  interactionResponseSchema,
  loopStartInputSchema,
  personaIdSchema,
  skillIdSchema,
  type CostSummary,
  type LoopRunSnapshot,
  type ModelDescriptor,
  type PendingInteraction,
  type Persona,
  type Skill,
} from "@borg-agent/contracts";
import type {
  ActivePluginMetadata,
  PluginCatalogEntry,
  PluginRecord,
} from "@borg-agent/kernel";
import { z } from "zod";

export interface SetupSnapshot {
  readonly wizardCompleted: boolean;
  readonly secretBackend: string;
}

export interface BootstrapSnapshot {
  readonly kernelVersion: string;
  readonly startedAt: string;
  readonly activePluginIds: readonly string[];
  readonly activePlugins: readonly ActivePluginMetadata[];
  readonly plugins: readonly PluginRecord[];
  readonly setup: SetupSnapshot;
  readonly shellCapability: string;
  readonly recovery?: { readonly message: string } | undefined;
  readonly pendingInteractions: readonly PendingInteraction[];
}

export type IpcResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

// Only the main process imports these validators at runtime. The sandboxed
// preload uses type-only imports and never needs to load Zod or kernel code.
interface Method<Args extends z.ZodType, Result> {
  readonly args: Args;
  readonly result?: Result;
}

function method<Result>() {
  return <Args extends z.ZodType>(args: Args): Method<Args, Result> => ({ args });
}

const capability = z.string().uuid();
const authorized = z.strictObject({ capability });
const secretKey = authorized.extend({ key: z.string().min(1) });
const run = authorized.extend({ runId: z.string().uuid() });
const subscription = authorized.extend({ subscriptionId: z.string().uuid() });
const listing = authorized.extend({ includeArchived: z.boolean().optional() });
const candidate = authorized.extend({ candidate: z.unknown() });
const persona = authorized.extend({ personaId: personaIdSchema });
const skill = authorized.extend({ skillId: skillIdSchema });
const patch = z.record(z.string(), z.unknown());
const workspaceFile = authorized.extend({
  sessionId: z.string().uuid(),
  path: z.string().min(1),
});
export const workspaceFiles = authorized.extend({
  sessionId: z.string().uuid(),
  relativePaths: z.array(z.string().min(1)).min(1).max(50),
});

export const kernelMethods = {
  "plugins.list": method<readonly PluginCatalogEntry[]>()(authorized),
  "plugins.setEnabled": method<PluginCatalogEntry>()(authorized.extend({
    pluginId: z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9-]+)+$/),
    enabled: z.boolean(),
  })),
  "command.provides": method<boolean>()(z.strictObject({ id: z.string().min(1) })),
  "window.hide": method<boolean>()(authorized),
  "window.show": method<boolean>()(authorized),
  "window.quit": method<boolean>()(authorized),
  "config.get": method<Readonly<Record<string, unknown>>>()(authorized),
  "config.update": method<Readonly<Record<string, unknown>>>()(authorized.extend({ patch })),
  "secrets.has": method<boolean>()(secretKey),
  "secrets.set": method<boolean>()(secretKey.extend({ value: z.string() })),
  "secrets.delete": method<boolean>()(secretKey),
  "notifications.show": method<boolean>()(authorized.extend({
    request: z.strictObject({
      title: z.string().min(1).max(100),
      body: z.string().max(500),
      level: z.enum(["info", "success", "warning", "error"]).optional(),
      os: z.boolean().optional(),
    }),
  })),
  "setup.complete": method<SetupSnapshot>()(authorized),
  "loops.start": method<LoopRunSnapshot>()(authorized.extend({ input: loopStartInputSchema })),
  "loops.get": method<LoopRunSnapshot | undefined>()(run),
  "loops.list": method<readonly LoopRunSnapshot[]>()(authorized),
  "loops.subscribe": method<string>()(run),
  "loops.unsubscribe": method<boolean>()(subscription),
  "loops.cancel": method<boolean>()(run),
  "loops.pause": method<boolean>()(run),
  "loops.resume": method<boolean>()(run),
  "interactions.list": method<readonly PendingInteraction[]>()(authorized),
  "interactions.respond": method<boolean>()(authorized.extend({
    interactionId: z.string().uuid(),
    response: interactionResponseSchema,
  })),
  "personas.list": method<readonly Persona[]>()(listing),
  "personas.get": method<Persona | undefined>()(persona),
  "personas.getDefault": method<Persona>()(authorized),
  "personas.setDefault": method<Persona>()(persona),
  "personas.create": method<Persona>()(candidate),
  "personas.update": method<Persona>()(persona.extend({ patch })),
  "skills.list": method<readonly Skill[]>()(listing),
  "skills.get": method<Skill | undefined>()(skill),
  "skills.create": method<Skill>()(candidate),
  "skills.update": method<Skill>()(skill.extend({ patch })),
  "skills.archive": method<void>()(skill),
  "events.subscribe": method<string>()(authorized.extend({ eventId: z.string().min(1) })),
  "events.unsubscribe": method<boolean>()(subscription),
  "models.list": method<readonly ModelDescriptor[]>()(authorized),
  "cost.summary": method<CostSummary>()(authorized),
  "cost.subscribe": method<string>()(authorized),
  "cost.unsubscribe": method<boolean>()(subscription),
  "files.copyWorkspaceFiles": method<boolean>()(workspaceFiles),
  "files.readClipboardPaths": method<readonly string[]>()(authorized),
  "files.openWorkspaceFile": method<boolean>()(workspaceFile),
  "files.revealWorkspaceFile": method<boolean>()(workspaceFile),
};

type Methods = typeof kernelMethods;
export type KernelMethod = keyof Methods;
export type KernelArgs<M extends KernelMethod> = z.input<Methods[M]["args"]>;
export type KernelReply<M extends KernelMethod> =
  Methods[M] extends Method<z.ZodType, infer Result> ? Result : never;

type KernelCall = {
  [M in KernelMethod]: { method: M; args: z.output<Methods[M]["args"]> }
}[KernelMethod];

const envelope = z.strictObject({
  method: z.enum(Object.keys(kernelMethods) as KernelMethod[]),
  args: z.unknown(),
});

export function parseKernelCall(payload: unknown): KernelCall {
  const { method, args } = envelope.parse(payload);
  // Indexing a heterogeneous map loses the correlation between a key and
  // its schema. Restore it only after validating with that exact key.
  return { method, args: kernelMethods[method].args.parse(args) } as KernelCall;
}
