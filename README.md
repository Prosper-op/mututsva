# Mututsva Fuel Station Management System

Mututsva is a multi-company, multi-station fuel operations application. In the Supabase deployment, each company owns separate station workspaces; company managers can administer their company's stations and users, while platform administrators manage companies. Staff can be assigned to multiple stations within one company. Operational records remain isolated by station.

## Run locally

Install Node.js 22 or newer and run from this project folder:

```powershell
npm start
```

Open http://127.0.0.1:3000. On first launch, create the system administrator using a unique email and a password with at least 12 characters. Add service stations and named staff accounts in Platform access. Station users manage station settings and operations from their assigned station. A new station starts with zero stock; record and approve a delivery before recording sales. A matching pump shift must be open for each sale.

Copy `.env.example` to `.env.local` only when overriding defaults. `npm run check` performs JavaScript syntax checks and the local server test suite.

The local database is `data/mututsva.sqlite`. Set `DB_PATH` to choose a different database file. The frontend and API are served from the same origin, so login cookies and station selection use one host.

## Cookie and browser storage choices

The first-visit notice lets users choose **Essential only** or **Accept all**. A first-party, `SameSite=Lax` cookie remembers that choice for one year and is marked `Secure` on HTTPS. Accepting optional preferences allows the selected color theme to be saved in browser local storage; choosing Essential only removes that saved preference. Users can reopen Cookie preferences from the sign-in screen or app header. Sign-in remains unchanged, and the app does not use analytics or advertising cookies.

## Deploy with Supabase and Vercel

The Vercel deployment uses Supabase Auth for sign-in and Postgres for station records. The SQLite server remains available for local use; Vercel uses the serverless API in `api/`.

1. Create a Supabase project and run [`supabase/schema.sql`](./supabase/schema.sql) in the Supabase SQL Editor. The script creates the initial “Mututsva Group” for existing stations and assigns existing station users to their current station. Re-run it when upgrading an existing deployment before deploying the matching application code.
2. Import this GitHub repository into Vercel and add these environment variables for Preview and Production:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY` (or `SUPABASE_PUBLISHABLE_KEY`)
   - `SUPABASE_SERVICE_ROLE_KEY`
3. Deploy the project. Open the Vercel URL and create the first System Administrator. Initial setup also creates the first station.
4. Configure Supabase Auth email/redirect settings for the Vercel domain before inviting or onboarding staff.

Keep the service-role key private and server-side; never add it to frontend code or commit it. The API denies direct browser access to database tables and enforces company boundaries, station assignments, and role permissions on every request. Company Manager access spans only the manager's company; station staff are restricted to explicitly assigned stations.

### Import existing SQLite data

Use the local SQLite database before you replace or retire it. The importer is read-only against SQLite and performs a dry run by default. It requires the Supabase schema and initial administrator to be set up first. To obtain environment values privately, use Vercel CLI to pull them to an ignored local file, then run:

```sh
npx vercel env pull .env.local
set -a
. ./.env.local
set +a
npm run migrate:supabase
```

Review the dry-run counts. The importer refuses to overwrite a station that already contains operational records. For the actual one-time import, run `CONFIRM_SUPABASE_IMPORT=YES npm run migrate:supabase` after loading the same environment variables. If Supabase already has multiple stations, set `MIGRATION_TARGET_STATION_ID` to the intended empty station.

Legacy SQLite password hashes cannot be reused by Supabase Auth. Imported staff accounts are therefore created inactive with unknown random passwords. A platform administrator must reset each password and activate the account in Platform access before staff can sign in. The legacy administrator is not imported; use the new Supabase administrator account. Keep the SQLite database and a separate backup until the imported records and access have been reviewed.

## Run in a container

Build and run with a persistent volume mounted at `/data`:

```sh
docker build -t mututsva-fsms .
docker run -d --name mututsva -p 3000:3000 -v mututsva-data:/data mututsva-fsms
```

For a cloud container host, configure a durable disk mounted at `/data`, route HTTPS traffic to port 3000, and run one application instance. Do not run multiple app replicas against the same SQLite database. The `/healthz` endpoint is available for host health checks. Keep database files and backups private.

## Included workflows

- Platform administrators can create companies and stations, manage accounts and station assignments across companies, reset passwords, and deactivate accounts, but cannot view or change station sales, stock, deliveries, shifts, expenses, reports, or station audit trails. Company managers can administer users and stations within their company and operate across its stations. Station staff can access only their explicitly assigned stations. Access changes revoke existing sessions; at least one active platform administrator must remain.
- Station managers can upload or remove their station's PNG, JPG, or WebP logo (up to 400 KB). It is stored with that station's settings and shown in its signed-in workspace.
- The workspace includes a light/dark theme toggle and remembers the selected theme in the browser.
- Seven server-enforced Supabase roles: System Administrator, Company Manager, Station Manager, Supervisor, Cashier, Fuel Attendant, and Accountant. The local SQLite mode retains the six station/platform roles and does not yet support company tenancy.
- First administrator setup, sign-in/sign-out, administrator password resets, scrypt password hashes and HttpOnly SameSite cookies in local mode; Supabase-managed sessions in Vercel mode.
- Fuel products, purchase orders with manager approval, supplier deliveries linked to those orders, physical tank dips, reviewed stock adjustments, and a stock movement ledger.
- POS sales tied to an open pump shift, with saved selling prices and payment methods. Sales, pump meter readings, and collections remain separate records.
- Shift close and manager reconciliation, with variance notes. Sale reversals require manager approval; stock returns only if the reviewer confirms fuel was not dispensed.
- Customer credit accounts with credit limits, balances, repayment records, and validation that prevents credit sales beyond an account's limit.
- Expenses, date-selectable sales reports, CSV exports, user/station/product/supplier configuration, an audit trail, and administrator-only database downloads.

## Operational limits

This is an early release, not a production-certified system. Each station currently models one storage tank per fuel product. It has employee and configurable pump registries, station JSON backup/restore, browser print/PDF reports, enhanced health reporting, and automated tests, but no automated dispenser integration or physical receipt printer integration. Company records currently store a base currency and tax jurisdiction, but statutory payroll and tax calculations, a full double-entry accounting ledger, and dedicated HR, maintenance, and CRM workflows are not implemented. Do not rely on the current system for payroll or statutory tax compliance. Check role access and operating calculations against real procedures before relying on the system. Production hosting needs HTTPS, restricted database access, monitoring, backup retention, and a rehearsed restore process.
# Railway deployment (SQLite container)

The repository includes `railway.json` and a Dockerfile-based deployment configuration.

1. Create a Railway project from the `Prosper-op/mututsva` GitHub repository.
2. Deploy the service using the repository's Dockerfile.
3. In the service settings, add a volume mounted at `/data`. The SQLite database is stored at `/data/mututsva.sqlite`; without this volume, database changes can be lost when the container is replaced.
4. Generate a Railway public domain for the service. Railway routes traffic to the app's `PORT` environment variable.
5. Open the public URL and complete the one-time setup to create the first System Administrator. Use a unique strong password and keep it private.

The app automatically sets `HOST=0.0.0.0` and `DB_PATH=/data/mututsva.sqlite` in the Dockerfile. Do not add an administrator password to Railway variables or source control. Back up important records regularly using the in-app administrator backup.

Railway's Free plan has a small monthly usage allowance and sleeps when idle. The first visit after idle can be delayed, and the service can stop after exhausting that allowance. Confirm the current plan limits in Railway before relying on this deployment for live station operations.
