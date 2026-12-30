export {
  KERNEL_API_VERSION,
  KERNEL_VERSION,
  createKernel,
} from "./create-kernel";
export type {
  CreateKernelOptions,
  Kernel,
  KernelHost,
} from "./create-kernel";
export { defineDistribution } from "./distribution";
export type {
  Distribution,
  DistributionBranding,
  DistributionDefinition,
  DistributionPluginEntry,
} from "./distribution";
export { CommandEventBus } from "./command-event-bus";
export {
  CAPACITY_CEILINGS,
  CLASSIFICATION_ORDER,
  ClassificationService,
  capacityCeiling,
  compareClassification,
  exceedsCapacity,
  maxClassification,
  type ClassificationSnapshot,
} from "./classification-service";
export {
  ExecutionSecurityService,
  type ExecutionBindIntent,
  type ExecutionBinding,
  type ParentExecutionGrant,
} from "./execution-security";
export type { CostSummary } from "@borg-agent/contracts";
export { satisfiesBorgEngine } from "./engine-range";
export { CommandInvocationError, PluginLoadError } from "./errors";
export {
  InteractionCancelledError,
  InteractionService,
  InteractionTimedOutError,
  type InteractionWait,
  type SafetyInteractionRequest,
} from "./interaction-service";
export { LoopManager, type LoopManagerOptions } from "./loop-manager";
export { MemoryFacade } from "./memory-facade";
export {
  DurableModelCallJournal,
  IndeterminateModelCallError,
  ModelGateway,
  ModelInputDeniedError,
  ModelOperationConflictError,
  ModelOutputDeniedError,
  ModelProviderFailedError,
  type ModelGatewayOptions,
  type ModelGatewayPrincipal,
  type ModelGatewayObserver,
  type ProviderDispatchPermit,
} from "./model-gateway";
export { SkillService } from "./skill-service";
export {
  PromptAssembler,
  type AssembledPrompt,
  type PromptAssemblyContext,
  type PromptSlot,
} from "./prompt-assembler";
export {
  NotificationService,
  type KernelNotification,
  type OsNotificationHandler,
} from "./notification-service";
export {
  ConfigFacade,
  PersistenceRegistry,
  SecretFacade,
  StoreFacade,
} from "./persistence";
export {
  ToolInvocationError,
  ToolService,
  type RegisterRunPolicyContext,
  type ToolInvocationOptions,
} from "./tool-service";
export {
  JsonSchemaValidationError,
  assertBoundedJsonSchema,
  validateAgainstJsonSchema,
} from "./json-schema";
export {
  PLUGIN_ENABLEMENT_NAMESPACE,
  pluginEnablementSchema,
} from "./plugin-enablement";
export {
  PluginManager,
  type ActivePluginMetadata,
  type PluginCatalogEntry,
  type PluginManagerOptions,
  type PluginRecord,
  type PluginSource,
  type PluginStatus,
} from "./plugin-manager";
export {
  ScannerRegistry,
  scanReportAction,
  type PromptScanReport,
  type PromptScanRequest,
  type ScannerRegistryOptions,
} from "./scanner-registry";
export {
  ApprovalGrantStore,
  type ApprovalDuration,
  type ApprovalGrantKey,
} from "./approval-grants";
export {
  TrustAuthorizer,
  type AuthorizationRequest,
  type AuthorizationResult,
  type ClassificationCommitment,
} from "./trust-authorizer";
export {
  WorkspaceService,
  type WorkspaceFile,
  type WorkspaceHandle,
} from "./workspace-service";
export type {
  WorkspaceImportResult,
  WorkspacePreview,
} from "@borg-agent/contracts";
export type { AgentProfiles, CapabilityProvider, CapabilityScope, HostCapabilities, HostLoopStrategy, HostModules, HostServiceContext } from "./host-services";
export type { AgentProfile } from "@borg-agent/plugin-sdk";
