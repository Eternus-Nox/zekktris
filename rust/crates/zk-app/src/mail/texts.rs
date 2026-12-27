//! What the mails say (apps/api/src/services/email.ts). Plain, without pictures
//! or anything that tells who has read them.

use super::letter::Mail;
use crate::names;

const BODY: &str = "font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;";
const BUTTON: &str =
    "display: inline-block; padding: 10px 18px; background: #5865f2; color: white; text-decoration: none; border-radius: 6px; font-weight: 500;";
/// Said to whoever may not have asked for a change of their address.
const NO_MORE_RESETS: &str = "contact support straight away — this address will no longer receive password resets for the account.";

pub fn reset_password(link: &str, minutes: u64) -> Mail {
    let asked = "Someone (hopefully you) requested a password reset for your Zekktris account.";
    let end = format!("This link expires in {minutes} minutes. If you didn't request the reset, you can ignore this email — your password won't change.");
    Mail {
        subject: "Reset your Zekktris password",
        text: lines(&[asked, "", "To choose a new password, click the link below:", link, "", &end]),
        html: page(&[p(asked), p("To choose a new password, click the button below:"), button(link, "Reset password"), last(&typeset(&end))]),
    }
}

/// What a password reset took off an account whose address had never been
/// confirmed.
#[derive(Default)]
pub struct Removed {
    pub passkeys: u64,
    /// With its recovery codes.
    pub two_factor: bool,
    pub bot_tokens: u64,
    pub family_invites: u64,
}

/// Mostly the owner has set these up and then forgotten the password. So it is a
/// word on what happened, with the way back, not an alarm. `None`: nothing was
/// removed.
pub fn removed_by_reset(removed: &Removed) -> Option<Mail> {
    let count = |n: u64, what: &str| match n {
        0 => None,
        1 => Some(format!("1 {what}")),
        _ => Some(format!("{n} {what}s")),
    };
    let what: Vec<String> = [
        count(removed.passkeys, "passkey"),
        removed.two_factor.then(|| "two-factor authentication, with its recovery codes".into()),
        count(removed.bot_tokens, "bot token"),
        count(removed.family_invites, "pending family invite"),
    ]
    .into_iter()
    .flatten()
    .collect();
    if what.is_empty() {
        return None;
    }
    let was = "Your Zekktris password was just reset, which also confirmed your email address for the first time.";
    let why = "So that nobody else who signed up with your address keeps a way in, the reset also removed what was set up on the account before then:";
    let end = "If you set these up yourself, nothing is wrong: you can set them up again in Settings.";
    let listed: Vec<String> = what.iter().map(|one| format!("  - {one}")).collect();
    let items: String = what.iter().map(|one| format!("<li>{one}</li>")).collect();
    Some(Mail {
        subject: "Your Zekktris password was reset",
        text: lines(&[was, "", why, &listed.join("\n"), "", end]),
        html: page(&[p(was), p(why), format!("<ul>{items}</ul>"), grey(end)]),
    })
}

/// `is_in_use`: the account was made while the server sent no mail, and only
/// needs its address confirmed.
pub fn verify(link: &str, minutes: u64, is_in_use: bool) -> Mail {
    let (subject, why) = if is_in_use {
        ("Confirm your Zekktris email address", "Please confirm that this email address belongs to your Zekktris account.")
    } else {
        ("Verify your Zekktris email", "Welcome to Zekktris! Please confirm your email address to start using your account.")
    };
    let end = expires(minutes);
    Mail {
        subject,
        text: lines(&[why, "", "Verify your email by clicking the link below. You'll be asked to sign in if you aren't already:", link, "", &end]),
        html: page(&[
            p(why),
            p(&typeset("Click the button below. You'll be asked to sign in if you aren't already.")),
            button(link, "Verify email"),
            last(&end),
        ]),
    }
}

