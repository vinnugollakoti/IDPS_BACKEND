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

A worker checks due orders every 20 seconds. A launched checkout or a recent signed completion receives faster inquiries; older unresolved attempts are normally checked hourly. The default late-success policy retains the reservation, with an additional day-end check at 01:30 IST. A verified rejection releases the fee for another attempt. A late success on a released order or a success that cannot be applied to the fee enters the refund process. Under a confirmed same-day-only policy, older unresolved attempts require school review.

Monitor status, reason and next inquiry time in `BillDeskUatOrder`. Investigate review orders, repeatedly deferred queries and refunds approaching the T+1 02:00 IST exception deadline. Escalate unresolved cases to BillDesk with the API name, order reference, trace ID and IST timestamp. Collect sanitized request and response fields privately if requested. Keep keys, authorization headers and checkout tokens out of support logs.

## BillDesk references

- [Authentication and endpoints](https://docs.billdesk.io/reference/authentications-and-endpoints)
- [Create Order](https://docs.billdesk.io/reference/createorder)
- [Retrieve Transaction](https://docs.billdesk.io/reference/post-payments-v1_2-transactions-get)
- [Create Refund](https://docs.billdesk.io/reference/createrefund)
- [Error handling](https://docs.billdesk.io/reference/handling-errors)


## Merchant configuration received on 9 December 2026

Local backend configuration now uses merchant `BDUATK1045` and client `bduatk1045sj`. The request signing and encryption key IDs use the issued key ID. The verified BillDesk response uses signing key ID `HMAC`, configured through `BILLDESK_RESPONSE_SIGNING_KEY_ID`. The signature is still verified with the merchant signing secret before payload decryption.

UAT is enabled locally only for parent user ID `252`, registered as `vinnu.learn@gmail.com`. Both parent clients open the hosted test bank flow. Pending orders refresh their stored server status every five seconds while the app is active. Simulator-only checkout controls have been removed.

A direct request from the development machine received a cryptographically verified HTTP 401 with code `GNAUE0006`, indicating an unauthorized source IP. Confirm the AWS instance's actual outbound IPv4 with `curl -4fsS https://checkip.amazonaws.com`, run on the instance, and have BillDesk allowlist that address.

Deploy the updated backend code and securely copy the BILLDESK settings from the local backend environment into the instance's environment. Include the response signing key ID and UAT parent allowlist. Restart the PM2 process with its updated environment. The local environment file is excluded from Git.

On the AWS instance, from the backend server directory, run `./node_modules/.bin/tsx scripts/check-billdesk-uat.ts`. This creates a ₹1 UAT order and verifies its response without changing a student's fees. It does not complete bank authorization.

After the check passes, sign in as the test parent, open School fees, choose an outstanding fee and an amount, then select Open BillDesk test checkout. Choose Net Banking, Test Bank, and the desired result. Return to School fees to view the verified status. Confirm webhook delivery and retrieval on the deployed API before recording certification as complete.

The merchant secrets are stored only in the backend environment. UAT results stay in `BillDeskUatOrder`. Activation of real fee settlement and receipts requires a production merchant rollout.


## Automatic return and cancellation

New orders bind their order ID, child ID, fee ID and client type into an HMAC-protected return URL. The backend verifies returned transaction signatures, immediately retrieves status and redirects web payments to https://parent.idpskovvur.com/payments/start. The child and selected fee are restored after parent authorization. Script-opened PWA checkout windows notify the original app over a same-origin BroadcastChannel and close. A same-window redirect is used if popups are blocked.

Android uses expo-web-browser and the registered idpsparent scheme. Build a new Android binary after installing this update. The callback returns to idpsparent://payments/return after backend processing. The browser session then closes and payment status refreshes in the app. Cold-start returns restore the linked child and fee screen.

The checkout bridge automatically submits its form with a nonce-authorized script. It contains no intermediate Continue button.

A gateway terminal_state=111 or an authenticated Cancel checkout request records CANCEL_REQUESTED and initiates a retrieve request. A verified decline releases the fee immediately. A verified 404 response for a closed checkout records CANCELLED and releases the reservation. A bank-pending result continues to block duplicate payment attempts, with a clear closed-checkout message and automatic status refresh. Browser closure alone triggers status verification. Released orders remain eligible for late-success reconciliation and refund.

Deploy the backend and PWA updates together and install a new Android build. Migration 20261209130000_billdesk_verification_lease serializes scheduled and interactive gateway queries across backend processes. The schema migration has been applied to the configured database, along with the previously pending additive Google identity migration.


## Test Bank failure investigation

The deployed status endpoint was checked using a temporary parent device session, which was revoked after the diagnostic. UAT was enabled for the configured parent. Three recent attempts remained pending and the notification inbox contained no events.

BillDesk documents both signed JSON transaction responses and signed encrypted responses for hosted checkout. Browser returns and the webhook now accept either format after verifying HS256, the merchant client ID and the configured signing key ID. REST API responses remain encrypted-only. The webhook also accepts a signed transaction_response in form or JSON envelopes, plus raw JOSE. Unsigned transaction objects are rejected.

Both verified return and webhook signals are recorded in the existing `BillDeskWebhookEvent` inbox. A matching success signal can supply the transaction ID for server-side Retrieve Transaction, but never confirms an order by itself. A valid merchant-signed return state can still trigger retrieval when the callback lacks a valid transaction signature. Repeated or concurrent callbacks do not invalidate an active verification lease. On startup the UAT worker releases only legacy reservations that are already marked successful and have a verified transaction reference; pending reservations stay locked. Parent apps can use **Check payment status** without starting a new charge.

Run the read-only inspection command on the allowlisted AWS instance to obtain the actual bank status and error description. Use scripts/inspect-billdesk-uat.ts followed by the merchant order ID. It prints only transaction references, amounts, status and error information. It does not create a payment or change fee records.

Do not classify a pending result as a decline. The current response from the developer machine remains HTTP 401 GNAUE0006 because its outbound IP is not allowlisted. SSH to the AWS instance timed out during this investigation.
