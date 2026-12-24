// Normalized inbound call events (T-019). The ingress layer (T-031) turns Conversation Relay WebSocket
// messages and Twilio webhooks into these events; the exact Conversation Relay message shapes are pinned
// in contracts/asyncapi/conversation-relay.yaml at T-029. This internal shape is ours, not Twilio's.

export type InboundCallEvent =
  | { readonly eventId: string; readonly kind: "connected"; readonly admitted: boolean }
  | { readonly eventId: string; readonly kind: "speech"; readonly text: string; readonly confidence: number }
  | { readonly eventId: string; readonly kind: "dtmf"; readonly digits: string }
  | { readonly eventId: string; readonly kind: "interrupt" }
  | { readonly eventId: string; readonly kind: "silence" }
  | { readonly eventId: string; readonly kind: "ws_dropped"; readonly reconnectValid: boolean }
  | { readonly eventId: string; readonly kind: "ended" };

export type InboundEventKind = InboundCallEvent["kind"];

/** What the orchestrator asks telephony to do. */
export type OutboundAction =
  | { readonly kind: "say"; readonly text: string }
  | { readonly kind: "set_input_mode"; readonly mode: "dtmf" | "speech" }
  | { readonly kind: "end"; readonly handoffData?: string };

export interface TelephonyOutputPort {
  send(callRef: string, action: OutboundAction): Promise<void>;
}
