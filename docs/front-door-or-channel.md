# Front door or channel — the running measurement

Gauntlet can be a **front door** (a standalone tool developers arrive at, which
routes some of them to Seatrial) or a **channel** (a distribution arm whose job
is to put Seatrial's release certificate in front of teams that already need
one). The two paths shared everything up to publishing. They diverge at the very
next artifact, so this file exists to make the choice from evidence instead of
preference.

**The discriminator is not installs.** npm download counts include CI robots and
registry mirrors. The measurement is `repeat_dismisser = true` in
`public.gauntlet_signal_installs` — an install that dismissed a finding a
*second* time, days after the first. A first dismissal means someone tried the
tool. A second means they are curating a verdict memory they intend to keep
relying on.

Telemetry is off by default and most people will leave it off, so **silence is
the expected case and is not a verdict.**

---

## Reading 1 — 2026-08-27T00:16Z

**Verdict: NO DATA — too early to read.**

| measure | value |
|---|---|
| `public.gauntlet_signal` | 0 rows |
| `public.gauntlet_signal_installs` | 0 rows |
| `... where repeat_dismisser` | 0 rows |

Queried directly against seatrial-prod (`zcxdjvwgpgotebehcfqv`) via the service
path; the table is RLS-locked with no policies, so no product surface can see it.

### Zero is silence, not a broken pipe

Read before trusting the zero. The whole path was proven end to end first:

- `GET https://seatrial.io/api/gauntlet/signal` → `200`, states its contract.
- Garbage POST → `400 invalid_payload` (the validator is awake).
- One valid `dismissal` payload → `202 {"ok":true}`.
- The row appeared in `gauntlet_signal`, and `gauntlet_signal_installs`
  aggregated it and computed `repeat_dismisser: false` correctly.
- That probe row was then deleted. The table is back to 0/0, so the property
  "every row is a real install" still holds.

### Why this reading does not count

`gauntlet-review` was created on npm at **2026-08-26T17:50:24Z**; `0.3.0` went up
at **2026-08-27T00:12:45Z**. At the time of the query the package had been
public for roughly six and a half hours. npm's own downloads API still returned
`package not found`. A month of near-zero signal would be a real answer; six
hours of it is not an answer at all.

**Re-measure on 2026-09-26** — one true month of exposure, leaving all of October
to act before Seatrial's 2026-10-31 tripwire. The intent capsule
`gauntlet-front-door-or-channel` is snoozed to that date rather than closed, so
the reminder is operational instead of a line in a document.

### The falsifier, applied

> Can Ty name a specific person — not a persona — who wanted a release
> certificate?

**Asked 2026-08-26. Answer: no. Nobody has asked.**

This is a finding today and it does not depend on telemetry. By Ty's own
statement of it, FRONT DOOR is wrong for the reason he gave: it routes traffic to
an empty room. The certificate is a room that has never had anyone in it, so
building `gauntlet certify --since <tag>` now would be building the door to it.

That does not promote CHANNEL — a channel needs an org that needs a certificate,
and there is no evidence of one of those either. It narrows the live question to:
*does anyone rely on the verdict memory?* Which is exactly what the September
reading measures.

### What was NOT built, deliberately

Neither divergent artifact exists yet:

- `gauntlet certify --since <tag>` (the front-door artifact) — not built. No
  named buyer, no room to route to.
- Team verdict sync (the channel artifact) — not built. No org signal.

The next artifact stays unbuilt until a reading justifies one. Work that serves
both paths continues in the meantime.
