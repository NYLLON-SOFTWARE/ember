import { useEffect, useState, type FormEvent } from "react";
import type { EmailSettings as Email } from "@ember/protocol";
import { ArrowRight, Mail } from "@/components/icons/iconoir";
import { SetupCard, STEP_BUTTON } from "@/components/setup-card";
import { Button } from "@/components/ui/button";
import { BUTTON, EmailFields, sentWith, TestEmail, useEmailForm } from "@/components/workspace/email-settings";
import { useHost } from "@/hooks/use-host";
import { ApiError, fetchWorkspaceSettings, isSignedOut } from "@/lib/api";
import { cn } from "@/lib/utils";

// First run's optional email step, right after creating the administrator account: whether to set up email
// now so password reset codes, email invitations, and email-domain join links work right away. Not now moves
// on (to hangs or straight into Ember), where Admin → Email configures it anytime and the settings
// notifications strip reminds administrators until it is set up. Loaded with the pages few visits need
// (pages.ts), apart from the rest of the app.

/** What the question asks. */
export const EMAIL_QUESTION = "Would you like to set up email?";

/** What an alert says about loading or saving that failed: the server's reason, or that Ember couldn't be reached. */
const reasonFor = (error: unknown) => (error instanceof ApiError ? error.message : "Couldn't reach Ember. Check your connection and try again.");

interface Props {
  /** Whether this is the last setup step before opening Ember, which names the confirmation button Open Ember rather than Continue. */
  last?: boolean;
  /** Called once email is configured so the app knows Ember can send email without waiting for a reload. */
  onSaved?: () => void;
  /** Advances to the next setup step, or opens Ember when this is the last step. */
  onContinue: () => void;
  /** Opens Ember, which asks them to sign in, if their session ended before setup finished. */
  onSignedOut: () => void;
}

/** Asks whether to set up email, configures Resend or Cloudflare Email Service and From if so, and advances via `onContinue`. */
export function SetupEmail({ last = false, onSaved, onContinue, onSignedOut }: Props) {
  const [step, setStep] = useState<"question" | "steps" | "on">("question");
  const [email, setEmail] = useState<Email | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setLoadError(null);
    fetchWorkspaceSettings().then(
      (settings) => {
        if (current) setEmail(settings.email);
      },
      (error: unknown) => {
        if (current) setLoadError(error);
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (step === "steps" && loadError !== null && isSignedOut(loadError)) onSignedOut();
  }, [step, loadError, onSignedOut]);

  if (step === "question") return <Question onSetUp={() => setStep("steps")} onSkip={onContinue} />;
  if (step === "steps") {
    if (email === null) {
      return (
        <LoadingSteps
          problem={loadError !== null && !isSignedOut(loadError) ? reasonFor(loadError) : null}
          onRetry={() => setAttempt((count) => count + 1)}
          onBack={() => setStep("question")}
        />
      );
    }
    return (
      <Steps
        email={email}
        onEmailChanged={setEmail}
        onFromSaved={(from) => setEmail((current) => current && { ...current, from })}
        onBack={() => setStep("question")}
        onSaved={(saved) => {
          setEmail(saved);
          onSaved?.();
          setStep("on");
        }}
        onSignedOut={onSignedOut}
      />
    );
  }
  return <EmailOn email={email!} last={last} onContinue={onContinue} onSignedOut={onSignedOut} />;
}

