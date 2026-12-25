// STUB NotifierPort for the M2 live calls. The real responder notifier (SMS or call to the on-call number)
// is M3 (src/adapters/notifier/). This one only writes a log record with codes and IDs, so an alert that
// would be sent is visible to the operator. It does not reach any responder: label it STUB wherever shown.
import type { Logger } from "../observability/log.js";
import type { NotifierPort, ResponderNotice } from "../ports/services.js";
import type { TenantContext } from "../tenancy/context.js";

export class LogOnlyNotifier implements NotifierPort {
  constructor(private readonly logger: Logger) {}

  notifyResponder(context: TenantContext, notice: ResponderNotice): Promise<void> {
    this.logger.child({ correlationId: notice.correlationId, fields: { tenant_ref: context.tenantRef } }).warn("notifier.stub_alert", {
      reason_code: notice.reasonCode,
      severity_level: notice.severityLevel,
    });
    return Promise.resolve();
  }
}
