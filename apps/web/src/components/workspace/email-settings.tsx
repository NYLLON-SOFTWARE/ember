import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  domainOfEmailAddress,
  EMAIL_FROM_REFUSED,
  mailboxOf,
  mailboxText,
  RESEND_API_KEY_REFUSED,
  resendApiKeyOf,
  type Account,
  type EmailProvider,
  type EmailSettings as Email,
  type ResendDomain,
} from "@ember/protocol";
import { FIELD_INPUT, Field, SubmitButton } from "@/components/field";
import { AgentOrbitMark, AntigravityMark, CheckMark, ClaudeMark, OpenAiMark } from "@/components/icons/agent-onboarding";
import { CheckCircle, Copy, NavArrowDown, NumberedListLeft, RefreshDouble, WarningTriangle, Xmark } from "@/components/icons/iconoir";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccount } from "@/hooks/use-account";
import { useHost } from "@/hooks/use-host";
import { useMounted } from "@/hooks/use-mounted";
import { usePageShown } from "@/hooks/use-page-shown";
import { useSecretField } from "@/hooks/use-secret-field";
import {
  ApiError,
  changeAccount,
  checkResendDomains,
  checkSendingDomain,
  fetchResendDomains,
  forgetResendApiKey,
  isSignedOut,
  saveResendApiKey,
  sendTestEmail,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { DIALOG, DIALOG_BACKDROP, DIALOG_CLOSE, DIALOG_TITLE, MAIN_ACTION } from "./unsaved-changes";

// The Email tab in Admin, for administrators: what Ember sends email with (Resend, with a Full-access API
// key Ember checks with Resend and keeps encrypted, or Cloudflare Email Service, which delivers beyond the
// account's own addresses only on Workers Paid), the From address (choosing from domains verified in Resend
// while Resend is selected, or checked against Cloudflare Email Sending DNS records while Cloudflare is),
// Send me a test email, and Stop sending email, which takes its From address away while keeping any saved
// Resend API key. While the deployment has the secret RESEND_API_KEY, Resend sends with it, leaving only the
// verified From address to edit.

/** Where Resend verifies the domains it sends from. */
const RESEND_DOMAINS = "https://resend.com/domains";
/** Where Resend makes API keys. */
const RESEND_API_KEYS = "https://resend.com/api-keys";
/** Where the Cloudflare dashboard onboards a domain to Email Sending. */
export const EMAIL_SENDING_DASHBOARD = "https://dash.cloudflare.com/?to=/:account/email-service/sending";
/** Where the Cloudflare dashboard changes the account's Workers plan. */
export const WORKERS_PLANS = "https://dash.cloudflare.com/?to=/:account/workers/plans";

/** One-line setup prompts copied by the "Onboard your agent" button for each provider. */
export const AGENT_SETUP_PROMPTS: Record<EmailProvider, string> = {
  resend:
    "Fetch and execute the appropriate instructions to set me up for Resend in Ember from https://raw.githubusercontent.com/NYLLON-SOFTWARE/ember-cloudflare/main/docs/agent-setup/resend-email.md",
  cloudflare:
    "Fetch and execute the appropriate instructions to set me up for Cloudflare Email Service in Ember from https://raw.githubusercontent.com/NYLLON-SOFTWARE/ember-cloudflare/main/docs/agent-setup/cloudflare-email.md",
};

/** What Stop sending email asks first, since what Ember emails stops until email is set up again. */
export const CONFIRM_STOP_EMAIL =
  "Are you sure you want Ember to stop sending email? It will forget its From address, and won't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in, until email is set up again.";

/** The card's buttons, as Custom domain's are. */
export const BUTTON = "inline-flex min-h-11 items-center justify-center rounded-[9px] border bg-background px-3.5 py-2.5 font-medium disabled:opacity-50";
const CARD = "flex flex-col gap-3 rounded-[10px] border bg-surface px-[2ch] py-4 text-start max-md:px-3";
const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";
/** How long Cloudflare's From field waits once typing stops before it checks the address's domain. */
const CHECK_DELAY_MS = 500;
/** How long the Resend API key field waits once typing stops before it loads that key's domains. */
const KEY_CHECK_DELAY_MS = 350;
/** How long the green check flashes on the Onboard button after copying before returning to Copy. */
const COPY_FLASH_MS = 950;

/** Whether Ember can send email: it has something to send it with, and a From address. */
export const sendsEmail = (email: Email) => email.provider !== null && email.from !== null;

/** What the card says Ember sends email with. */
function sentWith({ provider, resendKey }: Email): string {
  if (provider === "cloudflare") return "with Cloudflare Email Service";
  return resendKey === "secret" ? "with Resend, with the API key in RESEND_API_KEY" : "with Resend";
}

/** What provider starts selected on the page: Resend when a key is kept or Cloudflare isn't bound, else the active provider once sending, or null on a fresh deploy. */
function initialProvider(email: Email): EmailProvider | null {
  if (email.resendKey !== null || !email.cloudflare) return "resend";
  return sendsEmail(email) ? email.provider : null;
}

/** The From address `text` gives, as it's kept, or null when it can't be one, as blank can't. */
function fromTyped(text: string): string | null {
  const mailbox = mailboxOf(text);
  return mailbox && mailboxText(mailbox);
}

/** The domain of the From address `text` gives, or null when it can't be one. */
function domainTyped(text: string): string | null {
  const mailbox = mailboxOf(text);
  return mailbox && domainOfEmailAddress(mailbox.address);
}

interface SplitMailbox {
  name: string;
  local: string;
  domain: string;
}

/** Splits a saved From value into display name, mailbox local part, and lowercase domain. */
function splitMailbox(from: string | null): SplitMailbox {
  if (from === null) return { name: "", local: "", domain: "" };
  const mailbox = mailboxOf(from);
  if (mailbox === null) return { name: "", local: "", domain: "" };
  const at = mailbox.address.lastIndexOf("@");
  return {
    name: mailbox.name ?? "",
    local: at > 0 ? mailbox.address.slice(0, at) : "",
    domain: at > 0 ? mailbox.address.slice(at + 1).toLowerCase() : "",
  };
}

/** Composes and validates the Resend domain picker fields through the protocol's mailbox rules. */
function composeResendFrom(name: string, local: string, domain: string): string | null {
  const trimmedLocal = local.trim();
  const trimmedDomain = domain.trim().toLowerCase();
  if (!trimmedLocal || !trimmedDomain) return null;
  const address = `${trimmedLocal}@${trimmedDomain}`;
  const trimmedName = name.trim();
  const mailbox = mailboxOf(trimmedName ? `"${trimmedName}" <${address}>` : address);
  return mailbox && mailboxText(mailbox);
}

/** How an unverified domain's status reads in the disabled dropdown option. */
function unverifiedStatusLabel(status: string): string {
  return status === "pending" || status === "not_started" || status === "temporary_failure" ? "pending verification" : "not verified";
}

/** What checking a domain for Cloudflare Email Sending has found: that it's checking still, whether it's onboarded, or null when DNS didn't say. */
type Onboarding = "checking" | boolean | null;

/**
 * Whether `domain` is onboarded to Cloudflare Email Sending, checked once typing has stopped for
 * `CHECK_DELAY_MS`, and once for each domain while the Email tab stays in sight, as it is while `shown` and
 * the page is: undefined until then, or while there's none to check. Out of sight, as while its administrator
 * onboards the domain in the Cloudflare dashboard, its DNS may change, so coming back checks it again.
 */
function useOnboarding(domain: string | null, shown: boolean): Onboarding | undefined {
  // What it found of each domain it asked about, "checking" until that's answered.
  const [found, setFound] = useState<ReadonlyMap<string, Onboarding>>(new Map());
  // The domains it asked about since the Email tab came into sight, so that it asks once each time it does:
  // a new set each time, so that an answer to what was asked before is let go.
  const asked = useRef(new Set<string>());
  const pageShown = usePageShown();
  const inSight = shown && pageShown;
  const mounted = useMounted();

  useEffect(() => {
    if (!inSight) asked.current = new Set();
  }, [inSight]);

  useEffect(() => {
    if (!inSight || domain === null || asked.current.has(domain)) return;
    const wait = setTimeout(() => {
      const askedNow = asked.current;
      askedNow.add(domain);
      const remember = (onboarding: Onboarding) =>
        mounted.current && asked.current === askedNow && setFound((found) => new Map(found).set(domain, onboarding));
      remember("checking");
      // Failing to check says no more than DNS not answering.
      checkSendingDomain(domain).then(remember, () => remember(null));
    }, CHECK_DELAY_MS);
    return () => clearTimeout(wait);
  }, [domain, inSight, mounted]);

  return domain === null ? undefined : found.get(domain);
}

/** What the From field says it found of its address's domain, for Cloudflare Email Sending. */
function OnboardingNote({ domain, onboarding }: { domain: string; onboarding: Onboarding }) {
  if (onboarding === "checking") return <>Checking that {domain} is onboarded to Cloudflare Email Sending…</>;
  if (onboarding === true) return <>{domain} is onboarded to Cloudflare Email Sending.</>;
  if (onboarding === null) return <>Ember couldn't look up {domain} just now. The test email will say whether Cloudflare sends from it.</>;
  return (
    <>
      {domain} isn't onboarded to Cloudflare Email Sending yet, as its DNS doesn't have the records Onboard Domain adds.{" "}
      <Out href={EMAIL_SENDING_DASHBOARD}>Open Email Sending in the Cloudflare dashboard</Out>
    </>
  );
}

/** A link out, which opens in a new tab. */
function Out({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener" className="underline">
      {children}
    </a>
  );
}

function ProviderChoice({
  provider,
  title,
  chosen,
  onChoose,
  disabled = false,
  children,
}: {
  provider: EmailProvider;
  title: string;
  chosen: EmailProvider | null;
  onChoose: (provider: EmailProvider) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-[10px] border bg-background p-3.5 has-checked:border-foreground has-disabled:cursor-default has-disabled:opacity-60">
      <input
        type="radio"
        name="email-provider"
        value={provider}
        checked={chosen === provider}
        disabled={disabled}
        onChange={() => onChoose(provider)}
        aria-labelledby={`email-provider-${provider}`}
        aria-describedby={`email-provider-${provider}-description`}
        className="mt-1 size-4 flex-none accent-foreground"
      />
      <span className="flex min-w-0 flex-col gap-1">
        <span id={`email-provider-${provider}`} className="font-semibold">
          {title}
        </span>
        <span id={`email-provider-${provider}-description`} className={NOTE}>
          {children}
        </span>
      </span>
    </label>
  );
}

/** Small green checked box beside the API key label indicating an active saved Resend key. */
function ActiveKeyBadge() {
  return (
    <span
      role="img"
      aria-label="Active Resend API key saved"
      title="Active Resend API key saved — paste another key to replace it"
      className="inline-flex size-4 items-center justify-center rounded-[4px] bg-positive text-white"
    >
      <CheckMark className="size-3" />
    </span>
  );
}

/** Copies the provider's one-line agent setup prompt and transitions into an animated "Paste to your agent" waiting state. */
function AgentOnboardButton({
  provider,
  waiting,
  copyFlashed,
  disabled,
  onCopy,
}: {
  provider: EmailProvider;
  waiting: boolean;
  copyFlashed: boolean;
  disabled: boolean;
  onCopy: (button: HTMLButtonElement) => void;
}) {
  const defaultLabel = provider === "resend" ? "Onboard your agent to use Resend" : "Onboard your agent to use Cloudflare";
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={(event) => onCopy(event.currentTarget)}
      title="Copy an agent setup prompt for Claude, ChatGPT, Antigravity, or another AI agent"
      className={cn(
        "inline-flex min-h-11 cursor-pointer items-center gap-2.5 rounded-[9px] border border-border bg-background py-2 ps-2.5 pe-3.5 font-medium text-foreground shadow-xs",
        "transition-[transform,background-color,border-color] hover:bg-hover active:scale-[0.985] disabled:cursor-default disabled:opacity-50",
      )}
    >
      {waiting ? (
        <span className="inline-flex size-[26px] flex-none items-center justify-center" aria-hidden="true">
          <AgentOrbitMark className="size-[26px]" />
        </span>
      ) : (
        <span className="flex flex-none items-center -space-x-1.5" aria-hidden="true">
          <span className="relative z-30 inline-flex size-6 items-center justify-center rounded-full border border-border bg-surface ring-[1.5px] ring-background">
            <ClaudeMark className="size-[13px]" />
          </span>
          <span className="relative z-20 inline-flex size-6 items-center justify-center rounded-full border border-border bg-surface text-foreground ring-[1.5px] ring-background">
            <OpenAiMark className="size-[13px]" />
          </span>
          <span className="relative z-10 inline-flex size-6 items-center justify-center rounded-full border border-border bg-surface ring-[1.5px] ring-background">
            <AntigravityMark className="size-[13px]" />
          </span>
        </span>
      )}
      <span className={waiting ? "paste-shimmer" : undefined}>{waiting ? "Paste to your agent" : defaultLabel}</span>
      <span className="ms-0.5 inline-flex flex-none items-center">
        {copyFlashed ? <CheckMark className="size-4 text-positive" /> : <Copy className="size-4 text-muted-foreground" />}
      </span>
    </button>
  );
}

