# Trackit

Baladiya health card renewal tracker for Half Million area managers.

- **Area managers** sign in and see only their own employees: verify, add, edit and alerts.
- **Admin** sees every area and store, filters by area manager, imports from the template, creates area-manager logins, and has the AI assistant (admin only).

Status: **Expired** (date passed), **Due ≤ 45 days** (`DUE_DAYS` in `src/app.js`), **OK**, plus **Not verified yet** and **Date missing**.

## How it works

- Single page: `index.html`, assembled by `sh build.sh` from `base.html` and `src/` (it also writes the alert email's report module). Hosted on GitHub Pages: every push to `main` is published automatically at trackit.hmreport.com.
- Data, logins and live updates: Supabase project `hm-fieldnote` (tables `trackit_profiles`, `trackit_staff` and other `trackit_*` tables; row-level security keeps each manager to their own staff).
- Bulk import (admin): `trackit_import_v4` database function matches rows on **Employee ID** (new → added, changed → updated, same → skipped).
- AI assistant (admins only; the function refuses other logins): Supabase Edge Function `trackit-ask` calls Google Gemini (free tier). It never receives Iqama or mobile numbers. The key is stored as the `GEMINI_API_KEY` secret in Supabase, never in this code.
- Admin user management: Edge Function `trackit-admin-users`.

No employee data is stored in this repository.
