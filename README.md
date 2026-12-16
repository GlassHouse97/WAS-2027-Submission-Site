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

Apply `0006_submission_edits.sql` with `npm run db:remote` **before pushing the edit feature to the deployment branch**. It adds upload tracking, edit timestamps and version history. Existing receipt codes and R2 files stay in place. Entries without an assigned event still support status checks but cannot be edited because there is no event code to verify.

Uploads already in progress during this upgrade keep the older UUID receipt. After the first short receipt is issued, keep support for both formats in any rollback. A UUID-only Worker cannot look up short receipts.

## Submission and judging

- Contestants enter their name, email, event code, and an optional team name and note. They can attach up to five files totaling 125 MiB (131,072,000 bytes). A single file can use the full allowance. The browser sends the files in parts to the existing private R2 bucket and shows progress. The receipt appears after all files and the entry are saved. Contestants should copy and retain it to check status and see their score.
- New receipts contain eight random letters and digits, excluding I, O, 0 and 1. The form accepts either case and ignores spaces and hyphens. Older UUID receipts still work. Anyone holding a receipt can see the entry status and published results, so keep it private. The separate `RECEIPT_RATE_LIMITER` allows 120 status and editor access requests per minute per IP address. Receipts have no lifetime lookup limit.
- To correct an entry, use **Check status or edit**, enter the receipt, select **Edit submission**, then enter the current code for the original event. Contestants may add, replace or remove files and change their notes. Identity and event stay fixed. The five-file and 125 MiB limits apply to the final selection, including retained files. **Review changes** shows what will be saved. **Save changes** keeps the original receipt and submission date.
- Reviewers sign in at `/admin/`. **Opening a waiting entry in the queue starts grading and locks further contestant edits**, even after the reviewer closes the page. Browsing, searching and filtering the queue leave entries open. The reviewer sees the latest confirmed files, contestant edit count and time, and can download earlier files under **Previous versions**. Reviewers can save draft scores, participant feedback and internal review notes before publishing results.
- **Manage events** lets staff create named events, each with its own code. Staff can run several events at once and rotate or pause one event independently. Choose a unique, nonblank code and copy it before saving. Codes are case-sensitive. The portal stores a hash and lets staff replace a lost code. An initial submission keeps the event assigned when its upload started. Changes to a saved entry require the event to remain active, global intake to be open and the code to be valid at save time. If review starts or another edit wins while files upload, the newer saved state takes precedence.
- Replaced and removed files stay in private R2 for staff history. Retained files share their original storage objects across versions. Prior versions can increase total storage beyond the per-entry limit. **Delete submission** removes the current entry and its history and queues all associated files for deletion. Its receipt stops working after deletion.
- Use the **Event** filter in the review queue to see entries for one event. **Export CSV** downloads the complete roster with the event name, draft scores, and internal notes. In D1, `submissions.event_id` references `submission_events.id`. Original files are stored in the private R2 bucket and are downloadable through the authenticated dashboard.

The portal uses receipt codes for status checks. It does not email receipts or scoring updates. The staff passphrase is shared across reviewers, with sessions expiring after eight hours. Rotating `ADMIN_PASSWORD` invalidates existing staff sessions.

## Delete an empty event

In **Manage events**, select an event and choose **Delete event**. Review the event, choose **Continue**, then type the text between the quotes and select **Delete event**. Match the capitalization and use an underscore for each space. For **Default event**, the prompt shows `"Default_event"` and you type `Default_event` without the quotes. This permanently removes the event and its code assignment. It does not change Cloudflare variables.

The Worker checks for submissions, active uploads and changes to the event again when staff confirm. If the event has entries, clear **Accept new submissions for this event** and choose **Save event** to pause it and preserve the records. For a pending upload, wait for completion or expiry and choose **Refresh events**.

## D1 table guide

The Worker's `DB` binding points to `was-2027-submissions`. The `FILES` binding points to the private `was-2027-submission-files` R2 bucket. D1 tracks which files belong to each entry and version. R2 stores the actual Excel, PDF and other file contents.

| Table | Why it exists |
| --- | --- |
| `submission_events` | One row per event. Stores the name, whether submissions are open, a hash of the event code and a revision number to prevent conflicting changes. **Default event** is a row here. |
| `submission_event_settings` | Keeps the shared random value (salt) used to verify event codes and detect duplicates without storing readable codes. Changing it would invalidate existing code checks. |
| `submissions` | One current entry per receipt. Links to its event and stores the contestant, team, notes, grading status, score, feedback, reviewer notes and timestamps. |
| `submission_files` | One row per current attachment. Connects the receipt to the file name, order, size and R2 storage key. |
| `submission_history` | Saves the previous version number, timestamp and contestant notes each time a team confirms an edit. |
| `submission_history_files` | Records which files belonged to each prior version so staff can download earlier work. A retained file can reference the same R2 object across versions. |
| `upload_sessions` | Holds temporary upload details, file identifiers and expiry while the portal assembles an entry or edit. A live session protects its event from deletion. |
| `pending_file_deletions` | Queues R2 keys until deletion succeeds, allowing cleanup to retry if a storage request fails. |
| `event_submission_code` | Legacy single-code table. Migration `0005` used it to initialize the default event. The current Worker manages codes in `submission_events`. |
| `d1_migrations` | Wrangler tracks the schema changes already applied to this database. |
| `sqlite_sequence` | [SQLite](https://www.sqlite.org/fileformat.html#the_sqlite_sequence_table) tracks the highest generated IDs for tables using `AUTOINCREMENT`. |
| `_cf_KV` | [Cloudflare D1](https://developers.cloudflare.com/d1/best-practices/import-export-data/) reserves this table for its storage system. |

## Verify a change

```powershell
npm run check
npm test
npx wrangler deploy --dry-run --outdir .wrangler/dry-run
```

`npm test` runs the Worker against disposable local D1 and R2 storage. To check the grading lock manually, open the editor in a contestant tab. Select the same submission in a staff tab, then try to save the contestant changes. The portal should keep the last confirmed version, report the lock and still allow status lookup.