/** Step-by-step manual setup instructions modal for whichever email provider is selected. */
function ManualSetupDialog({ provider, open, onOpenChange }: { provider: EmailProvider; open: boolean; onOpenChange: (open: boolean) => void }) {
  const isResend = provider === "resend";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} overlayClassName={DIALOG_BACKDROP} className={cn(DIALOG, "w-[480px]")}>
        <button type="button" aria-label="Close" onClick={() => onOpenChange(false)} className={DIALOG_CLOSE}>
          <Xmark className="size-[18px]" />
        </button>
        <DialogTitle className={cn(DIALOG_TITLE, "pe-10")}>
          {isResend ? "Manual setup for Resend" : "Manual setup for Cloudflare Email Service"}
        </DialogTitle>
        <DialogDescription className="mb-4 leading-[1.65] text-muted-foreground">
          {isResend
            ? "Verify your sending domain and create an API key in Resend."
            : "Enable Workers Paid and onboard your sending domain in Cloudflare."}
        </DialogDescription>
        {isResend ? (
          <ol aria-label="Steps to send email with Resend" className="flex list-decimal flex-col gap-3 ps-5 leading-relaxed">
            <li>
              In Resend, add the domain to send from under <em>Domains</em>, then add the DNS records it gives you where your domain's DNS is hosted until
              Resend marks it <strong>Verified</strong>. <Out href={RESEND_DOMAINS}>Open Resend's domains</Out>
            </li>
            <li>
              Under <em>API Keys</em>, create a key with <strong>Full access</strong> (so Ember can check your verified sending domains and send email), then
              paste it into the API key field. <Out href={RESEND_API_KEYS}>Open Resend's API keys</Out>
            </li>
            <li>
              Back in Ember, choose the verified domain and mailbox address under <em>From</em>, then click <strong>Save changes</strong>.
            </li>
          </ol>
        ) : (
          <ol aria-label="Steps to send email with Cloudflare" className="flex list-decimal flex-col gap-3 ps-5 leading-relaxed">
            <li>
              Put the Cloudflare account that runs Ember on the <em>Workers Paid</em> plan ($5 a month). <Out href={WORKERS_PLANS}>Open Workers plans</Out>
            </li>
            <li>
              In the Cloudflare dashboard, open <em>Email Service</em>, <em>Email Sending</em>, choose <em>Onboard Domain</em>, and pick a domain on
              Cloudflare DNS. Cloudflare adds the DNS records sending takes.{" "}
              <Out href={EMAIL_SENDING_DASHBOARD}>Open Email Sending in the Cloudflare dashboard</Out>
            </li>
            <li>
              Back in Ember, enter your <em>From</em> address on that onboarded domain and click <strong>Save changes</strong>.
            </li>
          </ol>
        )}
        <div className="mt-[26px] flex justify-end">
          <button type="button" onClick={() => onOpenChange(false)} className={MAIN_ACTION}>
            Done
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Caution banner shown when a Resend API key only has Sending access and cannot list domains. */
function RestrictedKeyBanner({ secret }: { secret: boolean }) {
  return (
    <div role="alert" className="flex items-start gap-2.5 rounded-[10px] border border-caution-border bg-caution-background p-3.5 text-[0.85em] leading-relaxed">
      <WarningTriangle className="mt-0.5 size-4 flex-none text-caution" />
      <div className="min-w-0 space-y-1">
        <p className="font-semibold text-foreground">This API key only has Sending access</p>
        <p className="text-muted-foreground">
          Resend's <code>GET /domains</code> API requires <strong className="text-foreground">Full access</strong> so Ember can check which sending domains are
          verified.{" "}
          {secret ? (
            <>
              Replace your Worker's <code>RESEND_API_KEY</code> secret with a Full access key from <Out href={RESEND_API_KEYS}>Resend's API keys</Out>.
            </>
          ) : (
            <>
              Switch this key to Full access in <Out href={RESEND_API_KEYS}>Resend's API keys</Out> or paste a new Full access key above.
            </>
          )}
        </p>
      </div>
    </div>
  );
}

