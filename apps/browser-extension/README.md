# Augur Browser

Augur Browser is a Chromium extension that connects to Augur Desktop through Native Messaging, so a job can open and read web pages in its own background tab group. Local development setup is for Windows with Brave, Chrome, or Edge.

## Install

1. Open your browser's extensions page and load the extension directory as an unpacked extension.
2. Copy the extension ID shown on that page.
3. In PowerShell 7, set the placeholders below and run the script. `Browser` accepts `Brave`, `Chrome`, or `Edge`.

   ```powershell
   $RegisterHost = "<path to register-host.ps1>"
   $ExtensionId = "<extension ID>"
   $Browser = "Chrome"

   & $RegisterHost -ExtensionId $ExtensionId -Browser $Browser
   ```

4. Open the Augur Browser side panel and choose **Connect**.

## Use

Jobs can open and navigate tabs, read visible text and links, and close their own tabs. They have no access to your existing personal tabs.

The side panel asks for approval before a job opens or reads an origin for the first time. Approval applies to that job only. The browser may show its own site permission prompt at the same time.

From the side panel, you can focus a job's tabs, pause or stop browser access for one job, disconnect the companion, or keep tabs open when jobs finish.

## Choose a route

### Augur Browser

Set `browserBridge` to `true` on the route. A job gets the browser MCP tools when it also runs on a supported CLI adapter, its tool tier permits tools, and its data tier is public or internal.

### Claude in Chrome

Claude in Chrome uses a separate route option, `chrome`, which passes Claude Code's documented `--chrome` switch. It requires a subscription route with tools enabled. `allowWeb` must be `true`, except for research activities, where it only needs to not be set to `false`.

Anthropic does not support this option on API-key routes. Turning it on leaves the model and billing lane unchanged.

## Troubleshooting

**The side panel cannot connect.** Compare the ID on the extensions page with the `ExtensionId` you passed to `register-host.ps1`, and check that `Browser` names the browser you are using. Run the script again with the correct values, then choose **Connect**.

**A job has no browser tools.** Check that its route sets `browserBridge` to `true`, then check the CLI adapter, tool tier, and data tier. The `chrome` option does not turn on the Augur Browser tools.

**A job cannot open or read a site.** Look for an approval request in the side panel and a site permission prompt from the browser. Also check whether browser access is paused or stopped for that job.

**Claude in Chrome is unavailable.** Check that the job uses a subscription route, has tools enabled, and meets the `allowWeb` condition. If the job reports a connection or permission requirement, complete that step in the browser.
