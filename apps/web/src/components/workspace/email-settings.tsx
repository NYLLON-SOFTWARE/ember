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
} from "@ember/protocol";
import { FIELD_INPUT, Field, SubmitButton } from "@/components/field";
import { Input } from "@/components/ui/input";
import { useHost } from "@/hooks/use-host";
import { useMounted } from "@/hooks/use-mounted";
import { usePageShown } from "@/hooks/use-page-shown";
import { useSecretField } from "@/hooks/use-secret-field";
import { ApiError, changeAccount, checkSendingDomain, forgetResendApiKey, isSignedOut, saveResendApiKey, sendTestEmail } from "@/lib/api";
import { cn } from "@/lib/utils";

// The Email tab in Admin, for administrators: what Ember sends email with (Resend, with an API key Ember
// checks with Resend and keeps encrypted, or Cloudflare Email Service, which delivers beyond the account's
// own addresses only on Workers Paid), the From address (whose domain is checked against Cloudflare Email
// Sending DNS records while Cloudflare is chosen), Send me a test email, and Stop sending email, which
// takes its From address away while keeping any saved Resend API key. While the deployment has the secret
// RESEND_API_KEY, Resend sends with it, leaving only the From address to edit.

/** Where Resend verifies the domains it sends from. */
const RESEND_DOMAINS = "https://resend.com/domains";
/** Where Resend makes API keys. */
const RESEND_API_KEYS = "https://resend.com/api-keys";
/** Where the Cloudflare dashboard onboards a domain to Email Sending. */
export const EMAIL_SENDING_DASHBOARD = "https://dash.cloudflare.com/?to=/:account/email-service/sending";
/** Where the Cloudflare dashboard changes the account's Workers plan. */
export const WORKERS_PLANS = "https://dash.cloudflare.com/?to=/:account/workers/plans";

/** What Stop sending email asks first, since what Ember emails stops until email is set up again. */
export const CONFIRM_STOP_EMAIL =
  "Are you sure you want Ember to stop sending email? It will forget its From address, and won't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in, until email is set up again.";

/** The card's buttons, as Custom domain's are. */
export const BUTTON = "inline-flex min-h-11 items-center justify-center rounded-[9px] border bg-background px-3.5 py-2.5 font-medium disabled:opacity-50";
const CARD = "flex flex-col gap-3 rounded-[10px] border bg-surface px-[2ch] py-4 text-start max-md:px-3";
const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";
/** How long the From field waits once typing stops before it checks the address's domain. */
const CHECK_DELAY_MS = 500;

/** Whether Ember can send email: it has something to send it with, and a From address. */
export const sendsEmail = (email: Email) => email.provider !== null && email.from !== null;

/** What the card says Ember sends email with. */
export function sentWith({ provider, resendKey }: Email): string {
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
  roomy = false,
  children,
}: {
  provider: EmailProvider;
  title: string;
  chosen: EmailProvider | null;
  onChoose: (provider: EmailProvider) => void;
  disabled?: boolean;
  roomy?: boolean;
  children: ReactNode;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 border has-checked:border-foreground has-disabled:cursor-default has-disabled:opacity-60",
        roomy ? "rounded-xl bg-surface p-4" : "rounded-[10px] bg-background p-3.5",
      )}
    >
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
        <span id={`email-provider-${provider}-description`} className={roomy ? "text-sm leading-normal text-muted-foreground" : NOTE}>
          {children}
        </span>
      </span>
    </label>
  );
}

/** What came of Send me a test email: sending, sent to an address, or refused with why. */
type Tested = "sending" | { to: string } | { refusal: string };

