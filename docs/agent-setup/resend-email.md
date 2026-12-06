# Set up Resend for Ember

These instructions are written for an AI coding or browser agent helping an Ember administrator configure [Resend](https://resend.com) for their workspace. Execute them step by step, using whatever tools are available in your environment, and fall back gracefully to clear step-by-step user guidance whenever a direct tool is not connected.

## Goal

Set up two things for the user's Ember workspace (**Admin → Email**, `/account/edit#email-settings`):

1. A **verified sending domain** in Resend.
2. A **Full access** Resend API key (`re_...`) dedicated to Ember.

Before making changes to Resend or live DNS, confirm the user's domain choice. Never commit API keys to git, never write API keys into tracked files, and never paste them in public channels or logs.

---

## Step 1 — Check available tools

Inspect what tools and credentials you have before asking the user to perform manual steps:

- **Resend access**: Check for a Resend MCP server (such as `resend-mcp`), the Resend CLI (`resend`), an existing `RESEND_API_KEY` environment variable, or browser automation tools.
- **DNS provider access**: Check for Cloudflare MCP, `wrangler`, a Cloudflare API token, or another DNS provider tool/CLI that can add DNS records for the user's domain.
- **Local Ember repository (optional)**: Check whether you are inside the user's Ember deployment repository (`wrangler.jsonc`) in case they prefer setting `RESEND_API_KEY` as a Worker secret via CLI instead of pasting it into Ember's Admin UI.

If the user does not have a Resend account yet, have them sign up at <https://resend.com> first. Resend's free tier includes **up to 100 emails/day and 3,000 emails/month** and works on **Cloudflare Workers Free** as well as Workers Paid.

If you have no Resend MCP, CLI, API key, or browser access, do not fail — walk the user through each step in the Resend dashboard (<https://resend.com/domains> and <https://resend.com/api-keys>) and use any DNS tools you do have (or print the exact DNS records to add).

---

## Step 2 — Verify a sending domain

Ember enforces Resend domain verification via `GET https://api.resend.com/domains` — both the Admin UI's **From** domain picker and the Worker (`PATCH /api/account`) refuse to save an unverified sending domain.

### 2.1 Check existing domains

If you have Resend API, MCP, or CLI access, list the account's existing domains:

- **REST API**: `GET https://api.resend.com/domains?limit=100` with `Authorization: Bearer <RESEND_API_KEY>` (paginate with `&after=<last_id>` if `has_more` is `true`).
- **MCP / CLI**: Use the list-domains tool or `resend` CLI domains list command.
- **Dashboard fallback**: Ask the user to check <https://resend.com/domains>.

> **Note:** If an existing API key returns HTTP `401` with `name: "restricted_api_key"`, that key only has **Sending access** and cannot list domains. Jump to **Step 3** to create a **Full access** key first, or have the user check <https://resend.com/domains>.

- **If one or more domains already have `status: "verified"`**: List them for the user and confirm which verified domain they want Ember to send from (or whether they want to add a different domain). If they pick an already-verified domain, skip to **Step 3**.
- **If no domain is verified yet** (or the user wants a new domain): Continue to **2.2**.

### 2.2 Add the sending domain in Resend

Ask the user which domain they want Ember to send from — either their root domain (e.g., `example.com`) or a dedicated sending subdomain (e.g., `mail.example.com`, which is often cleaner if the root domain already handles corporate mail).

Add the domain in Resend:

- **REST API**:
  ```http
  POST https://api.resend.com/domains
  Authorization: Bearer <RESEND_API_KEY>
  Content-Type: application/json

  {"name": "<domain>"}
  ```
- **MCP / CLI**: Use the create-domain tool or `resend` CLI domain add command.
- **Dashboard fallback**: Guide the user to <https://resend.com/domains> → **Add Domain** → enter `<domain>`.

Capture the domain `id` and the exact DNS records Resend returns (SPF `MX` and `TXT` records, DKIM `TXT` record, and any optional DMARC or verification records).

### 2.3 Configure DNS records

- **If you have DNS provider access** (e.g., Cloudflare MCP/API, Route 53, etc.): Confirm with the user, then create every required DNS record returned by Resend with the exact **Type**, **Name / Host**, **Value**, and **Priority** (for `MX`).
- **If you do not have DNS access**: Print a crisp table of the exact records for the user to add at their DNS provider:

  | Purpose | Type | Name / Host | Value | Priority | Proxy / TTL |
  | --- | --- | --- | --- | --- | --- |
  | SPF (MX) | `MX` | `<record.name>` | `<record.value>` | `<record.priority>` | DNS only / Auto |
  | SPF (TXT) | `TXT` | `<record.name>` | `<record.value>` | — | DNS only / Auto |
  | DKIM | `TXT` | `<record.name>` | `<record.value>` | — | DNS only / Auto |

> **Cloudflare DNS warning:** **Never enable Cloudflare's orange-cloud proxy (`proxied: true`)** on any Resend `CNAME`, `MX`, or verification record. Every Resend DNS record on Cloudflare must stay **DNS only (gray cloud, `proxied: false`)** — proxying breaks domain verification and mail delivery.

### 2.4 Trigger and confirm verification

Once the DNS records are saved:

1. Trigger verification in Resend:
   - **REST API**: `POST https://api.resend.com/domains/{id}/verify`
   - **MCP / CLI**: Use the verify-domain tool or CLI command.
   - **Dashboard fallback**: Click **Verify DNS Records** on the domain's page in <https://resend.com/domains>.
2. Check status with `GET https://api.resend.com/domains/{id}` (or wait briefly and re-check with the user) until `status === "verified"`. DNS propagation usually completes within a few seconds to a few minutes, though higher TTLs can take longer.

Do not move on to finishing in Ember until the domain's status is `"verified"` (or clearly note that the user should click **Refresh domains** in Ember once verification completes).

---

## Step 3 — Create a Full access API key

### Why Full access is required

Ember requires a **Full access** Resend API key — **not** a Sending-only key. Ember queries `GET https://api.resend.com/domains` to populate the verified domain picker in **Admin → Email** and to verify on the Worker that the configured `From` domain is verified in Resend. Resend returns HTTP `401` (`restricted_api_key`) for Sending-only keys, and Ember rejects Sending-only keys when saving (`PUT /api/account/resend_api_key`).

### Create the key

Create an API key named `Ember` with **Full access**:

- **REST API**:
  ```http
  POST https://api.resend.com/api-keys
  Authorization: Bearer <RESEND_API_KEY>
  Content-Type: application/json

  {"name": "Ember", "permission": "full_access"}
  ```
  Save the `token` (`re_...`) from the response immediately — Resend only displays it once.
- **MCP / CLI**: Use the create-API-key tool or CLI command with name `Ember` and `full_access` permission.
- **Dashboard fallback**: Guide the user to <https://resend.com/api-keys> → **Create API Key** → Name: `Ember` → Permission: **Full access** → **Add** → copy the `re_...` key immediately.

### Security rules

- **Never commit** the API key to git.
- **Never write** the API key to tracked files (or leave it in temporary files in the repository).
- **Never paste** the API key into public channels, issues, pull requests, or shared logs.
- When pasted into Ember's Admin UI, Ember stores the key encrypted (AES-GCM under a key derived from `SESSION_SECRET`) and never displays it again.

---

## Step 4 — Finish in Ember

Hand the user:

- Their **Full access** Resend API key (`re_...`), if you created it for them.
- Their **verified sending domain** (for example, `example.com` or `mail.example.com`).

Then guide them through the final steps in Ember:

1. Open **Admin → Email** (`/account/edit#email-settings`) in their Ember workspace.
2. Select **Resend**.
3. Configure the API key using one of these two options:
   - **In Admin (recommended for most deployments):** Paste the `re_...` API key into the **API key** field. Ember validates it and loads the account's verified domains.
   - **As a Cloudflare Worker secret (CLI deployments):** Run:
     ```sh
     pnpm exec wrangler secret put RESEND_API_KEY
     ```
     Add `--name <worker>` if your Worker is not named in `wrangler.jsonc`. A `RESEND_API_KEY` Worker secret overrides any key saved in Admin and leaves only the **From** address to configure in Admin.
4. Under **From**, enter the mailbox local-part (for example, `ember`) and select the verified domain from the dropdown so Ember sends from `ember@<domain>`.
   - If the domain was just verified, click **Refresh domains** to reload from Resend.
   - By default, mail sends under the workspace's community name; click **+ Use a custom sender name** if they want a different display name (such as `Acme <ember@example.com>`).
5. Click **Save changes**.
6. Click **Send me a test email** and confirm the test email arrives at their administrator email address.
