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

The side panel asks for approval before a job opens or reads an origin for the first time. Approval applies to that job only. The browser may show its own site permission prompt at the same time. Open **Approved sites** on the job to revoke access.

With write tools, a job can also request button presses or text entry in supported fields. The side panel shows each action and waits for your approval. Credential fields are excluded.

From the side panel you can focus a job's tabs, pause or stop browser access for one job, disconnect the companion, or keep tabs open when jobs finish.

## Choose a route

Set `browserBridge` to `true` on a route to give its jobs the browser MCP tools. The job must also run on a supported CLI adapter, have a tool tier that permits tools, and have a data tier of public or internal.

Claude in Chrome is separate and uses the `chrome` route option, which passes Claude Code's documented `--chrome` switch. It applies only to the subscription route, and only in one of these cases:

- Tools are enabled and `allowWeb` is `true`.
- The activity is research and `allowWeb` is not explicitly `false`.

The job keeps the same model and billing lane. Anthropic does not support this option on an API-key route.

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