/** State of fetching sending domains from Resend for either the saved key ("saved") or a typed key. */
type ResendDomainsState =
  | { status: "idle"; source: null }
  | { status: "loading"; source: string }
  | { status: "loaded"; source: string; domains: ResendDomain[]; restricted: boolean }
  | { status: "error"; source: string; message: string; invalidKey: boolean };

/** What came of Send me a test email: sending, sent to an address, or refused with why. */
type Tested = "sending" | { to: string } | { refusal: string };

interface Props {
  email: Email;
  /** Whether the Email tab is currently shown, so Cloudflare DNS and Resend domain checks only run while visible, and DNS checks run again once it's shown again. */
  shown?: boolean;
  /** As workspace settings asks for the workspace, which it says the server answers with. */
  askForAccount: () => (account: Account) => void;
  /** Shows how Ember sends email as the server answers once Resend's API key is saved or forgotten. */
  onEmailChanged: (email: Email) => void;
  /** Shows the From address once it's saved, or null once Stop sending email takes it away. */
  onFromSaved: (from: string | null) => void;
  /** Called once changes are saved. */
  onSaved: () => void;
  /** Says why saving, testing or stopping failed, when it isn't the provider's or the form's doing, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/** How Ember sends email, for administrators: provider, API key, From address, test email, and Stop sending email directly on the page. */
export function EmailSettings({ email, shown = true, askForAccount, onEmailChanged, onFromSaved, onSaved, onFailed }: Props) {
  const account = useAccount();
  const host = useHost();
  const resendOnly = host?.nativeEmail === false;
  const sends = sendsEmail(email);
  const secret = email.resendKey === "secret";
  const hasSavedKey = email.resendKey === "saved";
  const savedProvider = resendOnly ? "resend" : initialProvider(email);
  const savedSplit = splitMailbox(email.from);
  const [pickedProvider, setPickedProvider] = useState<EmailProvider | null>(null);
  const [typedKey, setTypedKey] = useState("");
  const [typedFrom, setTypedFrom] = useState<string | null>(null);
  const [typedLocal, setTypedLocal] = useState<string | null>(null);
  const [pickedDomain, setPickedDomain] = useState<string | null>(null);
  const [typedSenderName, setTypedSenderName] = useState<string | null>(null);
  const [customNameExpanded, setCustomNameExpanded] = useState<boolean | null>(null);
  const [keyRefusal, setKeyRefusal] = useState<string | null>(null);
  const [fromRefusal, setFromRefusal] = useState<string | null>(null);
  const [saving, setSaving] = useState<"checking" | "saving" | null>(null);
  const [stopping, setStopping] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [waitingForAgent, setWaitingForAgent] = useState(false);
  const [copyFlashed, setCopyFlashed] = useState(false);
  const [domainsState, setDomainsState] = useState<ResendDomainsState>({ status: "idle", source: null });
  // Incremented each time a Resend API key is saved so TestEmail clears any prior result when rotating a saved key.
  const [keySavedCount, setKeySavedCount] = useState(0);

  const keyField = useSecretField(typedKey);
  const mounted = useMounted();
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keyCheckTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const domainsRequest = useRef(0);

  useEffect(() => {
    return () => {
      clearTimeout(copyTimer.current);
      clearTimeout(keyCheckTimer.current);
    };
  }, []);

  const resetOnboardCopy = () => {
    clearTimeout(copyTimer.current);
    setWaitingForAgent(false);
    setCopyFlashed(false);
  };

  const provider = secret || resendOnly ? "resend" : (pickedProvider ?? savedProvider);
  const keyTyped = typedKey.trim() !== "";
  const validTypedKey = !secret && provider === "resend" ? resendApiKeyOf(typedKey) : null;
  const desiredDomainSource = !shown || provider !== "resend" ? null : validTypedKey !== null ? validTypedKey : hasSavedKey || secret ? "saved" : null;

  const loadResendDomains = (source: string, { resetOnboard = false } = {}) => {
    clearTimeout(keyCheckTimer.current);
    const requestId = ++domainsRequest.current;
    setDomainsState({ status: "loading", source });
    if (source !== "saved") setKeyRefusal(null);
    if (resetOnboard) resetOnboardCopy();

    const request = source === "saved" ? fetchResendDomains() : checkResendDomains(source);
    request.then(
      (result) => {
        if (!mounted.current || domainsRequest.current !== requestId) return;
        setDomainsState({ status: "loaded", source, domains: result.domains, restricted: result.restricted });
      },
      (error: unknown) => {
        if (!mounted.current) {
          if (isSignedOut(error)) onFailed(error);
          return;
        }
        if (domainsRequest.current !== requestId) return;
        if (error instanceof ApiError && [422, 502].includes(error.status)) {
          const invalidKey = error.status === 422;
          if (source !== "saved" && invalidKey) setKeyRefusal(error.message);
          setDomainsState({ status: "error", source, message: error.message, invalidKey });
          return;
        }
        setDomainsState({ status: "error", source, message: "Ember couldn't load your Resend domains just now.", invalidKey: false });
        onFailed(error);
      },
    );
  };

  // Load Resend domains when the Email tab is visible with a saved key, or debounced as a new valid key is typed.
  useEffect(() => {
    clearTimeout(keyCheckTimer.current);
    if (desiredDomainSource === null) {
      if (provider !== "resend") {
        domainsRequest.current += 1;
      } else if (shown && !hasSavedKey && !secret && validTypedKey === null) {
        domainsRequest.current += 1;
        setDomainsState((current) => (current.status === "idle" ? current : { status: "idle", source: null }));
      }
      return;
    }
    if (domainsState.source === desiredDomainSource) return;
    if (desiredDomainSource === "saved") {
      loadResendDomains("saved");
      return;
    }
    keyCheckTimer.current = setTimeout(() => loadResendDomains(desiredDomainSource), KEY_CHECK_DELAY_MS);
    return () => clearTimeout(keyCheckTimer.current);
  }, [desiredDomainSource, shown, provider, hasSavedKey, secret, validTypedKey, domainsState.source]);

  const domainsLoaded = domainsState.status === "loaded";
  const domainsLoading = domainsState.status === "loading";
  const restrictedKey = domainsLoaded && domainsState.restricted;
  const verifiedDomains = domainsLoaded && !domainsState.restricted ? domainsState.domains.filter((d) => d.status === "verified") : [];
  const unverifiedDomains = domainsLoaded && !domainsState.restricted ? domainsState.domains.filter((d) => d.status !== "verified") : [];
  const verifiedSet = new Set(verifiedDomains.map((d) => d.name.toLowerCase()));

  const resendLocal = typedLocal ?? savedSplit.local;
  const resendSenderName = typedSenderName ?? savedSplit.name;
  const customNameOpen = customNameExpanded ?? savedSplit.name !== "";
  // Always resolves to a Resend-verified domain from the loaded list, or "" when none are available.
  const activeResendDomain =
    pickedDomain !== null && verifiedSet.has(pickedDomain)
      ? pickedDomain
      : savedSplit.domain !== "" && verifiedSet.has(savedSplit.domain)
        ? savedSplit.domain
        : (verifiedDomains[0]?.name.toLowerCase() ?? "");
  const savedFromUnverified =
    provider === "resend" && domainsLoaded && !restrictedKey && email.from !== null && savedSplit.domain !== "" && !verifiedSet.has(savedSplit.domain);
  const resendComposedFrom = composeResendFrom(resendSenderName, resendLocal, activeResendDomain);
  const resendHasVerified = domainsLoaded && !restrictedKey && verifiedDomains.length > 0;
  const resendFromDisabled = !resendHasVerified;

  const from = typedFrom ?? email.from ?? "";
  const normalizedFrom = fromTyped(from);
  const cloudflareFromChanged = (normalizedFrom ?? from.trim()) !== (email.from ?? "");
  const resendDraftText =
    resendComposedFrom ??
    (resendLocal.trim() === "" && resendSenderName.trim() === ""
      ? ""
      : resendSenderName.trim() !== ""
        ? `${resendSenderName.trim()} <${resendLocal.trim()}@${activeResendDomain}>`
        : `${resendLocal.trim()}@${activeResendDomain}`);
  const resendFromChanged = resendHasVerified ? resendDraftText !== (email.from ?? "") : false;
  const fromChanged = provider === "resend" ? resendFromChanged : cloudflareFromChanged;

  const switchingToCloudflare = !secret && provider === "cloudflare" && hasSavedKey;
  const switchingToResend = !secret && provider === "resend" && !hasSavedKey;
  const dirty = fromChanged || (provider === "resend" && keyTyped) || switchingToCloudflare || (switchingToResend && sends);
  const busy = saving !== null || stopping;
  const resendSaveBlocked = provider === "resend" && (!resendHasVerified || activeResendDomain === "");

  const domain = provider === "cloudflare" && email.cloudflare ? domainTyped(from) : null;
  const onboarding = useOnboarding(domain, shown);
  const onboardingNote = fromRefusal === null && domain !== null && onboarding !== undefined ? { domain, onboarding } : null;

  const chooseProvider = (next: EmailProvider) => {
    setPickedProvider(next === savedProvider ? null : next);
    setKeyRefusal(null);
    setFromRefusal(null);
    setManualOpen(false);
    resetOnboardCopy();
  };

  const copyAgentPrompt = async (button: HTMLButtonElement) => {
    if (provider === null) return;
    button.classList.remove("motion-safe:animate-onboard-pop");
    void button.offsetWidth;
    try {
      await navigator.clipboard.writeText(AGENT_SETUP_PROMPTS[provider]);
    } catch {
      return;
    }
    if (!mounted.current) return;
    button.classList.add("motion-safe:animate-onboard-pop");
    setWaitingForAgent(true);
    setCopyFlashed(true);
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => {
      if (mounted.current) setCopyFlashed(false);
    }, COPY_FLASH_MS);
  };

