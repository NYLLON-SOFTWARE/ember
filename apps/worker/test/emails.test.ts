import { DEFAULT_THEME, INVITATION_DAYS, PASSWORD_RESET_CODE_MINUTES, THEME_NAMES, type ThemeName } from "@ember/protocol";
import { describe, expect, it } from "vitest";
import {
  alreadyAMemberEmail,
  EMAIL_THEMES,
  emailDomainLinkEmail,
  invitationEmail,
  memberfulCodeEmail,
  memberfulConnectionCodeEmail,
  noPasswordSignInEmail,
  passwordChangedEmail,
  passwordResetCodeEmail,
  sealInitialOf,
  testEmail,
  type EmailBranding,
} from "../src/emails";
import type { Email } from "../src/mail";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Relative luminance of a `#RRGGBB` color, per WCAG 2.1. */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

/** WCAG 2.1 contrast ratio between two `#RRGGBB` colors. */
function contrastRatio(a: string, b: string): number {
  const [bright, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (bright + 0.05) / (dark + 0.05);
}

/** Extracts `<title>` and the hidden preheader `<div>` from rendered stationery HTML. */
function previewChromeOf(html: string): { title: string; preheader: string } {
  const title = /<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? "";
  const preheader = /<div style="display:none;[^"]*">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  return { title, preheader };
}

/** Builds all 9 transactional emails for a given workspace and branding. */
function allNine(workspace: string, branding?: EmailBranding): Array<[name: string, email: Email]> {
  const origin = branding?.origin ?? "https://chat.nyllon.com";
  return [
    ["testEmail", testEmail("ada@example.com", workspace, origin, branding)],
    ["invitationEmail", invitationEmail("grace@example.com", workspace, "Ada Lovelace", `${origin}/join/invitation#token=abc123`, branding)],
    ["emailDomainLinkEmail", emailDomainLinkEmail("hal@example.org", workspace, `${origin}/join/email#token=def456`, branding)],
    ["alreadyAMemberEmail", alreadyAMemberEmail("ada@example.com", workspace, `${origin}/session/new?email_address=ada%40example.com`, branding)],
    ["passwordResetCodeEmail", passwordResetCodeEmail("ada@example.com", workspace, "42095692", branding)],
    ["passwordChangedEmail", passwordChangedEmail("ada@example.com", workspace, branding)],
    ["noPasswordSignInEmail", noPasswordSignInEmail("grace@example.com", workspace, ["Memberful", "Okta"], branding)],
    ["memberfulCodeEmail", memberfulCodeEmail("katherine@example.com", workspace, "42095692", branding)],
    ["memberfulConnectionCodeEmail", memberfulConnectionCodeEmail("katherine@example.com", workspace, "42095692", branding)],
  ];
}

