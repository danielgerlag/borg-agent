import { type CommandOutput, type Persona } from "@borg-agent/contracts";
import {
  graphDefinitionDeleted,
  graphDefinitionSaved,
  graphDefinitionSchema,
  graphInstanceCompleted,
  graphInstanceFailed,
  graphInstanceStarted,
  graphInstanceUpdated,
  graphStepCompleted,
  graphsAssist,
  graphsDeleteDefinition,
  graphsLaunch,
  graphsListCatalog,
  graphsListContributions,
  graphsListDefinitions,
  graphsListRunning,
  graphsSaveDefinition,
  graphValueMapSchema,
  type AssistQuestion,
  type GraphDefinition,
  type GraphInstance,
  type GraphNode,
} from "./contract";
import { type Disposable } from "@borg-agent/plugin-sdk";
import { defineUiPlugin } from "@borg-agent/plugin-sdk/desktop";
import {
  Button,
  Collapsible,
  Dialog,
  EmptyState,
  Panel,
  Select,
  TextField,
} from "@borg/ui-kit";
import cytoscape from "cytoscape";
import {
  connectNodes,
  nextUniqueId,
  type BranchHandle,
} from "./connect";
import { canvasEdgeToDelete, isEditableTarget } from "./canvas-keys";
import {
  attachEdgeDrawing,
  isGhostElementId,
  isPortNodeId,
  outputPortId,
  portPosition,
} from "./draw-edges";
import { GRAPH_ENGINE_ID } from "./engine-id";
import {
  type ToolCatalogItem,
} from "./field-renderer";
import {
  builtInKinds,
  defaultConfig,
  formatKind,
} from "./kind-registry";
import AssistPanel from "./assist-panel";
import LaunchDialog from "./launch-dialog";
import NodeInspector from "./node-inspector";
import { createGraphOperations } from "./operations";
import {
  defaultValueFromSchema,
  isJsonObject,
  schemaHasProperties,
} from "./schema";
import SchemaCardEditor from "./schema-cards";
import {
  Activity,
  CircleAlert,
  GitBranch,
  LoaderCircle,
  Play,
  Plus,
  Save,
  Sparkles,
  Trash2,
  Workflow,
} from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type Component,
} from "solid-js";
import { Portal } from "solid-js/web";

type NodeType = GraphNode["type"];

interface PaletteItem {
  readonly kind: string;
  readonly label: string;
  readonly type: NodeType;
}

const cytoscapeStyles: cytoscape.StylesheetJson = [
  {
    selector: "node",
    style: {
      "background-color": "#334155",
      "border-color": "#64748b",
      "border-width": 2,
      color: "#e2e8f0",
      "font-family": "ui-sans-serif, system-ui, sans-serif",
      "font-size": 11,
      height: 52,
      label: "data(label)",
      "text-halign": "center",
      "text-valign": "center",
      "text-wrap": "wrap",
      width: 132,
    },
  },
  {
    selector: "node.trigger",
    style: {
      "background-color": "#115e59",
      "border-color": "#2dd4bf",
      shape: "round-rectangle",
    },
  },
  {
    selector: "node.task",
    style: {
      "background-color": "#334155",
      "border-color": "#94a3b8",
      shape: "round-rectangle",
    },
  },
  {
    selector: "node.control",
    style: {
      "background-color": "#5b21b6",
      "border-color": "#a78bfa",
      shape: "round-rectangle",
    },
  },
  {
    selector: "node:selected",
    style: {
      "border-color": "#22d3ee",
      "border-width": 4,
      "overlay-color": "#22d3ee",
      "overlay-opacity": 0.08,
      "overlay-padding": 8,
    },
  },
  {
    selector: "edge",
    style: {
      "curve-style": "bezier",
      "line-color": "#64748b",
      "target-arrow-color": "#64748b",
      "target-arrow-shape": "triangle",
      width: 2,
    },
  },
  {
    selector: "edge:selected",
    style: {
      "line-color": "#22d3ee",
      "target-arrow-color": "#22d3ee",
      width: 3,
    },
  },
  {
    selector: "node.port",
    style: {
      "background-color": "#22d3ee",
      "border-color": "#e2e8f0",
      "border-width": 2,
      height: 14,
      label: "",
      "overlay-opacity": 0,
      shape: "ellipse",
      width: 14,
    },
  },
  {
    selector: "node.port.branch-true",
    style: { "background-color": "#34d399" },
  },
  {
    selector: "node.port.branch-false",
    style: { "background-color": "#f87171" },
  },
  {
    selector: "node.edge-ghost",
    style: {
      height: 1,
      opacity: 0,
      "overlay-opacity": 0,
      width: 1,
    },
  },
  {
    selector: "edge.edge-ghost",
    style: {
      "curve-style": "bezier",
      "line-color": "#22d3ee",
      "line-style": "dashed",
      "target-arrow-color": "#22d3ee",
      "target-arrow-shape": "triangle",
      width: 2,
    },
  },
];

let graphSequence = 0;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneDefinition(definition: GraphDefinition): GraphDefinition {
  return structuredClone(definition);
}

