# Newsletter Digest

A Google Apps Script that reads Gmail newsletters you've labeled and sends you one consolidated digest email every weekday morning, summarized by Claude.

## What it does

- Every weekday at ~7 AM, searches Gmail for messages tagged with a `Newsletters` label received in the last 24 hours (72 hours on Mondays).
- Sends each to Claude for a structured summary.
- Runs a second Claude pass to deduplicate stories covered across multiple newsletters (attributes the canonical version, drops duplicates from the others).
- Assembles one HTML email with per-newsletter sections, a grey subtitle showing the original subject, and selective bolding on key facts and figures.
- Marks the source newsletters as read so they don't clutter your inbox.

Subject line format: `📰 Daily Reading Brief — April 15, 2026`

## What you need

1. A Google account with Gmail.
2. An Anthropic API key from [console.anthropic.com](https://console.anthropic.com). Budget roughly **$8/month** at 13-15 newsletters/day with Sonnet 4.6. Cheaper options noted below.
3. A Gmail filter that auto-applies a `Newsletters` label to your subscriptions (or apply it manually).

## Setup

### 1. Create the Gmail label and filter

- In Gmail, create a label called **`Newsletters`**.
- Settings → Filters and Blocked Addresses → Create a new filter.
- Use a `From:` rule listing your newsletter senders (e.g. `from:(newsletter@stratechery.com OR news@theinformation.com OR ...)`).
- Action: **Apply the label `Newsletters`**. Optionally also **Skip the Inbox** if you want them archived directly.

### 2. Create the Apps Script project

- Go to [script.google.com](https://script.google.com) → **New project**.
- Name it whatever you like (e.g. `Newsletter Digest`).
- Copy the contents of `Code.gs` into the editor's `Code.gs` file.
- Click the gear icon → enable **Show "appsscript.json" manifest file in editor** → paste the contents of `appsscript.json` over the default manifest.

### 3. Store your API key

- In the Apps Script editor: **Project Settings** (gear icon in left sidebar) → scroll to **Script Properties** → **Add script property**.
- Property: `ANTHROPIC_API_KEY`, value: your key (starts with `sk-ant-`).
- Save.

### 4. Enable the Apps Script API for your account

- Go to [script.google.com/home/usersettings](https://script.google.com/home/usersettings).
- Flip **Google Apps Script API** to **On**. (One-time per Google account.)

### 5. First run and authorization

- In the Apps Script editor, pick `main` from the function dropdown at the top.
- Click **Run**.
- You'll be prompted to authorize. Click through: **Review permissions** → pick your account → **Advanced** → **Go to [project name] (unsafe)** → **Allow**. The scopes requested:
  - Read, send, and modify Gmail (needed to read newsletters, send the digest, mark as read, strip the `Newsletters` label from the digest itself)
  - Connect to external services (Anthropic API)
- Check your inbox for the digest. Check the **Executions** tab if anything fails; error logs live there.

### 6. Schedule the daily trigger

- Pick `setupTrigger` from the function dropdown → **Run**.
- This installs a time-based trigger that runs `main()` every day around 7 AM in the timezone set in `CONFIG.TIMEZONE`.
- Weekend runs exit early. Mondays use a 72-hour lookback to cover the weekend.

## Customization

Edit the `CONFIG` block at the top of `Code.gs`:

| Field | Default | Description |
|---|---|---|
| `LABEL` | `Newsletters` | Gmail label to search for |
| `MODEL` | `claude-sonnet-4-6` | Any Claude model. `claude-haiku-4-5-20251001` is ~3x cheaper with modest quality loss. |
| `MAX_BODY_CHARS` | `18000` | Max characters of each newsletter body sent to Claude |
| `MAX_TOKENS` | `8192` | Max output tokens per Claude call |
| `TRIGGER_HOUR` | `7` | Hour of day the trigger fires |
| `TIMEZONE` | `America/New_York` | IANA timezone string |

The recipient is always the Google account that authorized the script (via `Session.getActiveUser().getEmail()`). Not configurable — by design. If you want to send to a different address, modify `getRecipientEmail()`.

## How to iterate on the code

Two options:

**Copy-paste.** Edit `Code.gs` locally, paste the whole thing into the Apps Script editor, save.

**`clasp` (Google's Apps Script CLI).** Faster for iteration. One-time setup:

```bash
npm install -g @google/clasp
clasp login
```

Then in the project directory, create a `.clasp.json`:

```json
{
  "scriptId": "YOUR_APPS_SCRIPT_PROJECT_ID",
  "rootDir": "/absolute/path/to/this/folder"
}
```

You can get your `scriptId` from the URL of your Apps Script project: `https://script.google.com/home/projects/<scriptId>/edit`.

Then `clasp push` deploys local changes. `.clasp.json` is gitignored so your script ID doesn't leak.

## Architecture notes

- **Subject encoding.** Google's `GmailApp.sendEmail` doesn't correctly RFC 2047-encode non-ASCII subjects, so emojis and em dashes arrive as mojibake. The script uses the advanced Gmail API (`Gmail.Users.Messages.send`) with a hand-built raw MIME message to guarantee correct encoding.
- **Label stripping.** The digest is sent self-to-self, which means any Gmail filter that auto-labels newsletter-like messages will also label the digest itself. After sending, the script searches for the just-sent message and removes the `Newsletters` label so the digest stays in a plain inbox.
- **Time window precision.** Gmail's `after:YYYY/MM/DD` is day-granular. The script uses it for the coarse search, then post-filters by exact message timestamp so the 24h / 72h window is accurate regardless of when during the day the script runs.
- **Deduplication.** After per-newsletter summarization, a second Claude call takes all summaries and identifies duplicate stories across newsletters. The canonical version is retained with an attribution parenthetical (`"(also covered in X, Y)"`); the duplicates are dropped from the other newsletters. Fails gracefully: if the dedup call errors, the digest still ships unsuped.

## Cost optimization

At 13-15 newsletters/day, Sonnet 4.6 costs roughly **$0.40 per run, ~$8/month**.

- Switch `MODEL` to `claude-haiku-4-5-20251001`: ~$3/month. Minor quality drop but still solid for bullet summarization.
- Lower `MAX_BODY_CHARS` from 18000 to 10000: halves input cost. Only meaningful for very long opinion newsletters.
- Hybrid: Haiku for summarization, Sonnet for dedup. Requires a small code change (make the model configurable per call).

## License

MIT.
