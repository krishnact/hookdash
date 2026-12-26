# Start OpenHands from a GitHub label

An engineer adds `ready-for-dev` to an issue. GitHub sends one signed webhook to HookRelay. HookRelay records the delivery and forwards the original JSON to OpenHands Agent Canvas. Canvas selects the worker by action and label. The worker checks the current GitHub state before spending an agent run.

| GitHub activity | Worker behavior |
| --- | --- |
| Issue labeled `ready-for-dev` | Check that the issue is open, dependencies are complete and no matching PR exists. Start work on `openhands/issue-N`. |
| PR labeled `openhands-review` | Review the current head after checking CI. |
| PR synchronized on `openhands/issue-N` | Review the new head on a same-repository branch. |
| PR review submitted | Inspect trusted findings for that commit. Allow up to three fix rounds, then escalate for human review. |

## What you can import

[openhands.routers.json](openhands.routers.json) is a combined HookRelay v1 import. It includes the GitHub source, POST endpoint, event filters and default router. The source starts disabled. The file contains no credentials.

[canvas.json](canvas.json) is a companion configuration for the Canvas API. It supplies the webhook definition and two trigger objects. It requires a Canvas deployment with custom webhook support and existing event-aware issue and review workers. Importing the router alone does not install agents, grant repository access or implement the fix loop.

## Configure a dedicated workspace

1. Create a new empty HookRelay workspace. Importing this example updates the default router membership. Keep unrelated destinations out of this workspace because issue and review payloads may contain private code.
2. Generate a unique webhook secret and keep it in your secret manager. Replace `YOUR_ORG` in the Canvas admission expression with the exact GitHub organization login. Register the `webhook` object using Canvas custom webhooks and supply the secret separately. Copy the generated receiver URL.
3. Replace **both** occurrences of the example URL in the router file with that receiver URL. In HookRelay, open Routers and import the combined JSON. Confirm the default router has exactly one source and one destination.
4. Edit the GitHub source, set the same signing secret and enable it. Leave batching and transformations off. Canvas verifies the signature over the original bytes. Preserve `X-Hub-Signature-256` and `X-GitHub-Delivery`.
5. Save each existing worker's trigger for rollback. Use the `issue` and `review` objects as the respective `trigger` values when updating the workers. Keep their IDs and persistent state. Configure a six-hour recovery scan for missed events, CI delays and unfinished reviews.
6. In GitHub organization or repository webhook settings, paste the **HookRelay source URL** as the payload URL. Select JSON, enable SSL verification, supply the same secret and select only Issues, Pull requests and Pull request reviews.

## Worker contract and verification

Read the repository from `event.payload.repository.full_name` in the Canvas event envelope. Restrict it to your GitHub installation, verify the numeric repository ID, then fetch only the relevant issue or PR. Never interpret an invalid event as a scheduled scan. Deduplicate by issue or PR and head, persist attempts across restarts, and verify the review publisher and commit before allowing changes. Keep review agents read-only and let a trusted publisher post their findings.

Start with a test repository. An unrelated label should produce no worker run. Apply the development label to an eligible test issue. Check for a valid signature and one successful delivery in HookRelay, then check the matching run in Canvas. Redeliver and verify there is no second coding conversation. Test a stale review after a new push and verify that it cannot trigger fixes against the newer commit.

A successful HTTP response confirms acceptance only. Inspect Canvas runs for agent failures. HookRelay retries failed HTTP deliveries up to eight times. Review payload retention and workspace access before enabling organization-wide delivery. To roll back, disable the GitHub webhook, pause the endpoint and restore the saved schedules.
