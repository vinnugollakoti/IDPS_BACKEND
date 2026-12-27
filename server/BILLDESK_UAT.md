# BillDesk UAT readiness report — 23 December 2026

**Not a production sign-off.** Local checks use a disposable PostgreSQL database and a simulated BillDesk gateway. No production fee payments or tax receipts are issued in UAT. Never submit simulated messages or screenshots as bank evidence.

## Answers to BillDesk

These answers refer to the revised UAT implementation, not a deployed service. Do not send a final YES for item 4 or certify UAT until the provider has actually delivered both outcomes. Items 8 and 10 also require acceptance by the merchant's configured gateway.

| # | Implemented | Verification |
|---|---|---|
| 1 | YES | Provider JOSE signature and client/key identity checked before using auth_status. Merchant, order, amount and INR currency must match. |
| 2 | YES (UAT) | Only a matching webhook with auth_status 0300 can issue the test payment receipt. Failure and pending show acknowledgements only. No real ledger credit or school fee receipt. |
| 3 | YES | Scheduled and parent-requested Retrieve Transaction calls check status by mercid, orderid and boolean refund_details: true. |
| 4 | NO (live delivery unverified) | Server route implemented. Only verified webhook success can confirm an order. RU form POST restores navigation and stores evidence; it cannot post, release funds or trigger a refund. Confirm BillDesk registered the exact webhook and observe delivery on AWS. |
| 5 | YES (new traffic) | Store untouched encoded requests and responses encrypted in BillDeskExchange with source, order, API trace and timestamp. Never reconstruct a signed message. Historical messages cannot be recovered. |
| 6 | YES | SchoolFees, IDPSKovvur and client channel always populated. Fee purpose and year included where available. |
| 7 | YES | Exactly additional_info1 through additional_info7 in additional_info. NA fallback. |
| 8 | YES (local) | Key spelling and casing follow the Create Order and Retrieve references. Validate against live UAT too. |
| 9 | YES | Fresh 128-bit random alphanumeric IDs, unique database keys for order and request trace. Separate stable business reference for refunds. |
| 10 | YES (local) | Required merchant, order, time, currency, amount, RU, item, device and trace data included. Confirm merchant-specific requirements in UAT. |
| 11 | YES | INR amount formatted with two fractional digits. |
| 12 | YES | Additional info strips everything except ASCII letters, digits and @ , . ?; an empty result becomes NA. |
| 13 | YES | Static RU and webhook, no query strings. App navigation happens separately after the form POST. |

## Deployment and configuration

- Apply migration `20261223100000_billdesk_uat_evidence` before starting the new backend. It was applied to the configured database and the local test databases. Legacy mixed return/webhook rows are not trusted as webhooks.
- Deploy the regenerated Prisma client and backend, redeploy the Parent PWA, and build the updated native Parent app. Retire older worker processes: old code could treat Retrieve as successful settlement.
- Use the existing UAT secrets: BILLDESK_MERCHANT_ID, BILLDESK_CLIENT_ID, BILLDESK_ENCRYPTION_KEY_ID, BILLDESK_ENCRYPTION_KEY, BILLDESK_SIGNING_KEY_ID, BILLDESK_SIGNING_KEY and BILLDESK_RESPONSE_SIGNING_KEY_ID. Keep BILLDESK_UAT_ENABLED=true for testing and BILLDESK_UAT_PARENT_IDS limited to authorized test parent user IDs. Leave BILLDESK_UAT_AUTO_CANCEL=false unless explicitly approved. No new secret is required. Keep UAT keys available until evidence is exported. Never share the keys.
- Confirm outbound IP allowlisting, HTTPS POST access without login or redirects, preservation of the request body, and provider registration:
  - Browser form POST RU: https://api.idpskovvur.com/payments/billdesk/return
  - Server webhook POST: https://api.idpskovvur.com/payments/billdesk/webhook
- Checkout only uses https://uat1.billdesk.com/u2. Do not substitute production credentials. A separate production rollout must implement actual school-ledger posting and official receipts.

## Obtain the proof

1. In School fees, use an authorized parent and a linked outstanding fee. Run two **new** hosted Test Bank checkouts: one Success and one Failure. Use different order IDs. A browser close or cancelled checkout is not a bank failure.
2. Capture each acknowledgement with the logo, Online payment, gateway reference, merchant order ID, amount, transaction status, purpose and IST date/time. Only failure should show transaction_error_desc. If a value is missing, resolve it before sending the screenshot. Do not capture private student information.
3. Wait for the scheduled worker (20-second tick) to record matching Retrieve results. If success is reported by Retrieve but no webhook arrives, the reservation stays locked. Do not force another charge. Ask BillDesk to check webhook delivery and resend the signed event. A verified 0399 decline permits retry. An authenticated cancellation must be independently checked before release.
4. On the authorized backend host, export the pair using `pnpm exec tsx scripts/export-billdesk-uat.ts SUCCESS_ORDER_ID FAILURE_ORDER_ID`. This requires the original UAT keys. The exporter verifies the stored messages, refuses missing or mismatched evidence and writes a private temporary evidence.txt (mode 0600). For each order it includes the original encoded and decoded Create Order, webhook, Retrieve Transaction and, when available, browser response. Both API requests include trace and timestamp.
5. Review the file privately. It may contain customer data and hosted checkout parameters. Do not paste it in logs, tickets or source control. Send only via the provider-approved secure channel, together with screenshots and the completed checklist. Restrict access and remove the temporary export after transfer. Follow the school's retention policy for the archived data.
6. Only after confirming those results, have the merchant acknowledge UAT satisfaction and request production credentials. No attestation has been made on the school's behalf.

## Local verification

For an abandoned checkout, app/browser dismissal requests a status check for
that parent's specific order. A hosted terminal_state=111 return must match
the signed checkout cookie. Neither signal posts a payment or proves cancellation.
The worker also checks expired, unconfirmed orders after one hour if no close
signal arrived. A reservation is released as cancelled only after two signed
Retrieve not_found_error/TRNFE0001 replies at least ten seconds apart, with
no transaction, signed return, webhook or successful Retrieve response on file.
This closes the local checkout, not a bank transaction. Known pending payments
stay protected from retries, even when BILLDESK_UAT_AUTO_CANCEL is enabled.
For a device smoke test, exercise Android Back, popup close, and same-tab Back,
then verify a completed payment and a real pending payment remain protected.

- Simulated JOSE gateway and real PostgreSQL: checkout ownership, overpayment, duplicate submission, single-use checkout, signed and tampered callbacks, correlation checks, pending and failed outcomes, webhook confirmation, late success/refund, cancellation checks and unchanged fee ledger.
- Ledger isolation: neither RU nor Retrieve success alone may generate a receipt. A server inquiry can report gateway success while the UAT order waits for webhook confirmation.
- UAT archive test: original API request and return payload round-trip, private evidence export and rejection of a wrong outcome.
- Parent app: TypeScript and Android Metro export. Parent PWA: TypeScript and production build. These do not replace device tests or gateway screenshots.

References: [Create Order](https://docs.billdesk.io/reference/createorder), [Retrieve Transaction](https://docs.billdesk.io/reference/post-payments-v1_2-transactions-get), [Neo hosted checkout](https://docs.billdesk.io/docs/neo-full-redirect). The merchant email specifies a JSON boolean for refund_details; the public reference labels it a string enum but describes a boolean. Validate the agreed boolean in the live UAT exchange before final acceptance.
