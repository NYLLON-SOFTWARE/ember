# Set up Cloudflare Email Service for Ember

These instructions are written for an AI coding or browser agent helping an Ember administrator configure [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) for their workspace. Execute them step by step, using whatever tools are available in your environment, and fall back gracefully to clear step-by-step user guidance whenever a direct tool is not connected.

## Goal

Enable **Cloudflare Email Service** for the user's Ember workspace (**Admin → Email**, `/account/edit#email-settings`) and onboard a sending domain on Cloudflare DNS.

---

## Step 1 — Check available tools & Workers Paid plan

### Workers Paid plan requirement

Cloudflare Email Service requires the **Workers Paid** plan (**$5/month**, which includes **3,000 emails/month**) on the Cloudflare account running Ember.

- On **Workers Free**, Cloudflare Email Service only sends to the Cloudflare account's own verified email addresses and refuses other recipients (`E_RECIPIENT_NOT_ALLOWED`).
- Direct link to check or upgrade the Workers plan: <https://dash.cloudflare.com/?to=/:account/workers/plans>.
- If the user prefers to stay on **Workers Free**, let them know they can use **Resend** instead (free for up to 100 emails/day and 3,000/month on Workers Free too; see [`resend-email.md`](resend-email.md)).

### Inspect tools and Worker configuration

Check what tools and repository access you have:

- **Cloudflare / repo access**: Check for a Cloudflare MCP server, the `wrangler` CLI, Cloudflare API access, DNS lookup tools (`dig` or `curl`), browser tools, and access to the local Ember repository.
- **Verify the `EMAIL` binding in `wrangler.jsonc`**: If you have access to the Ember repository, inspect `wrangler.jsonc` and confirm the `send_email` binding named `EMAIL` is present:
  ```jsonc
  "send_email": [{ "name": "EMAIL" }]
  ```
  Confirm the Worker is deployed with this binding (otherwise **Cloudflare Email Service** appears disabled in Admin with `"This Worker has no EMAIL binding, which Cloudflare Email Service sends with."`).
- **Check for a `RESEND_API_KEY` Worker secret**: If the Worker currently has a `RESEND_API_KEY` secret deployed, Ember stays on Resend until that secret is removed (`pnpm exec wrangler secret delete RESEND_API_KEY`; add `--name <worker>` if the Worker isn't named in `wrangler.jsonc`). A Resend API key that was only pasted into Admin does **not** need CLI removal — switching to Cloudflare Email Service and saving forgets it automatically.

If no Cloudflare MCP, `wrangler`, or repo tools are connected, guide the user through the dashboard steps directly.

---

## Step 2 — Onboard a sending domain

### 2.1 Choose a Cloudflare DNS domain

Ask the user which domain on **Cloudflare DNS** (in the same Cloudflare account) they want Ember to send from. Most deployments use the same root domain that Ember's custom domain runs on (for example, `example.com` when Ember runs at `chat.example.com`).

### 2.2 Onboard the domain in Cloudflare Email Sending

Guide or assist the user in onboarding the domain:

1. Open **Cloudflare Dashboard → Email Service → Email Sending → Onboard Domain**:
   <https://dash.cloudflare.com/?to=/:account/email-service/sending>
2. Choose **Onboard Domain** and select the domain on Cloudflare DNS.
3. Complete onboarding. Cloudflare adds the required DNS records automatically (bounce `MX` records and a DKIM `TXT` key).

> **Note:** Onboarding a domain only to Cloudflare **Email Routing** is not sufficient for sending — it must be onboarded under **Email Service → Email Sending**.

### 2.3 Verify DNS propagation

Verify the exact two public DNS records that Ember's Worker checks (`apps/worker/src/sending-domain.ts`):

1. **Bounce MX records** at `cf-bounce.<domain>` pointing to Cloudflare mail servers (`*.mx.cloudflare.net`).
2. **DKIM TXT record** at `cf-bounce._domainkey.<domain>` containing a public key (`p=...`).

If you have shell or network tools, verify both records directly:

```sh
# Using dig
dig +short MX cf-bounce.<domain>
dig +short TXT cf-bounce._domainkey.<domain>
```

Or query Cloudflare's DNS-over-HTTPS JSON endpoint (the same resolver Ember uses):

```sh
curl -sH 'Accept: application/dns-json' 'https://cloudflare-dns.com/dns-query?name=cf-bounce.<domain>&type=MX'
curl -sH 'Accept: application/dns-json' 'https://cloudflare-dns.com/dns-query?name=cf-bounce._domainkey.<domain>&type=TXT'
```

Confirm that `cf-bounce.<domain>` returns at least one `*.mx.cloudflare.net` MX record and `cf-bounce._domainkey.<domain>` returns a TXT record containing a non-empty `p=` value. Records on Cloudflare DNS usually propagate within a minute or two.

---

## Step 3 — Finish in Ember

Guide the user through the final steps in Ember:

1. Open **Admin → Email** (`/account/edit#email-settings`) in their Ember workspace.
2. Select **Cloudflare Email Service**.
3. Under **From**, enter an address on the onboarded domain (for example, `ember@<domain>`).
   - By default, email comes under the community's name; to use a different display name, format it as `Acme <ember@<domain>>`.
   - As the user types, Ember looks up `cf-bounce.<domain>` and `cf-bounce._domainkey.<domain>` and reports whether the domain is onboarded to Cloudflare Email Sending.
4. Click **Save changes**.
5. Click **Send me a test email** and confirm the test email arrives at their administrator email address.

### Important checks

- **Test email verifies Workers Paid:** DNS records alone cannot confirm whether the account is on **Workers Paid** — clicking **Send me a test email** verifies both domain readiness and that Workers Paid is active (on Workers Free, sending to external addresses fails with `E_RECIPIENT_NOT_ALLOWED`).
- **`wrangler dev` does not send live email:** Local development with `wrangler dev` does not deliver through Cloudflare's `send_email` binding — it logs each email and saves it to a local file instead. Always verify live delivery on the deployed Worker.
