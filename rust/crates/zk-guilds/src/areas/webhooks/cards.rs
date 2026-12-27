//! What other programs send to be shown as cards, in the way of Discord's
//! embeds, for those are what they know.

use super::begins_with;
use crate::rules::{Given, Notes, any_whole, flag, list, object, text};
use serde::Serialize;
use zk_core::js;

/// Both apps know this form, from the previews of links.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    kind: &'static str,
    url: String,
    title: Option<String>,
    description: Option<String>,
    color: Option<i64>,
    image_url: Option<String>,
    thumbnail_url: Option<String>,
    author_name: Option<String>,
    author_icon_url: Option<String>,
    footer_text: Option<String>,
    footer_icon_url: Option<String>,
    fields: Option<Vec<Field>>,
    timestamp: Option<String>,
    site_name: Option<String>,
    favicon_url: Option<String>,
}

#[derive(Serialize)]
struct Field {
    name: String,
    value: String,
    inline: bool,
}

/// `None`: there is nothing to see on it.
pub fn card(value: Given, notes: &mut Notes) -> Option<Card> {
    object(|card| {
        let title = card.unless_null("title", text(0..=256)).and_then(trimmed);
        let description = card.unless_null("description", text(0..=4096)).and_then(trimmed);
        let url = card.unless_null("url", text(0..=2048)).and_then(web);
        let color = card.unless_null("color", any_whole);
        let timestamp = card.unless_null("timestamp", text(0..=64));
        let author = card.unless_null("author", signature("name", 256));
        let footer = card.unless_null("footer", signature("text", 2048));
        let [image_url, thumbnail_url] = ["image", "thumbnail"].map(|which| {
            let picture = object(|picture| picture.unless_null("url", text(0..=2048)));
            card.unless_null(which, picture).flatten().and_then(web)
        });
        let field = object(|field| Field { name: field.text("name", 0..=256), value: field.text("value", 0..=1024), inline: field.unless_null("inline", flag).unwrap_or(false) });
        let fields = card.unless_null("fields", list(25, field)).filter(|fields| !fields.is_empty());

        let (author_name, author_icon_url) = author.flatten().unzip();
        let (footer_text, footer_icon_url) = footer.flatten().unzip();
        let card = Card {
            kind: "rich",
            // No link, for both apps.
            url: url.unwrap_or_default(),
            title,
            description,
            color,
            image_url,
            thumbnail_url,
            author_name,
            author_icon_url: author_icon_url.flatten(),
            footer_text,
            footer_icon_url: footer_icon_url.flatten(),
            fields,
            timestamp,
            site_name: None,
            favicon_url: None,
        };
        (card.image_url.is_some() || card.thumbnail_url.is_some() || card.fields.is_some() || card.texts().next().is_some()).then_some(card)
    })(value, notes)
}

/// Who it is from, and their picture. The one is nothing without the other.
fn signature(name: &'static str, longest: usize) -> impl Fn(Given, &mut Notes) -> Option<(String, Option<String>)> {
    object(move |signature| {
        let name = signature.unless_null(name, text(0..=longest)).and_then(trimmed);
        let [icon, or_else] = ["icon_url", "iconUrl"].map(|icon| signature.unless_null(icon, text(0..=2048)));
        Some((name?, icon.or(or_else).and_then(web)))
    })
}

fn trimmed(text: String) -> Option<String> {
    Some(js::trim(&text).to_owned()).filter(|text| !text.is_empty())
}

/// One that leads into the web. Others could do anything: `javascript:`.
fn web(url: String) -> Option<String> {
    trimmed(url).filter(|url| begins_with(url, &["https://", "http://"]))
}

impl Card {
    /// What there is to read.
    pub fn texts(&self) -> impl Iterator<Item = &str> {
        let lines = [&self.title, &self.description, &self.author_name, &self.footer_text].into_iter().flatten();
        let fields = self.fields.iter().flatten().flat_map(|field| [&field.name, &field.value]);
        lines.chain(fields).map(String::as_str).filter(|text| !text.is_empty())
    }

    /// Where it leads to, or gets its pictures from.
    pub fn links(&self) -> impl Iterator<Item = &str> {
        let pictures = [&self.image_url, &self.thumbnail_url, &self.author_icon_url, &self.footer_icon_url].into_iter().flatten();
        [&self.url].into_iter().chain(pictures).map(String::as_str).filter(|url| !url.is_empty())
    }
}

/// Together, or a single message would fill the database. As JavaScript counts.
const LONGEST: usize = 50_000;

/// Those that there is something to see on, up to the first that is too much.
pub fn that_fit(cards: Vec<Option<Card>>) -> Vec<Card> {
    let mut length = 0;
    let fits = |card: &Card| {
        length += card.texts().map(js::len16).sum::<usize>();
        length <= LONGEST
    };
    cards.into_iter().flatten().take_while(fits).collect()
}
