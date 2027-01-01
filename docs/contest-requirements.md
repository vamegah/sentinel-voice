# Contest Requirements: Twilio Voice AI Hackathon

Sources, both read on 2026-12-23:
- Contest page text supplied by the user.
- Contest "Get Set Up" and resources page text supplied by the user on 2026-12-29 (setup, promo code, tracks, build paths, cost and anti-fraud tips); summarized in "Get Set Up page (2026-12-29)" below. (the page shows a Section 4 update dated 2026-12-07). The fetch was cut at Section 11 "General Conditions". Sections 1 to 10 were read in full. Text after that point was not read. Twilio Terms of Service, Twilio Credit Terms, the Twilio Privacy Policy and the FAQs page were not read.

User decision (2026-12-23, corrected): the entry is Track 1 (The Voice AI Agent), SentinelVoice. An earlier statement that the entry was Track 2 was a mistake. Correction 2026-12-31 (owner): CrisisLine is also entered, as a separate Track 2 submission from its own repository, so "archived" applied only to this repository. The two are separate projects (Rules §4 allows several submissions if each is unique and substantially different). The copy of the CrisisLine brief at `docs/archive/CrisisLine-requirements.md` is not a spec for this repository. Both entries use the owner's one Twilio account and one $25 promo code (one code per entrant, Get Set Up page), so Twilio usage of both counts against the same credit.

## Dates (Rules §1, §4)
| Item | Value |
|---|---|
| Submission period | 2026-12-01 09:00 PT to 2027-01-25 17:00 PT |
| Judging period | 2027-02-04 09:00 PT to 2027-02-16 17:00 PT |
| Winners announced | 2027-02-19 14:00 PT |
| Promo code request deadline | 2027-01-22 12:00 PT (form); promo codes expire 2027-01-25 17:00 PT |
| Promo processing | About 3 business days; no fulfilment 2026-12-23 to 2027-01-04 |
| Days left on 2026-12-23 | 33 to the submission deadline |

## Hard requirements (Rules §4)
| # | Requirement | Notes |
|---|---|---|
| H1 | Real-time interactive voice agent on Conversation Relay or Agent Connect (recommended), Media Streams, or Elastic SIP Trunking | SentinelVoice uses Agent Connect plus Conversation Relay: allowed and recommended |
| H2 | Track 1: interactive voice-first AI agent or automated phone hotline; connect an AI orchestrator to a Twilio phone number | SentinelVoice is a hotline: fits |
| H3 | Must install and run consistently, and work as shown in the video and text | |
| H4 | Provide a phone number to dial, OR a trigger for an outbound call to a judge's number | |
| H5 | Newly created, or if it existed before 2026-12-01, significantly modified afterward, with an explanation | This repo holds specs and governance files only; explain in the description |
| H6 | Authorized use of any third-party SDK, API or data under their terms | Applies to the LLM provider, any ticketing system, AWS or Vault |
| H7 | Public repo on GitHub, GitLab or Bitbucket with all source, assets and instructions. Open-source license file, detectable and visible in the repo's About section | `LICENSE` is the standard Apache-2.0 text (2026-12-23); detection by the repo host UNVERIFIED until pushed (OQ-27) |
| H8 | Text description of features and functionality | |
| H9 | Demo video under 3 minutes, public on YouTube, shows the project on the device it was built for, no third-party trademarks or copyrighted music or other material without permission | |
| H10 | Include the phone number used | |
| H11 | Testing access free of charge and without restriction for Sponsor, Administrator and Judges until the Judging Period ends (2027-02-16 17:00 PT) | Phone number and backend must stay up and funded through that date |
| H12 | If the site is private, include login credentials in the testing instructions | Credentials go in the Devpost testing instructions, never in the repo |
| H13 | All materials in English | |
| H14 | Original work solely owned by the entrant; open-source use allowed if licenses are followed and the entrant builds on it | |
| H15 | Not developed with financial or preferential support from Sponsor or Administrator | Promo credits are offered by the hackathon itself; whether they count is UNVERIFIED |
| O1 | Architecture diagram | Optional |

Other rules: multiple submissions are allowed if each is unique and substantially different (§4). Drafts can be saved; no edits after the deadline except permitted removals of infringing material or personal data (§5). Judges may skip testing and judge from the description, images and video alone, and may use AI-driven analysis (§6). Sponsor gets a perpetual license to the submission and may use name, likeness and voice for promotion (§7, §10).

## Twilio account constraints (Rules §4)
- A Twilio account is required.
- Trial accounts expire after 30 days and include 75 voice minutes.
- **Conversation Relay is not available on trial accounts.** Use needs an upgraded account, or the $25 promo code applied when upgrading. Get Set Up page (2026-12-29): "Free trials do not include Conversation Relay or Agent Connect"; the upgrade is done by redeeming the code under Billing > Overview > Add more funds (or Make payment) > Redeem promo code. Whether upgrading requires a payment method is still UNVERIFIED (the page does not say).
- One $25 promo code per entrant, first come first served, not guaranteed. A request made today waits until after 2027-01-04.

