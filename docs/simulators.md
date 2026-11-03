# Provider simulators

Both exist to exercise partial failure and replay while no provider is contracted. Neither reaches anything outside this machine. Passing against them is not certification.

## Channel simulator

`SimulatedChannelAdapter` in `packages/adapters/src/channel.ts`.

- Records the last rate and availability per room, rate and date.
- `failNext(error)` makes the next publish fail. `unknownNext(error)` makes it return no answer.
- `confirmsApplied: false` models a provider that only says "accepted".

Inbound events reach `POST /v1/webhooks/channels/:connectionId`. `X-Signature` is an HMAC with `SIMULATOR_PAYMENT_SECRET` over `connectionId.body`, so a signed event cannot be replayed at another connection:

```json
{
  "eventKey": "unique-per-delivery",
  "externalReservationId": "BK-1001",
  "sourceRevision": 1,
  "kind": "new",
  "stay": { "externalRoomId": "SIM-STD", "externalRateId": "SIM-BAR", "checkIn": "2026-12-01", "checkOut": "2026-12-03", "adults": 2, "children": 0, "guestName": "Test Guest", "nightlyMinor": 280000 }
}
```

The API stores the event and acknowledges. The worker applies it.

The worker refuses any connection whose provider is not `simulator`, which marks the publication as not confirmed rather than silently publishing nowhere.

## Payment simulator

`SimulatedPaymentGateway` in `packages/adapters/src/payment.ts`. It moves no money and collects no card details.

The simulator routes, payment and channel, are registered only with `PAYMENT_PROVIDER=simulator`. That setting refuses production and any non-loopback address, so where it is off these routes are not found, and booking reports that online payment is unavailable.

- Signed webhook: `POST /v1/webhooks/payments/simulator` with `X-Signature` over the raw body.
- Hotel site shortcut: `POST /v1/public/simulator/pay`, used by the stand-in payment page. Refused when `NODE_ENV=production`.

Both run through `handlePaymentEvent`, which checks merchant, amount and currency against the order. A browser reaching a confirmation page never confirms anything.

## What a real adapter must also do

Implement `ChannelAdapter` or `PaymentGatewayAdapter`, follow that provider's current documentation and certification rules, and pass limited live validation. Record channel, hotel eligibility, authorization, supported rates and restrictions, reservation change behaviour, tax and fee mapping, collection model, sandbox results, production validation and support contact, as the TRD integration sign-off matrix requires.
