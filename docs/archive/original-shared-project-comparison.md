# ARCHIVED. Not part of the SentinelVoice requirements.

This section was the tail of the original `.kiro/specs/SentinelVoice/requirements.md` (separated by a horizontal rule). It compares SentinelVoice (Track 1) with CrisisLine (Track 2). The entry is Track 1 (user decision, 2026-12-23), so it was moved out of the spec. Original text follows unchanged.

---

# Shared project comparison and judging context

🏆 How Both Projects Maximize Winning Potential
Judging Dimension	SentinelVoice (Track 1)	CrisisLine (Track 2)
Non-trivial code	Multi-tenant TAC routing, rules-engine override of LLM output, idempotent ticketing	Stateful NPC engine, mid-call character handoff, deterministic rubric scoring
Real-time speech quality	Tuned turnMinSilence + interruptSensitivity for noisy field environments	ignoreBackchannel to prevent "mm-hmm" from breaking character; high interrupt sensitivity for realistic barge-in
Enterprise readiness	Audit immutability, data residency, RBAC, SSO, SLOs	Consent capture, PII redaction, SCORM/xAPI, content versioning
Demo hook (first 10s)	Worker reports a near-miss → compliance dashboard updates live	Trainee negotiates with a ransomware NPC → scorecard appears
Memorability	"The hotline that turns a phone call into an auditable compliance record"	"The NPC that trains your team to survive a crisis"
Both projects are deliberately enterprise-grade from day one because the hackathon judges explicitly reward Potential Impact and Innovation — and enterprise buyers are the ultimate validation that a voice agent is more than a technical proof of concept. The requirement documents above give you a concrete, buildable specification that goes far beyond MVP, while remaining achievable within the hackathon's submission window (December 1, 2026 – January 25, 2027).