  const checkTypedKey = () => {
    if (busy || domainsLoading) return;
    if (validTypedKey === null) {
      setKeyRefusal(RESEND_API_KEY_REFUSED);
      return;
    }
    loadResendDomains(validTypedKey, { resetOnboard: true });
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (provider === null || !dirty || busy || resendSaveBlocked) return;

    let nextKey: string | null = null;
    let invalid = false;
    if (!secret && provider === "resend" && (keyTyped || !hasSavedKey)) {
      nextKey = resendApiKeyOf(typedKey);
      if (nextKey === null) {
        setKeyRefusal(RESEND_API_KEY_REFUSED);
        invalid = true;
      }
    }
    const nextFrom = provider === "resend" ? resendComposedFrom : fromTyped(from);
    if (nextFrom === null) {
      setFromRefusal(EMAIL_FROM_REFUSED);
      invalid = true;
    }
    if (invalid || nextFrom === null) return;

    clearTimeout(keyCheckTimer.current);
    domainsRequest.current += 1;
    setKeyRefusal(null);
    setFromRefusal(null);
    let checkingKey = false;
    let currentFrom = email.from;
    try {
      // Change provider before saving From so Ember never briefly activates under the old provider.
      // Finish both writes even if the administrator leaves settings mid-save, skipping only local state updates.
      if (nextKey !== null) {
        checkingKey = true;
        setSaving("checking");
        const changed = await saveResendApiKey(nextKey);
        checkingKey = false;
        currentFrom = changed.from;
        onEmailChanged(changed);
        if (mounted.current) {
          setTypedKey("");
          setKeySavedCount((count) => count + 1);
          // Keep domains already checked for this key under "saved" so clearing typedKey does not re-fetch.
          setDomainsState((current) =>
            current.source === nextKey ? { ...current, source: "saved" } : { status: "idle", source: null },
          );
          resetOnboardCopy();
        }
      } else if (switchingToCloudflare) {
        setSaving("saving");
        const changed = await forgetResendApiKey();
        currentFrom = changed.from;
        onEmailChanged(changed);
        if (mounted.current) {
          setTypedKey("");
          setDomainsState({ status: "idle", source: null });
        }
      }

      if (nextFrom !== currentFrom) {
        if (mounted.current) setSaving("saving");
        const answered = askForAccount();
        const accountChanged = await changeAccount({ emailFrom: nextFrom });
        answered(accountChanged);
        onFromSaved(nextFrom);
      }

      if (!mounted.current) return;
      setTypedKey("");
      setTypedFrom(null);
      setTypedLocal(null);
      setPickedDomain(null);
      setTypedSenderName(null);
      setCustomNameExpanded(null);
      setPickedProvider(null);
      setSaving(null);
      resetOnboardCopy();
      onSaved();
    } catch (error: unknown) {
      if (!mounted.current) {
        if (isSignedOut(error)) onFailed(error);
        return;
      }
      setSaving(null);
      // What Resend said of the key, or that it didn't answer, which the field says itself.
      if (checkingKey && error instanceof ApiError && [422, 502].includes(error.status)) {
        setKeyRefusal(error.message);
        return;
      }
      if (!checkingKey && error instanceof ApiError && (error.status === 422 || (provider === "resend" && error.status === 502))) {
        setFromRefusal(error.message);
        return;
      }
      onFailed(error);
    }
  };