## Get Set Up page (2026-12-29)
Source: contest page text supplied by the user. Facts that change the plan or confirm it:
- Promo code: request form by 2027-01-22 12:00 PT, one per entrant, about 3 business days; no fulfilment 2026-12-23 to 2027-01-04; codes expire 2027-01-25 17:00 PT, the same moment as the submission deadline. Charges beyond the code are the entrant's.
- Free trials include neither Conversation Relay nor Agent Connect (see "Twilio account constraints").
- Track 1: a voice-first agent or hotline "that gets something done"; "big work, not small talk": tool calling to look up, book, update or hand off; prepare for callers who interrupt, change their minds and come to the point in circuitous ways. Conversation Relay or Agent Connect recommended.
- Costs: hosting and model usage from other providers (AWS, OpenAI, Anthropic and others) are billed by them and not covered by the code; set spending limits where possible. Tips: develop locally behind a tunnel, test in text first, use smaller models while iterating, keep test calls short, never commit credentials, clean up resources after the demo, watch the balance, use usage triggers.
- Optional: calls through the Voice JavaScript SDK in a browser cost less than phone calls, and judges can use the same page. Not built; the rules accept a phone number (H4).
- Anti-fraud: the page points to Twilio's Anti-Fraud Developer's Guide (INT-51): two-factor login, Voice geographic permissions limited to expected countries, usage triggers, validation of entered phone numbers by country code. In this project: on-call numbers limited to +1 (F-07 fixed 2026-12-29); owner actions listed in `docs/operations.md` ("Before going live").

## Judging (Rules §6)
Stage One is pass/fail: the project reasonably fits the theme and applies the required APIs. Stage Two uses five equally weighted criteria:
1. **Technological Implementation:** use of Conversation Relay / Agent Connect, real-time speech, interruptions, latency, working non-trivial code, AI model integration.
2. **Design:** natural-feeling call, clear turn-taking, fitting voice, graceful error handling, a complete and coherent voice experience.
3. **Potential Impact:** solves a real problem for a specific audience, or makes a memorable experience people want to call back; the demo shows it delivers.
4. **Innovation/Idea:** creative, original, beyond a standard support bot.
5. **Presentation:** video shows a live call working end to end; explains what the agent does, who it is for, how Twilio powers it.

Ties go to the higher score on criterion 1, then 2, and so on. Prizes for Track 1: 1st $7,500, 2nd $3,000. Honorable mentions $1,500 (six, any track).

## Compliance check: SentinelVoice spec against the rules
"Spec says it" does not mean built. Written 2026-12-23 before any code; the status of H4, H5, H7, H10 and H11 updated 2026-12-31 (see `README.md` for what is built and tested).

| Rule | SentinelVoice spec | Status |
|---|---|---|
| H1, H2 | Agent Connect plus Conversation Relay; hotline with AI orchestrator | Met in spec |
| H4, H10 | Spec §8: "Phone number for judges (or outbound trigger)" | Decided (D-14): demo tenant with synthetic employee IDs given only in the Devpost testing instructions; draft in `docs/judge-instructions.md`. Number not bought yet (needs the account upgrade) |
| H5 | Not covered | Repository created 2026-12-23 (first commit `ac72948`), after the period opened; stated in `docs/submission/description.md` "Built during the hackathon period" (draft) |
| H6 | Names OpenAI/Anthropic/Gemini, ServiceNow, Jira, AWS, Vault | Gap: each integration needs authorization under its terms; record in `docs/integration-evidence.md` |
| H7 | Spec §8: license visible at top, Apache 2.0 or MIT | Public on GitHub since 2026-12-24; the GitHub API reports Apache-2.0; full standard `LICENSE` text and `NOTICE` (D-15) |
| H9 | Spec §8: under 3 minutes, live call in first 10 to 15 seconds. Does not say public on YouTube. Names ServiceNow and Jira | Gap: avoid third-party marks in the video |
| H11 | Not covered | Protection built and tested offline: per-caller and per-tenant limits, concurrency and call caps, per-address limit, spend alarm receiver (D-14, threat-model F-04, F-05, F-08, F-09). Still open: number, hosting and LLM budget are not live, and must stay funded until 2027-02-16 |
| Criteria 1 to 5 | Spec §7 uses the same five names | Matches |
| Spec §8 checklist | ✅ pre-ticked | Not evidence; ignore |

## Consequences for the project
1. **Time and funding.** 33 days. Conversation Relay needs an upgraded account, and promo processing is paused until after 2027-01-04. Decide how the Twilio account is funded (OQ-28).
2. **Judged mostly on the call and the video.** Judges may skip testing. Criteria reward real-time speech, interruptions, latency, natural turn-taking, graceful errors, and a live end-to-end call. Items a 3-minute video cannot show (Terraform, Prometheus, SSO, S3 Object Lock, ServiceNow and JSM connectors, biometrics, full residency enforcement) return the least for the time. A demo-critical slice is proposed in `docs/discovery/spec-review.md` section 9 for your approval (OQ-30).
3. **Public number for about six weeks.** Open to the public and to Sponsor and Judges "without restriction" until 2027-02-16. Needs per-caller and global rate limits, concurrency and call-length caps, a spend alarm, and a blocklist. These must not block judges. Spec §6 already requires rate limiting and abuse protection.
4. **Judge access.** The spec requires employee-ID authentication against a tenant directory. Judges need a synthetic demo tenant with published, non-secret demo employee IDs, or an equivalent documented path. Judge instructions go in the Devpost testing instructions, not in the repo (OQ-26).
5. **Privacy on judge calls.** Judges' calls carry phone numbers, voice and transcripts. The consent and retention decisions (OQ-06, OQ-07) apply to them. The demo tenant must use synthetic data only.
6. **Third-party marks and assets.** Videos and screenshots must avoid third-party trademarks and copyrighted material without permission. Use generic names for ticketing systems, or show the custom webhook adapter.
7. **Repo hygiene.** Public repo from the start: no secrets, no real personal data, no Twilio account identifiers, no judge credentials (rules 00 and 40 already require this).
