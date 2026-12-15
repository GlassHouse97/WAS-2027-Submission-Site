# WAS 2027 Data Snowdown Submission Portal

Contestants upload their challenge results and receive a private receipt code. The data team downloads entries, grades them manually, and publishes scores and feedback. The portal can run on its own `workers.dev` URL and be linked from the Winter Analytics Summit website.

## Run locally

Requires Node.js 22.12 or newer. In PowerShell, from the repository root:

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Open the URL printed by Wrangler. The participant portal is `/` and the staff review dashboard is `/admin/`. The example variables contain local test credentials. Wrangler creates separate local D1 and R2 state under `.wrangler/`.

## Deploy using your Cloudflare GitHub connection

1. In the Cloudflare account that owns your `workers.dev` subdomain, create a D1 database called `was-2027-submissions` and an R2 bucket called `was-2027-submission-files`. Keep public access disabled on the bucket. If the account needs R2 activation, complete the [R2 setup](https://developers.cloudflare.com/r2/get-started/).
2. Apply the D1 schema from the repository root. Sign in to the same Cloudflare account if prompted.

   ```powershell
   npx wrangler login
   npm run db:remote
   ```

3. In [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), select **Create application** and connect the `GlassHouse97/WAS-2027-Submission-Site` GitHub repository. Use these [Workers Builds settings](https://developers.cloudflare.com/workers/ci-cd/builds/).

   | Setting | Value |
   | --- | --- |
   | Worker name | `was-2027-submission-site` |
   | Production branch | `main` |
   | Root directory | Repository root |
   | Build command | Leave blank |
   | Deploy command | `npx wrangler deploy` |
   | Non-production branch builds | Off |

   The Worker binds to the named database and bucket in `wrangler.jsonc`. You can pin the database UUID as `database_id` under the `DB` binding. If you belong to multiple Cloudflare accounts, select the same account for local migrations and for the Git connection.

4. In the Worker's **Settings → Variables and Secrets**, set the runtime values below. Store `ADMIN_PASSWORD` as a secret and share it with staff through a password manager.

   | Runtime value | Purpose |
   | --- | --- |
   | `ADMIN_PASSWORD` | A unique random passphrase, at least 32 characters, shared with authorized reviewers. Sign-in is disabled until this is set. |
   | `SUBMISSIONS_OPEN` | Set to `true` to let active events with a code receive entries. Leaving this unset or setting it to `false` closes intake across all events and keeps existing receipt lookups available. |
   | `SCORE_MAX` | Optional whole number from 1 to 10,000. Defaults to 100. Each new entry keeps the maximum in effect when it was submitted. |
   | `WAS_URL` | Optional HTTPS link for the WAS navigation. Defaults to the Winter Analytics Summit homepage. |

5. Open the `workers.dev` URL shown by Cloudflare. Sign in at `/admin/` and use **Manage events** to enter a name and a contestant code for each event. Confirm intake in the contestant portal before sharing the link and the corresponding code. The portal uses a top-level link and can later use a [Worker Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) if the domain owner has an active Cloudflare zone for the domain.

Future pushes to `main` trigger Workers Builds. Run `npm run db:remote` when a release introduces a new D1 migration. For an existing deployment, `0002_larger_uploads.sql` preserves the current entries and attachment records and enables 125 MiB submissions. The portal can continue accepting up to 20 MiB while this migration is pending. The migration uses the D1 database named in `wrangler.jsonc`.

Apply `0005_submission_events.sql` before deploying multiple events. It carries the existing dashboard-managed code into **Default event**. If the site used a Cloudflare `SUBMISSION_CODE` secret instead, **Default event** uses that code until staff replace its code or pause the event. Staff can rename the default event. Earlier submissions and uploads retain their receipts and appear as **No event recorded** because the previous schema did not save an event assignment.

## Submission and judging

- Contestants enter their name, email, event code, and an optional team name and note. They can attach up to five files totaling 125 MiB (131,072,000 bytes). A single file can use the full allowance. The browser sends the files in parts to the existing private R2 bucket and shows progress. The receipt appears after all files and the entry are saved. Contestants should copy and retain it to check status and see their score.
- Reviewers sign in at `/admin/`, search the roster, and download original files. They can record an in-review status or save a draft score, participant feedback, and internal review notes. When ready, they publish the score and participant feedback for the corresponding receipt.
- **Manage events** lets staff create named events, each with its own code. Staff can run several events at once and rotate or pause one event independently. Choose a unique, nonblank code and copy it before saving. Codes are case-sensitive. The portal stores a hash and lets staff replace a lost code. A code assigns its event when an upload starts, so replacing a code or pausing an event only affects new uploads.
- To clean up a test entry, open it in the review queue and choose **Delete submission**. Confirm the selected entry to remove its record, score, and uploaded files. Its receipt stops working after deletion.
- Use the **Event** filter in the review queue to see entries for one event. **Export CSV** downloads the complete roster with the event name, draft scores, and internal notes. In D1, `submissions.event_id` references `submission_events.id`. Original files are stored in the private R2 bucket and are downloadable through the authenticated dashboard.

The portal uses receipt codes for status checks. It does not email receipts or scoring updates. The staff passphrase is shared across reviewers, with sessions expiring after eight hours. Rotating `ADMIN_PASSWORD` invalidates existing staff sessions.

## Verify a change

```powershell
npm run check
npx wrangler deploy --dry-run --outdir .wrangler/dry-run
```

Run a synthetic entry locally to confirm upload, exact file download, private draft scoring, publication, receipt lookup, and CSV export after changes to those paths.
