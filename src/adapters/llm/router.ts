// Picks the LLM adapter from the verified tenant's config (T-049, D-08): openai and openrouter go to the
// OpenAI-compatible adapter, anthropic and gemini to their own. The provider never comes from the request.
import type { LlmPort, LlmRequest, LlmResponse } from "../../ports/services.js";
import type { TenantConfig } from "../../tenancy/config.js";
import type { TenantContext } from "../../tenancy/context.js";

export class LlmRouter implements LlmPort {
  constructor(
    private readonly llmConfigFor: (context: TenantContext) => Promise<TenantConfig["llm"]>,
    private readonly adapters: Readonly<Record<TenantConfig["llm"]["provider"], LlmPort>>,
  ) {}

  async propose(context: TenantContext, request: LlmRequest): Promise<LlmResponse> {
    const provider = (await this.llmConfigFor(context)).provider;
    return await this.adapters[provider].propose(context, request);
  }
}
