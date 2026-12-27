# 0015 No-input timer on live calls (audit finding A-D1, R-07)
Date: 2026-12-27. Status: ACCEPTED. Approver: product owner, 2026-12-27 ("approve set 1"; the timer start point was the open point named in `docs/implementation/REMAINING_WORK.md` R-07, decided here under the owner's standing instruction to use the agent's recommendation for product decisions).
## Context
The call state machine already handles silence (consent re-prompt, "Are you still there?", ending an abandoned call after 3 silences), but no code raised a silence event, so on a live call a silent caller waited until the 300-second cap. Conversation Relay sends no message for caller silence and none when text-to-speech playback ends (INT-41). The TAC SDK 2.8.0 drops partial prompts (`last=false`) without a callback.
## Decision
- **A. Where the timer starts:** each time the agent says something, the call's estimated end of speech moves forward by an estimate of the text's speaking time (400 ms per word, about 150 words per minute). The timer fires 8 seconds (`NO_INPUT_MS`) after that estimated end. Both numbers are assumptions, not measured TTS rates; they are constants in `src/ingress/no-input.ts`, not tenant settings, so no tenant config schema change.
- **B. What stops it:** a final prompt, a keypress, an interrupt, the end of the call, the socket closing, and partial prompts. The TwiML now sets `partialPrompts="true"`, and the ingress reads `last=false` prompt messages from the call's socket (via the SDK's public `getWebsocket`) only as a "caller is speaking" signal; their text is not used. An empty final prompt restarts the 8-second window.
- **C. What it does:** raises a `silence` event to the orchestrator, which applies the existing state machine rules.
- **D. Testing:** unit tests for the timer, the estimate and the partial-prompt check; a loopback test over the signed WebSocket for re-prompt, partial-prompt pause and abandonment. The no-input timer takes its own scheduler in tests so existing call-cap and keypad tests are unchanged.
## Limits
- Before the caller's first input the SDK has not registered the socket, so partial prompts during the consent turn are not seen, and re-prompts queued then are spoken only when the socket registers. A silent caller at consent is ended after two timeouts (through the Calls API, as before).
- In the Authenticating and Confirming states a silence only repeats the question; the 300-second call cap still bounds those calls.
- The estimate can be wrong for long or slow speech. If a live call shows the agent re-prompting too early or too late, the constants are the place to tune.
- Not tried on a live call (BLOCKED on R-01).
## Alternatives considered
- Fixed timer from the moment text is sent, no speech estimate: re-prompts would cut into long read-backs.
- No partial prompts, longer window only: a caller describing an incident for longer than the window would be interrupted.
- Measure playback with `play` media or Media Streams: not documented for this purpose; adds a second media path.
