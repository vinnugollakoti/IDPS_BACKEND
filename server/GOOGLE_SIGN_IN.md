# Google sign-in rollout

The six clients exchange a Google ID token at `POST /auth/google` for a school
session. Google sign-in does not create a school account. The registered email
must match a verified Gmail or Google Workspace account; the first successful
sign-in also binds the account to Google's stable subject ID. The school role
still controls access. The school office must verify ownership before changing a
registered login address or resetting a Google identity link.

## Google Cloud configuration

- Create or use a Web OAuth client. Add the exact HTTPS origins of Teacher PWA,
  Parent PWA and Admin Portal as authorized JavaScript origins (and the exact
  local test origins, if needed). Use an External audience if families and staff
  use personal Google accounts. Add test users while the Google app is in Testing.
- Create Android OAuth clients for each package and signing certificate:
  `com.idps.teacherapp`, `com.idpskovvur.parentapp`, and
  `com.idpskovvur.busdriver`. For distributed builds, use the **Play App Signing**
  SHA-1, not only the upload key. Register separate debug SHA-1s if needed.
- For iOS native builds, register the correct bundle IDs and supply each iOS
  OAuth client ID. The Expo config derives the reversed Google URL scheme.
- No OAuth client secret is needed for this ID-token exchange. The client ID is public.

## Environment and deployment

- Backend: `GOOGLE_OAUTH_CLIENT_IDS` is a comma-separated allowlist of the Web
  client IDs used as token audiences.
- For the Teacher Android test, add `743509041319-488mhbp5dmp6lhe94a94vr3n7ulhee58.apps.googleusercontent.com`
  to that allowlist in the AWS backend environment. Teacher Android uses this
  public client ID by default; an explicit build setting can override it.
- Teacher Android/PWA, Parent Android, Driver: `EXPO_PUBLIC_GOOGLE_CLIENT_ID`
  is the Web client ID. Native iOS also uses `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID`.
- Parent PWA and Admin Portal: `VITE_GOOGLE_CLIENT_ID` is the Web client ID.
- Apply migration `20261209090000_google_identity` before deploying the backend.
  Build new native binaries; the Google SDK does not run in Expo Go.
- Verify all six sign-ins before setting `DISABLE_EMAIL_OTP=true` on the
  backend. It disables legacy email OTP for old builds too, including the old
  parent reviewer flow.

## Teacher Android review

Deploy the server and build the updated teacher APK/AAB together. The Android
app sends `platform: "android"` to `/auth/google`. After Google verification,
`idpsplaystorelogin@gmail.com` receives a 12-hour read-only demo session, not a
school account. Do not create a User/Teacher record for this address. The
former teacher password endpoint is retired; no reviewer password hash is needed.

Test on a clean Play-signed installation: choose **Sign in with Google**, select
the review account, then open **Students Hub → Sample Student**. Verify that
reopening the app retains the sample roster and signing out returns to Google
sign-in. Provide reusable access instructions privately in Play Console. Resolve
any Google sign-in challenges and verify access to all features required for
review before submission; this workspace only demonstrates the student roster.

## Parent Android review

Use the same verified Google address, `idpsplaystorelogin@gmail.com`, in the
updated Parent Android build. It sends `app: "parent"` and `platform: "android"`.
The signed review session selects only the parent sample routes for 12 hours.
No User, Parent, student seed, review hash or OTP is required. Both demo sessions
are isolated from school accounts, payments, push registrations and writes.
The platform field selects a flow; it is not proof of a device's identity.