/// A child asks somebody to look after their account, and nobody has shown yet
/// that the address is theirs. The child has typed both the name and the
/// address, so the name isn't in the subject, and stands in quotes.
///
/// `confirm`: an account has this address, and with this link and so many
/// minutes its owner can show that it is theirs. Otherwise nobody has it.
pub fn asked_to_supervise(child: &str, site: &str, confirm: Option<(&str, u64)>) -> Mail {
    let child = names::on_a_line(child, 64);
    let (who, who_in_bold) = if child.is_empty() {
        ("A Zekktris user".into(), "A Zekktris user".into())
    } else {
        (format!("A Zekktris user named \"{child}\""), format!("A Zekktris user named <strong>{}</strong>", escaped(&child)))
    };
    let (family, forgot, register) = (format!("{site}/login?next=/family"), format!("{site}/forgot-password"), format!("{site}/register"));
    let asks = "is asking you to supervise their account.";
    let intro = format!("{who} added your email as their guardian on Zekktris (a chat app) and {asks}");
    let intro_in_html = p(&format!("{who_in_bold} added your email as their guardian on Zekktris and {asks}"));
    let link = |to: &str, name: &str| format!("<a href=\"{}\">{name}</a>", escaped(to));
    let wait = format!("The new invite will wait for your approval in Parental Controls: {family}");
    let place = "In the iPhone and Android apps, turn on \"Parental controls\" in Settings to see it.";
    let wait_in_html = grey(&format!("The new invite will wait for your approval in {}. {}", link(&family, "Parental Controls"), escaped(place)));
    let end = "If you don't recognize this, you can ignore this email — nothing happens without your approval.";
    let (text, html) = if let Some((confirm, minutes)) = confirm {
        let there_is = "There's a Zekktris account with this email address that hasn't confirmed it yet, so the request can't reach it. If the account is yours, confirm the address with the";
        let then = "below (you'll be asked to sign in to it if you aren't already), then ask them to send the invite again.";
        let not_yours = "If you didn't create that account, someone else signed up with your address.";
        let text = lines(&[
            &intro,
            "",
            &format!("{there_is} link {then}"),
            confirm,
            "",
            &expires(minutes),
            "",
            &wait,
            place,
            "",
            &format!("{not_yours} Resetting its password makes the account yours: {forgot}"),
            "",
            end,
        ]);
        let html = page(&[
            intro_in_html,
            p(&typeset(&format!("{there_is} button {then}"))),
            button(confirm, "Confirm email"),
            format!("<p style=\"font-size: 13px; color: #888;\">{}</p>", expires(minutes)),
            wait_in_html,
            grey(&format!("{} {} makes the account yours.", typeset(not_yours), link(&forgot, "Resetting its password"))),
            last(&escaped(end)),
        ]);
        (text, html)
    } else {
        let approve =
            "To approve, create a Zekktris account with this email address and open the confirmation link we email you, then ask them to send the invite again.";
        let there_already = "Already on Zekktris with a different email address? Send them a request from";
        let text = lines(&[
            &intro,
            "",
            approve,
            &register,
            "",
            &wait,
            place,
            "",
            &format!("{there_already} Parental Controls → Supervise a child account (ask them for their username): {family}"),
            "",
            end,
        ]);
        let html = page(&[
            intro_in_html,
            p(approve),
            button(&register, "Create account"),
            wait_in_html,
            grey(&format!(
                "{there_already} {} → <strong>Supervise a child account</strong> (ask them for their username).",
                link(&family, "Parental Controls")
            )),
            last(&escaped(end)),
        ]);
        (text, html)
    };
    Mail { subject: "A Zekktris user asked you to supervise their account", text, html }
}

/// To the new address: the old one may be lost.
pub fn confirm_new_address(link: &str, minutes: u64) -> Mail {
    let asked = "Someone (hopefully you) asked to change their Zekktris account's email to this address.";
    let end = format!("This link expires in {minutes} minutes. If you didn't request this change, you can safely ignore the email — nothing will be changed.");
    Mail {
        subject: "Confirm your new Zekktris email",
        text: lines(&[asked, "", "To confirm the change, click the link below:", link, "", &end]),
        html: page(&[
            p(&typeset(asked)),
            p("To confirm the change, click the button below:"),
            button(link, "Confirm new email"),
            last(&typeset(&end)),
        ]),
    }
}

const ADDRESS_CHANGED: &str = "Your Zekktris email address was changed";

/// To the old address. The new one is covered: the old mailbox may no longer be
/// the owner's.
pub fn address_changed_by_staff(new: &str) -> Mail {
    let was = "The email address on your Zekktris account was changed by the Zekktris team.";
    let new = covered(new);
    let end = format!("If you asked for this, there's nothing else to do. If you didn't, reply to this email or {NO_MORE_RESETS}");
    Mail {
        subject: ADDRESS_CHANGED,
        text: lines(&[was, "", &format!("New address: {new}"), "", &end]),
        html: page(&[p(was), p(&format!("<strong>New address:</strong> {}", escaped(&new))), grey(&typeset(&end))]),
    }
}

