# Judge testing instructions (DRAFT, R-05, T-070)

Status: **DRAFT, not usable yet.** No live call has been made (R-03), there is no judge number (OQ-21) and no lasting host (R-02). Every step below is written from the offline-tested call flow and the exact prompts in `src/orchestrator/prompts.ts`; each step must be checked on a live call before this text goes into Devpost.

Rules this follows (`docs/contest-requirements.md`): judges need a number to call (H4), free and without restriction until 2027-02-16 17:00 PT (H11); any login goes in the Devpost testing instructions, never in the repository (H12, OQ-26, D-14). This file therefore holds **placeholders only**. The demo phone number, the demo employee ID and any dashboard sign-in are written only in the Devpost form.

## Text for the Devpost "testing instructions" field

Replace each `<...>` when pasting. Do not commit the filled-in version.

> **SentinelVoice: a voice hotline for reporting safety incidents.** Everything in this demo is synthetic: the company, the employee and the incidents.
>
> 1. Call **`<DEMO PHONE NUMBER>`** from any phone. Calls are free for you.
> 2. The agent explains that the call is transcribed and asks for consent. Say **"yes"** or press **1**.
> 3. When asked for your four-digit employee ID, say or type **`<DEMO EMPLOYEE ID>`**. This is a synthetic ID made for judges.
> 4. Describe an incident in your own words. For example: *"A forklift reversed without a spotter at loading bay four. Nobody was hurt. It is safe now, and we have assigned a spotter."* The agent asks only for what is still missing: where, what happened, how many people and whether anyone was hurt, whether there is still immediate danger, and what has been done.
> 5. You can interrupt the agent at any time to correct something.
> 6. The agent reads the report back. Say **"yes"** or press **1** to confirm, or **"no"** / **2** to change it.
> 7. You hear a reference number. That is the ticket created in the company's system.
>
> **Try a critical incident:** if you say there is **still immediate danger**, or that two or more people were injured, the severity rules (not the AI) mark it critical. The agent says it is connecting you to the on-call safety responder and places the call. `<WHO ANSWERS, OR WHAT HAPPENS IF NOBODY DOES>`
>
> **Noisy line?** If the agent cannot understand you twice, it switches to the keypad for numbers.
>
> **Limits:** a call ends after `<5 MINUTES / 280 SECONDS>`. At most `<5>` calls per hour from one number and `<3>` calls at once; if you hear a busy signal, please try again in a minute.
>
> **Your data:** no audio is stored. The transcript is redacted and kept for 90 days; the report and its audit record are kept as the demo company's safety record. SentinelVoice keeps your phone number only as a hash, for per-caller rate limits, not the number itself. Twilio's own call records follow Twilio's terms.
>
> `<DASHBOARD ACCESS, IF ANY: URL, SIGN-IN, AND "the sign-in page is a SIMULATED identity provider">`

## What a judge hears (for checking on a live call)

| Step | Agent says (exact text where fixed) | Source |
|---|---|---|
| Greeting and consent | "You have reached the SentinelVoice safety reporting line, a demonstration service. This call is transcribed for your report and the transcript is redacted. No audio is stored. Press 1 or say yes to continue." | `src/server/demo-tenant.ts` |
| ID | "Please say or enter your four-digit employee ID." | `prompts.ts` |
| Wrong ID | "I could not verify that ID. Please enter your four-digit employee ID on the keypad." Three failures lock that ID for 15 minutes; the correct demo ID is never locked by someone else's mistakes, because the lock applies to the ID that failed. Separately, 30 wrong IDs in one tenant within an hour stop all ID checks there for an hour (F-04), so a flood of wrong entries can block judges for that hour. | `prompts.ts`, D-03 |
| Questions | "Where did this happen?", "What happened? Tell me about the hazard.", "How many people were involved, and was anyone hurt?", "Is there still an immediate danger right now?", "What has been done so far to make it safe?" (only the missing ones) | `prompts.ts` |
| Not understood | "Sorry, I did not catch that. Could you say it again?", then the keypad switch | `prompts.ts` |
| Silence | "Are you still there?", then the call ends as abandoned | decision 0015 |
| Read-back | "Here is what I have. ... Is that correct? Say yes or press 1. Say no or press 2 to change it." | `prompts.ts` |
| Done | "Your report has been recorded. Your reference is ... Thank you." If the ticket system is slow: "Your report has been recorded and will be passed on shortly. Thank you." | `prompts.ts` |
| Critical | "This sounds serious. I am connecting you to the on-call safety responder now." If the dial fails: "I could not connect you to the responder. They have been alerted and will call you back. Let us continue the report." | `prompts.ts` |
| Error | "Sorry, something went wrong with this call. Please call again." | `prompts.ts` |

## Owner decisions and checks before pasting into Devpost

- **Number and host (R-01, R-02):** a number on the upgraded account, and a host that keeps the voice service, PostgreSQL and the ticket receiver up until 2027-02-16. Today the ticket receiver runs only on the owner's machine (`npm run tickets:local`); with it down, judges hear "will be passed on shortly" and no reference.
- **Critical path:** escalation dials `SENTINEL_DEMO_ON_CALL_NUMBER`, today the owner's phone. Decide who answers during judging, or say in the instructions that the call may go to voicemail. Warm transfer is not claimed until R-10 passes.
- **Dashboard for judges:** the dashboard and its SIMULATED identity provider run only on 127.0.0.1 today. Either host them (and give a sign-in only in Devpost) or leave dashboard access out and show it in the video.
- **Limits:** the demo tenant also takes at most 60 answered calls per hour and stops ID checks for an hour after 30 wrong IDs (F-04; `SENTINEL_TENANT_CALLS_PER_HOUR`, `SENTINEL_TENANT_FAILED_ID_CHECKS_PER_HOUR`). Watch the `tenant_throttled` and `tenant_rate_limited` metrics during judging and raise the values if judges are blocked. With several judges calling at once, 3 concurrent calls may give busy signals. Raise `SENTINEL_MAX_CONCURRENT_CALLS` for the judging period rather than risk blocking judges (H11); keep the spend alarm on (R-04, decision 0021).
- **One employee ID or several:** one shared synthetic ID works (see the lock row above). Several IDs would let reports be told apart per judge; the seed script creates one today.
- **Live check:** run steps 1 to 7 and the critical path on the live number, compare with the table above, and remove anything that does not work as written (contest rule: everything shown is implemented and tested).
- **Privacy text:** the retention statement above follows D-05 defaults (transcripts 90 days, reports `retention.reports_days`, default 2555 days). Recheck if the demo tenant's retention changes.
