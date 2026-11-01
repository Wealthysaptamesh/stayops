# Hotel SaaS planning package

Prepared 30 October 2026 for an India-first product serving independent hotels with 10–100 rooms.

## Files

1. **01-Business-and-Research.md** — Homeyhuts analysis, Magic Cluster research, competitive context, differentiation hypotheses, build-versus-buy, business model and pilot strategy.
2. **02-Product-Requirements-PRD.md** — Personas, manager experience, original visual direction, complete feature requirements, acceptance criteria and phased coverage of every requested feature.
3. **03-Technical-Requirements-TRD.md** — Recommended stack, architecture, data model, inventory concurrency, integrations, payments/ledger, pricing, APIs, security, performance, verification and release gates.
4. **04-Codex-Build-Prompt.md** — Copy-ready master implementation prompt and follow-up prompts for subsequent milestones.
5. **05-Claude-Code-Build-Prompt.md** — Claude Code handoff, installed-skill discovery/routing, complete product context, implementation instructions and a resume prompt. Added 31 October 2026; `Claude-Code-Handoff.zip` bundles it with the full reference documents.

The Markdown files are editable and directly usable by Codex. Source links are placed beside research-based statements. The package contains specifications, not a built application or evidence of successful live integrations.

## Recommendation

Build the hotel operations product and integrate an approved connectivity partner for initial OTA reach. Put the manager’s daily workflow first: arrivals, rooms, money, exceptions and closing. Make linked room inventory optional. Start with transparent pricing rules, then add learned recommendations and controlled automation when data supports them.

The confirmed market is India-first independent hotels with 10–100 rooms. StayOps is a proposed working name. Visual design, providers, architecture, staffing, budget bands and phase boundaries are recommendations for review, not decisions already approved by you.

## How to use

Read the business analysis, then review PRD scope and design direction. Give the PRD/TRD to your development team and hotel accountant. For Codex, add the reference documents to a repository’s `docs/` folder and paste the master prompt. Build and verify the P0 operational loop first; use the subsequent prompts to cover the full roadmap.

Before production commitments, resolve pilot hotels, first OTAs, connectivity contracts, hotel merchant onboarding, current tax policies, accountant export target, domain ownership, budget and support obligations. Missing credentials should lead to explicit test adapters, not invented live functionality.

## Important distinctions

- “One click” applies after OTA authorization, room/rate mapping and validation.
- Linked Inventory represents overlapping physical rooms, not additional room capacity.
- Bulk price editing, group discounts and guest-count supplements are separate features.
- Rule-based weekend/festival adjustments are useful automation; they are not proof of a trained AI pricing engine.
- Collections, booked revenue, earned revenue and profit are different figures.
- Daily financial close and marketing analytics have different timing and reliability needs.
- Website sessions, offline inquiries and OTA reservations cannot be combined into a single meaningful traffic count.

No feature list can guarantee a winning product. The proposed advantage is simpler daily use, trustworthy reconciliation, transparent pricing and assisted onboarding; paid pilots should test that hypothesis.
