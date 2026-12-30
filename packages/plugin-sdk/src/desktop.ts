import type {
  BusEnvelope, CommandDefinition, CommandInput, CommandOutput, CostSummary,
  EmbeddedContentSnapshot, EventDefinition, EventPayload, LoopEvent, LoopRunSnapshot,
  LoopStartInput, ModelDescriptor, PendingInteraction, Persona, Skill,
} from "@borg-agent/contracts";
import type { Disposable, PluginConfig, PluginSecrets } from "./index";

import type { NotificationRequest } from "./capabilities";

export interface PluginUiLoops {
  start(input: LoopStartInput): Promise<LoopRunSnapshot>;
  get(runId: string): Promise<LoopRunSnapshot | undefined>;
  list(): Promise<readonly LoopRunSnapshot[]>;
  subscribe(
    runId: string,
    handler: (event: LoopEvent) => void | Promise<void>,
  ): Promise<Disposable>;
  pause(runId: string): Promise<boolean>;
  resume(runId: string): Promise<boolean>;
  cancel(runId: string): Promise<boolean>;
}

export interface PluginUiInteractions {
  list(): Promise<readonly PendingInteraction[]>;
}

export interface PluginUiCost {
  summary(): Promise<CostSummary>;
  subscribe(
    handler: (summary: CostSummary) => void | Promise<void>,
  ): Promise<Disposable>;
}

export interface FlightDeckWidgetContribution<TComponent = unknown> {
  readonly id: string;
  readonly label: string;
  readonly order?: number;
  readonly placement?: "primary" | "developer";
  readonly component: TComponent;
}

export interface WorkspaceViewContribution<TComponent = unknown> {
  readonly id: string;
  readonly label: string;
  readonly order?: number;
  readonly placement?: "primary" | "developer";
  /** Rail icon. The shell draws a default when this is omitted. */
  readonly icon?: (props: { readonly size?: number }) => unknown;
  readonly component: TComponent;
}

export interface SettingsPageContribution<TComponent = unknown> {
  readonly id: string;
  readonly label: string;
  readonly order?: number;
  readonly placement?: "primary" | "developer";
  readonly group?: string;
  readonly component: TComponent;
}

export interface WizardStepContribution<TComponent = unknown> {
  readonly id: string;
  readonly label: string;
  readonly order?: number;
  readonly required?: boolean;
  readonly isComplete?: () => boolean;
  readonly component: TComponent;
}

export interface InteractionRendererProps {
  readonly interaction: PendingInteraction;
  respond(response: import("@borg-agent/contracts").InteractionResponse): Promise<void>;
}

export interface InteractionRendererContribution<TComponent = unknown> {
  readonly id: string;
  readonly kind: "tool_approval" | "classification" | "human_input";
  readonly component: TComponent;
}

export interface EmbeddedContentRendererProps {
  readonly content: EmbeddedContentSnapshot;
}

export interface EmbeddedContentRendererContribution<TComponent = unknown> {
  readonly id: string;
  readonly component: TComponent;
}

export interface PluginUiHost<TComponent = unknown> {
  registerWorkspaceView(contribution: WorkspaceViewContribution<TComponent>): Disposable;
  registerSettingsPage(contribution: SettingsPageContribution<TComponent>): Disposable;
  registerWizardStep(contribution: WizardStepContribution<TComponent>): Disposable;
  registerFlightDeckWidget(
    contribution: FlightDeckWidgetContribution<TComponent>,
  ): Disposable;
  registerInteractionRenderer(
    contribution: InteractionRendererContribution<
      (props: InteractionRendererProps) => unknown
    >,
  ): Disposable;
  registerEmbeddedContentRenderer(
    contribution: EmbeddedContentRendererContribution<
      (props: EmbeddedContentRendererProps) => unknown
    >,
  ): Disposable;
  getEmbeddedContentRenderer(
    id: string,
  ):
    | EmbeddedContentRendererContribution<
        (props: EmbeddedContentRendererProps) => unknown
      >
    | undefined;
}

export interface PluginUiBus {
  invoke<TCommand extends CommandDefinition>(
    command: TCommand,
    input: CommandInput<TCommand>,
  ): Promise<CommandOutput<TCommand>>;
  provides(command: CommandDefinition): Promise<boolean>;
  on<TEvent extends EventDefinition>(
    event: TEvent,
    handler: (
      payload: EventPayload<TEvent>,
      envelope: BusEnvelope,
    ) => void | Promise<void>,
  ): Promise<Disposable>;
}

export interface PluginUiPersonas {
  get(personaId: string): Promise<Persona | undefined>;
  list(includeArchived?: boolean): Promise<readonly Persona[]>;
  getDefault(): Promise<Persona>;
  setDefault(personaId: string): Promise<Persona>;
  create(candidate: unknown): Promise<Persona>;
  update(
    personaId: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Persona>;
}

export interface PluginUiSkills {
  get(skillId: string): Promise<Skill | undefined>;
  list(includeArchived?: boolean): Promise<readonly Skill[]>;
  create(candidate: unknown): Promise<Skill>;
  update(
    skillId: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Skill>;
  archive(skillId: string): Promise<void>;
}

export interface PluginUiModels {
  list(): Promise<readonly ModelDescriptor[]>;
}

export interface PluginUiFiles {
  getPathForFile(file: File): string;
  startDrag(sessionId: string, relativePaths: readonly string[]): void;
  copyWorkspaceFiles(
    sessionId: string,
    relativePaths: readonly string[],
  ): Promise<void>;
  readClipboardPaths(): Promise<readonly string[]>;
  openWorkspaceFile(sessionId: string, path: string): Promise<void>;
  revealWorkspaceFile(sessionId: string, path: string): Promise<void>;
}

export interface PluginUiContext<TComponent = unknown> {
  readonly pluginId: string;
  readonly bus: PluginUiBus;
  readonly ui: PluginUiHost<TComponent>;
  readonly config: Pick<PluginConfig, "get" | "update">;
  readonly secrets: Pick<PluginSecrets, "set" | "delete" | "has">;
  readonly loops: PluginUiLoops;
  readonly interactions: PluginUiInteractions;
  readonly personas: PluginUiPersonas;
  readonly skills: PluginUiSkills;
  readonly models: PluginUiModels;
  readonly cost: PluginUiCost;
  readonly files: PluginUiFiles;
  notify(request: NotificationRequest): Promise<void>;
}

export interface PluginUiDefinition<TComponent = unknown> {
  readonly id: string;
  activate(context: PluginUiContext<TComponent>): void | Disposable | Promise<void | Disposable>;
}

export function defineUiPlugin<TComponent>(
  plugin: PluginUiDefinition<TComponent>,
): PluginUiDefinition<TComponent> {
  return Object.freeze(plugin);
}
