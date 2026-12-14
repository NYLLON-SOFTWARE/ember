import { DEFAULT_THEME, INVITATION_DAYS, PASSWORD_RESET_CODE_MINUTES, type ThemeName } from "@ember/protocol";
import { escapeHtml } from "./encoding";
import type { Email } from "./mail";

// The emails Ember sends, each as plain text and as self-contained HTML with no remote assets,
// no images and nothing that tracks whether it was opened. All an administrator wrote in them
// is the workspace's name, its theme, and in an invitation their own name.

/** Colors for a workspace's monogram seal and primary button, verified to meet WCAG AA (≥ 4.5:1). */
export interface EmailTheme {
  accent: string;
  accentText: string;
}

/** Optional workspace presentation details for an email: its theme and its address. */
export interface EmailBranding {
  theme?: ThemeName;
  origin?: string;
}

/**
 * Each workspace theme's seal and button colors, matching `apps/web/src/themes.css`: every pair
 * meets WCAG AA (≥ 4.5:1) so white text stays legible on the monogram seal and primary buttons.
 */
export const EMAIL_THEMES: Record<ThemeName, EmailTheme> = {
  basic: { accent: "#171717", accentText: "#FFFFFF" },
  ember: { accent: "#D43F1D", accentText: "#FFFFFF" },
  lagoon: { accent: "#017BBC", accentText: "#FFFFFF" },
  lilac: { accent: "#7656EE", accentText: "#FFFFFF" },
  moss: { accent: "#3B7A52", accentText: "#FFFFFF" },
  aurora: { accent: "#008474", accentText: "#FFFFFF" },
  graphite: { accent: "#1B1C1F", accentText: "#FFFFFF" },
  "deep-sea": { accent: "#3A68FB", accentText: "#FFFFFF" },
  dusk: { accent: "#5F6AA6", accentText: "#FFFFFF" },
  neon: { accent: "#DB1E88", accentText: "#FFFFFF" },
  sand: { accent: "#B4532C", accentText: "#FFFFFF" },
};

const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',Times,serif";
const MONO = "ui-monospace,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SEAL_GLYPH = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;

/** `text` on one line, as a subject must be: line breaks and other control characters become spaces. */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();

/** The workspace's theme colors, falling back to `DEFAULT_THEME` when none (or an unknown value) is given. */
const themeOf = (theme?: ThemeName): EmailTheme =>
  (theme && Object.hasOwn(EMAIL_THEMES, theme) ? EMAIL_THEMES[theme] : undefined) ?? EMAIL_THEMES[DEFAULT_THEME];

