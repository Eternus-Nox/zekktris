//! AutoMod: whether a text breaks one of the rules of a server
//! (apps/api/src/services/automod.ts). The rules are made in zk-guilds.

mod links;
mod spent;

use crate::app::App;
use crate::gates::Said;
use crate::mentions::how_many;
use crate::refusal::{Refusal, too_often};
use crate::words::{in_one_case, whole};
use links::Links;
use spent::{Spent, Writer};
use std::cell::OnceCell;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

#[derive(Default)]
pub struct AutoMod {
    spent: Mutex<Spent>,
    /// When it was last said that somebody has to wait.
    told: Mutex<Option<Instant>>,
}

row! {
    pub struct Rule {
        pub id: Id,
        pub name: String,
        pub kind: String,
        patterns: Vec<String>,
        threshold: Option<i32>,
        window_seconds: Option<i32>,
        pub action: String,
        pub timeout_seconds: Option<i32>,
    }
}

/// The oldest 25 that are on: a server can't have more, but some had before
/// that was so. Those that let a text pass come last: it may break another one.
/// `$3` is NULL for a webhook, whoever made it.
const RULES: Query = Query {
    name: "rules for a text",
    sql: "
SELECT id, name, rule_type AS kind, ARRAY(SELECT jsonb_array_elements_text(patterns)) AS patterns, threshold, window_seconds, action, timeout_seconds
FROM (SELECT * FROM automod_rules WHERE guild_id = $1 AND enabled ORDER BY id LIMIT 25) rule
WHERE NOT exempt_channel_ids ? $2::text AND NOT exempt_role_ids ?| ARRAY(SELECT role_id::text FROM member_roles WHERE guild_id = $1 AND user_id = $3)
ORDER BY action = 'log_only', id",
};

impl Rule {
    pub fn only_notes(&self) -> bool {
        self.action == "log_only"
    }
}

/// The first of them. If there is no time left to look, the text has to wait:
/// it isn't let through unread.
pub async fn broken_by(app: &App, db: &Connection, said: &Said<'_>) -> Result<Option<Rule>, Refusal> {
    let member = said.through.is_none().then_some(said.by);
    let rules: Vec<Rule> = db.all(&RULES, [(&said.guild, Type::INT8), (&said.channel.to_string(), Type::TEXT), (&member, Type::INT8)]).await?;
    let mut reading = Reading { app, said, in_one_case: OnceCell::new(), links: OnceCell::new(), phrases_took: Duration::ZERO };
    for rule in rules {
        let breaks = match rule.kind.as_str() {
            "word_blocklist" => reading.timed(|reading| reading.has_one_of(&rule.patterns)),
            "link_filter" => reading.timed(|reading| Ok(reading.links().lead_to(&rule.patterns))),
            "mention_spam" => Ok(rule.threshold.is_some_and(|most| most > 0 && how_many(said.text) >= most as usize)),
            "repeat_message" => Ok(said.is_a_message && repeats(db, said, &rule).await?),
            _ => Ok(false),
        };
        match breaks {
            Ok(false) => {}
            Ok(true) => return Ok(Some(rule)),
            // Nothing that comes now would keep it back.
            Err(_) if rule.only_notes() => return Ok(None),
            Err(wait) => return Err(too_often(wait)),
        }
    }
    Ok(None)
}

/// All phrases together have so long for one text.
const FOR_PHRASES: Duration = Duration::from_millis(100);

/// A text that is looked at. What more than one rule needs is worked out once.
struct Reading<'a> {
    app: &'a App,
    said: &'a Said<'a>,
    in_one_case: OnceCell<String>,
    links: OnceCell<Links>,
    phrases_took: Duration,
}

impl Reading<'_> {
    /// `Err`: how long until there is time for it.
    fn timed(&mut self, look: impl FnOnce(&mut Self) -> Result<bool, Duration>) -> Result<bool, Duration> {
        let (spent, began) = (&self.app.automod.spent, Instant::now());
        let writer = match &self.said.through {
            Some(webhook) => Writer { id: webhook.id, made_by: Some(webhook.made_by) },
            None => Writer { id: self.said.by, made_by: None },
        };
        let may = spent.lock().expect("never poisoned").may_go_on(writer, began);
        let found = may.and_then(|()| {
            let found = look(self);
            spent.lock().expect("never poisoned").add(writer, began.elapsed(), Instant::now());
            found
        });
        if found.is_err() {
            self.app.automod.tell(self.said.guild);
        }
        found
    }

    fn links(&self) -> &Links {
        let more = self.said.through.iter().flat_map(|webhook| &webhook.links).copied();
        self.links.get_or_init(|| Links::of(&[self.said.text].into_iter().chain(more).collect::<Vec<_>>().join("\n")))
    }

    fn has_one_of(&mut self, phrases: &[String]) -> Result<bool, Duration> {
        let began = Instant::now();
        let text = self.in_one_case.get_or_init(|| in_one_case(self.said.text));
        for phrase in phrases.iter().map(|phrase| js::trim(phrase)).filter(|phrase| !phrase.is_empty()) {
            if self.phrases_took + began.elapsed() >= FOR_PHRASES {
                return Err(Duration::from_secs(1));
            }
            if whole(text, &in_one_case(phrase)).is_some() {
                return Ok(true);
            }
        }
        self.phrases_took += began.elapsed();
        Ok(false)
    }
}

