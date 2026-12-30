import type { PluginStore, StoreTransactionOperation } from "@borg-agent/plugin-sdk";
import {
  graphPageSchema,
  graphSummarySchema,
  type GraphInstance,
  type GraphPage,
  type GraphSummary,
} from "./contract";

export function archiveKey(instanceId: string): string {
  return `archive/${instanceId}`;
}

function prefix(graphId?: string): string {
  return graphId ? `summaries/graph/${graphId}/` : "summaries/all/";
}

const summaryFields = graphSummarySchema.strip();

export function summarize(instance: GraphInstance): GraphSummary {
  return summaryFields.parse(instance);
}

export function summaryWrites(instance: GraphInstance): StoreTransactionOperation[] {
  // Reverse chronological order without mutable offsets. Equal timestamps
  // sort by immutable run ID and updating status never moves a run.
  const time = String(Number.MAX_SAFE_INTEGER - Date.parse(instance.createdAt)).padStart(16, "0");
  const cursor = `${time}_${instance.id}`;
  const { sessionId, completedAt, ...fields } = summarize(instance);
  const value = {
    ...fields,
    ...(sessionId ? { sessionId } : {}),
    ...(completedAt ? { completedAt } : {}),
  };
  return [prefix(), prefix(instance.graphId)].map((index) => ({
    type: "set",
    key: index + cursor,
    value,
  }));
}

export async function readPage(store: PluginStore, page: GraphPage) {
  const { graphId, cursor, limit = 25 } = graphPageSchema.parse(page);
  const index = prefix(graphId);
  const rows = await store.list(index, {
    limit: limit + 1,
    ...(cursor ? { after: index + cursor } : {}),
  });
  return {
    instances: rows.slice(0, limit).map(({ value }) => graphSummarySchema.parse(value)),
    ...(rows.length > limit ? { nextCursor: rows[limit - 1]!.key.slice(index.length) } : {}),
  };
}