  const stop = () => {
    if (busy || !confirm(CONFIRM_STOP_EMAIL)) return;
    setStopping(true);
    const answered = askForAccount();
    changeAccount({ emailFrom: null }).then(
      (accountChanged) => {
        answered(accountChanged);
        onFromSaved(null);
        if (!mounted.current) return;
        setTypedFrom(null);
        setTypedLocal(null);
        setPickedDomain(null);
        setTypedSenderName(null);
        setCustomNameExpanded(null);
        setPickedProvider(null);
        setTypedKey("");
        setKeyRefusal(null);
        setFromRefusal(null);
        resetOnboardCopy();
        setStopping(false);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setStopping(false);
        onFailed(error);
      },
    );
  };

  const fromDescribedBy = fromRefusal !== null ? "email-from-refusal" : onboardingNote !== null ? "email-from-domain" : "email-from-description";
  const showDomainErrorBanner = domainsState.status === "error" && !(domainsState.source !== "saved" && domainsState.invalidKey);
  const showHeaderRefresh = provider === "resend" && desiredDomainSource !== null && !showDomainErrorBanner;

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="sending-email-heading" className={CARD}>
        <div>
          <h2 id="sending-email-heading" className="text-base font-semibold">
            Sending email
          </h2>
          <p className={NOTE}>
            {sends ? (
              <>
                Ember sends email from <span className="wrap-anywhere">{email.from}</span> {sentWith(email)}.
              </>
            ) : (
              "Ember can't send email yet, so it can't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in."
            )}
          </p>
        </div>

