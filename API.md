# CALFIT API

Versioned REST API for the CALFIT gym management app. Default local base URL: `http://localhost:3000/api/v1`. The interactive OpenAPI/Swagger page is available at `/api/docs` outside production.

## Conventions

- Protected routes use `Authorization: Bearer <accessToken>`. OTP request and verification, gym preview/join, and invitation acceptance are public; most other routes require authentication and role or gym membership checks.
- Send JSON with `Content-Type: application/json` unless the route accepts a file upload. IDs in paths are resource identifiers such as `gymId`, `memberId`, and `feeId`.
- Dates and date-only values are interpreted with the API's India time boundaries. Paginated collection endpoints return cursors where documented in their controller descriptions.
- Validation errors use the API's standard exception response. Check each route's implementation/schema for exact body fields, query options, and response shape. Swagger includes the generated request and response details.

## Health and root

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Root/status response |
| GET | `/health` | API and database reachability |

## Authentication and user profile

| Method | Path | Purpose |
|---|---|---|
| POST | `/auth/otp/request` | Request a sign-in OTP |
| POST | `/auth/otp/verify` | Verify OTP and obtain tokens |
| POST | `/auth/refresh` | Refresh access token |
| POST | `/auth/logout` | Revoke current session |
| POST | `/auth/logout-all` | Revoke all sessions |
| GET | `/auth/me` | Current authenticated user |
| GET | `/users/username-available` | Check username availability |
| PUT | `/users/me/profile` | Create/replace own profile |
| PATCH | `/users/me/profile` | Update own profile fields |
| POST | `/users/me/guardian` | Add guardian details |
| POST | `/users/me/guardian/verify` | Verify guardian consent |
| GET | `/users/me/plans` | List own plans across gyms |
| GET | `/users/me/plans/:assignmentId` | Get a plan in full |
| GET | `/users/me/streak` | Own check-in streak |
| GET | `/users/me/check-ins` | Own check-in history |
| GET | `/users/me/notifications` | Own notifications, newest first (`limit`, `cursor`) |
| PATCH | `/users/me/notifications/:notificationId/read` | Mark a notification as read |
| POST | `/users/me/device-tokens` | Register an Expo push token (`token`, `platform`) |
| DELETE | `/users/me/device-tokens` | Remove an Expo push token; call before logout |

## Internal admin

Answers 404 unless `ADMIN_API_KEY` is configured. Send the key in the `x-admin-api-key` header.

| Method | Path | Purpose |
|---|---|---|
| GET | `/internal/admin/gyms` | List gyms (`q`, `status`, `subscriptionStatus`, `limit`, `cursor`) |
| GET | `/internal/admin/gyms/:gymId` | One gym with owners, member counts and last check-in |
| GET | `/internal/admin/gyms/:gymId/audit-log` | Gym audit log, newest first (`limit`, `cursor`) |
| PATCH | `/internal/admin/gyms/:gymId/status` | Suspend or reactivate (`status`: `ACTIVE` or `SUSPENDED`, and `reason`) |
| PATCH | `/internal/admin/gyms/:gymId/subscription` | Set `status` (`TRIAL`, `ACTIVE`, `READ_ONLY`) and/or `trialEndsAt` |

## Gyms and membership

| Method | Path | Purpose |
|---|---|---|
| POST | `/gyms` | Create a gym |
| GET | `/gyms/preview` | Preview a gym/join code |
| POST | `/gyms/join` | Request to join a gym |
| GET | `/gyms/:gymId` | Get gym details |
| PATCH | `/gyms/:gymId` | Update gym details |
| GET | `/gyms/:gymId/join-requests` | List join requests |
| POST | `/gyms/:gymId/join-requests/:memberId/approve` | Approve join request |
| POST | `/gyms/:gymId/join-requests/:memberId/reject` | Reject join request |
| GET | `/gyms/:gymId/holidays` | List gym holidays |
| POST | `/gyms/:gymId/holidays` | Add gym holiday |
| DELETE | `/gyms/:gymId/holidays/:holidayId` | Remove gym holiday |
| GET | `/gyms/:gymId/members` | List members |
| GET | `/gyms/:gymId/members/summary` | Member counts by status |
| GET | `/gyms/:gymId/members/:memberId` | Get member details |
| POST | `/gyms/:gymId/members` | Add a member |
| DELETE | `/gyms/:gymId/members/:memberId` | Remove a member |
| PUT | `/gyms/:gymId/membership/whatsapp-consent` | Update WhatsApp consent |
| POST | `/gyms/:gymId/membership/accept` | Accept membership invitation |

## Trainers and check-ins

