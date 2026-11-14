# API contracts

Request bodies are validated by the zod schemas in `packages/contracts/src/index.ts`, which are the source of truth. This page is the map. All amounts are integer paise, quantities are integer thousandths of a unit, and dates are `YYYY-MM-DD` local to the property.

## Conventions

- **Sessions:** an opaque token in an HttpOnly cookie, `stayops_session` locally and `__Host-stayops_session` in production. Only a keyed hash is stored, and sessions can be revoked. See ADR 0005. `GET /v1/auth/session`, `GET /v1/auth/config`, `GET /v1/auth/sessions`, `POST /v1/auth/sessions/:id/revoke`, `POST /v1/auth/sign-out`, `POST /v1/auth/sign-out-everywhere`.
- **Sign-in:** `GET /v1/auth/oidc/start` and `GET /v1/auth/oidc/callback` with `IDENTITY_PROVIDER=oidc`. `POST /v1/auth/dev-sign-in` exists only with simulated identity, which refuses production and any non-loopback address. Neither route is registered in the other mode.
- **Amounts:** one payment, refund or cash drop can be at most ₹1,00,00,000 (`MAX_PAYMENT_MINOR` in `packages/contracts`). Above that, 422 `validation_failed` on `amountMinor`. A payment above what the guest still owes is accepted as credit. The staff app asks for confirmation first.
- **Limits:** a 429 with `Retry-After` when a per-client or per-tenant budget is used up. See `docs/SECURITY_HEADERS.md`. Booking also returns 429 with `too_many_holds` or `holds_busy`, and 503 with `payments_unavailable` when no payment provider is set.
- **Authorization:** every property route names a permission (`packages/domain/src/permissions.ts`) and every ID in a URL is checked against the property. A record in another hotel reports as not found.
- **Errors:** `{ error: { code, message, fields?, details? } }`. Validation fails with 422.
- **Safe retries:** requests that move money or create records carry an `idempotencyKey`. A replay returns the first result.
- **Concurrency:** reservation and task changes carry `expectedVersion`. A stale version returns 409 `version_conflict`.

## Under `/v1/properties/:propertyId`

| Area | Routes | Permission |
|---|---|---|
| Read models | `GET today`, `catalog`, `calendar`, `product-availability`, `reports/sales`, `reports/sales.csv`, `audit` | `reservation.read`, `property.read`, `inventory.read`, `report.read` |
| Reservations | `POST quotes`, `GET,POST reservations`, `GET reservations/:id`, `GET reservations/:id/checkout-preview`, `POST reservations/:id/check-in`, `check-out`, `cancel`, `confirm`, `POST items/:id/move` | `reservation.*` |
| Groups | `GET,POST groups`, `POST groups/:id/pickup`, `POST groups/:id/release` | `group.read`, `group.manage`, `group.pickup` |
| Folios | `GET folios/:id`, `POST folios/:id/payments`, `POST folios/:id/addons`, `POST payments/:id/refunds`, `POST refunds/:id/decision` | `folio.*`, `payment.*` |
| Corrections | `POST charges/:id/reverse`, `POST charges/:id/adjust`, `POST items/:id/nightly-rate`, `POST invoices/:id/credit-notes` | `folio.charge_adjust` |
| Cash | `GET cash-desk`, `POST shifts`, `POST shifts/:id/drops`, `close`, `review` | `shift.manage`, `shift.review`. A payout needs `shift.review`. |
| Expenses and bills | `GET,POST expenses`, `POST expenses/:id/decision`, `GET payables`, `POST bills`, `POST bills/:id/payments` | `expense.*`, `bill.*` |
| Settlements | `GET,POST settlements`, `GET settlements/open-receivables?payerType=` | `settlement.manage` |
| Ledger and close | `GET ledger/trial-balance`, `GET,POST day-close`, `GET day-close/:date` | `ledger.read`, `day_close.*` |
| Stock | `GET stock`, `POST stock/items`, `GET stock/items/:id/history`, `POST stock/items/:id/movements`, `POST stock/movements/:id/reverse` | `stock.read`, `stock.move`, `stock.manage` |
| Purchasing | `GET,POST suppliers`, `GET,POST purchase-orders`, `POST purchase-orders/:id/decision`, `POST purchase-orders/:id/receipts`, `GET purchase-exceptions` | `purchase.*` |
| Attendance | `GET attendance/me`, `POST attendance/punch`, `POST attendance/corrections` (always the session's person, unless `attendance.manage`), `GET attendance/corrections`, `POST attendance/corrections/:id/decision`, `POST attendance/shifts`, `GET attendance/sheet`, `GET attendance/sheet.csv` | `attendance.*` |
| Housekeeping | `GET,POST tasks`, `POST tasks/:id/assign`, `transition`, `acknowledge`, `GET notifications`, `POST maintenance`, `POST maintenance/:id/release` | `housekeeping.*`, `inventory.block` |
| Exceptions | `GET exceptions`, `POST exceptions/:id/resolve` | `reservation.read`, `exception.resolve` |
| Pricing | `GET rates`, `POST rates/:id`, `POST rates/:id/lock`, `POST guardrails`, `POST pricing/preview`, `POST pricing/batches/:id/commit`, `rollback`, `POST pricing/rule-sets`, recommendations, events | `pricing.*` |
| Channels | `GET channels`, `POST publications/:id/retry`, `POST channels/:id/activate`, `pause` | `distribution.*` |
| Imports | `GET imports`, `POST imports/preview`, `GET imports/:id`, `POST imports/:id/commit` | `import.manage` |
| Website | `GET website`, `GET website/funnel`, `POST website/:id/versions`, `POST website/:id/publish` | `website.*` |

`GET website/funnel` accepts optional `source` or `excludeSource` query parameters (one at a time) to separate consented visits by the event's `campaign.source` tag. The Hotel City Crown external website sends `source=external_website`; the booking-site funnel excludes that source so a person who visits both sites is counted once in each site's report.

## Public, by verified host header

`GET /v1/public/site`, `search`, `POST quotes`, `GET quotes/:id`, `POST bookings`, `GET bookings/:id`, `POST events`, and the labelled `POST simulator/pay`, which production refuses. A site only ever reaches its own hotel.

## Webhooks

- `POST /v1/webhooks/payments/:provider`: signature over the raw body.
- `POST /v1/webhooks/channels/:connectionId`: signature over `connectionId.body`, so an event cannot be replayed at another connection.

Both are simulators today. See `docs/simulators.md`. Passing them says nothing about a live provider.
