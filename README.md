# Figma → GitHub webhook receiver

A Node.js app that receives `DEV_MODE_STATUS_UPDATE` events from Figma. Run it as a standalone server with SQLite, or deploy it to Azure Functions with durable Azure storage. For `READY_FOR_DEV`, it creates or updates one GitHub issue per Figma file + node and applies:

- `figma-ready-for-dev`

The issue includes a direct Figma link and the latest webhook payload, with the authentication passcode redacted. Additional payload fields are preserved. Each update replaces the app’s section of the issue body, preserving text outside that section, the issue title, other labels, and its open/closed state. Older payloads are not retained in the issue body; GitHub’s edit history and the event store retain earlier versions.

`PING` and other event types are acknowledged with HTTP 200. `NONE` and `COMPLETED` are acknowledged without modifying issues. This app does not close or reopen issues when statuses change.

## Quick start

Requires Node.js 24 or newer. No package installation or external database is needed.

The standalone server has no runtime dependencies. Azure deployment and the integration tests require `npm ci`.

```sh
cp .env.example .env
```

Edit `.env`:

| Variable | Value |
| --- | --- |
| `FIGMA_WEBHOOK_PASSCODE` | A randomly generated shared secret, at most 100 characters. Use the same value when registering the Figma webhook. |
| `GITHUB_TOKEN` | A fine-grained GitHub token with access to the target repository and **Issues: read and write** permission. |
| `GITHUB_OWNER` | Repository owner or organization. |
| `GITHUB_REPO` | Repository name, without owner or `.git`. Issues must be enabled. |
| `DATABASE_PATH` | Defaults to `./data/webhooks.sqlite`. Store on a persistent writable disk. |
| `HOST`, `PORT` | Defaults to `0.0.0.0:3000`. |

Generate a secret with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Start the receiver:

```sh
npm start
```

- Receive events: `POST /webhooks/figma`
- Check health and pending event count: `GET /healthz`

Expose port 3000 through an HTTPS reverse proxy or a development tunnel. Figma must be able to reach the public HTTPS endpoint. Keep `.env` out of source control.

## Register with Figma

Once the receiver is publicly reachable, set these additional values in `.env`:

```dotenv
FIGMA_TOKEN=your_figma_personal_access_token
FIGMA_CONTEXT=file
FIGMA_CONTEXT_ID=your_figma_file_key
PUBLIC_WEBHOOK_URL=https://your-host.example/webhooks/figma
```

The Figma token needs `webhooks:write` and permission to create webhooks for the selected context. `FIGMA_CONTEXT` may be `file`, `team`, or `project`; `project` is the API value for folders. `FIGMA_CONTEXT_ID` is the corresponding file key, team ID, or folder ID.

```sh
npm run register
```

This creates one active subscription for `DEV_MODE_STATUS_UPDATE`. Figma sends a `PING` during registration, which the receiver authenticates and acknowledges. Save the printed webhook ID. Running registration again creates another subscription; do it once for each intended context. The receiver itself does not need a Figma API token, so remove `FIGMA_TOKEN` from its deployment after registration if desired.

## Try a local delivery

The example follows the structure of Figma’s documented Dev Mode event. Set its `passcode` to match `.env`, then run:

```sh
curl --fail-with-body http://localhost:3000/webhooks/figma \
  -H 'Content-Type: application/json' \
  --data-binary @examples/ready-for-dev.json
```

With valid GitHub credentials, this **creates or updates a real issue** in the configured repository. A successful acceptance returns HTTP 200 with `status: "queued"`; an identical redelivery returns `status: "duplicate"`. GitHub work runs asynchronously. Watch the service logs and `/healthz` for pending work. Marking a layer ready for development in the registered Figma file exercises the actual sender.

Optional local forwarding with an authenticated Postman CLI:

```sh
postman webhook create --title "Figma Dev Mode to GitHub"
postman webhook forward YOUR_WEBHOOK_ID 3000
```

Use the returned public URL plus `/webhooks/figma` as `PUBLIC_WEBHOOK_URL`. The forwarder must keep running alongside this app. Reuse that URL on later sessions. Postman records received bodies, including Figma’s passcode, so use an appropriate private workspace and protect access to its history. These commands are optional; a hosted deployment can receive Figma events directly.

## How issue matching and delivery work

This section describes the standalone SQLite implementation. The Azure implementation uses the same validation and issue synchronization, with the storage and delivery differences described below.

