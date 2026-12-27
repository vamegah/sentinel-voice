// R-20: the shared SessionStorePort contract against the in-memory store (offline).
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { InMemorySessionStore, SessionBacking } from "../../src/adapters/session/in-memory.js";
import { issueTenantContext } from "../../src/tenancy/context.js";
import { sessionStoreContract } from "../shared/session-store-contract.js";

const correlationId = "0f1e2d3c-4b5a-4968-8776-655443322110";

sessionStoreContract("InMemorySessionStore", {
  create: () => {
    const backing = new SessionBacking();
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    return Promise.resolve({ a: new InMemorySessionStore(backing, clock), b: new InMemorySessionStore(backing, clock), clock });
  },
  tenantA: issueTenantContext({ tenantId: "6f1c2a9e-0b7d-4c3e-9a51-2d8e4f6a7b10", tenantRef: "tok_TENANTA000000000001", region: "US", correlationId }),
  tenantB: issueTenantContext({ tenantId: "7a2d3b0f-1c8e-4d4f-8b62-3e9f5a7b8c21", tenantRef: "tok_TENANTB000000000002", region: "EU", correlationId }),
});
