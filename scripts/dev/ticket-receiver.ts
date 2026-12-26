// Local ticket and responder-notice receiver for the live calls (decision 0005 item 7; notices T-041). A real HTTP endpoint for the webhook
// ticketing adapter, on this machine only; it is not a customer system of record.
//   npm run tickets:local      listens on 127.0.0.1:8787, path /tickets
// For each POST it checks X-Sentinel-Signature (HMAC-SHA256 with SENTINEL_SECRET_DEMO_TICKET_KEY), validates
// the body against contracts/schemas/ticket-webhook.schema.json, answers a repeated Idempotency-Key with the
// same reference, and prints one line: reference, severity, escalated flag and report ID. Incident text is
// not printed. Tickets are kept in memory only.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";

export interface ReceivedTicket {
  readonly reference: string;
  readonly body: Record<string, unknown>;
}

export interface TicketReceiver {
  readonly tickets: ReadonlyMap<string, ReceivedTicket>;
  /** Responder notices by notice ID (path /notices). */
  readonly notices: ReadonlyMap<string, Record<string, unknown>>;
  handle(request: { method: string; path: string; headers: Record<string, string | undefined>; body: string }): { status: number; body: string };
}

function signatureMatches(key: string, body: string, header: string | undefined): boolean {
  if (header === undefined || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", key).update(body, "utf8").digest("hex"), "utf8");
  const given = Buffer.from(header.slice("sha256=".length), "utf8");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function createTicketReceiver(key: string, rootDirectory: string, print: (line: string) => void = () => undefined): TicketReceiver {
  if (key.length < 16) throw new RangeError("ticket key must be at least 16 characters");
  const schema = JSON.parse(readFileSync(join(rootDirectory, "contracts", "schemas", "ticket-webhook.schema.json"), "utf8")) as Record<string, unknown>;
  const ajv = new Ajv2020({ strict: false });
  const valid = ajv.compile(schema);
  const validNotice = ajv.compile(JSON.parse(readFileSync(join(rootDirectory, "contracts", "schemas", "responder-notice.schema.json"), "utf8")) as Record<string, unknown>);
  const tickets = new Map<string, ReceivedTicket>();
  const notices = new Map<string, Record<string, unknown>>();
  return {
    tickets,
    notices,
    handle(request) {
      if (request.method !== "POST" || (request.path !== "/tickets" && request.path !== "/notices")) return { status: 404, body: "{}" };
      if (!signatureMatches(key, request.body, request.headers["x-sentinel-signature"])) return { status: 401, body: '{"error":"bad signature"}' };
      if (request.path === "/notices") {
        // Responder notices (T-041): print codes and counts only, never the incident text or transcript.
        let notice: unknown;
        try {
          notice = JSON.parse(request.body);
        } catch {
          return { status: 400, body: '{"error":"not json"}' };
        }
        if (!validNotice(notice)) return { status: 422, body: '{"error":"contract"}' };
        const body = notice as Record<string, unknown>;
        const noticeId = request.headers["idempotency-key"];
        if (noticeId === undefined || noticeId !== body["notice_id"]) return { status: 400, body: '{"error":"idempotency key"}' };
        if (!notices.has(noticeId)) {
          notices.set(noticeId, body);
          const fields = Object.keys(body["incident"] as Record<string, unknown>).length;
          print(`notice ${String(body["reason_code"])} severity=${String(body["severity_level"])} fields=${String(fields)} transcript_turns=${String((body["transcript"] as unknown[]).length)} report=${String(body["report_id"])}`);
        }
        return { status: 200, body: "{}" };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(request.body);
      } catch {
        return { status: 400, body: '{"error":"not json"}' };
      }
      if (!valid(parsed)) return { status: 422, body: '{"error":"contract"}' };
      const body = parsed as Record<string, unknown>;
      const idempotencyKey = request.headers["idempotency-key"];
      if (idempotencyKey === undefined || idempotencyKey !== body["idempotency_key"]) return { status: 400, body: '{"error":"idempotency key"}' };
      const existing = tickets.get(idempotencyKey);
      if (existing !== undefined) return { status: 200, body: JSON.stringify({ reference: existing.reference }) };
      const reference = `SV-${String(tickets.size + 1).padStart(4, "0")}`;
      tickets.set(idempotencyKey, { reference, body });
      const severity = (body["severity"] as { level?: string } | undefined)?.level ?? "?";
      print(`ticket ${reference} severity=${severity} escalated=${String(body["escalated"])} report=${String(body["report_id"])}`);
      return { status: 201, body: JSON.stringify({ reference }) };
    },
  };
}

export function listen(receiver: TicketReceiver, port: number): Promise<Server> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      const headers: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(request.headers)) headers[name] = Array.isArray(value) ? value[0] : value;
      const result = receiver.handle({ method: request.method ?? "", path: (request.url ?? "").split("?")[0] ?? "", headers, body: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(result.body);
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

const isMain = process.argv[1]?.replace(/\\/g, "/").endsWith("/scripts/dev/ticket-receiver.js") === true;
if (isMain) {
  const key = process.env["SENTINEL_SECRET_DEMO_TICKET_KEY"] ?? "";
  const port = Number(process.env["SENTINEL_TICKET_RECEIVER_PORT"] ?? "8787");
  try {
    const receiver = createTicketReceiver(key, process.cwd(), (line) => process.stdout.write(`${line}\n`));
    await listen(receiver, port);
    process.stdout.write(`Ticket receiver listening on http://127.0.0.1:${String(port)}/tickets\n`);
  } catch {
    process.stderr.write("SV-TICKETS-001 Set SENTINEL_SECRET_DEMO_TICKET_KEY (16 characters or more).\n");
    process.exitCode = 2;
  }
}
