# Free listings: Google and the booking sites

None of this costs money up front. Google charges nothing for free booking links. Booking.com, Airbnb, Agoda and
MakeMyTrip charge nothing to list; they take a commission only when a guest books through them. Everything here
needs a real hotel. With demo data, none of it applies.

## Before you start

- The hotel exists in StayOps and has its booking site at `https://book.stayops.co.in/<hotel>`.
- Online payment is not connected. Guests can see rooms and prices on the booking site, but booking online says
  it is not available yet. Put the hotel's phone number on the site (Website, in the staff app) so a guest from
  Google can call instead.

## Google: free booking links

Google shows the hotel's own booking link next to the booking sites in Search and Maps, at no cost from Google
([travel.google/partners/hotels](https://travel.google/partners/hotels)).

1. **Business Profile.** At [business.google.com](https://business.google.com), create or claim the hotel's
   profile with the category *Hotel*, and verify it (Google sends a code by post, phone or video).
2. **Website.** In the profile, set the website to `https://book.stayops.co.in/<hotel>`.
3. **Rates.** Google lets eligible individual hotels enter their rates directly in the Business Profile, which is
   what turns on free booking links. Look for prices or rates in the profile editor, or the interest form on
   [Google's hotel partner pages](https://travel.google/partners/hotels/get-started). The other route, an automatic
   rate feed through Hotel Center, needs a paid connectivity partner.
4. **Keep them in step.** Rates entered in Google do not update from StayOps. When you change prices in StayOps,
   change them in Google too.

## Booking sites: list for free, manage by hand

| Site | Where to sign up | Cost |
|---|---|---|
| Booking.com | join.booking.com | Commission per booking |
| Airbnb | airbnb.co.in/host | Service fee per booking |
| Agoda | ycs.agoda.com | Commission per booking |
| MakeMyTrip and Goibibo | partners.makemytrip.com (InGo-MMT) | Commission per booking |

Without a channel manager, each site has its own calendar and prices, set in its own extranet. A booking that
comes in on one site must be entered in StayOps (Bookings, New booking, source *OTA*), and that room closed on the
other sites. Until it is, the same room can be sold twice. Keep the number of sites small at first.

## When there is money to spend

A channel manager connection removes the manual work. For one hotel, StayOps has an Aiosell connector (ADR 0008):
Aiosell's pricing page lists ₹1,200 a month for 11 to 30 rooms and a ₹3,500 setup fee (read 13 November 2026;
confirm in writing). StayOps also has a Channex connector (ADR 0007), but Channex charges a US$130 monthly platform
fee plus US$7 a hotel, about US$137 a month for one hotel, so it suits StayOps once it serves many hotels. Its
staging server is free for testing.