/// The same when it was somebody signed in to the account. If that wasn't the
/// owner, this is the only sign.
pub fn address_changed(new: &str) -> Mail {
    let was = "The email address on your Zekktris account was changed to";
    let new = covered(new);
    let end = format!("If you made this change, there's nothing else to do. If you didn't, someone else may be signed in to your account: {NO_MORE_RESETS}");
    Mail {
        subject: ADDRESS_CHANGED,
        text: lines(&[&format!("{was} {new}."), "", &end]),
        html: page(&[p(&format!("{was} <strong>{}</strong>.", escaped(&new))), grey(&typeset(&end))]),
    }
}

/// `jordan@example.com` is `j***@example.com`: enough to know one's own address,
/// or to see a stranger's.
fn covered(address: &str) -> String {
    match address.rsplit_once('@').map(|(local, domain)| (local.chars().next(), domain)) {
        Some((Some(first), domain)) => format!("{first}***@{domain}"),
        _ => "***".into(),
    }
}

// ── The look ────────────────────────────────────────────────────────────────

fn lines(lines: &[&str]) -> String {
    lines.join("\n")
}

fn page(parts: &[String]) -> String {
    format!("\n    <div style=\"{BODY}\">\n      {}\n    </div>\n  ", parts.join("\n      "))
}

fn p(html: &str) -> String {
    format!("<p>{html}</p>")
}

fn grey(html: &str) -> String {
    format!("<p style=\"font-size: 14px; color: #666;\">{html}</p>")
}

fn last(html: &str) -> String {
    format!("<p style=\"font-size: 13px; color: #888; margin-top: 24px;\">{html}</p>")
}

/// And the link in letters, for programs that show no HTML.
fn button(link: &str, name: &str) -> String {
    let link = escaped(link);
    format!(
        "<p style=\"margin: 24px 0;\">\n        <a href=\"{link}\" style=\"{BUTTON}\">\n          {name}\n        </a>\n      </p>\n      \
         <p style=\"font-size: 14px; color: #666;\">Or copy this link:<br><span style=\"font-family: monospace; word-break: break-all;\">{link}</span></p>"
    )
}

fn expires(minutes: u64) -> String {
    format!("This link expires in {minutes} minutes.")
}

fn typeset(text: &str) -> String {
    text.replace('\'', "&rsquo;").replace('—', "&mdash;")
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn says_what_node_says() {
        let vectors: Value = serde_json::from_str(include_str!("../../tests/vectors/mails.json")).unwrap();
        let site = vectors["public_url"].as_str().unwrap();
        let mails = vectors["mails"].as_array().unwrap();
        for of in mails {
            let text = |name: &str| of["args"][name].as_str().unwrap();
            let minutes = of["args"]["expiresInMinutes"].as_u64().unwrap_or_default();
            let mail = match of["what"].as_str().unwrap() {
                "reset" => Some(reset_password(text("resetUrl"), minutes)),
                "removed" => {
                    let removed = &of["args"]["removed"];
                    let count = |name: &str| removed[name].as_u64().unwrap();
                    removed_by_reset(&Removed {
                        passkeys: count("passkeys"),
                        two_factor: removed["twoFactor"].as_bool().unwrap(),
                        bot_tokens: count("botTokens"),
                        family_invites: count("pendingFamilyInvites"),
                    })
                }
                "verify" => Some(verify(text("verifyUrl"), minutes, of["args"]["alreadyVerified"].as_bool().unwrap_or_default())),
                "supervise" => {
                    let confirm = &of["args"]["confirm"];
                    let confirm = confirm["verifyUrl"].as_str().zip(confirm["expiresInMinutes"].as_u64());
                    Some(asked_to_supervise(text("childName"), site, confirm))
                }
                "change" => Some(confirm_new_address(text("confirmUrl"), minutes)),
                "changed_by_staff" => Some(address_changed_by_staff(text("newEmail"))),
                "changed" => Some(address_changed(text("newEmail"))),
                what => panic!("{what}"),
            };
            let node = &of["mail"];
            assert_eq!(mail.is_none(), node.is_null(), "{of}");
            if let Some(mail) = mail {
                // Room for "Subject: ".
                assert!(mail.subject.is_ascii() && mail.subject.len() < 68);
                let there = |name: &str| node[name].as_str().unwrap().replace("\r\n", "\n");
                assert_eq!((mail.subject, mail.text, mail.html), (&*there("subject"), there("text"), there("html")), "{}", of["args"]);
            }
        }
        assert!(mails.len() > 30);
    }
}