impl AutoMod {
    /// Once a minute at most.
    fn tell(&self, guild: Id) {
        let mut told = self.told.lock().expect("never poisoned");
        if told.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
            *told = Some(Instant::now());
            log!(Warn, "automod has no time left to look at a text", guildId = guild);
        }
    }
}

row! {
    struct Before { text: String }
}

const BEFORE: Query = Query {
    name: "what somebody wrote before",
    sql: "
SELECT m.content AS text FROM messages m JOIN channels c ON c.id = m.channel_id
WHERE m.author_id = $1 AND m.webhook_id IS NULL AND c.guild_id = $2 AND m.created_at > $3 AND m.deleted_at IS NULL
  AND NOT (m.channel_id = $4 AND coalesce(m.client_nonce = $5, false)) ORDER BY m.id DESC LIMIT 100",
};

/// This one counts, too.
async fn repeats(db: &Connection, said: &Said<'_>, rule: &Rule) -> Result<bool, Failed> {
    let same = |text: &str| js::trim(text).to_lowercase();
    let text = same(said.text);
    let (Some(times @ 1..), Some(seconds @ 1..)) = (rule.threshold, rule.window_seconds) else { return Ok(false) };
    if text.is_empty() {
        return Ok(false);
    }
    let since = Millis(Millis::now().0 - i64::from(seconds) * 1000);
    let these = [(&said.by as _, Type::INT8), (&said.guild as _, Type::INT8), (&since as _, Type::TIMESTAMPTZ), (&said.channel as _, Type::INT8), (&said.nonce as _, Type::TEXT)];
    let before: Vec<Before> = db.all(&BEFORE, these).await?;
    let again = before.iter().filter(|b| same(&b.text) == text).count();
    Ok(!before.is_empty() && again + 1 >= times as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gates::{Sending, Webhook, must_be_allowed, must_be_let_send};
    use crate::rights::seen;
    use crate::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7600", "DELETE FROM users WHERE id = 7601"];
    const THERE: [&str; 5] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (7601, '7601@x', 'u7601', 'u', 'x')",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7600, 'g', 7601)",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (7600, 7601)",
        "INSERT INTO channels (id, guild_id, type) VALUES (7611, 7600, 'guild_text')",
        r#"INSERT INTO automod_rules (id, guild_id, name, rule_type, patterns, action) VALUES
  (7621, 7600, 'links', 'link_filter', '["evil.example"]', 'log_only'), (7622, 7600, 'words', 'word_blocklist', '["rose"]', 'block')"#,
    ];

    #[tokio::test]
    async fn a_text_that_there_is_no_time_for_comes_again() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let (app, me) = (&scene.app, Id(7601));
        let db = app.db.connection().await.unwrap();
        let place = seen(&db, Id(7611), me).await.unwrap();
        let sending = Sending { text: "a rose", ..Sending::default() };
        let send = async || must_be_let_send(app, &db, &place, me, &sending).await.map_err(|refusal| refusal.status.as_u16());

        let me = Writer { id: me, made_by: None };
        app.automod.spent.lock().unwrap().add(me, Duration::from_millis(500), Instant::now());
        // Far more often than anybody may write, and none of these counts.
        for _ in 0..30 {
            assert_eq!(send().await, Err(429));
        }
        *app.automod.spent.lock().unwrap() = Spent::default();
        assert_eq!(send().await, Err(400));
        // What their webhook has had is not at their expense, nor the other way round.
        let through = Webhook { id: Id(7631), made_by: me.id, links: Vec::new() };
        let said = Said { guild: Id(7600), channel: Id(7611), by: me.id, text: "a rose", is_a_message: false, nonce: None, through: Some(through) };
        let write = async || must_be_allowed(app, &db, &said).await.map_err(|refusal| refusal.status.as_u16());
        app.automod.spent.lock().unwrap().add(Writer { id: Id(7631), made_by: Some(me.id) }, Duration::from_millis(500), Instant::now());
        assert_eq!((write().await, send().await), (Err(429), Err(400)));
        *app.automod.spent.lock().unwrap() = Spent::default();
        app.automod.spent.lock().unwrap().add(me, Duration::from_millis(500), Instant::now());
        assert_eq!((write().await, send().await), (Err(400), Err(429)));
        *app.automod.spent.lock().unwrap() = Spent::default();
        // Those that only make a note let everything pass that isn't read.
        scene.run(&["DELETE FROM automod_rules WHERE id = 7622"]).await;
        app.automod.spent.lock().unwrap().add(me, Duration::from_millis(500), Instant::now());
        assert_eq!(send().await, Ok(()));
        scene.ends().await;
    }
}