interface EmailFormOptions {
  email: Email;
  /** Whether the form is currently shown, so Cloudflare DNS checks only run while visible, and run again once it's shown again. */
  shown?: boolean;
  /** Whether another action (such as Stop sending email) is holding the form busy. */
  blocked?: boolean;
  /** As workspace settings asks for the workspace, which it says the server answers with. */
  askForAccount?: () => (account: Account) => void;
  /** Shows how Ember sends email as the server answers once Resend's API key is saved or forgotten. */
  onEmailChanged: (email: Email) => void;
  /** Shows the From address once it's saved, or null once Stop sending email takes it away. */
  onFromSaved: (from: string | null) => void;
  /** Called with how Ember sends email once changes are saved. */
  onSaved: (email: Email) => void;
  /** Says why saving failed, when it isn't the provider's or the form's doing, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/** Shared state and save flow for configuring email in Admin → Email and in first-run setup. */
export function useEmailForm({
  email,
  shown = true,
  blocked = false,
  askForAccount,
  onEmailChanged,
  onFromSaved,
  onSaved,
  onFailed,
}: EmailFormOptions) {
  const host = useHost();
  const resendOnly = host?.nativeEmail === false;
  const sends = sendsEmail(email);
  const secret = email.resendKey === "secret";
  const hasSavedKey = email.resendKey === "saved";
  const savedProvider = resendOnly ? "resend" : initialProvider(email);
  const [pickedProvider, setPickedProvider] = useState<EmailProvider | null>(null);
  const [typedKey, setTypedKey] = useState("");
  const [typedFrom, setTypedFrom] = useState<string | null>(null);
  const [keyRefusal, setKeyRefusal] = useState<string | null>(null);
  const [fromRefusal, setFromRefusal] = useState<string | null>(null);
  const [saving, setSaving] = useState<"checking" | "saving" | null>(null);
  // Incremented each time a Resend API key is saved so TestEmail clears any prior result when rotating a saved key.
  const [keySavedCount, setKeySavedCount] = useState(0);
  const keyField = useSecretField(typedKey);
  const mounted = useMounted();

  const provider = secret || resendOnly ? "resend" : (pickedProvider ?? savedProvider);
  const keyTyped = typedKey.trim() !== "";
  const from = typedFrom ?? email.from ?? "";
  const normalizedFrom = fromTyped(from);
  const fromChanged = (normalizedFrom ?? from.trim()) !== (email.from ?? "");
  const switchingToCloudflare = !secret && provider === "cloudflare" && hasSavedKey;
  const switchingToResend = !secret && provider === "resend" && !hasSavedKey;
  const dirty = fromChanged || (provider === "resend" && keyTyped) || switchingToCloudflare || (switchingToResend && sends);
  const ready = dirty && provider !== null && from.trim() !== "" && (provider !== "resend" || secret || hasSavedKey || keyTyped);
  const busy = saving !== null || blocked;

  const domain = provider === "cloudflare" && email.cloudflare ? domainTyped(from) : null;
  const onboarding = useOnboarding(domain, shown);
  const onboardingNote = fromRefusal === null && domain !== null && onboarding !== undefined ? { domain, onboarding } : null;

  const chooseProvider = (next: EmailProvider) => {
    setPickedProvider(next === savedProvider ? null : next);
    setKeyRefusal(null);
  };

  const typeKey = (value: string) => {
    setTypedKey(value);
    setKeyRefusal(null);
  };

  const typeFrom = (value: string) => {
    setTypedFrom(value);
    setFromRefusal(null);
  };

  const reset = () => {
    setTypedFrom(null);
    setPickedProvider(null);
    setTypedKey("");
    setKeyRefusal(null);
    setFromRefusal(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (provider === null || !dirty || busy) return;

    let nextKey: string | null = null;
    let invalid = false;
    if (!secret && provider === "resend" && (keyTyped || !hasSavedKey)) {
      nextKey = resendApiKeyOf(typedKey);
      if (nextKey === null) {
        setKeyRefusal(RESEND_API_KEY_REFUSED);
        invalid = true;
      }
    }
    const nextFrom = fromTyped(from);
    if (nextFrom === null) {
      setFromRefusal(EMAIL_FROM_REFUSED);
      invalid = true;
    }
    if (invalid || nextFrom === null) return;

    setKeyRefusal(null);
    setFromRefusal(null);
    let checkingKey = false;
    let nextEmail = email;
    try {
      // Change provider before saving From so Ember never briefly activates under the old provider.
      // Finish both writes even if the administrator leaves settings mid-save, skipping only local state updates.
      if (nextKey !== null) {
        checkingKey = true;
        setSaving("checking");
        const changed = await saveResendApiKey(nextKey);
        checkingKey = false;
        nextEmail = changed;
        onEmailChanged(changed);
        if (mounted.current) {
          setTypedKey("");
          setKeySavedCount((count) => count + 1);
        }
      } else if (switchingToCloudflare) {
        setSaving("saving");
        const changed = await forgetResendApiKey();
        nextEmail = changed;
        onEmailChanged(changed);
        if (mounted.current) setTypedKey("");
      }

      if (nextFrom !== nextEmail.from) {
        if (mounted.current) setSaving("saving");
        const answered = askForAccount?.();
        const account = await changeAccount({ emailFrom: nextFrom });
        answered?.(account);
        nextEmail = { ...nextEmail, from: nextFrom };
        onFromSaved(nextFrom);
      }

      if (!mounted.current) return;
      setTypedKey("");
      setTypedFrom(null);
      setPickedProvider(null);
      setSaving(null);
      onSaved(nextEmail);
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
      onFailed(error);
    }
  };

  return {
    email,
    host,
    resendOnly,
    sends,
    secret,
    hasSavedKey,
    provider,
    from,
    keyRefusal,
    fromRefusal,
    saving,
    keySavedCount,
    keyField,
    onboardingNote,
    dirty,
    ready,
    busy,
    chooseProvider,
    typeKey,
    typeFrom,
    save,
    reset,
  };
}

export type EmailForm = ReturnType<typeof useEmailForm>;

/** Provider chooser, setup steps, Resend API key field, and From address field shared by Admin → Email and first-run setup. */
export function EmailFields({ form, roomy = false }: { form: EmailForm; roomy?: boolean }) {
  const {
    email,
    host,
    resendOnly,
    secret,
    hasSavedKey,
    provider,
    from,
    keyRefusal,
    fromRefusal,
    keyField,
    onboardingNote,
    busy,
    chooseProvider,
    typeKey,
    typeFrom,
  } = form;
  const note = roomy ? "text-sm leading-normal text-muted-foreground" : NOTE;
  const input = cn(FIELD_INPUT, roomy && "rounded-[0.7rem] bg-card dark:bg-card");
  const fromDescribedBy = fromRefusal !== null ? "email-from-refusal" : onboardingNote !== null ? "email-from-domain" : "email-from-description";

  return (
    <>
      {secret ? (
        <p className={note}>
          Ember sends email with Resend, using {host?.secretsLocation ? "this deployment's" : "this Worker's"} <code>RESEND_API_KEY</code>{" "}
          {host?.secretsLocation ? "environment variable" : "secret"}. Add and verify the domain you send from in Resend.{" "}
          <Out href={RESEND_DOMAINS}>Open Resend's domains</Out>
        </p>
      ) : (
        <>
          {!resendOnly && (
            <fieldset disabled={busy} className="flex flex-col gap-2.5">
              <legend className={cn("mb-1.5 font-[550]", roomy ? "text-sm" : "text-[13px]")}>Send email with</legend>
              <ProviderChoice provider="resend" title="Resend" chosen={provider} onChoose={chooseProvider} roomy={roomy}>
                Free for up to 100 emails a day, and 3,000 a month, whatever your Cloudflare plan. It takes a Resend account, and a domain to send from.
              </ProviderChoice>
              <ProviderChoice provider="cloudflare" title="Cloudflare Email Service" chosen={provider} onChoose={chooseProvider} disabled={!email.cloudflare} roomy={roomy}>
                {email.cloudflare
                  ? "Needs the Workers Paid plan ($5 a month) on the Cloudflare account that runs Ember."
                  : "This Worker has no EMAIL binding, which Cloudflare Email Service sends with."}
              </ProviderChoice>
            </fieldset>
          )}

          {provider === "resend" && (
            <div className="flex flex-col gap-3">
              <ol aria-label="Steps to send email with Resend" className={cn("flex list-decimal flex-col gap-2 ps-5", roomy && "text-sm leading-normal")}>
                <li>
                  In Resend, add the domain to send from under <em>Domains</em>, then add the DNS records it gives you where your domain's DNS is, until
                  Resend says it's verified. <Out href={RESEND_DOMAINS}>Open Resend's domains</Out>
                </li>
                <li>
                  Under <em>API Keys</em>, create a key with <em>Sending access</em>, and paste it here.{" "}
                  <Out href={RESEND_API_KEYS}>Open Resend's API keys</Out>
                </li>
              </ol>
              <Field id="resend_api_key" label="API key">
                <Input
                  id="resend_api_key"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="re_…"
                  ref={keyField}
                  disabled={busy}
                  aria-invalid={keyRefusal !== null}
                  aria-describedby={keyRefusal !== null ? "resend-api-key-refusal" : hasSavedKey ? "resend-api-key-description" : "resend-api-key-note"}
                  onChange={(event) => typeKey(event.target.value)}
                  className={input}
                />
              </Field>
              {keyRefusal !== null ? (
                <p id="resend-api-key-refusal" role="alert" className={cn(note, "wrap-anywhere text-negative")}>
                  {keyRefusal}
                </p>
              ) : hasSavedKey ? (
                <p id="resend-api-key-description" className={note}>
                  Ember has a Resend API key already. Paste another to send with it instead.
                </p>
              ) : (
                <p id="resend-api-key-note" className={note}>
                  Ember sends email with an API key from your Resend account, which it keeps encrypted.
                </p>
              )}
            </div>
          )}

          {provider === "cloudflare" && (
            <div className="flex flex-col gap-2">
              <ol aria-label="Steps to send email with Cloudflare" className={cn("flex list-decimal flex-col gap-2 ps-5", roomy && "text-sm leading-normal")}>
                <li>
                  Put the Cloudflare account that runs Ember on the <em>Workers Paid</em> plan. <Out href={WORKERS_PLANS}>Open Workers plans</Out>
                </li>
                <li>
                  In the Cloudflare dashboard, open <em>Email Service</em>, <em>Email Sending</em>, choose <em>Onboard Domain</em>, and pick a domain on
                  Cloudflare DNS. Cloudflare adds the records sending takes.{" "}
                  <Out href={EMAIL_SENDING_DASHBOARD}>Open Email Sending in the Cloudflare dashboard</Out>
                </li>
              </ol>
              {hasSavedKey && <p className={note}>Ember will stop sending with Resend, and forget its API key.</p>}
            </div>
          )}
        </>
      )}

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
            onChange={(event) => typeFrom(event.target.value)}
            className={input}
          />
        </Field>
        {fromRefusal !== null && (
          <p id="email-from-refusal" role="alert" className={cn(note, "mt-2 wrap-anywhere text-negative")}>
            {fromRefusal}
          </p>
        )}
        {/* Said as it's found, though saving never waits for it: only sending says whether Cloudflare sends. */}
        {provider === "cloudflare" && email.cloudflare && (
          <p
            id="email-from-domain"
            role="status"
            className={cn(
              note,
              "mt-2 wrap-anywhere empty:mt-0",
              onboardingNote?.onboarding === true && "text-positive",
              onboardingNote?.onboarding === false && "text-negative",
            )}
          >
            {onboardingNote && <OnboardingNote {...onboardingNote} />}
          </p>
        )}
        <p id="email-from-description" className={cn(note, "mt-2")}>
          The address Ember's email comes from
          {provider === "cloudflare" ? ", on the domain you onboarded to Email Sending" : provider === "resend" ? ", on the domain you verified in Resend" : ""}.
          Email comes under the community's name, unless you put another name before the address.
        </p>
      </div>
    </>
  );
}

interface Props {
  email: Email;
  /** Whether the Email tab is currently shown, so Cloudflare DNS checks only run while visible, and run again once it's shown again. */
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
  const [stopping, setStopping] = useState(false);
  const mounted = useMounted();
  const form = useEmailForm({
    email,
    shown,
    blocked: stopping,
    askForAccount,
    onEmailChanged,
    onFromSaved,
    onSaved: () => onSaved(),
    onFailed,
  });
  const { sends, provider, saving, keySavedCount, dirty, busy } = form;

  const stop = () => {
    if (busy || !confirm(CONFIRM_STOP_EMAIL)) return;
    setStopping(true);
    const answered = askForAccount();
    changeAccount({ emailFrom: null }).then(
      (account) => {
        answered(account);
        onFromSaved(null);
        if (!mounted.current) return;
        form.reset();
        setStopping(false);
      },
      (error: unknown) => {
        if (!mounted.current && !isSignedOut(error)) return;
        setStopping(false);
        onFailed(error);
      },
    );
  };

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

        <form onSubmit={(event) => void form.save(event)} className="flex flex-col gap-4">
          <EmailFields form={form} />

          <SubmitButton disabled={!dirty || provider === null || busy} className="w-auto min-w-[126px] self-end">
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