describe("Transactional emails", () => {
  describe("shared Clean Stationery layout in Soft Modern Card tones", () => {
    it("renders every email with the cool-neutral light and dark stationery shell, with zero tracking or remote assets", () => {
      for (const [kind, email] of allNine("NYLLON", { theme: "ember", origin: "https://chat.nyllon.com/" })) {
        expect(email.html, kind).toMatch(/^<!doctype html>\n<html lang="en">/);
        // Clean Stationery typography and structure.
        expect(email.html, kind).toContain("width:42px;height:42px");
        expect(email.html, kind).toContain("font-family:Georgia,'Times New Roman',Times,serif;font-size:26px");
        expect(email.html, kind).toContain("class=\"cs-divider\"");
        expect(email.html, kind).toContain(`Sent to ${email.to} for NYLLON`);
        expect(email.html, kind).toContain(">chat.nyllon.com</div>");
        expect(email.text, kind).toContain(`Sent to ${email.to} for NYLLON\nchat.nyllon.com\n`);

        // Soft Modern Card cool-neutral light and dark tones.
        for (const token of ["#F4F4F6", "#FFFFFF", "#E5E7EB", "#111827", "#4B5563", "#52525B", "#F8F9FB"]) {
          expect(email.html, `${kind} light ${token}`).toContain(token);
        }
        expect(email.html, kind).toContain("@media (prefers-color-scheme: dark)");
        for (const token of ["#111215", "#1A1C21", "#2B2E36", "#4A5060", "#F9FAFB", "#B4BAC6", "#9CA3AF", "#8E95A2", "#13151A", "#222630"]) {
          expect(email.html, `${kind} dark ${token}`).toContain(token);
        }

        // Strict no-tracking, no-images, no-SVG, no-remote-fonts invariants.
        expect(email.html, kind).not.toMatch(/<img\b/i);
        expect(email.html, kind).not.toMatch(/<svg\b/i);
        expect(email.html, kind).not.toMatch(/data:image/i);
        expect(email.html, kind).not.toMatch(/@font-face/i);
        expect(email.html, kind).not.toMatch(/<link\b/i);
        expect(email.html, kind).not.toMatch(/fonts\.googleapis/i);
      }
    });

    it("omits the footer origin line cleanly when no origin is passed", () => {
      const email = memberfulCodeEmail("katherine@example.com", "NYLLON", "42095692");
      expect(email.html).toContain("Sent to katherine@example.com for NYLLON</div>");
      expect(email.html).not.toContain('class="cs-footer" style="font-family:');
      expect(email.text.endsWith("Sent to katherine@example.com for NYLLON\n")).toBe(true);
    });
  });

  describe("code emails", () => {
    const builders = [
      ["memberfulCodeEmail", memberfulCodeEmail],
      ["memberfulConnectionCodeEmail", memberfulConnectionCodeEmail],
      ["passwordResetCodeEmail", passwordResetCodeEmail],
    ] as const;

    it.each(builders)("%s formats 8-digit codes as 4+4, sets anti-threading headers, and never leaks code digits into subject, title, or preheader", (_, build) => {
      const email = build("member@example.com", "NYLLON", "42095692", { theme: "lagoon", origin: "https://chat.nyllon.com" });
      const second = build("member@example.com", "NYLLON", "12345678", { theme: "lagoon", origin: "https://chat.nyllon.com" });
      const { title, preheader } = previewChromeOf(email.html);

      // Lock-screen privacy: neither full nor half code in subject, title, or preheader.
      for (const secret of ["42095692", "4209 5692", "4209", "5692"]) {
        expect(email.subject).not.toContain(secret);
        expect(title).not.toContain(secret);
        expect(preheader).not.toContain(secret);
      }
      expect(preheader).toContain(`${PASSWORD_RESET_CODE_MINUTES} minutes`);

      // Zero hyperlinks and unique anti-threading headers.
      expect(email.html).not.toMatch(/<a\b/i);
      expect(email.headers).toEqual({
        "Auto-Submitted": "auto-generated",
        "X-Entity-Ref-ID": expect.stringMatching(UUID) as unknown,
      });
      expect(email.headers?.["X-Entity-Ref-ID"]).not.toBe(second.headers?.["X-Entity-Ref-ID"]);

      // Spaced tabular monospace code plaque + metadata strip.
      expect(email.html).toContain("font-variant-numeric:tabular-nums");
      expect(email.html).toContain(">4209 5692</div>");
      expect(email.html).toContain(`Expires in ${PASSWORD_RESET_CODE_MINUTES} minutes &nbsp;&middot;&nbsp; Please keep private`);

      // Plain-text parity with spaced code on its own line.
      expect(email.text).toContain("\n    4209 5692\n");
      expect(email.text).toContain(`Expires in ${PASSWORD_RESET_CODE_MINUTES} minutes.`);
      expect(email.text).toContain("safely ignore this email");
    });

    it("shows the canonical account email address in passwordResetCodeEmail", () => {
      const email = passwordResetCodeEmail("ada@example.com", "NYLLON", "42095692");
      expect(email.text).toContain("reset the password for ada@example.com at NYLLON");
      expect(email.html).toContain("ada@example.com");
      expect(email.html).not.toMatch(/<a\b/i);
    });
  });

  describe("link-free security and passwordless notices", () => {
    it("renders passwordChangedEmail with zero links and automated anti-threading headers", () => {
      const email = passwordChangedEmail("ada@example.com", "NYLLON", { theme: "ember", origin: "https://chat.nyllon.com" });
      expect(email.subject).toBe("Your password at NYLLON was changed");
      expect(email.html).not.toMatch(/<a\b/i);
      expect(email.html).toContain("Your password was changed");
      expect(email.html).toContain("ada@example.com");
      expect(email.text).toContain("The password for ada@example.com at NYLLON was just changed, and your other sessions were signed out.");
      expect(email.text).toContain("Account: ada@example.com");
      expect(email.headers).toEqual({
        "Auto-Submitted": "auto-generated",
        "X-Entity-Ref-ID": expect.stringMatching(UUID) as unknown,
      });
    });

    it("renders noPasswordSignInEmail naming one or multiple providers with zero links", () => {
      const one = noPasswordSignInEmail("grace@example.com", "NYLLON", ["Memberful"], { theme: "moss", origin: "https://chat.nyllon.com" });
      expect(one.subject).toBe("How to sign in to NYLLON");
      expect(one.html).not.toMatch(/<a\b/i);
      expect(one.text).toContain("signs in with Memberful rather than a password.");
      expect(one.text).toContain("Sign in with: Memberful");
      expect(one.headers).toEqual({
        "Auto-Submitted": "auto-generated",
        "X-Entity-Ref-ID": expect.stringMatching(UUID) as unknown,
      });

      const both = noPasswordSignInEmail("grace@example.com", "NYLLON", ["Memberful", "Okta"]);
      expect(both.text).toContain("signs in with Memberful or Okta rather than a password.");
      expect(both.text).toContain("Sign in with: Memberful or Okta");
    });
  });

  describe("CTA link and notice emails", () => {
    it("renders a primary themed button and copyable fallback URL panel in all 3 link emails", () => {
      const link = "https://chat.nyllon.com/join/invitation#token=secret_token_value";
      const invite = invitationEmail("grace@example.com", "NYLLON", "Ada Lovelace", link, { theme: "moss", origin: "https://chat.nyllon.com" });
      expect(invite.html).toContain(`background-color:${EMAIL_THEMES.moss.accent};`);
      expect(invite.html).toContain(`href="${link}"`);
      expect(invite.html).toContain(">Join NYLLON</a>");
      expect(invite.html).toContain("Or copy this link");
      expect(invite.html).toContain(`for ${INVITATION_DAYS} days`);
      expect(invite.text).toContain(`Join here: ${link}`);
      expect(invite.text).toContain(`for ${INVITATION_DAYS} days`);

      const domainLink = "https://chat.nyllon.com/join/email#token=domain_token_value";
      const join = emailDomainLinkEmail("hal@example.org", "NYLLON", domainLink, { theme: "lilac", origin: "https://chat.nyllon.com" });
      expect(join.html).toContain(`background-color:${EMAIL_THEMES.lilac.accent};`);
      expect(join.html).toContain(`href="${domainLink}"`);
      expect(join.html).toContain(">Join NYLLON</a>");
      expect(join.html).toContain("Or copy this link");
      expect(join.text).toContain(`Join here: ${domainLink}`);

      const signInUrl = "https://chat.nyllon.com/session/new?email_address=ada%40example.com";
      const existing = alreadyAMemberEmail("ada@example.com", "NYLLON", signInUrl, { theme: "dusk", origin: "https://chat.nyllon.com" });
      expect(existing.html).toContain(`background-color:${EMAIL_THEMES.dusk.accent};`);
      expect(existing.html).toContain(`href="${signInUrl}"`);
      expect(existing.html).toContain(">Sign in to NYLLON</a>");
      expect(existing.html).toContain("Or copy this link");
      expect(existing.text).toContain(`Sign in here: ${signInUrl}`);
    });

    it("renders testEmail with a clickable workspace address panel and plain-text parity", () => {
      const email = testEmail("ada@example.com", "NYLLON", "https://chat.nyllon.com", { theme: "aurora" });
      expect(email.subject).toBe("Test email from NYLLON");
      expect(email.html).toContain(`background-color:${EMAIL_THEMES.aurora.accent};`);
      expect(email.html).toContain("Workspace address");
      expect(email.html).toContain('href="https://chat.nyllon.com"');
      expect(email.html).toContain(">https://chat.nyllon.com</a>");
      expect(email.html).toContain(">chat.nyllon.com</div>");
      expect(email.text).toContain("Workspace address: https://chat.nyllon.com");
    });
  });

  describe("adaptive workspace themes", () => {
    it("maps all 11 Ember themes with WCAG AA (≥ 4.5:1) contrast on seal and primary button", () => {
      expect(Object.keys(EMAIL_THEMES).sort()).toEqual([...THEME_NAMES].sort());
      for (const theme of THEME_NAMES) {
        const { accent, accentText } = EMAIL_THEMES[theme];
        expect(accent, theme).toMatch(/^#[0-9A-F]{6}$/i);
        expect(accentText, theme).toMatch(/^#[0-9A-F]{6}$/i);
        expect(contrastRatio(accent, accentText), `${theme} (${accentText} on ${accent})`).toBeGreaterThanOrEqual(4.5);

        const codeMail = memberfulCodeEmail("a@example.com", "NYLLON", "42095692", { theme });
        expect(codeMail.html, theme).toContain(`background-color:${accent};`);
        expect(codeMail.html, theme).toContain(`color:${accentText};`);

        const inviteMail = invitationEmail("a@example.com", "NYLLON", "Ada", "https://chat.nyllon.com/join/invitation#token=x", { theme });
        expect(inviteMail.html, theme).toContain(`class="cs-cta" style="background-color:${accent};`);
      }
    });

    it("falls back to DEFAULT_THEME when omitted or given an unknown runtime value", () => {
      const fallback = EMAIL_THEMES[DEFAULT_THEME];
      for (const theme of [undefined, "unknown" as ThemeName, "toString" as ThemeName, "__proto__" as ThemeName]) {
        const email = memberfulCodeEmail("a@example.com", "NYLLON", "42095692", { theme });
        expect(email.html).toContain(`background-color:${fallback.accent};`);
        expect(email.html).toContain(`color:${fallback.accentText};`);
      }
    });
  });

  describe("monogram seal initial and workspace name edge cases", () => {
    it.each([
      ["NYLLON", "N"],
      ["kite", "K"],
      ["Oakridge Neighborhood Book Club & Reading Society", "O"],
      ['"The Best" Club, Inc.', "T"],
      ["Grace's <b>lab</b>", "G"],
      ["37signals", "3"],
      ["élan", "É"],
      ["e\u0301lan", "E\u0301"],
      ["日本語クラブ", "日"],
      ["🚀 Launchpad", "🚀"],
      ["👨‍👩‍👧 Family", "👨‍👩‍👧"],
      ["🇺🇸 Club", "🇺🇸"],
      ["...", "E"],
      ["   ", "E"],
      ["", "E"],
    ])("derives seal initial for %j as %j", (workspace, expected) => {
      expect(sealInitialOf(workspace)).toBe(expected);
      const email = memberfulCodeEmail("a@example.com", workspace, "42095692");
      expect(email.html).toContain(`>${expected}</td>`);
    });

    it("falls back to Ember when workspace or inviter is blank or control characters only", () => {
      const invite = invitationEmail("a@example.com", "  \r\n\t ", "\n\t", "https://ember.test/join/invitation#token=abc");
      expect(invite.subject).toBe("An administrator invited you to Ember");
      expect(invite.html).toContain(">E</td>");
      expect(invite.text).toContain("Ember — Invitation");
    });
  });

  describe("XSS and header injection escaping", () => {
    it("escapes untrusted text across all 9 builders and keeps subjects on a single line", () => {
      const evilWorkspace = `Grace's <img src=x onerror=alert(1)>\r\nBcc: evil@example.com`;
      const evilInviter = `<script>alert("x")</script>\nSubject: Hijacked`;
      const evilOrigin = `https://chat.test/" onclick="alert(1)`;
      const evilLink = `https://chat.test/join?a=1&b="><script>alert(1)</script>`;
      const evilTo = `"<b>ada</b>"@example.com`;

      const emails: Array<[string, Email]> = [
        ["testEmail", testEmail(evilTo, evilWorkspace, evilOrigin)],
        ["invitationEmail", invitationEmail(evilTo, evilWorkspace, evilInviter, evilLink, { origin: evilOrigin })],
        ["emailDomainLinkEmail", emailDomainLinkEmail(evilTo, evilWorkspace, evilLink, { origin: evilOrigin })],
        ["alreadyAMemberEmail", alreadyAMemberEmail(evilTo, evilWorkspace, evilLink, { origin: evilOrigin })],
        ["passwordResetCodeEmail", passwordResetCodeEmail(evilTo, evilWorkspace, "42095692", { origin: evilOrigin })],
        ["passwordChangedEmail", passwordChangedEmail(evilTo, evilWorkspace, { origin: evilOrigin })],
        ["noPasswordSignInEmail", noPasswordSignInEmail(evilTo, evilWorkspace, [evilInviter], { origin: evilOrigin })],
        ["memberfulCodeEmail", memberfulCodeEmail(evilTo, evilWorkspace, "42095692", { origin: evilOrigin })],
        ["memberfulConnectionCodeEmail", memberfulConnectionCodeEmail(evilTo, evilWorkspace, "42095692", { origin: evilOrigin })],
      ];

      for (const [kind, email] of emails) {
        expect(email.subject, kind).not.toMatch(/[\r\n]/);
        expect(email.html, kind).not.toContain("<img ");
        expect(email.html, kind).not.toContain("<script>");
        expect(email.html, kind).not.toContain("<b>ada</b>");
        expect(email.html, kind).not.toContain('" onclick="');
        expect(email.html, kind).toContain("Grace&#39;s &lt;img src=x onerror=alert(1)&gt;");
      }
    });

    it("refuses unsafe URL schemes and bare hosts as clickable hrefs and strips CRLF from links", () => {
      for (const unsafe of ["javascript:alert(1)", "  JAVASCRIPT:alert(1)", "data:text/html,<script>alert(1)</script>"]) {
        const cases: Array<[string, Email]> = [
          ["testEmail", testEmail("ada@example.com", "NYLLON", unsafe)],
          ["invitationEmail", invitationEmail("grace@example.com", "NYLLON", "Ada", unsafe)],
          ["emailDomainLinkEmail", emailDomainLinkEmail("hal@example.org", "NYLLON", unsafe)],
          ["alreadyAMemberEmail", alreadyAMemberEmail("ada@example.com", "NYLLON", unsafe)],
        ];
        for (const [kind, email] of cases) {
          expect(email.html, `${kind} (${unsafe})`).not.toContain("href=");
          expect(email.html, `${kind} (${unsafe})`).not.toContain("<script>");
        }
      }

      // Bare host in testEmail renders as escaped text rather than a broken relative link.
      const bareHost = testEmail("ada@example.com", "NYLLON", "chat.nyllon.com");
      expect(bareHost.html).not.toContain('href="chat.nyllon.com"');
      expect(bareHost.html).toContain(">chat.nyllon.com</span>");
      expect(bareHost.html).toContain(">chat.nyllon.com</div>");

      // CRLF characters in link/signIn/origin are collapsed to single-line text and never leak into href or plain text lines.
      const withCrlf = "https://chat.nyllon.com/join/invitation\r\n#token=abc123";
      for (const [kind, email] of [
        ["invitationEmail", invitationEmail("grace@example.com", "NYLLON", "Ada", withCrlf)],
        ["emailDomainLinkEmail", emailDomainLinkEmail("hal@example.org", "NYLLON", withCrlf)],
        ["alreadyAMemberEmail", alreadyAMemberEmail("ada@example.com", "NYLLON", withCrlf)],
      ] as const) {
        expect(email.html, kind).not.toMatch(/href="[^"]*[\r\n]/);
        expect(email.text, kind).not.toContain("\r");
        expect(email.text, kind).toContain("https://chat.nyllon.com/join/invitation #token=abc123");
      }
    });

    it("applies mobile-safe wrapping styles to CTA buttons for long unspaced workspace names", () => {
      const longName = "A".repeat(60);
      const invite = invitationEmail("grace@example.com", longName, "Ada", "https://chat.nyllon.com/join/invitation#token=abc");
      expect(invite.html).toContain("margin:0 0 22px 0;max-width:100%;");
      expect(invite.html).toContain("word-break:break-word;overflow-wrap:anywhere;");
      expect(invite.html).toContain(`>Join ${longName}</a>`);
    });
  });
});
