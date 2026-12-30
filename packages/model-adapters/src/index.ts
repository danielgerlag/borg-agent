import {
  UnsupportedModelInputError,
  type ModelCompletionRequest,
  type ModelMessage,
  z,
} from "@borg-agent/plugin-sdk";

/** Flatten text-only roles, failing before dispatch instead of dropping unsupported parts. */
export function textContent(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => {
    if (part.type !== "text") throw new UnsupportedModelInputError(part.type);
    return part.text;
  }).join("");
}

interface ChatOptions {
  readonly providerId: string;
  readonly alias: (id: string) => string;
  readonly tokenField?: "max_tokens" | "max_completion_tokens";
  readonly defaultMaxTokens?: number;
  readonly stream?: boolean;
}

function chatMessage(message: ModelMessage, alias: ChatOptions["alias"]) {
  if (message.reasoning?.length) throw new UnsupportedModelInputError("reasoning");
  if (message.role === "user" && typeof message.content !== "string") {
    return {
      role: "user",
      content: message.content.map((part) => {
        if (part.type === "file") throw new UnsupportedModelInputError("file");
        if (part.type === "text") return part;
        return {
          type: "image_url",
          image_url: { url: `data:${part.mediaType};base64,${part.data}` },
        };
      }),
    };
  }

  const content = textContent(message);
  if (message.role === "assistant") {
    const toolCalls = message.toolCalls?.map((call) => ({
      id: call.id,
      type: "function",
      function: {
        name: alias(call.name),
        arguments: JSON.stringify(call.input ?? {}),
      },
    }));
    return {
      role: "assistant",
      content: content.trim().length > 0 ? content : null,
      ...(toolCalls?.length && { tool_calls: toolCalls }),
    };
  }
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId ?? "", content };
  }
  return { role: message.role, content };
}

// Never merge arbitrary provider options into authenticated HTTP requests.
const chatOptions = z.object({ seed: z.number().int().optional() }).strict();

export function chatCompletionsRequest(
  request: ModelCompletionRequest,
  options: ChatOptions,
): Record<string, unknown> {
  const extra = chatOptions.safeParse(request.providerOptions?.[options.providerId] ?? {});
  if (!extra.success) throw new UnsupportedModelInputError("providerOptions");
  const generation = request.generation;
  const maxTokens = generation?.maxTokens ?? options.defaultMaxTokens;
  const body: Record<string, unknown> = {
    model: request.modelId,
    ...(options.stream && { stream: true, stream_options: { include_usage: true } }),
    ...(generation?.temperature !== undefined && { temperature: generation.temperature }),
    ...(generation?.topP !== undefined && { top_p: generation.topP }),
    ...(maxTokens !== undefined && { [options.tokenField ?? "max_tokens"]: maxTokens }),
    ...extra.data,
    messages: request.messages.map((message) => chatMessage(message, options.alias)),
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: options.alias(tool.id),
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
  }
  return body;
}
export { ModelStreamBudget, readBoundedJson, type SseFrame } from "./stream";
