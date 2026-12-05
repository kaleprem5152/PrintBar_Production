# Rollback procedure

Principle: roll the **application** back first (fast, reversible). Roll the **database** back only as a last resort (slow, can lose orders and payments). Status: **written, not rehearsed**. Rehearse it on staging before the first production deploy (`docs/STAGING.md`).

## Decide

| Symptom | First action |
|---|---|
| New deploy fails the healthcheck / crashes at start | Nothing to do: Railway keeps serving the previous deployment. Fix the variable or code, redeploy. |
| Deploy is live, `/api/ready` 503, DB unreachable | Not a code problem. Check Supabase status and `DATABASE_URL`; do not roll back the app. |
| Deploy is live and a feature is broken (uploads, payments, kiosk) | Roll back the application (below). |
| Payments taken but orders not marked paid / wrong amounts | Roll back the application **and** stop taking payments (put the kiosk in maintenance mode from the admin dashboard). Do not touch the DB; reconcile from Cashfree afterwards. |
| Data corrupted by a migration | Application rollback does not fix data. Follow "Database" below. |

## Application rollback (about 2-5 minutes)

1. Railway dashboard > Service > Deployments. Find the last deployment that was healthy (its commit hash is in your deploy log).
2. Open its menu and choose **Redeploy** (or **Rollback** where offered). Railway re-runs the old image/build and applies the healthcheck before switching.
3. Alternative via git: `git revert <bad-commit>` on the release branch and push; Railway rebuilds. Use this when the old deployment is no longer listed.
4. Verify: `curl -fsS https://<host>/api/health`, `/api/ready`, load the home page, check the kiosk in the admin dashboard.
5. Record what happened (time, commit rolled back from and to, symptom).

Environment variables: a rollback does **not** restore variable values. If the bad release came with variable changes, revert those too (Railway keeps a variable change history in the service Variables > History view; **verify** it is available on your plan).

## Things a rollback does not undo

- **Database migrations.** Old code may not run against a newer schema. This is why every migration in a release must be additive (new nullable columns/tables) and shipped one release before the code that depends on it. Never ship a migration that drops or renames a column in the same release as the code change.
- **`PIN_SALT` changes** invalidate every stored PIN hash. Restore the previous value; PINs issued under the new salt will then fail, so avoid changing it at all.
- **Cashfree orders and refunds** created during the bad window exist at Cashfree regardless of rollback. Reconcile (admin reconciliation) after the app is stable.
- **Storage objects** uploaded during the window stay until the cleanup worker removes them (30 minutes for unpaid uploads once the worker is deployed).

## Database

Order of preference:

1. **Fix forward** with a new additive migration written for the specific problem. Test on staging.
2. **Targeted repair** with a reviewed SQL script run inside a transaction on a copy first (restore the latest dump into a scratch DB, run the script there, compare, then run on production inside `BEGIN; ... COMMIT;` after checking row counts).
3. **Restore from backup** only if data is unrecoverable otherwise. Before doing it:
   - Put the kiosk in maintenance mode and stop the web service so no new orders arrive.
   - Take a fresh dump of the *current* (damaged) database; you may need rows from it.
   - Restore into a **new** database first, verify counts, then point `DATABASE_URL` at it. Do not restore over the live database.
   - Everything written after the backup point is lost (orders, payments). Compare against Cashfree's transaction list for the gap and refund or re-issue manually.
   - Recovery time is whatever the restore test measured in `docs/RAILWAY_DEPLOY.md` section 2; if you never measured it, you do not know it.

## Communicating

- The kiosk shows maintenance mode when the admin sets it; use it for any rollback that takes more than a few minutes.
- Keep a one-line incident log: time, symptom, action, result, follow-up owner.

## After any rollback

- Write down root cause and the check that would have caught it; add a test or a pre-deploy checklist line.
- Redeploy the fix only after it has run on staging.