1. Validate the body and compare the Figma passcode in constant time. Invalid passcodes return HTTP 400, following Figma’s security guidance. Invalid payloads, unsupported content types, and oversized bodies are rejected.
2. Remove the passcode before persistence and before GitHub calls. Store ready events in SQLite before returning HTTP 200. The HTTP body limit is 1 MiB; payloads too large for a GitHub issue are rejected separately.
3. Hash a canonical version of the redacted payload to detect identical deliveries, including JSON property reordering. Figma does not document a unique delivery ID on this event; `webhook_id` identifies the subscription, not the individual update.
4. A single worker processes queued work. The mapping includes **both file key and node ID**, because node IDs are not unique across files. It creates missing repository labels automatically.
5. Find the mapped issue, or recover it using `figma-ready-for-dev` and an app-managed identity marker in its body. Lookup includes closed issues, paginates, and excludes pull requests. Before any GitHub writes, require a single webhook block whose marker and stored payload match both the incoming file key and node ID. Cross-check any existing managed design-context target, enrichment provenance, and explicit `[Figma]` title node suffix. Missing or conflicting identity stops the update and keeps the event pending for retry; it does not create a replacement issue or change the mapping. Azure logs identify this condition as `ISSUE_IDENTITY_MISMATCH`. Verify and repair the mapping or conflicting issue identity before retrying; retrying alone cannot fix it.
6. Create the issue or update only its app-managed body section. Retries replace that section rather than appending duplicate content. Update the local mapping after success. Delayed events older than the most recently processed ready event do not overwrite it.
7. Retry failed GitHub calls with exponential backoff, capped at one hour, while respecting longer GitHub rate limit delays. Retry state survives restarts. Authentication, permission, deleted-repository, and body-limit errors also remain queued until the underlying problem is fixed. Logs show a redacted event hash, delay, and error; no tokens or full payloads are logged.

The recovery lookup also handles a common ambiguous outcome: GitHub created an issue but the connection closed before the app received the response. There is no atomic transaction across GitHub and SQLite, so this is at-least-once delivery with duplicate mitigation, not an exactly-once guarantee.

## Deploy to Azure Functions

For occasional development traffic, use **Flex Consumption**, with zero always-ready instances. Azure supplies the HTTPS hostname and certificate. No VM, container registry, Azure Files share, or custom domain is needed.

The Azure path uses:

- An anonymous HTTP trigger at `POST /webhooks/figma`, authenticated by the Figma passcode in the request body. `PING` and ignored events return immediately without storage access.
- Private Blob Storage for immutable redacted payloads. The queue carries only an event hash and repository partition, keeping large payloads out of queue and table size limits.
- Queue Storage to invoke the GitHub worker, with non-expiring messages and delayed retry messages.
- Table Storage for completed-event deduplication, retry timing, and issue mappings.
- A renewable 60-second blob lease to serialize workers for the repository, including across host replacements. Each GitHub HTTP request renews the lease and has a 15-second timeout. As with the standalone implementation, recovery mitigates duplicates but does not provide exactly-once execution across GitHub and Azure.

Queue delivery can be out of order. The latest successfully synchronized event timestamp prevents older events from replacing newer content. Pending duplicate deliveries may add more queue messages; completed events return `duplicate` and redundant queue messages are discarded. The Azure path does not promise the standalone queue's processing order.

Install Node.js 24+ and the [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/install-azure-cli), then configure the four receiver credentials in `.env` as above. `FIGMA_TOKEN` stays local and is not deployed.

```sh
npm ci
az login
export AZURE_SUBSCRIPTION_ID=your-subscription-id
export AZURE_LOCATION=centralus
npm run deploy
```

Optional: set `AZURE_RESOURCE_GROUP` (default `figma-github-webhook-dev`) or `AZURE_CLI_PATH` for a CLI outside `PATH`. The deployment script registers the `Microsoft.App` resource provider when needed. The subscription also needs `Microsoft.Web` and `Microsoft.Storage` registered, permissions to create the resources, and available Flex Consumption quota in the chosen region.

The script packages production dependencies, creates Standard LRS storage and a Node.js 24 Function App with 512 MB memory, no always-ready instances, and a maximum instance count of one. It uploads only the receiver's four configuration values through a temporary protected app-settings file. It excludes `.env`, SQLite data, tests, and development tools from the deployed package. Re-running the command targets the same deterministic app and storage names for the subscription/resource group; do not change the target GitHub repository on an app with pending work. Use a separate resource group/deployment for another repository.

The final output and ignored `.azure/deployment.json` contain the public URL. Run `npm run verify:azure` to check health, authenticated PING, rejection of an invalid passcode, cloud storage, and queue-worker consumption of a completed-event probe. The probe creates no GitHub issues. Verification uses the same Azure CLI authentication and subscription as deployment.

