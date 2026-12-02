import Anthropic from "@anthropic-ai/sdk";

/** Token usage for one model call, as reported by the API (or estimated in offline mode). */
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export interface ModelRequest {
  system: string;
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ModelTurn {
  /** Content to append to the history verbatim (keeps thinking/tool_use blocks intact). */
  assistantContent: Anthropic.ContentBlockParam[];
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
  usage: Usage;
  /** "api" when numbers come from the API response, "estimated" for the offline mock. */
  usageSource: "api" | "estimated";
}

/** The only thing the agent loop knows about a model. Live and mock implementations plug in here. */
export interface ModelClient {
  readonly id: string;
  next(req: ModelRequest): Promise<ModelTurn>;
}

export class AnthropicModel implements ModelClient {
  private readonly client: Anthropic;

  constructor(
    readonly id: string,
    client?: Anthropic,
    private readonly maxTokens = 4096,
  ) {
    // The zero-arg constructor resolves ANTHROPIC_API_KEY (or an `ant auth login` profile).
    this.client = client ?? new Anthropic();
  }

  async next(req: ModelRequest): Promise<ModelTurn> {
    const response = await this.client.messages.create({
      model: this.id,
      max_tokens: this.maxTokens,
      // System prompt and tool list are static per tenant, so mark them cacheable.
      // (Prefixes below the model's minimum cacheable length are simply not cached.)
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      tools: req.tools,
      messages: req.messages,
    });

    const toolCalls: ToolCall[] = [];
    const texts: string[] = [];
    for (const block of response.content) {
      if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
      else if (block.type === "text") texts.push(block.text);
    }

    return {
      assistantContent: response.content as unknown as Anthropic.ContentBlockParam[],
      text: texts.join("\n").trim(),
      toolCalls,
      stopReason: response.stop_reason ?? "unknown",
      usage: {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
        cache_read_input_tokens: response.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: response.usage.cache_creation_input_tokens ?? 0,
      },
      usageSource: "api",
    };
  }
}
