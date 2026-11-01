# Skill usage

Exact skill names as exposed to this Claude Code session. Plugin skills were confirmed through the session's skill listing, not by reading a cache directory.

| Skill | Task | Why | Output or verification |
|---|---|---|---|
| `superpowers:writing-plans` (lead process) | Delivery plan | Dependency-aware slices tied to F01–F17 and T01–T24 | `docs/superpowers/plans/2026-10-31-stayops-build.md`. Its review pause was skipped because the owner instructed to proceed. |
| `superpowers:test-driven-development` | Domain and service code | Inventory and money need proof, not inspection | Red runs observed before implementation, with the exceptions listed in `docs/VERIFICATION.md`. |
| `design-dna` | Visual system | Consistent tokens and a calm operational look | Generation guide read. Tokens in `packages/ui/src/tokens.css`. |
| `dataviz` | Revenue chart | Color and mark rules for a chart people will act on | Validator on `#174D40`: categorical lightness and chroma checks fail, which is out of scope for a single-hue chart; contrast passes. |
| `visual-critique:critique-screen` | Screen review | A second look at hierarchy and density | Findings and fixes in `docs/VISUAL_REVIEW.md`. |

Independent review of the core safety code ran as a general-purpose subagent, not a skill. Its 15 findings and their outcomes are in `docs/VERIFICATION.md`.

## Unavailable or deliberately unused

- 3D, game-engine, Canva, sales and scroll-effect skills: no approved requirement needs them. A hotel calendar does not need Three.js.
- `superpowers:using-git-worktrees`, `finishing-a-development-branch`: the build ran with no repository. The owner approved one initial commit at the end.