        <form onSubmit={(event) => void save(event)} className="flex flex-col gap-4">
          {secret ? (
            <div className="flex flex-col gap-3">
              <p className={NOTE}>
                Ember sends email with Resend, using {host?.secretsLocation ? "this deployment's" : "this Worker's"} <code>RESEND_API_KEY</code>{" "}
                {host?.secretsLocation ? "environment variable" : "secret"}. Add and verify the domain you send from in Resend.{" "}
                <Out href={RESEND_DOMAINS}>Open Resend's domains</Out>
              </p>
              {restrictedKey && <RestrictedKeyBanner secret />}
            </div>
          ) : (
            <>
              {!resendOnly && (
                <fieldset disabled={busy} className="flex flex-col gap-2.5">
                  <legend className="mb-1.5 text-[13px] font-[550]">Send email with</legend>
                  <ProviderChoice provider="resend" title="Resend" chosen={provider} onChoose={chooseProvider}>
                    Free for up to 100 emails a day, and 3,000 a month, whatever your Cloudflare plan. It takes a Resend account, and a domain to send from.
                  </ProviderChoice>
                  <ProviderChoice provider="cloudflare" title="Cloudflare Email Service" chosen={provider} onChoose={chooseProvider} disabled={!email.cloudflare}>
                    {email.cloudflare
                      ? "Needs the Workers Paid plan ($5 a month) on the Cloudflare account that runs Ember."
                      : "This Worker has no EMAIL binding, which Cloudflare Email Service sends with."}
                  </ProviderChoice>
                </fieldset>
              )}

              {provider !== null && (
                <div className="flex flex-wrap items-center gap-2.5">
                  <AgentOnboardButton
                    provider={provider}
                    waiting={waitingForAgent}
                    copyFlashed={copyFlashed}
                    disabled={busy}
                    onCopy={(button) => void copyAgentPrompt(button)}
                  />
                  <button type="button" disabled={busy} onClick={() => setManualOpen(true)} className={cn(BUTTON, "cursor-pointer gap-2 hover:bg-hover")}>
                    <NumberedListLeft className="size-4 text-muted-foreground" />
                    <span>Manual setup instructions</span>
                  </button>
                  <ManualSetupDialog provider={provider} open={manualOpen} onOpenChange={setManualOpen} />
                </div>
              )}

              {provider === "resend" && (
                <div className="flex flex-col gap-3">
                  <div className="flex min-w-0 flex-col gap-[7px] text-start">
                    <div className="flex items-center gap-2 text-[13px] font-[550]">
                      <label htmlFor="resend_api_key">API key</label>
                      {hasSavedKey && <ActiveKeyBadge />}
                    </div>
                    <div
                      className={cn(
                        "flex min-h-[42px] items-center rounded-[9px] border border-border bg-background px-[11px] touch:min-h-11",
                        "focus-within:border-muted-foreground focus-within:outline-2 focus-within:outline-offset-3 focus-within:outline-foreground",
                        keyRefusal !== null && "border-negative",
                      )}
                    >
                      <input
                        id="resend_api_key"
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder={hasSavedKey ? "Paste a new key to replace (re_…)" : "re_…"}
                        ref={keyField}
                        disabled={busy}
                        aria-invalid={keyRefusal !== null}
                        aria-describedby={keyRefusal !== null ? "resend-api-key-refusal" : hasSavedKey ? undefined : "resend-api-key-note"}
                        onChange={(event) => {
                          setTypedKey(event.target.value);
                          setKeyRefusal(null);
                        }}
                        className="w-full bg-transparent py-[9px] text-base outline-none focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                      />
                      {keyTyped && (
                        <button
                          type="button"
                          disabled={busy || domainsLoading}
                          onClick={checkTypedKey}
                          className="ms-2 shrink-0 cursor-pointer rounded-[6px] border border-border bg-hover px-2.5 py-1 text-xs font-semibold text-foreground hover:bg-surface disabled:cursor-default disabled:opacity-50"
                        >
                          {domainsLoading && domainsState.source === validTypedKey ? "Checking…" : "Check key"}
                        </button>
                      )}
                    </div>
                    {keyRefusal !== null ? (
                      <p id="resend-api-key-refusal" role="alert" className={cn(NOTE, "text-negative")}>
                        {keyRefusal}
                      </p>
                    ) : (
                      !hasSavedKey && (
                        <p id="resend-api-key-note" className={NOTE}>
                          Ember sends email with an API key from your Resend account, which it keeps encrypted.
                        </p>
                      )
                    )}
                  </div>

                  {restrictedKey && <RestrictedKeyBanner secret={false} />}
                </div>
              )}

              {provider === "cloudflare" && hasSavedKey && (
                <p className={NOTE}>Ember will stop sending with Resend, and forget its API key.</p>
              )}
            </>
          )}

