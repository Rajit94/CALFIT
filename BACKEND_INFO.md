# CALFIT Backend

## Overview

CALFIT's backend is a versioned REST API for gym operations and member features. It is built with TypeScript and NestJS, uses PostgreSQL through Prisma, and validates environment variables and request payloads with Zod.

## Technology

- **Runtime/language:** Node.js and TypeScript (ES modules)
- **Framework:** NestJS 12 with Express
- **Database/ORM:** PostgreSQL and Prisma 6
- **Authentication:** Phone OTP, JWT access tokens, rotating refresh tokens
- **API documentation:** Swagger / OpenAPI
- **Testing:** Vitest, Supertest, and end-to-end tests
- **Scheduled work:** NestJS Schedule; fee reminder job is controlled by configuration

## API

- Local base URL: `http://localhost:3000/api/v1`
- Swagger UI: `http://localhost:3000/api/docs` (not served when `NODE_ENV=production`)
- Health check: `GET /api/v1/health`
- Routes are grouped around auth, users, gyms, members, fees, check-ins, trainers, plans, dashboard, broadcasts, imports, and reminders.
- See [API.md](API.md) for the route catalog and auth flow.

## Run locally

1. Install dependencies: `npm install`
2. Create a PostgreSQL database and copy `.env.example` to `.env`.
3. Set `DATABASE_URL`, `JWT_ACCESS_SECRET`, and `OTP_PEPPER`. The two secrets must each be at least 32 characters and should be different random values.
4. Apply the Prisma migrations: `npx prisma migrate deploy`
5. Start the API: `npm run start:dev`

The default port is `3000`. Configuration is validated at startup; the process will fail to start when required values are missing or invalid.

## Environment variables

| Variable | Purpose | Default / notes |
|---|---|---|
| `NODE_ENV` | Runtime mode | `development`; allowed: `development`, `test`, `production` |
| `PORT` | HTTP port | `3000` |
| `DATABASE_URL` | PostgreSQL connection | Required |
| `JWT_ACCESS_SECRET` | Signs access JWTs | Required, minimum 32 characters |
| `JWT_ACCESS_TTL_SECONDS` | Access-token lifetime | `900` seconds |
| `REFRESH_TTL_DAYS` | Refresh-session lifetime | `30` days |
| `OTP_PEPPER` | Key material for OTP hashes | Required, minimum 32 characters; use a distinct secret |
| `OTP_PROVIDER` | OTP delivery mode | `console` or `msg91`; console is disallowed in production |
| `MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID` | MSG91 credentials | Required when `OTP_PROVIDER=msg91` |
| `ADMIN_API_KEY` | Enables the internal admin route | Optional, minimum 32 characters |
| `EXPO_ACCESS_TOKEN` | Enables push through Expo | Optional; in-app only when unset |
| `OTP_DEV_FIXED_CODE` | Fixed OTP for local testing | Optional, exactly six digits; disallowed in production |
| `OTP_TTL_SECONDS` | OTP lifetime | `300` seconds |
| `OTP_MAX_ATTEMPTS` | Attempts per OTP | `5` |
| `OTP_RESEND_COOLDOWN_SECONDS` | Delay between OTP requests | `30` seconds |
| `OTP_MAX_SENDS_PER_PHONE_PER_HOUR` | OTP request limit per phone | `5` |
| `OTP_MAX_SENDS_PER_IP_PER_HOUR` | OTP request limit per IP | `20` |
| `WHATSAPP_PROVIDER` | WhatsApp delivery mode | `disabled`; `console` is development/test only |
| `FEE_REMINDERS_JOB_ENABLED` | Enables the scheduled WhatsApp and in-app/push reminder jobs | `false` |

See `.env.example` and `src/config/env.schema.ts` for the authoritative configuration and limits.

## Useful commands

| Command | Action |
|---|---|
| `npm run start:dev` | Start with watch mode |
| `npm run build` | Compile the NestJS app |
| `npm run test` | Run unit tests with Vitest |
| `npm run test:e2e` | Run end-to-end tests |
| `npm run lint` | Lint source and tests |
| `npm run prisma:validate` | Validate Prisma schema |
| `npm run db:seed` | Run Prisma seed script |

## Project structure

- `src/auth/` — OTP sign-in, sessions, JWT guards, and token refresh
- `src/users/` — user profile and guardian consent
- `src/gyms/`, `src/members/`, `src/trainers/` — gym and membership operations
- `src/fees/`, `src/fee-reminders/` — fees, payments, and reminders
- `src/check-ins/` — gym check-ins and member streaks
- `src/plans/` — workout/diet templates and member plans
- `src/dashboard/`, `src/broadcasts/`, `src/member-imports/` — dashboard, notices, and imports
- `src/common/` — shared validation, errors, logging, and date helpers
- `src/prisma/` — Prisma database service/module
- `prisma/` — database schema, migrations, and seed setup

## Authentication summary

Request an OTP at `POST /api/v1/auth/otp/request`, then verify it at `POST /api/v1/auth/otp/verify`. Verification creates an account for a new phone number and returns an access token plus a refresh token. Send the access token as a Bearer token for protected endpoints. Refresh tokens are single-use and rotate: on refresh, replace both tokens with the returned pair. Use `/auth/logout` to end one session or `/auth/logout-all` to revoke every session.