/** The clean host label for the footer from an origin or host string, or empty when absent. */
const originLabel = (origin?: string) => (origin ? oneLine(origin).replace(/^https?:\/\//i, "").replace(/\/+$/, "") : "");

/** Formats an 8-digit code in two groups of four (`4209 5692`) so it's easy to scan and transcribe. */
const formatCode = (code: string) => {
  const clean = oneLine(code);
  return /^[0-9]{8}$/.test(clean) ? `${clean.slice(0, 4)} ${clean.slice(4)}` : clean;
};

/**
 * The monogram for the workspace's seal: the first letter, digit or emoji grapheme in `workspace`,
 * uppercased, or `"E"` when none is present (as for empty or punctuation-only names).
 */
export function sealInitialOf(workspace: string): string {
  for (const { segment } of GRAPHEME_SEGMENTER.segment(workspace.trim())) {
    if (SEAL_GLYPH.test(segment)) return segment.toUpperCase();
  }
  return "E";
}

/** Strong inline workspace or person emphasis inside body prose. */
const strongInk = (text: string) => `<strong class="cs-ink" style="font-weight:600;color:#111827;">${escapeHtml(text)}</strong>`;

/** Subtle inline ink highlight inside a muted footnote. */
const mutedInk = (text: string) => `<span class="cs-ink" style="color:#111827;">${escapeHtml(text)}</span>`;

interface StationeryParts {
  to: string;
  workspace: string;
  subject: string;
  preheader: string;
  subtitle: string;
  headingHtml: string;
  headingText: string;
  introHtml: string;
  introText: string;
  bodyHtml: string;
  bodyText: string;
  footnoteHtml: string;
  footnoteText: string;
  theme: EmailTheme;
  origin?: string;
  headers?: Record<string, string>;
}

/** Clean Stationery layout rendered in Soft Modern Card's cool-neutral light and dark palette. */
function stationeryEmail(parts: StationeryParts): Email {
  const safeTo = oneLine(parts.to);
  const footerHost = originLabel(parts.origin);
  const initial = sealInitialOf(parts.workspace);
  const { accent, accentText } = parts.theme;

  const textLines = [
    `${parts.workspace} — ${parts.subtitle}`,
    "",
    parts.headingText,
    "",
    parts.introText,
    "",
    parts.bodyText,
    "",
    parts.footnoteText,
    "",
    "—",
    `Sent to ${safeTo} for ${parts.workspace}`,
  ];
  if (footerHost) textLines.push(footerHost);

  const footerOriginHtml = footerHost
    ? `<div class="cs-footer" style="font-family:${SANS};font-size:11.5px;line-height:1.5;color:#52525B;padding-top:2px;word-break:break-word;overflow-wrap:break-word;">${escapeHtml(footerHost)}</div>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${escapeHtml(parts.subject)}</title>
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    body, table, td, p, h1 { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    a[x-apple-data-detectors], .cs-footer a, .cs-head a { color: inherit !important; text-decoration: none !important; font-size: inherit !important; font-family: inherit !important; font-weight: inherit !important; line-height: inherit !important; }
    @media only screen and (max-width: 480px) {
      .cs-outer { padding: 20px 12px 28px 12px !important; }
      .cs-head { padding: 24px 20px 20px 20px !important; }
      .cs-div-wrap { padding: 0 20px !important; }
      .cs-body-pad { padding: 24px 20px 28px 20px !important; }
      .cs-h1 { font-size: 23px !important; }
      .cs-code { font-size: 26px !important; letter-spacing: 0.14em !important; padding-left: 0.14em !important; }
    }
    @media (prefers-color-scheme: dark) {
      body, .cs-bg { background-color: #111215 !important; }
      .cs-card { background-color: #1A1C21 !important; border-color: #2B2E36 !important; box-shadow: none !important; }
      .cs-seal { border: 1px solid #4A5060 !important; }
      .cs-cta { border: 1px solid #4A5060 !important; }
      .cs-divider { border-top-color: #2B2E36 !important; }
      .cs-ink { color: #F9FAFB !important; }
      .cs-body { color: #B4BAC6 !important; }
      .cs-muted { color: #9CA3AF !important; }
      .cs-footer { color: #8E95A2 !important; }
      .cs-plaque { background-color: #13151A !important; border-color: #2B2E36 !important; }
      .cs-plaque-top { background-color: #13151A !important; }
      .cs-plaque-bar { background-color: #222630 !important; border-top-color: #2B2E36 !important; }
      .cs-code { color: #FFFFFF !important; }
      .cs-panel { background-color: #13151A !important; border-color: #2B2E36 !important; }
      .cs-link { color: #F9FAFB !important; }
      .cs-url-link { color: #B4BAC6 !important; }
    }
  </style>
</head>
<body class="cs-bg" style="margin:0;padding:0;background-color:#F4F4F6;font-family:${SANS};">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:#F4F4F6;">${escapeHtml(parts.preheader)}&#847; &zwnj; &nbsp; &#847; &zwnj; &nbsp; &#847; &zwnj; &nbsp; &#847; &zwnj; &nbsp; &#847; &zwnj; &nbsp;</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F4F4F6" class="cs-bg" style="background-color:#F4F4F6;">
    <tr>
      <td align="center" class="cs-outer" style="padding:38px 16px 40px 16px;">
        <!--[if mso]><table role="presentation" width="560" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFF" class="cs-card" style="max-width:560px;width:100%;background-color:#FFFFFF;border:1px solid #E5E7EB;border-radius:10px;border-collapse:separate;border-spacing:0;box-shadow:0 2px 10px rgba(17, 24, 39, 0.04);">
          <tr>
            <td class="cs-head" style="padding:32px 36px 24px 36px;text-align:left;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="42" valign="middle" style="width:42px;padding-right:14px;">
                    <table role="presentation" width="42" height="42" cellpadding="0" cellspacing="0" border="0" style="width:42px;height:42px;border-collapse:separate;border-spacing:0;">
                      <tr>
                        <td align="center" valign="middle" bgcolor="${accent}" class="cs-seal" style="width:42px;height:42px;background-color:${accent};border:1px solid transparent;border-radius:10px;font-family:${SERIF};font-size:20px;font-weight:700;line-height:40px;color:${accentText};text-align:center;box-sizing:border-box;">${escapeHtml(initial)}</td>
                      </tr>
                    </table>
                  </td>
                  <td valign="middle" style="vertical-align:middle;">
                    <div class="cs-ink" style="font-family:${SANS};font-size:15px;font-weight:600;line-height:1.3;color:#18181B;word-break:break-word;overflow-wrap:break-word;">${escapeHtml(parts.workspace)}</div>
                    <div class="cs-muted" style="font-family:${SANS};font-size:12px;line-height:1.4;color:#52525B;padding-top:2px;">${escapeHtml(parts.subtitle)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="cs-div-wrap" style="padding:0 36px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td height="1" class="cs-divider" style="border-top:1px solid #E5E7EB;font-size:1px;line-height:1px;height:1px;mso-line-height-rule:exactly;">&nbsp;</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="cs-body-pad" style="padding:28px 36px 34px 36px;text-align:left;">
              <h1 class="cs-ink cs-h1" style="margin:0 0 12px 0;font-family:${SERIF};font-size:26px;line-height:1.25;font-weight:400;letter-spacing:-0.015em;color:#111827;word-break:break-word;overflow-wrap:break-word;">${parts.headingHtml}</h1>
              <p class="cs-body" style="margin:0 0 26px 0;font-family:${SANS};font-size:15px;line-height:1.62;color:#4B5563;word-break:break-word;overflow-wrap:break-word;">${parts.introHtml}</p>
              ${parts.bodyHtml}
              <p class="cs-muted" style="margin:24px 0 0 0;font-family:${SANS};font-size:13.5px;line-height:1.62;color:#52525B;word-break:break-word;overflow-wrap:break-word;">${parts.footnoteHtml}</p>
            </td>
          </tr>
        </table>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;">
          <tr>
            <td align="center" class="cs-footer" style="padding:18px 16px 0 16px;text-align:center;">
              <div class="cs-muted" style="font-family:${SANS};font-size:12px;line-height:1.5;color:#52525B;word-break:break-word;overflow-wrap:break-word;">Sent to ${escapeHtml(safeTo)} for ${escapeHtml(parts.workspace)}</div>
              ${footerOriginHtml}
            </td>
          </tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { to: parts.to, subject: parts.subject, text: `${textLines.join("\n")}\n`, html, ...(parts.headers && { headers: parts.headers }) };
}

/** The crisp code plaque with spaced tabular monospace digits and a soft metadata bar beneath. */
function codePlaqueHtml(spacedCode: string, minutes: number): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F8F9FB" class="cs-plaque" style="width:100%;background-color:#F8F9FB;border:1px solid #D1D5DB;border-radius:8px;border-collapse:separate;border-spacing:0;overflow:hidden;">
                <tr>
                  <td align="center" bgcolor="#F8F9FB" class="cs-plaque-top" style="background-color:#F8F9FB;border-radius:7px 7px 0 0;padding:22px 20px 20px 20px;text-align:center;">
                    <div class="cs-muted" style="font-family:${SANS};font-size:11px;font-weight:600;line-height:1.4;letter-spacing:0.16em;text-transform:uppercase;color:#52525B;margin:0 0 10px 0;">One-time code</div>
                    <div class="cs-code" style="font-family:${MONO};font-size:32px;line-height:1.2;font-weight:700;letter-spacing:0.18em;padding-left:0.18em;font-variant-numeric:tabular-nums;font-feature-settings:'tnum' 1;color:#111827;white-space:nowrap;">${escapeHtml(spacedCode)}</div>
                  </td>
                </tr>
                <tr>
                  <td align="center" bgcolor="#F4F4F6" class="cs-plaque-bar" style="background-color:#F4F4F6;border-top:1px solid #E5E7EB;border-radius:0 0 7px 7px;padding:10px 18px;text-align:center;">
                    <span class="cs-muted" style="font-family:${SANS};font-size:12px;line-height:1.45;color:#52525B;">Expires in ${minutes} minutes &nbsp;&middot;&nbsp; Please keep private</span>
                  </td>
                </tr>
              </table>`;
}

/** Returns `url` on one line if it is a valid `http:` or `https:` URL, or null otherwise. */
function safeHttpUrl(url: string): string | null {
  const clean = oneLine(url);
  if (!clean) return null;
  try {
    const { protocol } = new URL(clean);
    return protocol === "http:" || protocol === "https:" ? clean : null;
  } catch {
    return null;
  }
}

/** A table-based rounded primary button paired with a quiet copyable fallback URL panel. */
function ctaWithFallbackHtml(label: string, url: string, theme: EmailTheme): string {
  const cleanUrl = oneLine(url);
  const href = safeHttpUrl(cleanUrl);
  const escapedUrl = escapeHtml(cleanUrl);
  const buttonHtml = href
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px 0;max-width:100%;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td align="center" bgcolor="${theme.accent}" class="cs-cta" style="background-color:${theme.accent};border:1px solid transparent;border-radius:8px;word-break:break-word;overflow-wrap:anywhere;">
                    <a href="${escapeHtml(href)}" style="display:inline-block;max-width:100%;box-sizing:border-box;padding:13px 26px;font-family:${SANS};font-size:15px;font-weight:600;line-height:1.2;color:${theme.accentText};text-decoration:none;border-radius:8px;word-break:break-word;overflow-wrap:anywhere;">${escapeHtml(label)}</a>
                  </td>
                </tr>
              </table>
              `
    : "";
  const fallbackHtml = href
    ? `<a href="${escapeHtml(href)}" class="cs-url-link" style="color:#4B5563;text-decoration:underline;word-break:break-all;">${escapedUrl}</a>`
    : `<span class="cs-url-link" style="color:#4B5563;word-break:break-all;">${escapedUrl}</span>`;
  return `${buttonHtml}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F8F9FB" class="cs-panel" style="width:100%;background-color:#F8F9FB;border:1px solid #E5E7EB;border-radius:8px;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td style="padding:14px 16px;text-align:left;">
                    <div class="cs-muted" style="font-family:${SANS};font-size:11px;font-weight:600;line-height:1.4;letter-spacing:0.12em;text-transform:uppercase;color:#52525B;margin:0 0 6px 0;">Or copy this link</div>
                    <div style="font-family:${MONO};font-size:12px;line-height:1.55;word-break:break-all;overflow-wrap:anywhere;">
                      ${fallbackHtml}
                    </div>
                  </td>
                </tr>
              </table>`;
}

/** A soft confirmation panel showing a workspace's address, linked only when it's a valid http(s) URL. */
function addressPanelHtml(label: string, url: string): string {
  const cleanUrl = oneLine(url);
  const href = safeHttpUrl(cleanUrl);
  const escapedUrl = escapeHtml(cleanUrl);
  const addressHtml = href
    ? `<a href="${escapeHtml(href)}" class="cs-link" style="color:#111827;text-decoration:underline;word-break:break-all;">${escapedUrl}</a>`
    : `<span class="cs-ink" style="color:#111827;word-break:break-all;">${escapedUrl}</span>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F8F9FB" class="cs-panel" style="width:100%;background-color:#F8F9FB;border:1px solid #E5E7EB;border-radius:8px;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td style="padding:16px 18px;text-align:left;">
                    <div class="cs-muted" style="font-family:${SANS};font-size:11px;font-weight:600;line-height:1.4;letter-spacing:0.12em;text-transform:uppercase;color:#52525B;margin:0 0 6px 0;">${escapeHtml(label)}</div>
                    <div style="font-family:${MONO};font-size:13px;line-height:1.5;word-break:break-all;overflow-wrap:anywhere;">
                      ${addressHtml}
                    </div>
                  </td>
                </tr>
              </table>`;
}

/** A soft, link-free summary panel for security alerts and account notices. */
function infoPanelHtml(label: string, value: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F8F9FB" class="cs-panel" style="width:100%;background-color:#F8F9FB;border:1px solid #E5E7EB;border-radius:8px;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td style="padding:16px 18px;text-align:left;">
                    <div class="cs-muted" style="font-family:${SANS};font-size:11px;font-weight:600;line-height:1.4;letter-spacing:0.12em;text-transform:uppercase;color:#52525B;margin:0 0 6px 0;">${escapeHtml(label)}</div>
                    <div class="cs-ink" style="font-family:${MONO};font-size:13px;line-height:1.5;color:#111827;word-break:break-all;overflow-wrap:anywhere;">${escapeHtml(value)}</div>
                  </td>
                </tr>
              </table>`;
}

/** Headers marking an automated security/code email and preventing mail clients like Gmail from threading repeat sends together. */
const automatedHeaders = (): Record<string, string> => ({
  "Auto-Submitted": "auto-generated",
  "X-Entity-Ref-ID": crypto.randomUUID(),
});

interface CodeEmailOptions {
  to: string;
  workspace: string;
  code: string;
  subject: string;
  preheader: string;
  subtitle: string;
  headingHtml: string;
  headingText: string;
  introHtml: string;
  introText: string;
  footnoteHtml: string;
  footnoteText: string;
  branding?: EmailBranding;
}

/** Builds one of Ember's one-time code emails with the code kept strictly out of the subject and preheader. */
function codeEmail(email: CodeEmailOptions): Email {
  const spaced = formatCode(email.code);
  return stationeryEmail({
    to: email.to,
    workspace: email.workspace,
    subject: email.subject,
    preheader: email.preheader,
    subtitle: email.subtitle,
    headingHtml: email.headingHtml,
    headingText: email.headingText,
    introHtml: email.introHtml,
    introText: email.introText,
    bodyHtml: codePlaqueHtml(spaced, PASSWORD_RESET_CODE_MINUTES),
    bodyText: `    ${spaced}\n\nExpires in ${PASSWORD_RESET_CODE_MINUTES} minutes. Please keep this code private and don't share it with anyone.`,
    footnoteHtml: email.footnoteHtml,
    footnoteText: email.footnoteText,
    theme: themeOf(email.branding?.theme),
    origin: email.branding?.origin,
    headers: automatedHeaders(),
  });
}

/** The email Send me a test email sends an administrator, at `to`, from the workspace named `workspace`, whose Ember is at `origin`. */
export function testEmail(to: string, workspace: string, origin: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const address = oneLine(origin);
  return stationeryEmail({
    to,
    workspace: name,
    subject: `Test email from ${name}`,
    preheader: `Your test email from ${name} arrived — email delivery is working.`,
    subtitle: "Email delivery test",
    headingHtml: "Email delivery is working",
    headingText: "Email delivery is working",
    introHtml: `This is a test email from ${strongInk(name)}. Since it reached your inbox, your workspace is ready to send email.`,
    introText: `This is a test email from ${name}, at ${address}. Since it reached your inbox, your workspace is ready to send email.`,
    bodyHtml: addressPanelHtml("Workspace address", address),
    bodyText: `Workspace address: ${address}`,
    footnoteHtml: `You requested this test from workspace settings at ${mutedInk(name)}. No action is needed.`,
    footnoteText: `You requested this test from workspace settings at ${name}. No action is needed.`,
    theme: themeOf(options?.theme),
    origin: options?.origin ?? address,
  });
}

/**
 * The email inviting `to` to join the workspace named `workspace`, from the administrator named
 * `inviter`, with `link`, the invitation's, which joins with that address once, for `INVITATION_DAYS` days.
 */
export function invitationEmail(to: string, workspace: string, inviter: string, link: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const who = oneLine(inviter) || "An administrator";
  const safeTo = oneLine(to);
  const target = oneLine(link);
  const theme = themeOf(options?.theme);
  return stationeryEmail({
    to,
    workspace: name,
    subject: `${who} invited you to ${name}`,
    preheader: `${who} invited you to join ${name}. Your invitation link works for ${INVITATION_DAYS} days.`,
    subtitle: "Invitation",
    headingHtml: `You&#8217;re invited to ${escapeHtml(name)}`,
    headingText: `You're invited to ${name}`,
    introHtml: `${strongInk(who)} invited you to join ${strongInk(name)}. Use the link below to create your account and jump right in.`,
    introText: `${who} invited you to join ${name}. Use the link below to create your account and jump right in:`,
    bodyHtml: ctaWithFallbackHtml(`Join ${name}`, target, theme),
    bodyText: `Join here: ${target}`,
    footnoteHtml: `This link works once, for ${INVITATION_DAYS} days, and joins with ${mutedInk(safeTo)}. Weren&#8217;t expecting an invitation? You can safely ignore this email.`,
    footnoteText: `This link works once, for ${INVITATION_DAYS} days, and joins with ${safeTo}. Weren't expecting an invitation? You can safely ignore this email.`,
    theme,
    origin: options?.origin,
  });
}

/**
 * The email with a link to join the workspace named `workspace` with `to`, an address at its email
 * domains, which someone asked for at `/join/email`: `link`, which joins with that address once, for an
 * hour.
 */
export function emailDomainLinkEmail(to: string, workspace: string, link: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const safeTo = oneLine(to);
  const target = oneLine(link);
  const theme = themeOf(options?.theme);
  return stationeryEmail({
    to,
    workspace: name,
    subject: `Your link to join ${name}`,
    preheader: `Use your one-time link within an hour to finish joining ${name}.`,
    subtitle: "Join workspace",
    headingHtml: "Here&#8217;s your link to join",
    headingText: "Here's your link to join",
    introHtml: `We received a request to join ${strongInk(name)} with this email address. Use the link below to set up your account.`,
    introText: `We received a request to join ${name} with this email address. Use the link below to set up your account:`,
    bodyHtml: ctaWithFallbackHtml(`Join ${name}`, target, theme),
    bodyText: `Join here: ${target}`,
    footnoteHtml: `This link works once, for an hour, and joins with ${mutedInk(safeTo)}. Didn&#8217;t ask to join? You can safely ignore this email &mdash; nobody can join without this link.`,
    footnoteText: `This link works once, for an hour, and joins with ${safeTo}. Didn't ask to join? You can safely ignore this email — nobody can join without this link.`,
    theme,
    origin: options?.origin,
  });
}

/**
 * The email with `code`, which someone who forgot their password at the workspace named `workspace` asked
 * for with `to`, their email address there: it chooses a new password, with that address, for
 * `PASSWORD_RESET_CODE_MINUTES` minutes. The code is in the body alone, not the subject or preheader,
 * which a locked phone shows anyone.
 */
export function passwordResetCodeEmail(to: string, workspace: string, code: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const safeTo = oneLine(to);
  return codeEmail({
    to,
    workspace: name,
    code,
    subject: `Reset your password at ${name}`,
    preheader: `Enter this one-time code within ${PASSWORD_RESET_CODE_MINUTES} minutes to choose a new password for ${name}.`,
    subtitle: "Password reset",
    headingHtml: "Reset your password",
    headingText: "Reset your password",
    introHtml: `Enter this one-time code where you asked to reset the password for ${strongInk(safeTo)} at ${strongInk(name)}, along with a new password.`,
    introText: `Enter this one-time code where you asked to reset the password for ${safeTo} at ${name}, along with a new password:`,
    footnoteHtml: `Didn&#8217;t ask to reset your password? You can safely ignore this email &mdash; your password at ${mutedInk(name)} stays as it is, and please don&#8217;t share this code with anyone.`,
    footnoteText: `Didn't ask to reset your password? You can safely ignore this email — your password at ${name} stays as it is, and please don't share this code with anyone.`,
    branding: options,
  });
}

/**
 * The link-free security confirmation email sent once someone's password at `workspace` has changed
 * (by reset code, recovery CLI, or profile save), letting them know other sessions were signed out.
 */
export function passwordChangedEmail(to: string, workspace: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const safeTo = oneLine(to);
  return stationeryEmail({
    to,
    workspace: name,
    subject: `Your password at ${name} was changed`,
    preheader: `The password for your ${name} account was changed and your other sessions were signed out.`,
    subtitle: "Security alert",
    headingHtml: "Your password was changed",
    headingText: "Your password was changed",
    introHtml: `The password for ${strongInk(safeTo)} at ${strongInk(name)} was just changed, and your other sessions were signed out.`,
    introText: `The password for ${safeTo} at ${name} was just changed, and your other sessions were signed out.`,
    bodyHtml: infoPanelHtml("Account", safeTo),
    bodyText: `Account: ${safeTo}`,
    footnoteHtml: `Didn&#8217;t change your password? Reset it right away on the sign-in page at ${mutedInk(name)}, or contact a workspace administrator.`,
    footnoteText: `Didn't change your password? Reset it right away on the sign-in page at ${name}, or contact a workspace administrator.`,
    theme: themeOf(options?.theme),
    origin: options?.origin,
    headers: automatedHeaders(),
  });
}

/** Joins one or more external sign-in provider names in plain English (e.g. `"Memberful or Okta"`). */
function providersInWords(providers: readonly string[]): string {
  const names = providers.map(oneLine).filter(Boolean);
  if (names.length === 0) return "single sign-on";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} or ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}

/**
 * The link-free clarity email sent when someone requests a password reset for an active account that
 * has no password and signs in through configured external `providers` (Memberful and/or SSO).
 */
export function noPasswordSignInEmail(to: string, workspace: string, providers: readonly string[], options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const safeTo = oneLine(to);
  const ways = providersInWords(providers);
  return stationeryEmail({
    to,
    workspace: name,
    subject: `How to sign in to ${name}`,
    preheader: `Your ${name} account signs in with ${ways} rather than a password.`,
    subtitle: "Password reset",
    headingHtml: "Your account doesn&#8217;t use a password",
    headingText: "Your account doesn't use a password",
    introHtml: `We received a request to reset the password for ${strongInk(safeTo)} at ${strongInk(name)}, but this account signs in with ${strongInk(ways)} rather than a password.`,
    introText: `We received a request to reset the password for ${safeTo} at ${name}, but this account signs in with ${ways} rather than a password.`,
    bodyHtml: infoPanelHtml("Sign in with", ways),
    bodyText: `Sign in with: ${ways}`,
    footnoteHtml: `Open ${mutedInk(name)} and choose Sign in with ${mutedInk(ways)}. Didn&#8217;t ask to reset your password? You can safely ignore this email &mdash; your account hasn&#8217;t changed.`,
    footnoteText: `Open ${name} and choose Sign in with ${ways}. Didn't ask to reset your password? You can safely ignore this email — your account hasn't changed.`,
    theme: themeOf(options?.theme),
    origin: options?.origin,
    headers: automatedHeaders(),
  });
}

/**
 * The email with the code that signs a member of the Memberful site in to the workspace named `workspace`,
 * who asked for it with `to`, the address their Memberful account has.
 */
export function memberfulCodeEmail(to: string, workspace: string, code: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  return codeEmail({
    to,
    workspace: name,
    code,
    subject: `Your ${name} sign-in code`,
    preheader: `Enter this one-time Memberful code within ${PASSWORD_RESET_CODE_MINUTES} minutes to finish signing in to ${name}.`,
    subtitle: "Memberful sign-in",
    headingHtml: "Here&#8217;s your sign-in code",
    headingText: "Here's your sign-in code",
    introHtml: `Welcome back to ${strongInk(name)}. Enter this one-time code where you asked to sign in with your Memberful account.`,
    introText: `Welcome back to ${name}. Enter this one-time code where you asked to sign in with your Memberful account:`,
    footnoteHtml: `Didn&#8217;t ask to sign in? You can safely ignore this email &mdash; nobody can sign in to ${mutedInk(name)} without this code, so please don&#8217;t share it with anyone.`,
    footnoteText: `Didn't ask to sign in? You can safely ignore this email — nobody can sign in to ${name} without this code, so please don't share it with anyone.`,
    branding: options,
  });
}

/**
 * The email with the code that connects the Memberful account that has the address `to` to someone's
 * account in the workspace named `workspace`, who asked for it from their profile there.
 */
export function memberfulConnectionCodeEmail(to: string, workspace: string, code: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  return codeEmail({
    to,
    workspace: name,
    code,
    subject: `Connect Memberful to ${name}`,
    preheader: `Enter this one-time code within ${PASSWORD_RESET_CODE_MINUTES} minutes to connect your Memberful account to ${name}.`,
    subtitle: "Memberful connection",
    headingHtml: "Connect your Memberful account",
    headingText: "Connect your Memberful account",
    introHtml: `Enter this one-time code on your profile at ${strongInk(name)} to connect the Memberful account with this email address.`,
    introText: `Enter this one-time code on your profile at ${name} to connect the Memberful account with this email address:`,
    footnoteHtml: `Didn&#8217;t ask to connect Memberful? You can safely ignore this email &mdash; nothing is connected at ${mutedInk(name)} without this code, so please don&#8217;t share it with anyone.`,
    footnoteText: `Didn't ask to connect Memberful? You can safely ignore this email — nothing is connected at ${name} without this code, so please don't share it with anyone.`,
    branding: options,
  });
}

/**
 * The email someone asking to join the workspace named `workspace` with `to` gets in place of a link,
 * since the address has an account there already: `signIn`, where it signs in, so that `/join/email`
 * says the same whoever has an account.
 */
export function alreadyAMemberEmail(to: string, workspace: string, signIn: string, options?: EmailBranding): Email {
  const name = oneLine(workspace) || "Ember";
  const target = oneLine(signIn);
  const theme = themeOf(options?.theme);
  return stationeryEmail({
    to,
    workspace: name,
    subject: `You already have an account at ${name}`,
    preheader: `This email address already has an account at ${name}. Sign in anytime.`,
    subtitle: "Account notice",
    headingHtml: "You already have an account",
    headingText: "You already have an account",
    introHtml: `We received a request to join ${strongInk(name)} with this email address, which already has an account there. You can sign right in below.`,
    introText: `We received a request to join ${name} with this email address, which already has an account there. You can sign right in below:`,
    bodyHtml: ctaWithFallbackHtml(`Sign in to ${name}`, target, theme),
    bodyText: `Sign in here: ${target}`,
    footnoteHtml: `Didn&#8217;t ask to join? You can safely ignore this email &mdash; your account at ${mutedInk(name)} hasn&#8217;t changed.`,
    footnoteText: `Didn't ask to join? You can safely ignore this email — your account at ${name} hasn't changed.`,
    theme,
    origin: options?.origin,
  });
}
