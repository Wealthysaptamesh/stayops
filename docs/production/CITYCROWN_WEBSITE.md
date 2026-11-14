# Hotel City Crown website

The guest deployment serves the marketing website from `apps/hotel-web/public/citycrown/` at `https://book.stayops.co.in/citycrown`. This built site comes from `Wealthysaptamesh/stayops-hotel-crown-city-`, commit `279860c` (the `feat/connect-stayops-website` branch). Build it with `npm run build -- --base /citycrown/`, then copy the complete `dist/` output into that public directory.

The guest middleware routes only the City Crown home page to the marketing site. Its assets stay under `/citycrown/assets/`. `/citycrown/availability`, `/citycrown/search`, checkout and confirmation remain the existing StayOps PMS booking flow. Other hotels on the shared booking host retain their current pages. The manager's existing **Open site** control already uses the published City Crown URL.

The marketing page sends consented visit events to `/citycrown/api/public/events`. Its enquiry form prepares an email to `hotelcitycrownnsk@gmail.com` for the guest to send; the guest deployment does not automatically email or store enquiries. Staff must still create confirmed reservations in StayOps. Online payment for the PMS booking flow remains unavailable until a provider is connected.
