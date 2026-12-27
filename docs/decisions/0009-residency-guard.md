# 0009 Residency guard for calls (T-046)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to E as recommended).
## Context
Requirements 6 asks for tenant-pinned LLM and storage regions (US, EU, APAC) and no cross-region data flow without explicit tenant opt-in. D-07 maps regions and blocks cross-region flows unless the tenant opts in, and forbids claiming end-to-end residency. The tenant config already had `region` and `cross_region_opt_in`, but nothing read the opt-in. Provider facts are in INT-37.
## Decision
- **Rule** (`src/tenancy/region.ts`): a data flow is allowed when its region equals the tenant's region or the tenant opted in. A flow whose region is not documented counts as cross-region.
- **A. Processing region:** `SENTINEL_DEPLOYMENT_REGION` (US, EU or APAC; default US) states where this deployment runs. At admission, before any counter or TwiML, a call whose processing or LLM flow is denied gets the unbilled `<Reject reason="busy"/>` and is audited as `call_rejected` with `residency_blocked`.
- **B. LLM region:** new optional tenant field `llm.regional_endpoint` (default false, OpenAI only). When true, requests go to `us.api.openai.com`, `eu.api.openai.com` or `au.api.openai.com` for US, EU or APAC, and that flow counts as in-region. Otherwise OpenAI's global endpoint and OpenRouter have no stated region. The LLM adapter checks again before each request and sends nothing if the flow is denied.
- **C. Demo tenant:** `cross_region_opt_in: true` in the seed, because OpenRouter documents no processing region. The demo makes no residency claim.
- **D. Ticketing and notifier endpoints** are systems the tenant configures itself and are not checked.
- **E. Twilio region** stays a label (US1, IE1, AU1). The app cannot see which region a tenant's Twilio account uses, and Conversation Relay and TAC support outside US1 is unverified (INT-18).
- Sealed audit segments already go only to the tenant's own region (decision 0008).
## Alternatives considered
- Treating unknown regions as allowed for US tenants: no source supports it.
- Rejecting the LLM flow mid-call only: the call would start and then fail; checking at admission refuses it before it is answered.
## Consequences
- A tenant outside the deployment's region needs its own regional deployment or an explicit opt-in.
- `llm.regional_endpoint` works only with a key from an OpenAI project created in that region by an eligible organization, and only for models that support it (INT-37). Neither is checked by the app.
- This is a configuration guard, not proof of residency: the providers' internal processing is outside what it can see (D-07).
