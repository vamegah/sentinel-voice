// Region mapping and residency guard (T-046; requirements 6 Data Residency; design RegionPort; D-07;
// decision 0009). Pure: no I/O.
// Rule: a data flow is allowed when it stays in the tenant's region, or when the tenant opted in to
// cross-region flows (cross_region_opt_in). A flow whose region is not documented counts as cross-region.
// Flows checked for a call: processing (where this deployment runs) and the LLM endpoint. Sealed audit
// segments already go only to the tenant's own region (src/persistence/seal.ts). Ticketing and notifier
// endpoints are systems the tenant configures itself and are not checked (decision 0009).
// No end-to-end residency is claimed (D-07): Twilio's handling per region (INT-18) and providers' internal
// processing are outside what this guard can see.
import type { Region, TenantConfig } from "./config.js";

export type FlowRegion = Region | "unknown";
export type FlowKind = "processing" | "llm" | "audit_seal";

export interface DataFlow {
  readonly kind: FlowKind;
  readonly region: FlowRegion;
}

export type ResidencyDecision = { readonly allowed: true } | { readonly allowed: false; readonly flow: FlowKind; readonly flowRegion: FlowRegion };

/** OpenAI global endpoint: no processing region is stated for it (INT-37). */
export const OPENAI_GLOBAL_BASE_URL = "https://api.openai.com/v1";
/** Anthropic Messages API base (T-049, INT-39). */
export const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
/** Gemini Interactions API base (T-049, INT-39). */
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
/** OpenRouter's OpenAI-compatible API (decision 0005, INT-32). No processing region is documented (INT-37). */
export const OPENROUTER_GLOBAL_BASE_URL = "https://openrouter.ai/api/v1";
/**
 * OpenAI regional domains with regional storage and processing (INT-37). They work only with an API key from a
 * project created in that region by an eligible organization, and only for models that support it.
 */
export const OPENAI_REGIONAL_BASE_URLS: Readonly<Record<Region, string>> = {
  US: "https://us.api.openai.com/v1",
  EU: "https://eu.api.openai.com/v1",
  APAC: "https://au.api.openai.com/v1",
};

export interface LlmEndpoint {
  readonly baseUrl: string;
  readonly region: FlowRegion;
}

/** The endpoint a tenant's LLM requests go to and its region. Unknown for providers without a stated region. */
export function llmEndpointFor(llm: TenantConfig["llm"], tenantRegion: Region): LlmEndpoint {
  if (llm.provider === "openai") {
    return llm.regional_endpoint ? { baseUrl: OPENAI_REGIONAL_BASE_URLS[tenantRegion], region: tenantRegion } : { baseUrl: OPENAI_GLOBAL_BASE_URL, region: "unknown" };
  }
  if (llm.provider === "openrouter") return { baseUrl: OPENROUTER_GLOBAL_BASE_URL, region: "unknown" };
  // T-049 (INT-39): no processing region is stated for these endpoints in the pages read.
  if (llm.provider === "anthropic") return { baseUrl: ANTHROPIC_BASE_URL, region: "unknown" };
  return { baseUrl: GEMINI_BASE_URL, region: "unknown" };
}

export type ResidencySettings = Pick<TenantConfig, "region" | "cross_region_opt_in">;

/** Decides one flow. */
export function flowAllowed(tenant: ResidencySettings, flow: DataFlow): boolean {
  return flow.region === tenant.region || tenant.cross_region_opt_in;
}

/** Decides a list of flows; the first denied flow is reported. */
export function decideResidency(tenant: ResidencySettings, flows: readonly DataFlow[]): ResidencyDecision {
  for (const flow of flows) {
    if (!flowAllowed(tenant, flow)) return { allowed: false, flow: flow.kind, flowRegion: flow.region };
  }
  return { allowed: true };
}

/** The flows a call for this tenant would start on a deployment running in deploymentRegion. */
export function callFlows(tenant: Pick<TenantConfig, "region" | "llm">, deploymentRegion: Region): readonly DataFlow[] {
  return [
    { kind: "processing", region: deploymentRegion },
    { kind: "llm", region: llmEndpointFor(tenant.llm, tenant.region).region },
  ];
}

/** Residency decision for a new call (checked at admission, before any TwiML). */
export function decideCallResidency(tenant: TenantConfig, deploymentRegion: Region): ResidencyDecision {
  return decideResidency(tenant, callFlows(tenant, deploymentRegion));
}