function sortDefinitions(
  definitions: readonly GraphDefinition[],
): readonly GraphDefinition[] {
  return [...definitions].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function createDefaultGraph(): GraphDefinition {
  graphSequence += 1;
  return {
    id: `graph-${Date.now().toString(36)}-${graphSequence}`,
    name: "Untitled graph",
    version: "1.0.0",
    engineId: GRAPH_ENGINE_ID,
    description: "",
    mode: "chat",
    inputSchema: {},
    variablesSchema: {},
    nodes: [
      {
        id: "manual",
        type: "trigger",
        kind: "manual",
        config: {},
        onError: { action: "fail" },
        designer: { x: 100, y: 180 },
      },
      {
        id: "set-variable",
        type: "task",
        kind: "set_variable",
        config: { name: "result", value: "Ready" },
        onError: { action: "fail" },
        designer: { x: 350, y: 180 },
      },
      {
        id: "end",
        type: "control",
        kind: "end",
        config: { output: "$vars.result" },
        onError: { action: "fail" },
        designer: { x: 600, y: 180 },
      },
    ],
    edges: [
      {
        id: "manual-to-set-variable",
        source: "manual",
        target: "set-variable",
      },
      {
        id: "set-variable-to-end",
        source: "set-variable",
        target: "end",
      },
    ],
  };
}

function graphElements(
  definition: GraphDefinition,
): cytoscape.ElementDefinition[] {
  const fallbackY = 120;
  const nodes: cytoscape.ElementDefinition[] = [];
  for (const [index, node] of definition.nodes.entries()) {
    const position = node.designer ?? {
      x: 140 + index * 210,
      y: fallbackY,
    };
    nodes.push({
      group: "nodes",
      data: {
        id: node.id,
        kind: node.kind,
        label: formatKind(node.kind),
        type: node.type,
      },
      classes: `${node.type} step`,
      position,
      selectable: true,
      grabbable: true,
    });
    if (node.kind === "end") {
      continue;
    }
    if (node.kind === "branch") {
      for (const handle of ["true", "false"] as const) {
        nodes.push({
          group: "nodes",
          data: {
            id: outputPortId(node.id, handle),
            kind: "port",
            label: "",
            sourceHandle: handle,
            sourceNode: node.id,
          },
          classes: `port branch-${handle}`,
          position: portPosition(position, handle),
          selectable: false,
          grabbable: false,
        });
      }
      continue;
    }
    nodes.push({
      group: "nodes",
      data: {
        id: outputPortId(node.id),
        kind: "port",
        label: "",
        sourceHandle: "",
        sourceNode: node.id,
      },
      classes: "port",
      position: portPosition(position),
      selectable: false,
      grabbable: false,
    });
  }
  return [
    ...nodes,
    ...definition.edges.map(
      (edge): cytoscape.ElementDefinition => ({
        group: "edges",
        data: {
          id: edge.id,
          source: edge.source,
          sourceHandle: edge.sourceHandle ?? "",
          target: edge.target,
        },
      }),
    ),
  ];
}

function statusLabel(status: GraphInstance["status"]): string {
  switch (status) {
    case "running":
      return "Running";
    case "waiting":
      return "Waiting for input";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

export default defineUiPlugin<Component>({
  id: "borg.graphs",
  activate(context) {
    const GraphDesigner: Component<{
      readonly entry: "new" | string;
    }> = (props) => {
      const [definitions, setDefinitions] =
        createSignal<readonly GraphDefinition[]>([]);
      const [draft, setDraft] = createSignal<GraphDefinition>();
      const [selectedNodeId, setSelectedNodeId] = createSignal<string>();
      const [selectedEdgeId, setSelectedEdgeId] = createSignal<string>();
      const [selectedKind, setSelectedKind] = createSignal("set_variable");
      const [paletteItems, setPaletteItems] =
        createSignal<readonly PaletteItem[]>(builtInKinds);
      const [configText, setConfigText] = createSignal("");
      const [configError, setConfigError] = createSignal<string>();
      const [catalogTools, setCatalogTools] = createSignal<
        readonly ToolCatalogItem[]
      >([]);
      const [personas, setPersonas] = createSignal<readonly Persona[]>([]);
      const [launchOpen, setLaunchOpen] = createSignal(false);
      const [launchInput, setLaunchInput] = createSignal<
        Record<string, unknown>
      >({});
      const [edgeSource, setEdgeSource] = createSignal("");
      const [edgeTarget, setEdgeTarget] = createSignal("");
      const [edgeHandle, setEdgeHandle] = createSignal<"true" | "false">(
        "true",
      );
      const [validationErrors, setValidationErrors] =
        createSignal<readonly string[]>([]);
      const [error, setError] = createSignal<string>();
      const [operationStatus, setOperationStatus] = createSignal("");
      const [instanceStatus, setInstanceStatus] =
        createSignal("No graph launched in this view.");
      const [launchedInstanceId, setLaunchedInstanceId] =
        createSignal<string>();
      const [loading, setLoading] = createSignal(true);
      const [saving, setSaving] = createSignal(false);
      const [running, setRunning] = createSignal(false);
      const [isNewDefinition, setIsNewDefinition] = createSignal(false);
      const [dirty, setDirty] = createSignal(false);
      const [assistOpen, setAssistOpen] = createSignal(props.entry === "new");
      const [assistPrompt, setAssistPrompt] = createSignal("");
      const [assistLoading, setAssistLoading] = createSignal(false);
      const [assistResponse, setAssistResponse] = createSignal("");
      const [assistError, setAssistError] = createSignal<string>();
      const [assistSessionId, setAssistSessionId] = createSignal<string>();
      const [pendingQuestion, setPendingQuestion] =
        createSignal<AssistQuestion>();
      const selectedNode = createMemo(() =>
        draft()?.nodes.find(({ id }) => id === selectedNodeId()),
      );
      const inspectorCatalog = () => ({
        personas: personas(),
        tools: catalogTools(),
      });
      const edgeSourceNode = createMemo(() =>
        draft()?.nodes.find(({ id }) => id === edgeSource()),
      );
      const subscriptions: Disposable[] = [];
      let active = true;
      let canvasElement: HTMLDivElement | undefined;
      let graph: cytoscape.Core | undefined;
      let resizeObserver: ResizeObserver | undefined;
      let detachEdgeDrawing: (() => void) | undefined;

      const setSelectedNode = (nodeId?: string): void => {
        setSelectedNodeId(nodeId);
        setSelectedEdgeId(undefined);
        const node = draft()?.nodes.find(({ id }) => id === nodeId);
        setConfigText(node ? JSON.stringify(node.config, null, 2) : "");
        setConfigError(undefined);
        graph?.nodes().unselect();
        graph?.edges().unselect();
        if (nodeId) {
          graph?.$id(nodeId).select();
          if (!edgeSource()) {
            setEdgeSource(nodeId);
          } else if (edgeSource() !== nodeId) {
            setEdgeTarget(nodeId);
          }
        }
      };

      const setSelectedEdge = (edgeId?: string): void => {
        if (edgeId && isGhostElementId(edgeId)) {
          return;
        }
        setSelectedEdgeId(edgeId);
        setSelectedNodeId(undefined);
        setConfigText("");
        setConfigError(undefined);
        graph?.nodes().unselect();
        graph?.edges().unselect();
        if (edgeId) {
          graph?.$id(edgeId).select();
        }
      };

      const renderDefinition = (
        definition: GraphDefinition,
        fit = true,
      ): void => {
        if (!graph) {
          return;
        }
        graph.startBatch();
        graph.elements().remove();
        graph.add(graphElements(definition));
        graph.endBatch();
        graph
          .layout({
            name: "preset",
            fit,
            padding: 36,
          })
          .run();
        const selectedId = selectedNodeId();
        if (selectedId && definition.nodes.some(({ id }) => id === selectedId)) {
          graph.$id(selectedId).select();
        }
      };

      const definitionWithCanvasPositions = (
        definition: GraphDefinition,
      ): GraphDefinition => {
        if (!graph) {
          return definition;
        }
        return {
          ...definition,
          nodes: definition.nodes.map((node) => {
            const element = graph?.$id(node.id);
            if (
              !element ||
              element.length === 0 ||
              !element.isNode() ||
              isPortNodeId(node.id)
            ) {
              return node;
            }
            const position = element.position();
            return {
              ...node,
              designer: { x: position.x, y: position.y },
            };
          }),
        };
      };

      const selectDefinition = (
        definition: GraphDefinition,
        isNew = false,
      ): void => {
        const copy = cloneDefinition(definition);
        setDraft(copy);
        setIsNewDefinition(isNew);
        setDirty(isNew);
        setValidationErrors([]);
        setError(undefined);
        setOperationStatus(isNew ? "New graph — save when ready." : "");
        setSelectedNodeId(undefined);
        setConfigText("");
        setConfigError(undefined);
        setEdgeSource(copy.nodes[0]?.id ?? "");
        setEdgeTarget(copy.nodes[1]?.id ?? "");
        renderDefinition(copy);
      };

      const clearDefinition = (): void => {
        setDraft(undefined);
        setSelectedNodeId(undefined);
        setConfigText("");
        setEdgeSource("");
        setEdgeTarget("");
        setEdgeHandle("true");
        setValidationErrors([]);
        graph?.elements().remove();
      };

      const refreshCatalog = async (): Promise<void> => {
        try {
          const [catalog, listedPersonas] = await Promise.all([
            context.bus.invoke(graphsListCatalog, {}),
            context.personas.list(),
          ]);
          if (!active) {
            return;
          }
          setCatalogTools(catalog.tools);
          setPersonas(listedPersonas);
        } catch {
          if (active) {
            setCatalogTools([]);
          }
        }
      };

      const refreshDefinitions = async (): Promise<void> => {
        try {
          const [result, contributionResult] = await Promise.all([
            context.bus.invoke(graphsListDefinitions, {}),
            context.bus.invoke(graphsListContributions, {}),
          ]);
          if (!active) {
            return;
          }
          const next = sortDefinitions(result.definitions);
          const builtIn = new Set<string>(
            builtInKinds.map(({ kind }) => kind),
          );
          setPaletteItems([
            ...builtInKinds,
            ...contributionResult.contributions.filter(
              ({ kind }) => !builtIn.has(kind),
            ),
          ]);
          setDefinitions(next);
          const current = draft();
          if (!current) {
            if (props.entry === "new") {
              selectDefinition(createDefaultGraph(), true);
              return;
            }
            const match = next.find(({ id }) => id === props.entry);
            if (match) {
              selectDefinition(match);
              return;
            }
            const first = next[0];
            if (first) {
              selectDefinition(first);
            }
            return;
          }
          if (isNewDefinition()) {
            return;
          }
          const refreshed = next.find(({ id }) => id === current.id);
          if (!refreshed) {
            const first = next[0];
            if (first) {
              selectDefinition(first);
            } else {
              clearDefinition();
            }
          } else if (!dirty()) {
            const status = operationStatus();
            selectDefinition(refreshed);
            setOperationStatus(status);
          }
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
          }
        }
      };

      const refreshRunning = async (): Promise<void> => {
        try {
          const result = await context.bus.invoke(graphsListRunning, {});
          if (!active) {
            return;
          }
          const launchedId = launchedInstanceId();
          const currentGraphId = draft()?.id;
          const instance =
            result.instances.find(({ id }) => id === launchedId) ??
            result.instances.find(({ graphId }) => graphId === currentGraphId);
          if (instance) {
            setLaunchedInstanceId(instance.id);
            setInstanceStatus(
              `${instance.graphName}: ${statusLabel(instance.status)}`,
            );
          }
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
          }
        }
      };

      const trackSubscription = async (
        subscription: Promise<Disposable>,
      ): Promise<void> => {
        const disposable = await subscription;
        if (active) {
          subscriptions.push(disposable);
        } else {
          await disposable.dispose();
        }
      };

      const subscribeToDeltas = (): void => {
        void trackSubscription(
          context.bus.on(graphDefinitionSaved, () => refreshDefinitions()),
        );
        void trackSubscription(
          context.bus.on(graphDefinitionDeleted, () => refreshDefinitions()),
        );
        void trackSubscription(
          context.bus.on(graphInstanceStarted, ({ instance }) => {
            if (instance.graphId === draft()?.id) {
              setLaunchedInstanceId(instance.id);
              setInstanceStatus(
                `${instance.graphName}: ${statusLabel(instance.status)}`,
              );
            }
            void refreshRunning();
          }),
        );
        void trackSubscription(
          context.bus.on(graphInstanceUpdated, ({ instance }) => {
            if (
              instance.id === launchedInstanceId() ||
              instance.graphId === draft()?.id
            ) {
              setLaunchedInstanceId(instance.id);
              setInstanceStatus(
                `${instance.graphName}: ${statusLabel(instance.status)}`,
              );
            }
            void refreshRunning();
          }),
        );
        void trackSubscription(
          context.bus.on(graphInstanceCompleted, ({ instanceId, graphId }) => {
            if (
              instanceId === launchedInstanceId() ||
              graphId === draft()?.id
            ) {
              setInstanceStatus("Graph completed.");
            }
            void refreshRunning();
          }),
        );
        void trackSubscription(
          context.bus.on(
            graphInstanceFailed,
            ({ instanceId, graphId, error: instanceError }) => {
              if (
                instanceId === launchedInstanceId() ||
                graphId === draft()?.id
              ) {
                setInstanceStatus(`Graph failed: ${instanceError}`);
              }
              void refreshRunning();
            },
          ),
        );
        void trackSubscription(
          context.bus.on(graphStepCompleted, ({ instanceId }) => {
            if (instanceId === launchedInstanceId()) {
              void refreshRunning();
            }
          }),
        );
      };

      const initializeCanvas = (element: HTMLDivElement): void => {
        canvasElement = element;
        if (graph?.container() === element) {
          return;
        }
        resizeObserver?.disconnect();
        detachEdgeDrawing?.();
        detachEdgeDrawing = undefined;
        graph?.destroy();
        graph = cytoscape({
          container: canvasElement,
          elements: [],
          layout: { name: "preset" },
          minZoom: 0.2,
          maxZoom: 2.5,
          style: cytoscapeStyles,
          wheelSensitivity: 0.2,
        });
        detachEdgeDrawing = attachEdgeDrawing(
          graph,
          (source, target, sourceHandle) => {
            applyDrawnEdge(source, target, sourceHandle);
          },
        );
        graph.on(
          "tap",
          "node",
          (event: cytoscape.EventObjectNode): void => {
            const id = event.target.id();
            if (isPortNodeId(id) || isGhostElementId(id)) {
              return;
            }
            setSelectedNode(id);
          },
        );
        graph.on(
          "tap",
          "edge",
          (event: cytoscape.EventObjectEdge): void => {
            const id = event.target.id();
            if (isGhostElementId(id)) {
              return;
            }
            event.originalEvent?.preventDefault();
            setSelectedEdge(id);
          },
        );
        graph.on("tap", (event: cytoscape.EventObject): void => {
          if (event.target === graph) {
            setSelectedEdge(undefined);
          }
        });
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => graph?.resize());
          resizeObserver.observe(canvasElement);
        }
        const current = draft();
        if (current) {
          renderDefinition(current);
        }
      };

      onMount(() => {
        subscribeToDeltas();
        void Promise.all([
          refreshDefinitions(),
          refreshRunning(),
          refreshCatalog(),
        ]).finally(() => {
          if (active) {
            setLoading(false);
          }
        });
      });

      onCleanup(() => {
        active = false;
        resizeObserver?.disconnect();
        detachEdgeDrawing?.();
        detachEdgeDrawing = undefined;
        graph?.destroy();
        graph = undefined;
        for (const subscription of subscriptions) {
          void subscription.dispose();
        }
      });

      const patchSelectedConfig = (config: GraphNode["config"]): void => {
        const nodeId = selectedNodeId();
        if (!nodeId) {
          return;
        }
        setDraft((current) =>
          current
            ? {
                ...current,
                nodes: current.nodes.map((node) =>
                  node.id === nodeId ? { ...node, config } : node,
                ),
              }
            : current,
        );
        setConfigText(JSON.stringify(config, null, 2));
        setConfigError(undefined);
        setDirty(true);
      };

      const updateConfig = (text: string): void => {
        setConfigText(text);
        const nodeId = selectedNodeId();
        if (!nodeId) {
          return;
        }
        try {
          const parsed: unknown = JSON.parse(text);
          if (!isJsonObject(parsed)) {
            throw new Error("Config must be a JSON object.");
          }
          const config = graphValueMapSchema.parse(parsed);
          setDraft((current) =>
            current
              ? {
                  ...current,
                  nodes: current.nodes.map((node) =>
                    node.id === nodeId ? { ...node, config } : node,
                  ),
                }
              : current,
          );
          setConfigError(undefined);
          setDirty(true);
        } catch (failure) {
          setConfigError(describeError(failure));
        }
      };

      const addNode = (): void => {
        const current = draft();
        const paletteItem = paletteItems().find(
          ({ kind }) => kind === selectedKind(),
        );
        if (!current || !paletteItem) {
          return;
        }
        const positioned = definitionWithCanvasPositions(current);
        const ids = new Set(positioned.nodes.map(({ id }) => id));
        const base = paletteItem.kind.replaceAll("_", "-");
        const id = nextUniqueId(base, ids);
        const selectedElement = selectedNodeId()
          ? graph?.$id(selectedNodeId() ?? "")
          : undefined;
        const selectedPosition =
          selectedElement && selectedElement.length > 0
            ? selectedElement.position()
            : undefined;
        const next: GraphDefinition = {
          ...positioned,
          nodes: [
            ...positioned.nodes,
            {
              id,
              type: paletteItem.type,
              kind: paletteItem.kind,
              config: defaultConfig(paletteItem.kind),
              onError: { action: "fail" },
              designer: selectedPosition
                ? {
                    x: selectedPosition.x + 200,
                    y: selectedPosition.y + 90,
                  }
                : {
                    x: 140 + positioned.nodes.length * 70,
                    y: 130 + positioned.nodes.length * 55,
                  },
            },
          ],
        };
        setDraft(next);
        setDirty(true);
        renderDefinition(next, false);
        setSelectedNode(id);
        setOperationStatus(`${paletteItem.label} step added.`);
      };

      const removeSelectedNode = (): void => {
        const current = draft();
        const nodeId = selectedNodeId();
        if (!current || !nodeId) {
          return;
        }
        const positioned = definitionWithCanvasPositions(current);
        const next: GraphDefinition = {
          ...positioned,
          nodes: positioned.nodes.filter(({ id }) => id !== nodeId),
          edges: positioned.edges.filter(
            ({ source, target }) => source !== nodeId && target !== nodeId,
          ),
        };
        setDraft(next);
        setDirty(true);
        setSelectedNodeId(undefined);
        setConfigText("");
        setEdgeSource(next.nodes[0]?.id ?? "");
        setEdgeTarget(next.nodes[1]?.id ?? "");
        renderDefinition(next);
        setOperationStatus(`Removed ${nodeId}.`);
      };

      const applyDrawnEdge = (
        source: string,
        target: string,
        sourceHandle?: BranchHandle,
      ): void => {
        const current = draft();
        if (!current) {
          return;
        }
        const positioned = definitionWithCanvasPositions(current);
        const result = connectNodes(positioned, {
          source,
          target,
          sourceHandle:
            positioned.nodes.find(({ id }) => id === source)?.kind === "branch"
              ? (sourceHandle ?? edgeHandle())
              : undefined,
        });
        if (!result.ok) {
          setOperationStatus(result.reason);
          return;
        }
        setDraft(result.definition);
        setDirty(true);
        setEdgeSource(source);
        setEdgeTarget(target);
        if (result.edge.sourceHandle === "true" || result.edge.sourceHandle === "false") {
          setEdgeHandle(result.edge.sourceHandle);
        }
        renderDefinition(result.definition, false);
        setOperationStatus(`Connected ${source} to ${target}.`);
      };

      const addEdge = (): void => {
        const current = draft();
        const source = edgeSource();
        const target = edgeTarget();
        if (!current) {
          setOperationStatus("Choose a source and target step.");
          return;
        }
        applyDrawnEdge(
          source,
          target,
          current.nodes.find(({ id }) => id === source)?.kind === "branch"
            ? edgeHandle()
            : undefined,
        );
      };

      const removeEdge = (edgeId: string): void => {
        const current = draft();
        if (!current) {
          return;
        }
        const positioned = definitionWithCanvasPositions(current);
        const next: GraphDefinition = {
          ...positioned,
          edges: positioned.edges.filter(({ id }) => id !== edgeId),
        };
        setDraft(next);
        setDirty(true);
        setSelectedEdgeId(undefined);
        renderDefinition(next, false);
        setOperationStatus("Edge removed.");
      };

      onMount(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
          const edgeId = canvasEdgeToDelete({
            key: event.key,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            typing: isEditableTarget(event.target),
            selectedEdgeId: selectedEdgeId(),
          });
          if (!edgeId) {
            return;
          }
          event.preventDefault();
          removeEdge(edgeId);
        };
        window.addEventListener("keydown", onKeyDown);
        onCleanup(() => {
          window.removeEventListener("keydown", onKeyDown);
        });
      });

      const prepareDefinition = (): GraphDefinition | undefined => {
        const current = draft();
        if (!current) {
          setValidationErrors(["Create or select a graph first."]);
          return undefined;
        }
        let candidate = definitionWithCanvasPositions(current);
        const nodeId = selectedNodeId();
        if (nodeId) {
          try {
            const parsedConfig = JSON.parse(configText()) as unknown;
            if (!isJsonObject(parsedConfig)) {
              throw new Error("Config must be a JSON object.");
            }
            candidate = {
              ...candidate,
              nodes: candidate.nodes.map((node) =>
                node.id === nodeId
                  ? {
                      ...node,
                      config: graphValueMapSchema.parse(parsedConfig),
                    }
                  : node,
              ),
            };
            setConfigError(undefined);
          } catch (failure) {
            const message = describeError(failure);
            setConfigError(message);
            setValidationErrors([`Selected node config: ${message}`]);
            return undefined;
          }
        }
        const parsed = graphDefinitionSchema.safeParse(candidate);
        if (!parsed.success) {
          setValidationErrors(
            parsed.error.issues.map((issue) => {
              const path = issue.path.map(String).join(".");
              return path ? `${path}: ${issue.message}` : issue.message;
            }),
          );
          return undefined;
        }
        setValidationErrors([]);
        setDraft(parsed.data);
        return parsed.data;
      };

      const upsertDefinition = (definition: GraphDefinition): void => {
        setDefinitions((current) =>
          sortDefinitions([
            definition,
            ...current.filter(({ id }) => id !== definition.id),
          ]),
        );
      };

      const save = async (): Promise<GraphDefinition | undefined> => {
        const candidate = prepareDefinition();
        if (!candidate || saving()) {
          return undefined;
        }
        setSaving(true);
        setError(undefined);
        setOperationStatus("Saving…");
        try {
          const result = await context.bus.invoke(graphsSaveDefinition, {
            definition: candidate,
          });
          if (!active) {
            return undefined;
          }
          const saved = cloneDefinition(result.definition);
          setDraft(saved);
          setIsNewDefinition(false);
          setDirty(false);
          upsertDefinition(saved);
          renderDefinition(saved, false);
          setOperationStatus("Graph saved.");
          return saved;
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
            setOperationStatus("Save failed.");
          }
          return undefined;
        } finally {
          if (active) {
            setSaving(false);
          }
        }
      };

      const launchSaved = async (
        definition: GraphDefinition,
        input: Record<string, unknown>,
      ): Promise<void> => {
        const result = await context.bus.invoke(graphsLaunch, {
          graphId: definition.id,
          input: graphValueMapSchema.parse(input),
          trigger: "manual",
        });
        if (!active) {
          return;
        }
        setLaunchedInstanceId(result.instanceId);
        setInstanceStatus(`${definition.name}: Running`);
        setOperationStatus("Graph launched.");
        setLaunchOpen(false);
        void refreshRunning();
      };

      const appendAssistBlock = (
        previous: string,
        spoken: string,
        summary: string,
      ): string => {
        const block = `> ${spoken}\n\n${summary}`;
        return previous.length > 0 ? `${previous}\n\n${block}` : block;
      };

      const applyAssistTurn = (
        result: CommandOutput<typeof graphsAssist>,
        spoken: string,
      ): void => {
        setAssistSessionId(result.sessionId);
        if (result.kind === "cancelled") {
          return;
        }
        if (result.kind === "question") {
          setPendingQuestion(result.question);
          setAssistResponse((previous) =>
            appendAssistBlock(previous, spoken, result.summary),
          );
          setAssistPrompt("");
          return;
        }
        const wasNew = isNewDefinition();
        selectDefinition(result.definition, wasNew);
        setDirty(true);
        setPendingQuestion(undefined);
        setAssistResponse((previous) =>
          appendAssistBlock(previous, spoken, result.summary),
        );
        setAssistPrompt("");
        setOperationStatus("AI Assist updated the canvas.");
      };

      const sendAssist = async (promptOverride?: string): Promise<void> => {
        const prompt = (promptOverride ?? assistPrompt()).trim();
        if (!prompt || assistLoading() || pendingQuestion() !== undefined) {
          return;
        }
        setAssistLoading(true);
        setAssistError(undefined);
        try {
          const current = draft();
          const sessionId = assistSessionId();
          const result = await context.bus.invoke(graphsAssist, {
            kind: "prompt",
            prompt,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(current !== undefined ? { current } : {}),
          });
          if (!active) {
            return;
          }
          applyAssistTurn(result, prompt);
        } catch (failure) {
          if (active) {
            setAssistError(describeError(failure));
          }
        } finally {
          if (active) {
            setAssistLoading(false);
          }
        }
      };

      const answerAssist = async (answer: {
        readonly text?: string;
        readonly choiceIds?: readonly string[];
      }): Promise<void> => {
        const sessionId = assistSessionId();
        const question = pendingQuestion();
        if (sessionId === undefined || question === undefined || assistLoading()) {
          return;
        }
        const labels: string[] = [];
        if (answer.choiceIds !== undefined) {
          for (const id of answer.choiceIds) {
            const choice = question.choices.find((item) => item.id === id);
            if (choice !== undefined) {
              labels.push(choice.label);
            }
          }
        }
        const trimmed = answer.text?.trim();
        const spokenParts: string[] = [];
        if (labels.length > 0) {
          spokenParts.push(labels.join(", "));
        }
        if (trimmed !== undefined && trimmed.length > 0) {
          spokenParts.push(trimmed);
        }
        const spoken = spokenParts.join("\n");
        setAssistLoading(true);
        setAssistError(undefined);
        try {
          const current = draft();
          const result = await context.bus.invoke(graphsAssist, {
            kind: "answer",
            sessionId,
            questionId: question.id,
            ...(trimmed !== undefined && trimmed.length > 0
              ? { text: trimmed }
              : {}),
            ...(answer.choiceIds !== undefined && answer.choiceIds.length > 0
              ? { choiceIds: [...answer.choiceIds] }
              : {}),
            ...(current !== undefined ? { current } : {}),
          });
          if (!active) {
            return;
          }
          applyAssistTurn(result, spoken);
        } catch (failure) {
          if (active) {
            setAssistError(describeError(failure));
          }
        } finally {
          if (active) {
            setAssistLoading(false);
          }
        }
      };

      const run = async (): Promise<void> => {
        if (running()) {
          return;
        }
        const candidate = prepareDefinition();
        if (!candidate) {
          return;
        }
        setRunning(true);
        setError(undefined);
        setOperationStatus("Saving before launch…");
        try {
          const saved = await context.bus.invoke(graphsSaveDefinition, {
            definition: candidate,
          });
          if (!active) {
            return;
          }
          const definition = cloneDefinition(saved.definition);
          setDraft(definition);
          setIsNewDefinition(false);
          setDirty(false);
          upsertDefinition(saved.definition);
          if (schemaHasProperties(definition.inputSchema)) {
            setLaunchInput(defaultValueFromSchema(definition.inputSchema));
            setLaunchOpen(true);
            setOperationStatus("Fill graph inputs to launch.");
            return;
          }
          await launchSaved(definition, {});
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
            setOperationStatus("Launch failed.");
          }
        } finally {
          if (active) {
            setRunning(false);
          }
        }
      };

      const confirmLaunch = async (): Promise<void> => {
        const definition = draft();
        if (!definition || running()) {
          return;
        }
        setRunning(true);
        setError(undefined);
        try {
          await launchSaved(definition, launchInput());
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
            setOperationStatus("Launch failed.");
          }
        } finally {
          if (active) {
            setRunning(false);
          }
        }
      };

      const selectAfterDiscardCheck = (
        definition: GraphDefinition,
        isNew = false,
      ): void => {
        if (
          dirty() &&
          !isNew &&
          !isNewDefinition() &&
          draft()?.id === definition.id
        ) {
          return;
        }
        const changesWouldBeLost = dirty();
        if (
          changesWouldBeLost &&
          !globalThis.confirm(
            "Discard your unsaved graph changes?",
          )
        ) {
          return;
        }
        selectDefinition(definition, isNew);
      };

      return (
        <section
          class="h-full min-h-0 overflow-hidden bg-[var(--panel)]"
          data-testid="graph-designer"
        >
          <div class="grid h-full min-h-0 grid-cols-[10rem_minmax(20rem,1fr)_12rem] lg:grid-cols-[14rem_minmax(28rem,1fr)_16rem]">
            <aside class="flex min-h-0 flex-col border-r border-[var(--border)] bg-[var(--panel-muted)]/45 p-2 lg:p-3">
              <Button
                type="button"
                class="w-full"
                onClick={() =>
                  selectAfterDiscardCheck(createDefaultGraph(), true)
                }
                data-testid="graph-create"
              >
                <Plus aria-hidden="true" size={16} />
                Create graph
              </Button>
              <div
                class="mt-3 grid min-h-0 gap-1 overflow-y-auto"
                data-testid="graph-list"
              >
                <Show
                  when={!loading()}
                  fallback={
                    <div class="flex items-center justify-center gap-2 px-3 py-6 text-xs text-[var(--text-muted)]">
                      <LoaderCircle
                        aria-hidden="true"
                        class="animate-spin"
                        size={15}
                      />
                      Loading graphs…
                    </div>
                  }
                >
                  <For
                    each={definitions()}
                    fallback={
                      <p class="px-3 py-6 text-center text-xs leading-5 text-[var(--text-subtle)]">
                        No saved graphs yet. Create one to start with a useful
                        three-step flow.
                      </p>
                    }
                  >
                    {(definition) => (
                      <button
                        type="button"
                        class="w-full rounded-xl px-3 py-2.5 text-left text-sm transition hover:bg-[var(--panel)]"
                        classList={{
                          "bg-[var(--panel)] text-[var(--accent)]":
                            draft()?.id === definition.id &&
                            !isNewDefinition(),
                        }}
                        onClick={() => selectAfterDiscardCheck(definition)}
                        data-testid={`graph-list-item-${definition.id}`}
                      >
                        <span class="block truncate font-medium">
                          {definition.name}
                        </span>
                        <span class="mt-1 block text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">
                          {definition.mode} · {definition.nodes.length} steps
                        </span>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            </aside>

            <main class="flex min-h-0 min-w-0 flex-col">
              <Show
                when={draft()}
                fallback={
                  <EmptyState
                    eyebrow="Build"
                    title="Build and test a workflow"
                    description="Create a graph or choose a saved definition. Launch live runs from the Graphs list. Chat can still start a graph too."
                    class="my-auto"
                  >
                    <Button
                      type="button"
                      class="mt-6"
                      onClick={() =>
                        selectDefinition(createDefaultGraph(), true)
                      }
                    >
                      <Plus aria-hidden="true" size={16} />
                      Create graph
                    </Button>
                  </EmptyState>
                }
              >
                {(current) => (
                  <>
                    <header class="border-b border-[var(--border)] px-3 py-3 lg:px-5">
                      <div class="flex flex-wrap items-start gap-2 lg:gap-3">
                        <div class="min-w-0 grow basis-36">
                          <TextField
                            value={current().name}
                            onChange={(name) => {
                              setDraft((definition) =>
                                definition ? { ...definition, name } : definition,
                              );
                              setDirty(true);
                            }}
                            class="min-w-0"
                            inputClass="border-0 bg-transparent px-0 py-0 text-lg font-semibold placeholder:text-[var(--text-subtle)] focus:border-0"
                            placeholder="Graph name"
                            aria-label="Graph name"
                            data-testid="graph-name"
                          />
                          <TextField
                            value={current().description ?? ""}
                            onChange={(description) => {
                              setDraft((definition) =>
                                definition
                                  ? { ...definition, description }
                                  : definition,
                              );
                              setDirty(true);
                            }}
                            class="mt-1"
                            inputClass="border-0 bg-transparent px-0 py-0 text-xs text-[var(--text-muted)] placeholder:text-[var(--text-subtle)] focus:border-0"
                            placeholder="Describe when this graph should be used"
                            aria-label="Graph description"
                            data-testid="graph-description"
                          />
                        </div>
                        <Select
                          value={current().mode}
                          aria-label="Mode"
                          class="w-36 shrink-0"
                          onChange={(mode) => {
                            if (mode !== "chat" && mode !== "background") {
                              return;
                            }
                            setDraft((definition) =>
                              definition ? { ...definition, mode } : definition,
                            );
                            setDirty(true);
                          }}
                          options={[
                            { value: "chat", label: "Chat" },
                            { value: "background", label: "Background" },
                          ]}
                          size="sm"
                        />
                        <div class="ml-auto flex flex-wrap justify-end gap-2">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={saving() || running() || assistLoading()}
                            onClick={() => setAssistOpen((open) => !open)}
                            data-testid="graph-assist-toggle"
                          >
                            <Sparkles aria-hidden="true" size={15} />
                            AI Assist
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={saving() || running()}
                            onClick={() => void save()}
                            data-testid="graph-save"
                          >
                            <Save aria-hidden="true" size={15} />
                            {saving() ? "Saving…" : "Save"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={saving() || running()}
                            onClick={() => void run()}
                            data-testid="graph-run"
                          >
                            <Play aria-hidden="true" size={15} />
                            {running() ? "Launching…" : "Run"}
                          </Button>
                        </div>
                      </div>
                    </header>

                    <div class="relative min-h-0 flex-1 bg-[#0b1120]">
                      <div
                        ref={(element) => {
                          initializeCanvas(element);
                        }}
                        class="h-full w-full"
                        aria-label="Graph canvas"
                        data-testid="graph-canvas"
                      />
                      <div class="pointer-events-none absolute bottom-3 left-3 rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-[10px] text-slate-400">
                        Drag a handle to connect · Click an arrow, then Delete
                        · Drag steps to arrange · Scroll to zoom
                      </div>
                    </div>
                    <Show when={assistOpen()}>
                      <AssistPanel
                        prompt={assistPrompt()}
                        loading={assistLoading()}
                        response={assistResponse()}
                        error={assistError()}
                        pendingQuestion={pendingQuestion()}
                        onPromptChange={setAssistPrompt}
                        onSend={(prompt) => void sendAssist(prompt)}
                        onAnswer={(answer) => void answerAssist(answer)}
                        onClose={() => setAssistOpen(false)}
                        onNewConversation={() => {
                          const sessionId = assistSessionId();
                          if (sessionId !== undefined) {
                            void context.bus.invoke(graphsAssist, {
                              kind: "cancel",
                              sessionId,
                            });
                          }
                          setAssistSessionId(undefined);
                          setPendingQuestion(undefined);
                          setAssistResponse("");
                          setAssistError(undefined);
                          setAssistPrompt("");
                        }}
                      />
                    </Show>

                    <footer class="border-t border-[var(--border)] bg-[var(--panel-muted)]/25 px-5 py-2.5">
                      <Show when={error()}>
                        {(message) => (
                          <p
                            class="mb-2 flex items-center gap-2 text-xs text-[var(--danger)]"
                            role="alert"
                          >
                            <CircleAlert aria-hidden="true" size={14} />
                            {message()}
                          </p>
                        )}
                      </Show>
                      <div
                        class="text-xs text-[var(--danger)]"
                        data-testid="graph-validation-errors"
                        role={validationErrors().length > 0 ? "alert" : undefined}
                      >
                        <For each={validationErrors()}>
                          {(message) => <p>{message}</p>}
                        </For>
                      </div>
                      <div class="flex items-center justify-between gap-4">
                        <p class="truncate text-xs text-[var(--text-muted)]">
                          {operationStatus() ||
                            (dirty() ? "Unsaved changes" : "Up to date")}
                        </p>
                        <p
                          class="truncate text-xs text-[var(--text-muted)]"
                          data-testid="graph-instance-status"
                        >
                          {instanceStatus()}
                        </p>
                      </div>
                    </footer>
                  </>
                )}
              </Show>
            </main>

            <aside class="min-h-0 overflow-y-auto border-l border-[var(--border)] bg-[var(--panel-muted)]/35 p-2 lg:p-4">
              <section>
                <div class="flex items-center gap-2">
                  <Plus
                    aria-hidden="true"
                    size={16}
                    class="text-[var(--accent)]"
                  />
                  <h3 class="text-sm font-semibold">Add step</h3>
                </div>
                <div class="mt-3 grid gap-2">
                  <Select
                    value={selectedKind()}
                    onChange={setSelectedKind}
                    groups={[
                      {
                        label: "Triggers",
                        options: paletteItems()
                          .filter(({ type }) => type === "trigger")
                          .map((item) => ({
                            value: item.kind,
                            label: item.label,
                          })),
                      },
                      {
                        label: "Tasks",
                        options: paletteItems()
                          .filter(({ type }) => type === "task")
                          .map((item) => ({
                            value: item.kind,
                            label: item.label,
                          })),
                      },
                      {
                        label: "Controls",
                        options: paletteItems()
                          .filter(({ type }) => type === "control")
                          .map((item) => ({
                            value: item.kind,
                            label: item.label,
                          })),
                      },
                    ]}
                    size="sm"
                    data-testid="graph-node-kind"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    class="w-full"
                    disabled={!draft()}
                    onClick={addNode}
                    data-testid="graph-add-node"
                  >
                    Add selected step
                  </Button>
                </div>
              </section>

              <section class="mt-5 border-t border-[var(--border)] pt-5">
                <div class="flex items-center gap-2">
                  <GitBranch
                    aria-hidden="true"
                    size={16}
                    class="text-[var(--accent)]"
                  />
                  <h3 class="text-sm font-semibold">Connect steps</h3>
                </div>
                <Select
                  class="mt-3"
                  label="Source"
                  value={edgeSource()}
                  onChange={setEdgeSource}
                  options={(draft()?.nodes ?? []).map((node) => ({
                    value: node.id,
                    label: node.id,
                  }))}
                  size="sm"
                />
                <Select
                  class="mt-2"
                  label="Target"
                  value={edgeTarget()}
                  onChange={setEdgeTarget}
                  options={(draft()?.nodes ?? []).map((node) => ({
                    value: node.id,
                    label: node.id,
                  }))}
                  size="sm"
                />
                <Show when={edgeSourceNode()?.kind === "branch"}>
                  <Select
                    class="mt-2"
                    label="Branch outcome"
                    value={edgeHandle()}
                    onChange={(value) => {
                      if (value === "true" || value === "false") {
                        setEdgeHandle(value);
                      }
                    }}
                    options={[
                      { value: "true", label: "Condition is true" },
                      { value: "false", label: "Condition is false" },
                    ]}
                    size="sm"
                    data-testid="graph-edge-handle"
                  />
                </Show>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  class="mt-2 w-full"
                  disabled={!draft()}
                  onClick={addEdge}
                  data-testid="graph-add-edge"
                >
                  Add edge
                </Button>
                <div class="mt-3 grid gap-1.5">
                  <For each={draft()?.edges ?? []}>
                    {(edge) => (
                      <div class="flex items-center gap-2 rounded-lg border border-[var(--border)] px-2 py-1.5">
                        <span class="min-w-0 flex-1 truncate text-[10px] text-[var(--text-muted)]">
                          {edge.source}
                          {edge.sourceHandle
                            ? ` (${edge.sourceHandle})`
                            : ""}{" "}
                          → {edge.target}
                        </span>
                        <button
                          type="button"
                          class="rounded p-1 text-[var(--text-subtle)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                          aria-label={`Remove edge ${edge.source} to ${edge.target}`}
                          onClick={() => removeEdge(edge.id)}
                        >
                          <Trash2 aria-hidden="true" size={12} />
                        </button>
                      </div>
                    )}
                  </For>
                </div>
              </section>

              <section class="mt-5 border-t border-[var(--border)] pt-5">
                <div class="flex items-center gap-2">
                  <Workflow
                    aria-hidden="true"
                    size={16}
                    class="text-[var(--accent)]"
                  />
                  <h3 class="text-sm font-semibold">Steps</h3>
                </div>
                <p class="mt-1 text-[10px] leading-4 text-[var(--text-subtle)]">
                  Click a step or the canvas to edit it.
                </p>
                <div
                  class="mt-3 flex flex-wrap gap-1.5"
                  aria-label="Graph steps"
                >
                  <For each={draft()?.nodes ?? []}>
                    {(node) => (
                      <button
                        type="button"
                        class="rounded-lg border border-[var(--border)] px-2 py-1 text-[10px] text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                        classList={{
                          "border-[var(--accent)] text-[var(--accent)]":
                            selectedNodeId() === node.id,
                        }}
                        aria-pressed={selectedNodeId() === node.id}
                        onClick={() => setSelectedNode(node.id)}
                        data-testid={`graph-node-option-${node.id}`}
                      >
                        {node.id}
                      </button>
                    )}
                  </For>
                </div>
              </section>
              <Show when={draft()}>
                {(current) => (
                  <div class="mt-5 border-t border-[var(--border)] pt-5">
                    <Collapsible trigger="Graph inputs">
                      <p class="mt-1 text-[10px] leading-4 text-[var(--text-subtle)]">
                        Fields the consumer fills when this graph runs.
                      </p>
                      <div class="mt-2">
                        <SchemaCardEditor
                          schema={current().inputSchema}
                          onChange={(inputSchema) => {
                            setDraft((definition) =>
                              definition
                                ? { ...definition, inputSchema }
                                : definition,
                            );
                            setDirty(true);
                          }}
                          testId="graph-input-schema"
                        />
                      </div>
                    </Collapsible>
                    <Collapsible class="mt-3" trigger="Graph variables">
                      <p class="mt-1 text-[10px] leading-4 text-[var(--text-subtle)]">
                        Types for values this graph stores while it runs.
                      </p>
                      <div class="mt-2">
                        <SchemaCardEditor
                          schema={current().variablesSchema}
                          onChange={(variablesSchema) => {
                            setDraft((definition) =>
                              definition
                                ? { ...definition, variablesSchema }
                                : definition,
                            );
                            setDirty(true);
                          }}
                          testId="graph-variables-schema"
                        />
                      </div>
                    </Collapsible>
                  </div>
                )}
              </Show>
            </aside>
          </div>
          <Show when={selectedNode()}>
            {(node) => (
              <Dialog
                open
                onOpenChange={(open) => {
                  if (!open) {
                    setSelectedNode();
                  }
                }}
                title={formatKind(node().kind)}
                description={`${node().id} · ${node().type}`}
                class="max-w-2xl"
                data-testid="graph-node-inspector"
              >
                <div class="mt-4 max-h-[min(36rem,70vh)] overflow-y-auto">
                  <NodeInspector
                    node={node()}
                    configText={configText()}
                    configError={configError() ?? ""}
                    catalog={inspectorCatalog()}
                    onConfigObject={patchSelectedConfig}
                    onConfigText={updateConfig}
                  />
                </div>
                <div class="mt-4 flex justify-between gap-2">
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    onClick={removeSelectedNode}
                  >
                    <Trash2 aria-hidden="true" size={14} />
                    Remove step
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSelectedNode()}
                  >
                    Done
                  </Button>
                </div>
              </Dialog>
            )}
          </Show>
          <Portal>
            <Show when={launchOpen() && draft()}>
              <LaunchDialog
                schema={draft()?.inputSchema ?? {}}
                value={launchInput()}
                onChange={setLaunchInput}
                onCancel={() => setLaunchOpen(false)}
                onLaunch={() => void confirmLaunch()}
                launching={running()}
              />
            </Show>
          </Portal>
        </section>
      );
    };

    const RunningGraphs: Component = () => {
      const [instances, setInstances] =
        createSignal<readonly GraphInstance[]>([]);
      const [loading, setLoading] = createSignal(true);
      const [error, setError] = createSignal<string>();
      const subscriptions: Disposable[] = [];
      let active = true;

      const refresh = async (): Promise<void> => {
        try {
          const result = await context.bus.invoke(graphsListRunning, {});
          if (active) {
            setInstances(
              [...result.instances].sort((left, right) =>
                right.updatedAt.localeCompare(left.updatedAt),
              ),
            );
            setError(undefined);
          }
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
          }
        } finally {
          if (active) {
            setLoading(false);
          }
        }
      };

      const track = async (
        subscription: Promise<Disposable>,
      ): Promise<void> => {
        const disposable = await subscription;
        if (active) {
          subscriptions.push(disposable);
        } else {
          await disposable.dispose();
        }
      };

      onMount(() => {
        for (const event of [
          graphInstanceStarted,
          graphInstanceUpdated,
          graphInstanceCompleted,
          graphInstanceFailed,
          graphStepCompleted,
        ] as const) {
          void track(context.bus.on(event, () => refresh()));
        }
        void refresh();
      });

      onCleanup(() => {
        active = false;
        for (const subscription of subscriptions) {
          void subscription.dispose();
        }
      });

      return (
        <Panel data-testid="flightdeck-running-graphs">
          <div class="flex items-start justify-between gap-4">
            <div class="flex items-center gap-3">
              <div class="rounded-xl bg-[var(--accent)]/10 p-2 text-[var(--accent)]">
                <Activity aria-hidden="true" size={19} />
              </div>
              <div>
                <p class="text-sm font-semibold">Running graphs</p>
                <p class="text-xs text-[var(--text-muted)]">
                  <span data-testid="flightdeck-graph-count">
                    {instances().length}
                  </span>{" "}
                  running or waiting
                </p>
              </div>
            </div>
            <Show when={loading()}>
              <LoaderCircle
                aria-label="Loading running graphs"
                class="animate-spin text-[var(--text-subtle)]"
                size={16}
              />
            </Show>
          </div>
          <Show when={error()}>
            {(message) => (
              <p class="mt-4 text-xs text-[var(--danger)]" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <Show when={!loading() && !error() && instances().length === 0}>
            <p class="mt-4 border-t border-[var(--border)] pt-4 text-xs text-[var(--text-subtle)]">
              No graphs are running. Launch one from Graphs or chat.
            </p>
          </Show>
          <For each={instances()}>
            {(instance) => (
              <div class="mt-3 flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--background)] px-3 py-2.5">
                <div class="min-w-0">
                  <p class="truncate text-xs font-semibold">
                    {instance.graphName}
                  </p>
                  <p class="mt-1 truncate font-mono text-[10px] text-[var(--text-subtle)]">
                    {instance.id}
                  </p>
                </div>
                <span
                  class="shrink-0 rounded-full px-2 py-1 text-[10px] font-medium"
                  classList={{
                    "bg-[var(--accent)]/10 text-[var(--accent)]":
                      instance.status === "running",
                    "bg-amber-500/10 text-amber-300":
                      instance.status === "waiting",
                  }}
                >
                  {statusLabel(instance.status)}
                </span>
              </div>
            )}
          </For>
        </Panel>
      );
    };

    const GraphSettings: Component = () => {
      const [definitions, setDefinitions] =
        createSignal<readonly GraphDefinition[]>([]);
      const [deleteCandidate, setDeleteCandidate] =
        createSignal<GraphDefinition>();
      const [loading, setLoading] = createSignal(true);
      const [deleting, setDeleting] = createSignal(false);
      const [error, setError] = createSignal<string>();
      const subscriptions: Disposable[] = [];
      let active = true;
      let deleteTrigger: HTMLButtonElement | undefined;
      let deleteCancelButton: HTMLButtonElement | undefined;
      let deleteConfirmButton: HTMLButtonElement | undefined;
      let settingsRoot: HTMLElement | undefined;

      const closeDeleteDialog = (restoreFocus = true): void => {
        setDeleteCandidate(undefined);
        if (restoreFocus) {
          queueMicrotask(() => deleteTrigger?.focus());
        } else {
          queueMicrotask(() => settingsRoot?.focus());
        }
      };

      createEffect(() => {
        if (deleteCandidate()) {
          queueMicrotask(() => deleteCancelButton?.focus());
        }
      });

      const refresh = async (): Promise<void> => {
        try {
          const result = await context.bus.invoke(graphsListDefinitions, {});
          if (active) {
            setDefinitions(sortDefinitions(result.definitions));
            setError(undefined);
          }
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
          }
        } finally {
          if (active) {
            setLoading(false);
          }
        }
      };

      const track = async (
        subscription: Promise<Disposable>,
      ): Promise<void> => {
        const disposable = await subscription;
        if (active) {
          subscriptions.push(disposable);
        } else {
          await disposable.dispose();
        }
      };

      onMount(() => {
        void track(context.bus.on(graphDefinitionSaved, () => refresh()));
        void track(
          context.bus.on(graphDefinitionDeleted, ({ graphId }) => {
            if (deleteCandidate()?.id === graphId) {
              setDeleteCandidate(undefined);
            }
            void refresh();
          }),
        );
        void refresh();
      });

      onCleanup(() => {
        active = false;
        for (const subscription of subscriptions) {
          void subscription.dispose();
        }
      });

      const deleteDefinition = async (
        definition: GraphDefinition,
      ): Promise<void> => {
        if (deleting()) {
          return;
        }
        setDeleting(true);
        setError(undefined);
        try {
          await context.bus.invoke(graphsDeleteDefinition, {
            graphId: definition.id,
          });
          if (active) {
            closeDeleteDialog(false);
            await refresh();
          }
        } catch (failure) {
          if (active) {
            setError(describeError(failure));
          }
        } finally {
          if (active) {
            setDeleting(false);
          }
        }
      };

      return (
        <section
          ref={(element) => {
            settingsRoot = element;
          }}
          tabIndex={-1}
          data-testid="graphs-settings-page"
        >
          <div class="flex items-start gap-4">
            <div class="rounded-xl bg-[var(--accent)]/10 p-2.5 text-[var(--accent)]">
              <Workflow aria-hidden="true" size={20} />
            </div>
            <div>
              <p class="text-xs font-semibold uppercase tracking-[0.2em] text-[var(--accent)]">
                Graph library
              </p>
              <h3 class="mt-2 text-xl font-semibold">Saved graph definitions</h3>
              <p class="mt-2 text-sm leading-6 text-[var(--text-muted)]">
                Review reusable workflows. Deleting a definition is permanent,
                but existing run history remains inspectable.
              </p>
            </div>
          </div>

          <Show when={loading()}>
            <div class="mt-6 flex items-center gap-2 text-sm text-[var(--text-muted)]">
              <LoaderCircle
                aria-hidden="true"
                class="animate-spin"
                size={16}
              />
              Loading graph definitions…
            </div>
          </Show>
          <Show when={error()}>
            {(message) => (
              <p class="mt-5 text-sm text-[var(--danger)]" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <Show when={!loading() && !error() && definitions().length === 0}>
            <Panel class="mt-6">
              <p class="text-sm font-semibold">No graph definitions</p>
              <p class="mt-2 text-xs leading-5 text-[var(--text-muted)]">
                Create your first graph in the Graphs workspace.
              </p>
            </Panel>
          </Show>
          <div class="mt-6 grid gap-3">
            <For each={definitions()}>
              {(definition) => (
                <div class="flex items-center gap-4 rounded-2xl border border-[var(--border)] bg-[var(--panel-muted)]/35 p-4">
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-sm font-semibold">
                      {definition.name}
                    </p>
                    <p class="mt-1 truncate text-xs text-[var(--text-muted)]">
                      {definition.description || "No description"}
                    </p>
                    <p class="mt-2 text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">
                      {definition.id} · v{definition.version} ·{" "}
                      {definition.nodes.length} steps
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    onClick={(event) => {
                      deleteTrigger = event.currentTarget;
                      setDeleteCandidate(definition);
                    }}
                    data-testid={`graph-delete-${definition.id}`}
                  >
                    <Trash2 aria-hidden="true" size={14} />
                    Delete
                  </Button>
                </div>
              )}
            </For>
          </div>

          <Portal>
            <Show keyed when={deleteCandidate()}>
              {(candidate) => (
                <div
                  class="fixed inset-0 z-50 grid place-items-center bg-black/65 p-5 backdrop-blur-sm"
                  role="alertdialog"
                  aria-modal="true"
                  aria-labelledby="graph-delete-title"
                  aria-describedby="graph-delete-description"
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !deleting()) {
                      event.preventDefault();
                      closeDeleteDialog();
                      return;
                    }
                    if (event.key !== "Tab") {
                      return;
                    }
                    if (
                      event.shiftKey &&
                      globalThis.document.activeElement === deleteCancelButton
                    ) {
                      event.preventDefault();
                      deleteConfirmButton?.focus();
                    } else if (
                      !event.shiftKey &&
                      globalThis.document.activeElement === deleteConfirmButton
                    ) {
                      event.preventDefault();
                      deleteCancelButton?.focus();
                    }
                  }}
                >
                  <Panel class="w-full max-w-md">
                    <p class="text-xs font-semibold uppercase tracking-[0.2em] text-[var(--danger)]">
                      Delete graph
                    </p>
                    <h3
                      id="graph-delete-title"
                      class="mt-2 text-xl font-semibold"
                    >
                      Delete “{candidate.name}”?
                    </h3>
                    <p
                      id="graph-delete-description"
                      class="mt-3 text-sm leading-6 text-[var(--text-muted)]"
                    >
                      This permanently removes the saved definition. Existing
                      instance history is not deleted.
                    </p>
                    <div class="mt-6 flex justify-end gap-3">
                      <Button
                        ref={(element) => {
                          deleteCancelButton = element;
                        }}
                        type="button"
                        variant="secondary"
                        disabled={deleting()}
                        onClick={() => closeDeleteDialog()}
                        data-testid="graph-delete-cancel"
                      >
                        Keep graph
                      </Button>
                      <Button
                        ref={(element) => {
                          deleteConfirmButton = element;
                        }}
                        type="button"
                        variant="danger"
                        disabled={deleting()}
                        onClick={() => void deleteDefinition(candidate)}
                        data-testid="graph-delete-confirm"
                      >
                        {deleting() ? "Deleting…" : "Delete graph"}
                      </Button>
                    </div>
                  </Panel>
                </div>
              )}
            </Show>
          </Portal>
        </section>
      );
    };

    const [graphSurface, setGraphSurface] = createSignal<"ops" | "builder">(
      "ops",
    );
    const [builderEntry, setBuilderEntry] = createSignal<"new" | string>(
      "new",
    );
    const Operations = createGraphOperations(context, {
      onBuild: () => {
        setBuilderEntry("new");
        setGraphSurface("builder");
      },
      onEdit: (graphId) => {
        setBuilderEntry(graphId);
        setGraphSurface("builder");
      },
    });
    const GraphsWorkspace: Component = () => (
      <Show
        when={graphSurface() === "builder"}
        fallback={<Operations />}
      >
        <div class="flex h-full min-h-0 flex-col">
          <div class="flex items-center gap-3 border-b border-[var(--border)] px-3 py-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setGraphSurface("ops")}
              data-testid="graph-builder-back"
            >
              Back
            </Button>
            <p class="text-sm font-medium">Build</p>
          </div>
          <div class="min-h-0 flex-1">
            <GraphDesigner entry={builderEntry()} />
          </div>
        </div>
      </Show>
    );
    const workspace = context.ui.registerWorkspaceView({
      id: "borg.graphs.operations",
      label: "Graphs",
      order: 20,
      placement: "primary",
      component: GraphsWorkspace,
    });
    const widget = context.ui.registerFlightDeckWidget({
      id: "borg.graphs.running",
      label: "Running graphs",
      order: 30,
      placement: "primary",
      component: RunningGraphs,
    });
    const settings = context.ui.registerSettingsPage({
      id: "borg.graphs.settings",
      label: "Graphs",
      order: 40,
      placement: "primary",
      component: GraphSettings,
    });

    return {
      dispose: async () => {
        await settings.dispose();
        await widget.dispose();
        await workspace.dispose();
      },
    };
  },
});