/** The question: what email unlocks (password reset codes, invitations, join links), what it needs, and what it costs. */
function Question({ onSetUp, onSkip }: { onSetUp: () => void; onSkip: () => void }) {
  const resendOnly = useHost()?.nativeEmail === false;
  const facts: [string, string][] = [
    ["What it does", "Emails password reset codes, workspace invitations, and links for people at your email domains to join."],
    [
      "What it needs",
      resendOnly
        ? "A Resend account with an API key, and a verified domain to send from."
        : "Resend (with an API key) or Cloudflare Email Service, plus a domain to send from.",
    ],
    [
      "What it costs",
      resendOnly
        ? "Resend is free for up to 100 emails a day and 3,000 a month."
        : "Resend is free for up to 100 emails a day (3,000 a month). Cloudflare Email Service needs Workers Paid ($5 a month).",
    ],
  ];
  return (
    <SetupCard startsAtTitle title={EMAIL_QUESTION} subtitle="Password reset codes, invitations, and email-domain links need email.">
      <div className="grid gap-6 px-5 pt-6 pb-7">
        <dl className="grid gap-4 text-base leading-normal text-pretty">
          {facts.map(([label, text]) => (
            <div key={label} className="grid grid-cols-[6.75rem_minmax(0,1fr)] gap-x-4 upto-480px:grid-cols-1 upto-480px:gap-y-0.5">
              <dt className="text-muted-foreground upto-480px:text-sm">{label}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm leading-normal text-muted-foreground">You can also set it up later, in Admin under Email.</p>
      </div>
      <footer className="grid grid-cols-2 gap-3 border-t bg-surface p-5 upto-380px:grid-cols-1">
        <Button type="button" variant="outline" onClick={onSkip} className={cn(STEP_BUTTON, "bg-card")}>
          Not now
        </Button>
        <Button type="button" onClick={onSetUp} className={STEP_BUTTON}>
          Set up email <ArrowRight className="size-[1.125rem]" />
        </Button>
      </footer>
    </SetupCard>
  );
}

/** Waiting for or retrying `GET /api/account` before showing the email configuration fields. */
function LoadingSteps({ problem, onRetry, onBack }: { problem: string | null; onRetry: () => void; onBack: () => void }) {
  return (
    <SetupCard startsAtTitle title="Set up email" subtitle="Choose how Ember sends email." problem={problem}>
      <div className="flex flex-col items-start gap-4 px-5 pt-6 pb-7">
        {problem ? (
          <button type="button" onClick={onRetry} className={cn(BUTTON, "rounded-[0.7rem] bg-card")}>
            Try again
          </button>
        ) : (
          <p role="status" className="text-base text-muted-foreground">
            Loading email settings…
          </p>
        )}
      </div>
      <footer className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 border-t bg-surface p-5 upto-380px:grid-cols-1">
        <Button type="button" variant="outline" onClick={onBack} className={cn(STEP_BUTTON, "bg-card px-5")}>
          Back
        </Button>
        <Button type="button" disabled className={STEP_BUTTON}>
          Save and continue <ArrowRight className="size-[1.125rem]" />
        </Button>
      </footer>
    </SetupCard>
  );
}

interface StepsProps {
  email: Email;
  onEmailChanged: (email: Email) => void;
  onFromSaved: (from: string | null) => void;
  onBack: () => void;
  onSaved: (email: Email) => void;
  onSignedOut: () => void;
}

/** Email provider, API key (when Resend is chosen), and From address configuration inside the setup card. */
function Steps({ email, onEmailChanged, onFromSaved, onBack, onSaved, onSignedOut }: StepsProps) {
  const [problem, setProblem] = useState<string | null>(null);
  const form = useEmailForm({
    email,
    onEmailChanged,
    onFromSaved,
    onSaved,
    onFailed: (error) => (isSignedOut(error) ? onSignedOut() : setProblem(reasonFor(error))),
  });
  const { secret, resendOnly, saving, ready, busy } = form;
  const subtitle = secret
    ? "Choose the From address Ember sends email from."
    : resendOnly
      ? "Connect Resend and choose a From address."
      : "Choose a provider and the From address Ember sends from.";

  const save = (event: FormEvent) => {
    setProblem(null);
    void form.save(event);
  };

  return (
    <SetupCard startsAtTitle title="Set up email" subtitle={subtitle} problem={problem}>
      <form onSubmit={save} aria-busy={busy || undefined}>
        <div className="flex flex-col gap-5 px-5 pt-6 pb-7">
          <EmailFields form={form} roomy />
        </div>
        <footer className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 border-t bg-surface p-5 upto-380px:grid-cols-1">
          <Button type="button" variant="outline" disabled={busy} onClick={onBack} className={cn(STEP_BUTTON, "bg-card px-5")}>
            Back
          </Button>
          <Button type="submit" disabled={busy || !ready} className={STEP_BUTTON}>
            {saving === "checking" ? (
              "Checking…"
            ) : saving === "saving" ? (
              "Saving…"
            ) : (
              <>
                Save and continue <ArrowRight className="size-[1.125rem]" />
              </>
            )}
          </Button>
        </footer>
      </form>
    </SetupCard>
  );
}

/** Confirmation once email is configured, with an optional test email button before continuing setup. */
function EmailOn({ email, last, onContinue, onSignedOut }: { email: Email; last: boolean; onContinue: () => void; onSignedOut: () => void }) {
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <SetupCard startsAtTitle title="Email is on" subtitle="Ember can now email password reset codes, invitations, and join links." problem={problem}>
      <div className="grid gap-4 px-5 pt-6 pb-7">
        <div className="flex items-center gap-3.5 rounded-xl border bg-surface p-4">
          <span className="grid size-10 flex-none place-items-center rounded-[10px] border bg-card">
            <Mail className="size-5" />
          </span>
          <p className="text-base leading-normal wrap-anywhere">
            Ember sends email from {email.from} {sentWith(email)}.
          </p>
        </div>
        <TestEmail onFailed={(error) => (isSignedOut(error) ? onSignedOut() : setProblem(reasonFor(error)))} />
        <p className="text-sm leading-normal text-muted-foreground">You can change your provider or From address anytime in Admin under Email.</p>
      </div>
      <footer className="border-t bg-surface p-5">
        <Button type="button" onClick={onContinue} className={cn(STEP_BUTTON, "w-full")}>
          {last ? "Open Ember" : "Continue"} <ArrowRight className="size-[1.125rem]" />
        </Button>
      </footer>
    </SetupCard>
  );
}
