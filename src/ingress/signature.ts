// Twilio request signature validation (T-031; INT-09). Uses the Twilio SDK validators only, as Twilio
// advises; nothing here computes an HMAC by hand. A request is valid only for the exact public URL Twilio
// requested, so callers pass the configured public base URL, never a Host header.
import twilio from "twilio";

export type SignedBody = { readonly kind: "form"; readonly params: Readonly<Record<string, string>> } | { readonly kind: "json"; readonly raw: string };

/**
 * True if the X-Twilio-Signature header matches the request for this auth token. Form posts are validated
 * over the URL and the form parameters. JSON posts are validated with the bodySHA256 query parameter, which
 * must be present (INT-09). Anything malformed is invalid, never an error.
 */
export function isValidTwilioSignature(authToken: string, signature: string | undefined, url: string, body: SignedBody): boolean {
  if (signature === undefined || signature === "" || authToken === "") return false;
  try {
    if (body.kind === "json") {
      return new URL(url).searchParams.has("bodySHA256") && twilio.validateRequestWithBody(authToken, signature, url, body.raw);
    }
    return twilio.validateRequest(authToken, signature, url, { ...body.params });
  } catch {
    return false;
  }
}
