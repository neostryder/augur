# Augur Browser

Augur Browser lets Augur Desktop jobs open and read web pages in your Chromium browser, using tabs kept separate from your own. The extension talks to Augur Desktop through Native Messaging. You install it unpacked; it is not distributed through the Chrome Web Store.

## Install for local development on Windows

The registration script supports Brave, Chrome, and Edge.

1. Open the browser's extensions page and turn on Developer mode.
2. Choose **Load unpacked** and select the `browser-extension` directory directly under the Augur installation folder.
3. Copy the extension ID shown on the extensions page.
4. Fill in the placeholders and run `register-host.ps1` in PowerShell 7:

   ```powershell
   $RegisterHostScript = "<path to register-host.ps1>"
   $ExtensionId = "<extension ID>"
   $Browser = "<Brave, Chrome, or Edge>"

   & $RegisterHostScript -ExtensionId $ExtensionId -Browser $Browser
   ```

5. Open the Augur Browser side panel and choose **Connect**.

## Use

Each job gets its own background tab group. It can open and navigate tabs, read visible text and links, and close its own tabs. Your existing personal tabs are out of scope.

Augur asks for read approval per job until you change the default. You can set read access to allow eligible HTTPS sites automatically, and Chromium asks for the optional site permission when you configure it. Allow and deny rules for a specific origin take precedence over the default, and each rule matches one scheme, host, and port. An allow rule grants access only when Chromium also grants site access. Revoking access from within a job blocks the origin for the rest of that job, even if a saved rule allows it.

The permission panel lists the access a job requests on a site and lets you save it for this job, future runs of this scheduled task, or all Augur jobs in the current browser profile. Reading, ordinary interaction, sign-in, and spending are separate permissions. Saved interaction rules cover verified actions only. An unverified button press or text entry asks for one-time approval each time. A site block overrides every saved permission.

Money and token permissions are separate and tied to the account shown in the request. Each has a limit per action and a limit per UTC day, in the unit shown, such as USD cents or output tokens. If the outcome of an action is unclear, its amount can stay reserved against the daily limit, so check the site or the ledger before repeating it. Allowing sign-in gives the model no new login data.

To remove a saved rule, open **Site access** and choose **Remove rule**.

From the side panel you can focus a job's tabs, pause or stop browser access for one job, or disconnect the companion.

## Choose a route

Set `browserBridge` to `true` on a route to give its jobs the browser MCP tools. The job must also run on a supported CLI adapter, have a tool tier that permits tools, and have a data tier of public or internal.

Claude in Chrome is separate and uses the `chrome` route option, which passes Claude Code's documented `--chrome` switch. It applies only to the subscription route, and only in one of these cases:

- Tools are enabled and `allowWeb` is `true`.
- The activity is research and `allowWeb` is not explicitly `false`.

The job keeps the same model and billing lane. Anthropic does not support this option on an API-key route.

## Scheduled jobs

To let a scheduled job use approvals saved for its schedule, set `AUGUR_BROWSER_SCHEDULE_NAME` and `AUGUR_BROWSER_SCHEDULE_KEY` in the environment of the `augur run` process only. Run it with `--caller automated` and either `--named` or your normal route controls.

Give each schedule its own key: 32 random bytes encoded as 64 hex characters. Keep the key in the scheduler's secret store, and never put it in the job prompt, tool settings, or task metadata. Augur never sends the key to the model.

Saved rules follow the key, so renaming a schedule preserves them as long as the key stays the same. You can remove the old key's rules in the browser settings.

Scheduled jobs without this integration can use approval per job, or the browser-wide rule if you choose to save one.

## Verified site actions

Create `local-browser-actions.mjs` in the Augur home to give Augur site actions it can verify. The file exports `browserActions`, an array of `{id, origin, kind, prepare}` entries, and the owner reviews it before use. Copy `origin` from the site's live tab, since it must match exactly, and set `kind` to `interact`, `signIn`, `money`, or `tokens`.

Augur calls `prepare(input, {origin, profile, tab})` to build the approval request. Read trusted state there and return a `label`, the `account`, and an `execute(signal)` function. Spending actions also return `amount` and `unit`.

When `execute` runs, check the current account again and get the authoritative quote or upper cost, because either can change after `prepare`. Then act once, using the provider's idempotency support. Provider metering remains in force.

`execute` can perform the effect in the adapter or return a browser command for Augur to run. The `request` command sends a JSON POST from the bound tab with same-origin credentials and denies redirects. The `press` and `fill` commands work only with `interact` actions, and each needs a vetted selector and the label expected on that element. Never use `fill` for credentials.

Signing in with stored credentials requires a supported integration installed by the owner, and any native browser verification prompt must stay in place. Keep credentials in that integration or the browser, and out of tool input, output, and logs.

```ts
type BrowserSiteCommand =
  | { type: 'request'; path: string; body?: string }
  | { type: 'press'; selector: string; label: string }
  | { type: 'fill'; selector: string; label: string; text: string }
  | void;

interface PreparedSiteAction {
  label: string;
  account: string;
  amount?: number;
  unit?: string;
  execute(signal: AbortSignal): BrowserSiteCommand | Promise<BrowserSiteCommand>;
}

type Prepare = (
  input: unknown,
  context: { origin: string; profile: string; tab: number },
) => PreparedSiteAction | Promise<PreparedSiteAction>;
```

## Updates

The Augur Desktop updater verifies new packages before installation. The native host checks the installed extension bundle's files against its packaged index. A connected extension loaded from the `browser-extension` directory directly under the Augur installation folder replaces its files and reloads once browser jobs finish. Keep Developer mode enabled for the unpacked installation. A disconnected extension checks for updates when it reconnects. Connection and appearance preferences persist.

If your development installation predates this update feature, load the new files and reload the unpacked extension once from the browser's extensions page.

## Troubleshooting

**The side panel does not connect.** Compare the ID on the extensions page with the `ExtensionId` you registered, and check that `Browser` names the browser you are using. Run `register-host.ps1` again with the correct values, then choose **Connect**.

**A job has no browser tools.** Check that its route sets `browserBridge` to `true`, then check the CLI adapter, tool tier, and data tier. The `chrome` option does not turn on these tools.

**A job is waiting on a site.** Look for an approval request in the side panel and a site permission prompt from the browser.

**A requested action no longer matches the page.** The page or control changed while the request was pending. The job must read the page again before it requests the action.

**The extension has not updated.** Check that it was loaded from the `browser-extension` directory directly under the Augur installation folder, that it is connected, and that browser jobs have finished.

**Claude in Chrome is unavailable.** Check the route conditions above, then complete any connection or permission step the job reports.
