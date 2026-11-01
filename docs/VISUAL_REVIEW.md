# Visual review

Method: `visual-critique:critique-screen` across hierarchy, brand, composition, typography, colour, affordance and density, on desktop (1440×900) and phone (Pixel 7) screenshots of the seeded app. Reviewed by the builder, not an independent designer, and not tested with real hotel staff.

## Findings, 31 October 2026

| Priority | Issue | Dimension | Fix | State |
|---|---|---|---|---|
| P1 | None. Automated contrast, target-size, labelling and structure checks pass on the reviewed screens. | | | |
| P2 | Attention list flooded by repeated balance and overdue rows | Density | Three individual rows, then one summary line | Fixed |
| P2 | Task notes title-cased by a CSS rule meant only for the task type | Typography | Apply capitalization to the type only | Fixed |
| P2 | Sidebar shows the role but not who is signed in | Affordance | Show the person's name with the role | Fixed |
| P2 | Hotel name truncated on phones by the New booking label | Hierarchy | Icon-only action below `sm`, keeping its accessible name | Fixed |
| P2 | Empty housekeeping columns take most of a phone screen | Density | Hide empty columns on phones | Fixed |
| P2 | Twenty-four identical wrench icons on calendar rows | Density | One "Block a room" action in the header, which also works from the keyboard | Fixed |
| P3 | Room type names truncated in the calendar side column | Typography | Wider column | Fixed |
| P3 | Day close reasons stack as long full-width forms | Composition | Message and reason side by side on wide screens | Fixed |
| P3 | Some copy described the system instead of helping the user | Brand | Reworded | Fixed |
| P3 | No photography on the hotel website | Brand | Needs legitimate images from a hotel. Not generated or faked for the demonstration. | Open |
| P3 | Empty state on a new booking's bill is taller than it needs to be | Composition | Left as is | Open |

## P1 screens, 1 November 2026

Looked at groups, staff, stock, purchases, vendor bills, settlements, import and linked rooms on desktop and phone. A quick look by the builder, not a full critique. Automated accessibility checks pass on all of them.

| Priority | Issue | Dimension | Fix | State |
|---|---|---|---|---|
| P2 | Vendor bills on a phone: the Pay button sits past the table's sideways scroll | Affordance | Accepted for now, since paying bills is desk work. A phone card layout would fix it if accountants ask. | Open |
| P3 | Finance tabs run past the edge of a phone, with no sign of more | Affordance | Same scrolling tab bar as Operations. A fade at the edge would help. | Open |
| P3 | Linked rooms shows every product at equal weight, so the whole-property product is easy to miss | Hierarchy | A "Whole property" badge, sorted first | Fixed |

## Assessment

Strongest dimension: colour and semantic use. Status is always a word, brass stays decorative, money reads in columns. Weakest: density on Today when a hotel has many open items, now bounded but still worth testing with a real manager. None of this is evidence of usability. The PRD's 60-second and 90-second targets need moderated sessions with hotel staff.