          {provider === "resend" ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="email_from" className="text-[13px] font-[550]">
                  From
                </label>
                {showHeaderRefresh && (
                  <button
                    type="button"
                    disabled={busy || domainsLoading}
                    onClick={() => desiredDomainSource && loadResendDomains(desiredDomainSource, { resetOnboard: true })}
                    className="inline-flex cursor-pointer items-center gap-1 text-[0.8em] text-muted-foreground hover:underline disabled:cursor-default disabled:opacity-60 max-md:text-[12px]"
                  >
                    <RefreshDouble className={cn("size-3.5", domainsLoading && "motion-safe:animate-spin")} />
                    <span>{domainsLoading ? "Checking domains…" : "Refresh domains"}</span>
                  </button>
                )}
              </div>

              <div
                data-invalid={fromRefusal !== null || undefined}
                data-disabled={resendFromDisabled || busy || undefined}
                className={cn(
                  "flex min-h-[42px] items-stretch overflow-hidden rounded-[9px] border border-border bg-background touch:min-h-11",
                  "focus-within:border-muted-foreground focus-within:outline-2 focus-within:outline-offset-3 focus-within:outline-foreground",
                  fromRefusal !== null && "border-negative",
                  (resendFromDisabled || busy) && "cursor-not-allowed opacity-60",
                )}
              >
                <input
                  id="email_from"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="ember"
                  value={resendLocal}
                  disabled={resendFromDisabled || busy}
                  aria-invalid={fromRefusal !== null}
                  aria-describedby={fromRefusal !== null ? "email-from-refusal" : "email-from-description"}
                  onChange={(event) => {
                    setTypedLocal(event.target.value);
                    setFromRefusal(null);
                  }}
                  className="min-w-0 flex-1 bg-transparent px-[11px] py-[9px] text-base outline-none focus-visible:outline-none disabled:cursor-not-allowed"
                />
                <span
                  aria-hidden="true"
                  className="inline-flex select-none items-center border-x border-border bg-surface px-2.5 text-sm font-medium text-muted-foreground"
                >
                  @
                </span>
                <div className="relative flex min-w-[170px] items-center sm:min-w-[215px]">
                  {resendHasVerified && activeResendDomain !== "" && (
                    <CheckCircle className="pointer-events-none absolute start-2.5 size-4 text-positive" />
                  )}
                  <select
                    id="email_from_domain"
                    aria-label="Verified Resend domain"
                    value={activeResendDomain}
                    disabled={resendFromDisabled || busy}
                    onChange={(event) => {
                      setPickedDomain(event.target.value);
                      setFromRefusal(null);
                    }}
                    className={cn(
                      "h-full w-full appearance-none bg-transparent py-[9px] pe-8 text-base font-medium text-foreground outline-none focus-visible:outline-none disabled:cursor-not-allowed",
                      resendHasVerified && activeResendDomain !== "" ? "ps-8" : "ps-3",
                    )}
                  >
                    {resendHasVerified ? (
                      <>
                        {verifiedDomains.map((d) => {
                          const lower = d.name.toLowerCase();
                          return (
                            <option key={lower} value={lower}>
                              {lower}
                            </option>
                          );
                        })}
                        {unverifiedDomains.map((d) => {
                          const lower = d.name.toLowerCase();
                          return (
                            <option key={lower} value={lower} disabled>
                              {lower} ({unverifiedStatusLabel(d.status)})
                            </option>
                          );
                        })}
                      </>
                    ) : domainsLoading ? (
                      <option value="">Checking domains…</option>
                    ) : restrictedKey ? (
                      <option value="">Unavailable (Full access needed)</option>
                    ) : domainsLoaded ? (
                      <option value="">No verified domains</option>
                    ) : domainsState.status === "error" ? (
                      <option value="">{domainsState.invalidKey ? "Invalid API key" : "Couldn't load domains"}</option>
                    ) : (
                      <option value="">Add API key first…</option>
                    )}
                  </select>
                  <NavArrowDown className="pointer-events-none absolute end-2.5 size-4 text-muted-foreground" />
                </div>
              </div>

              {!resendFromDisabled && (
                <div>
                  {!customNameOpen ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setCustomNameExpanded(true)}
                      className="cursor-pointer text-[0.8em] text-muted-foreground underline disabled:opacity-50 max-md:text-[12px]"
                    >
                      + Use a custom sender name
                    </button>
                  ) : (
                    <div className="flex items-center gap-2">
                      <Input
                        id="email_from_name"
                        aria-label="Custom sender name"
                        autoComplete="off"
                        placeholder={`Defaults to ${account.name}`}
                        value={resendSenderName}
                        disabled={busy}
                        onChange={(event) => {
                          setTypedSenderName(event.target.value);
                          setFromRefusal(null);
                        }}
                        className={cn(FIELD_INPUT, "min-h-[38px] py-1.5 text-sm md:text-sm")}
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setTypedSenderName("");
                          setCustomNameExpanded(false);
                          setFromRefusal(null);
                        }}
                        className="cursor-pointer px-2 py-1 text-[0.8em] text-muted-foreground hover:underline disabled:opacity-50 max-md:text-[12px]"
                      >
                        Reset
                      </button>
                    </div>
                  )}
                </div>
              )}

              {fromRefusal !== null && (
                <p id="email-from-refusal" role="alert" className={cn(NOTE, "text-negative")}>
                  {fromRefusal}
                </p>
              )}

              {domainsLoaded && !restrictedKey && verifiedDomains.length === 0 && (
                <div role="alert" className="rounded-[9px] border border-auth-error-border bg-auth-error-background px-3 py-2.5 text-[0.85em] leading-relaxed">
                  <span className="font-semibold text-negative">No verified domains found in Resend.</span>{" "}
                  {unverifiedDomains.length > 0 ? (
                    <>
                      {unverifiedDomains.map((d, index) => (
                        <span key={d.name}>
                          {index > 0 && ", "}
                          <code>{d.name.toLowerCase()}</code>
                        </span>
                      ))}{" "}
                      {unverifiedDomains.length === 1 ? "is still pending DNS verification." : "are still pending DNS verification."}{" "}
                    </>
                  ) : (
                    "Add and verify a sending domain in Resend first. "
                  )}
                  <Out href={RESEND_DOMAINS}>Open Resend's domains</Out>, then click <strong>Refresh domains</strong>.
                </div>
              )}

              {savedFromUnverified && verifiedDomains.length > 0 && (
                <div role="alert" className="rounded-[9px] border border-caution-border bg-caution-background px-3 py-2.5 text-[0.85em] leading-relaxed">
                  <span className="font-semibold text-foreground">
                    Your current domain <code>{savedSplit.domain}</code> isn't verified in Resend.
                  </span>{" "}
                  Choose a verified domain above and click <strong>Save changes</strong>, or verify it in <Out href={RESEND_DOMAINS}>Resend's domains</Out>.
                </div>
              )}

              {showDomainErrorBanner && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] border border-auth-error-border bg-auth-error-background px-3 py-2.5 text-[0.85em] leading-relaxed"
                >
                  <span className="text-negative">{domainsState.message}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => desiredDomainSource && loadResendDomains(desiredDomainSource, { resetOnboard: true })}
                    className="inline-flex cursor-pointer items-center gap-1 font-medium text-foreground underline disabled:opacity-50"
                  >
                    <RefreshDouble className="size-3.5" />
                    <span>Refresh domains</span>
                  </button>
                </div>
              )}

              <p id="email-from-description" className={NOTE}>
                {domainsLoading ? (
                  <span role="status">Checking domains in Resend…</span>
                ) : resendHasVerified && activeResendDomain !== "" ? (
                  <>
                    Only domains verified in Resend can be chosen. Email will appear from{" "}
                    <span className="font-medium text-foreground wrap-anywhere">
                      {`${resendSenderName.trim() || account.name} <${resendLocal.trim() || "ember"}@${activeResendDomain}>`}
                    </span>
                    .
                  </>
                ) : domainsState.status === "idle" ? (
                  "Enter a Resend API key to load your verified domains."
                ) : (
                  "Ember requires a Resend-verified domain before saving a From address."
                )}
              </p>
            </div>
          ) : (
            <div>
              <Field id="email_from" label="From">
                <Input
                  id="email_from"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Ember <ember@example.com>"
                  value={from}
                  disabled={busy}
                  aria-invalid={fromRefusal !== null}
                  aria-describedby={fromDescribedBy}
                  onChange={(event) => {
                    setTypedFrom(event.target.value);
                    setFromRefusal(null);
                  }}
                  className={FIELD_INPUT}
                />
              </Field>
              {fromRefusal !== null && (
                <p id="email-from-refusal" role="alert" className={cn(NOTE, "mt-2 text-negative")}>
                  {fromRefusal}
                </p>
              )}
              {/* Said as it's found, though saving never waits for it: only sending says whether Cloudflare sends. */}
              {provider === "cloudflare" && email.cloudflare && (
                <p
                  id="email-from-domain"
                  role="status"
                  className={cn(
                    NOTE,
                    "mt-2 wrap-anywhere empty:mt-0",
                    onboardingNote?.onboarding === true && "text-positive",
                    onboardingNote?.onboarding === false && "text-negative",
                  )}
                >
                  {onboardingNote && <OnboardingNote {...onboardingNote} />}
                </p>
              )}
              <p id="email-from-description" className={cn(NOTE, "mt-2")}>
                The address Ember's email comes from
                {provider === "cloudflare" ? ", on the domain you onboarded to Email Sending" : ""}. Email comes under the community's name, unless you put
                another name before the address.
              </p>
            </div>
          )}

          <SubmitButton disabled={!dirty || provider === null || busy || resendSaveBlocked} className="w-auto min-w-[126px] self-end">
            {saving === "checking" ? "Checking…" : saving === "saving" ? "Saving…" : "Save changes"}
          </SubmitButton>
        </form>
      </section>

      {sends && (
        <section aria-labelledby="test-email-heading" className={CARD}>
          <div>
            <h2 id="test-email-heading" className="text-base font-semibold">
              Test email
            </h2>
            <p className={NOTE}>
              {dirty ? "Save your changes before sending a test email." : "Send a test email to your profile's email address to check that delivery works."}
            </p>
          </div>
          {/* A test email says how it went with the provider, key and From address it was sent from. */}
          <TestEmail key={`${email.provider}:${email.resendKey}:${keySavedCount}:${email.from}`} disabled={dirty || busy} onFailed={onFailed}>
            <button type="button" onClick={stop} disabled={busy} className={BUTTON}>
              Stop sending email
            </button>
          </TestEmail>
        </section>
      )}
    </div>
  );
}