Then set `PUBLIC_WEBHOOK_URL` locally and run `npm run register` once for each intended Figma context. Health confirms the app can initialize its configuration; it does not validate storage connectivity, GitHub authorization, or pending work.

Application Insights is disabled by default to avoid separate tracing charges, so application log history is not retained. Azure resource metrics, queue depth, and Table Storage state remain available. You can enable Application Insights later for persistent diagnostics. Storage transactions, retained payloads, and any enabled monitoring are billed separately from function execution; free compute allowances do not make all Azure resources free.

GitHub failures use exponential backoff up to one hour, respecting longer rate-limit delays. If Azure storage itself fails, the invocation fails so the queue trigger can retry. After five failed invocations, the Functions host moves that message to `figma-events-poison`. Inspect that queue and `FigmaWebhookState` in Azure Storage Explorer when work stops progressing. Fix the underlying error, then replay a pending event by its `event-<hash>` table row:

```sh
# Set AzureWebJobsStorage securely to the deployment's storage connection string.
# Use the same GITHUB_OWNER and GITHUB_REPO as the deployed receiver.
node --env-file=.env scripts/replay-azure.js EVENT_HASH
```

Replay respects the stored retry time and skips completed work. Keep connection strings out of shell history and source control. Redacted payloads and deduplication records are retained indefinitely; delete the dedicated resource group when finished to stop charges and remove its data.

## Deploy with Docker

```sh
docker build -t figma-github-webhook .
docker run --name figma-github-webhook --restart unless-stopped \
  --env-file .env -p 3000:3000 \
  -v figma-webhook-data:/app/data \
  figma-github-webhook
```

Put an HTTPS reverse proxy in front of port 3000. Use **one running app instance per repository/database**, on a persistent disk. The queue worker serializes work within one process; coordinating multiple replicas is outside this implementation. The Docker image runs as an unprivileged user. Do not use a hosting service with ephemeral storage unless you attach a persistent volume.

Back up the SQLite database using SQLite-aware tooling. It contains issue mappings, redacted payloads, and deduplication history. Completed events are retained indefinitely; plan storage and retention for your expected event volume. Changing the GitHub repository configuration requires a separate database. Deleting the database removes deduplication history and local mappings; recovery can still find app-managed issues whose labels and body markers remain intact. Editing or removing both an issue’s marker and its mapping can lead to another issue being created.

Health reports whether the receiver is running and how much work is pending, not whether GitHub credentials are currently valid. Monitor retry logs and sustained pending counts. The app does not expose an unauthenticated payload viewer. Avoid recording request bodies in reverse-proxy logs because incoming Figma payloads contain the shared secret.

## Verification

```sh
npm test
```

Run `npm ci` first. Tests cover the standalone receiver and the Azure handlers, including rejection of incorrect saved mappings and conflicting issue identities without GitHub writes. Standalone tests exercise real local HTTP requests through the receiver and its GitHub HTTP client. Azure tests use the Functions `HttpRequest` type, real Azure SDK clients against a temporary Azurite process, and the same stateful local GitHub HTTP stand-in. They cover creation, exact labels, updates preserving human edits, passcode redaction, PING/authentication/validation, ignored events, duplicate/concurrent deliveries, file/node isolation, stale deliveries, persistence/restart recovery, transient failures, paginated recovery after a lost create response, markup escaping, payload limits, missing configuration, payloads larger than a table string property, failed queue sends, and competing leases.

The GitHub stand-in is derived from the official REST API contract and is included in `test/github-helper.js`. Unmodeled calls return HTTP 501. An owner-provided mock was not used: the installed Postman CLI (1.40.0) lacks the current simulation commands. Local tests establish behavior against that stand-in and the storage emulator; they do not establish live Figma delivery, actual token write permissions, real GitHub rate limits, or the hosted Functions trigger lifecycle. The tests create no real issues or subscriptions.

## Sources

- [Figma webhook events and Dev Mode payload](https://developers.figma.com/docs/rest-api/webhooks-events/#dev_mode_status_update)
- [Figma passcode verification](https://developers.figma.com/docs/rest-api/webhooks-security/)
- [Figma webhook registration](https://developers.figma.com/docs/rest-api/webhooks-endpoints/#post-webhook)
- [Figma delivery acknowledgments and retry behavior](https://developers.figma.com/docs/rest-api/webhooks/)
- [GitHub issues API](https://docs.github.com/en/rest/issues/issues)
- [GitHub labels API](https://docs.github.com/en/rest/issues/labels)