| Method | Path | Purpose |
|---|---|---|
| POST | `/gyms/:gymId/trainers` | Invite/add trainer |
| GET | `/gyms/:gymId/trainers` | List trainers |
| DELETE | `/gyms/:gymId/trainers/:trainerId` | Remove trainer |
| POST | `/gyms/:gymId/trainer-invitation/accept` | Accept trainer invitation |
| PUT | `/gyms/:gymId/trainers/:trainerId/members/:memberId` | Assign member to trainer |
| DELETE | `/gyms/:gymId/trainers/:trainerId/members/:memberId` | Unassign member |
| GET | `/gyms/:gymId/trainers/:trainerId/members` | List trainer's members |
| GET | `/gyms/:gymId/check-in-qr` | Get gym check-in QR data |
| POST | `/gyms/:gymId/check-ins` | Check in using QR/code |
| POST | `/gyms/:gymId/members/:memberId/check-ins` | Record member check-in |
| POST | `/gyms/:gymId/check-ins/:checkInId/void` | Void a check-in |
| GET | `/gyms/:gymId/check-ins` | List gym check-ins |

## Fees and reminders

| Method | Path | Purpose |
|---|---|---|
| GET | `/gyms/:gymId/plans` | List fee plans |
| POST | `/gyms/:gymId/plans` | Create fee plan |
| PATCH | `/gyms/:gymId/plans/:planId` | Update fee plan |
| POST | `/gyms/:gymId/members/:memberId/fees` | Create member fee |
| GET | `/gyms/:gymId/fees` | List fees |
| GET | `/gyms/:gymId/fees/:feeId` | Get fee details |
| POST | `/gyms/:gymId/fees/:feeId/payments` | Record payment |
| POST | `/gyms/:gymId/fees/:feeId/payments/:paymentId/reverse` | Reverse payment |
| POST | `/gyms/:gymId/fees/:feeId/waive` | Waive fee balance |
| GET | `/gyms/:gymId/membership/fees` | Member's own fee information |
| GET | `/gyms/:gymId/reminders/settings` | Read reminder settings |
| PATCH | `/gyms/:gymId/reminders/settings` | Update reminder settings |
| POST | `/gyms/:gymId/reminders/enable` | Enable reminders |
| POST | `/gyms/:gymId/reminders/disable` | Disable reminders |
| GET | `/gyms/:gymId/reminders/history` | Reminder activity history |
| GET | `/gyms/:gymId/reminders/preview` | Preview upcoming reminders |

## Plans and templates

| Method | Path | Purpose |
|---|---|---|
| POST | `/gyms/:gymId/workout-templates` | Create workout template |
| GET | `/gyms/:gymId/workout-templates` | List workout templates |
| GET | `/gyms/:gymId/workout-templates/:templateId` | Get workout template |
| PUT | `/gyms/:gymId/workout-templates/:templateId` | Replace workout template |
| DELETE | `/gyms/:gymId/workout-templates/:templateId` | Delete workout template |
| POST | `/gyms/:gymId/diet-templates` | Create diet template |
| GET | `/gyms/:gymId/diet-templates` | List diet templates |
| GET | `/gyms/:gymId/diet-templates/:templateId` | Get diet template |
| PUT | `/gyms/:gymId/diet-templates/:templateId` | Replace diet template |
| DELETE | `/gyms/:gymId/diet-templates/:templateId` | Delete diet template |
| POST | `/gyms/:gymId/members/:memberId/plans` | Assign plan to member |
| GET | `/gyms/:gymId/members/:memberId/plans` | List member plan history |
| POST | `/gyms/:gymId/plan-assignments/:assignmentId/archive` | Archive assigned plan |

## Dashboard, broadcasts, and imports

| Method | Path | Purpose |
|---|---|---|
| GET | `/gyms/:gymId/dashboard` | Gym dashboard summary |
| GET | `/gyms/:gymId/dashboard/quiet-members` | Members with low activity |
| GET | `/gyms/:gymId/dashboard/trends` | Gym activity trends |
| POST | `/gyms/:gymId/broadcasts` | Create broadcast |
| GET | `/gyms/:gymId/broadcasts` | List broadcasts |
| POST | `/gyms/:gymId/broadcasts/:broadcastId/unpin` | Unpin broadcast |
| DELETE | `/gyms/:gymId/broadcasts/:broadcastId` | Delete broadcast |
| GET | `/gyms/:gymId/member-imports/template` | Download import template |
| POST | `/gyms/:gymId/member-imports/preview` | Preview member import |
| POST | `/gyms/:gymId/member-imports` | Import members |
| GET | `/gyms/:gymId/member-imports` | List import history |
| GET | `/gyms/:gymId/member-imports/:importId` | Get import and row results |

## Response codes

Successful responses use standard `2xx` status codes; delete operations that have no response body use `204 No Content`. Errors include validation failures (`400`), unauthenticated requests (`401`), insufficient permissions (`403`), missing resources (`404`), and state/conflict errors (`409`). Exact status and payload depend on the route.

For exact schemas, enums, query parameters, and response models, run the app in development and open `http://localhost:3000/api/docs`.
