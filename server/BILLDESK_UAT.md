# BillDesk fee checkout in UAT

Parents start in School fees, select a child's outstanding fee, edit the amount, and open BillDesk. The Expo app opens the system browser. The PWA uses the current browser window. Return to School fees and open that fee to refresh its payment status. Both clients call the primary API. A successful simulation is recorded in `BillDeskUatOrder` and leaves the school fee ledger and receipts unchanged.

## Merchant endpoints

| Purpose | Address |
| --- | --- |
| Parent payment start page | Deployed parent PWA origin followed by `/payments/start` |
| Transaction notifications | `POST https://api.idpskovvur.com/payments/billdesk/webhook` |
| Browser return supplied as Create Order parameter `ru` | `https://api.idpskovvur.com/payments/billdesk/return` |
| BillDesk hosted UAT checkout | `POST https://uat1.billdesk.com/u2/web/v1_2/embeddedsdk` |

## Enable a controlled test

1. Deploy the backend with its generated Prisma client and both parent clients. The database requires the webhook inbox and UAT order migrations.
2. Configure the backend secret environment with the issued `BILLDESK_MERCHANT_ID`, `BILLDESK_CLIENT_ID`, `BILLDESK_ENCRYPTION_KEY_ID`, `BILLDESK_ENCRYPTION_KEY`, `BILLDESK_SIGNING_KEY_ID` and `BILLDESK_SIGNING_KEY`. Use the raw key material for the symmetric JOSE profile agreed with BillDesk. Confirm the key IDs and webhook content type with the integration team.
3. Set `BILLDESK_UAT_PARENT_IDS` to a comma-separated list of test parent **user IDs** with linked students and outstanding fees. Set `BILLDESK_UAT_ENABLED=true` and restart the backend with the refreshed environment. Keep `BILLDESK_UAT_AUTO_CANCEL=false` unless BillDesk confirms auto-cancellation of late successes for this merchant.
4. Open School fees on each platform. Choose **Net Banking → Test Bank → Success** on the hosted page. Reopen the same fee and refresh after the next worker pass. Also exercise decline, abandoned checkout, duplicate delivery and pending-to-final transitions during certification. Record the merchant order ID, BD trace ID, request timestamp and environment for each test.
5. Disable UAT by setting `BILLDESK_UAT_ENABLED=false` after reconciling the test orders. Production settlement requires separate merchant configuration, ledger posting and receipt issuance before launch.

## Reconciliation and support

The authenticated fee endpoint checks the parent–student link, fee ownership and remaining balance before reserving an order. Only one attempt can reserve a fee at a time. A short-lived single-use launch URL posts the issued hosted fields. The backend validates signed notifications and retrieves the transaction with refund details before accepting a result. A browser exit leaves the order pending.

A worker checks due orders every minute. Pending transactions are scheduled for inquiry after 60 minutes. The default late-success policy retains the reservation, with an additional day-end check at 01:30 IST. A verified rejection releases the fee for another attempt. A late success on a released order or a success that cannot be applied to the fee enters the refund process. Under a confirmed same-day-only policy, older unresolved attempts require school review.

Monitor status, reason and next inquiry time in `BillDeskUatOrder`. Investigate review orders, repeatedly deferred queries and refunds approaching the T+1 02:00 IST exception deadline. Escalate unresolved cases to BillDesk with the API name, order reference, trace ID and IST timestamp. Collect sanitized request and response fields privately if requested. Keep keys, authorization headers and checkout tokens out of support logs.

## BillDesk references

- [Authentication and endpoints](https://docs.billdesk.io/reference/authentications-and-endpoints)
- [Create Order](https://docs.billdesk.io/reference/createorder)
- [Retrieve Transaction](https://docs.billdesk.io/reference/post-payments-v1_2-transactions-get)
- [Create Refund](https://docs.billdesk.io/reference/createrefund)
- [Error handling](https://docs.billdesk.io/reference/handling-errors)