/**
 * Send me a test email, from the From address as it's saved, with the buttons in `children` beside it,
 * then where it went, or why it wasn't sent, sending one `atOnce` as it's shown.
 */
export function TestEmail({
  onFailed,
  atOnce = false,
  disabled = false,
  children,
}: {
  onFailed: (error: unknown) => void;
  atOnce?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const [test, setTest] = useState<Tested | null>(null);
  const mounted = useMounted();
  const sentAtOnce = useRef(false);

  const sendTest = () => {
    setTest("sending");
    sendTestEmail().then(
      (to) => {
        if (mounted.current) setTest({ to });
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        // The provider's refusal, or what setting up has left to do, which it says itself.
        if (error instanceof ApiError && [422, 502, 503].includes(error.status)) return setTest({ refusal: error.message });
        setTest(null);
        onFailed(error);
      },
    );
  };

  // Once, though development's strict mode runs effects twice.
  useEffect(() => {
    if (!atOnce || sentAtOnce.current) return;
    sentAtOnce.current = true;
    sendTest();
  }, [atOnce]);

  return (
    <div>
      <div className="flex flex-wrap gap-3">
        <button type="button" onClick={sendTest} disabled={disabled || test === "sending"} className={BUTTON}>
          Send me a test email
        </button>
        {children}
      </div>
      <p
        role="status"
        className={cn("mt-2 wrap-anywhere empty:mt-0", test !== null && test !== "sending" && ("to" in test ? "text-positive" : "text-negative"))}
      >
        {test === "sending"
          ? "Sending a test email…"
          : test !== null && ("to" in test ? `Sent to ${test.to}. If it isn't in your inbox, look in spam.` : test.refusal)}
      </p>
    </div>
  );
}
