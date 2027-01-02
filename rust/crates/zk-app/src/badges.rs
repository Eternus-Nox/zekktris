//! Badges for what someone has done. They are worked out from what is there
//! whenever somebody looks, so nothing has to count along. Why each of them is
//! worth having, and what it takes to cheat, is written down in
//! apps/api/src/services/achievements.ts.

use crate::app::App;
use crate::push::{Notification, notify};
use crate::turns::Turns;
use serde::Serialize;
use serde_json::{Map, json};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Badge {
    /// Never changes: by it we remember who has it.
    id: Cow<'static, str>,
    /// The same for all steps of one kind.
    name: Cow<'static, str>,
    description: Cow<'static, str>,
    /// What stands on it.
    marker: Cow<'static, str>,
    /// So much of the goal there is by now.
    value: i64,
    earned: bool,
    goal: i64,
}

row! {
    /// All that badges are given for.
    pub struct Facts {
        created_at: Millis,
        /// They know of all they have: what is new from here on is news.
        up_to_date: bool,
        wants_to_know: bool,
        /// Every badge they were ever found to have.
        had: Vec<String>,
        messages: i64,
        at_night: i64,
        days: i64,
        fast_replies: i64,
        reactions: i64,
        votes: i64,
        friends: i64,
        longest_streak: i64,
        streaks: i64,
        members: i64,
        call_ms: i64,
        calls: i64,
        passkeys: i64,
        codes: bool,
        tagged: bool,
        framed: bool,
        look: i64,
        greeted: i64,
        poked: i64,
        poked_by: i64,
        pet_level: i64,
        perfect_day: bool,
        encrypted: i64,
        vanishing: bool,
        discovered: i64,
        children: i64,
        voice_joins: i64,
        voice_seconds: i64,
    }
}

/// Bots don't count where people do: anyone can make themselves a few. Nor
/// does what stands under someone's name but wasn't written by them.
const FACTS: Query = Query {
    name: "facts for badges",
    sql: "
SELECT u.created_at, u.achievements_seeded AND u.achievements_catalog >= $2 AS up_to_date, u.notify_achievements AS wants_to_know,
  ARRAY(SELECT achievement_id FROM user_achievements WHERE user_id = u.id) AS had,
  said.messages, said.at_night, said.days,
  (
    SELECT count(*) FROM messages m JOIN messages answered ON answered.id = m.reply_to_id
    WHERE m.author_id = u.id AND m.deleted_at IS NULL AND answered.author_id IS DISTINCT FROM u.id AND answered.deleted_at IS NULL
      AND m.created_at - answered.created_at <= interval '10 seconds'
  ) AS fast_replies,
  coalesce((
    SELECT count(DISTINCT r.user_id) AS people
    FROM messages m JOIN reactions r ON r.message_id = m.id JOIN users who ON who.id = r.user_id
    WHERE m.author_id = u.id AND m.deleted_at IS NULL AND m.type IN ('default', 'reply') AND m.webhook_id IS NULL
      AND coalesce(m.metadata ->> 'kind', '') NOT IN ('streak_warning', 'poke')
      AND NOT EXISTS (SELECT 1 FROM reaction_roles WHERE message_id = m.id)
      AND who.id <> u.id AND NOT who.is_bot
    GROUP BY m.id ORDER BY people DESC LIMIT 1
  ), 0) AS reactions,
  coalesce((
    SELECT count(DISTINCT v.user_id) AS people
    FROM polls p JOIN messages m ON m.id = p.message_id JOIN poll_votes v ON v.poll_id = p.id JOIN users who ON who.id = v.user_id
    WHERE m.author_id = u.id AND m.deleted_at IS NULL AND who.id <> u.id AND NOT who.is_bot
    GROUP BY p.id ORDER BY people DESC LIMIT 1
  ), 0) AS votes,
  (SELECT count(*) FROM relationships WHERE user_id = u.id AND type = 'friend') AS friends,
  coalesce((SELECT max(best_streak) FROM dm_streaks WHERE user_a_id = u.id OR user_b_id = u.id), 0)::bigint AS longest_streak,
  (
    SELECT count(DISTINCT other.id)
    FROM dm_streaks s JOIN users other ON other.id = CASE WHEN s.user_a_id = u.id THEN s.user_b_id ELSE s.user_a_id END
    WHERE (s.user_a_id = u.id OR s.user_b_id = u.id) AND s.best_streak >= 7 AND other.id <> u.id AND NOT other.is_bot
  ) AS streaks,
  coalesce((
    SELECT count(*) AS members FROM guilds g JOIN guild_members m ON m.guild_id = g.id
    WHERE g.owner_id = u.id AND g.deleted_at IS NULL
    GROUP BY g.id ORDER BY members DESC LIMIT 1
  ), 0) AS members,
  called.call_ms, called.calls,
  (SELECT count(*) FROM webauthn_credentials WHERE user_id = u.id) AS passkeys,
  u.totp_enabled AS codes,
  coalesce(u.tag_label, '') <> '' AS tagged,
  coalesce(u.avatar_decoration, '') <> '' AS framed,
  num_nonnulls(nullif(u.avatar_url, ''), nullif(u.banner_url, ''), nullif(u.bio, ''), nullif(u.tag_label, ''))::bigint AS look,
  (
    SELECT count(DISTINCT coalesce(greeted.author_id::text, 'gone:' || greeted.id))
    -- Only where they wrote, and each arrival is looked at once: in a channel
    -- for welcomes thousands stand below each other. `latest` is the last of
    -- those who came one after the other, `next` whoever wrote then.
    FROM (SELECT DISTINCT channel_id FROM messages WHERE author_id = u.id AND type IN ('default', 'reply')) wrote_in
    CROSS JOIN LATERAL (
      SELECT arrival.id, arrival.author_id
      FROM messages latest
      CROSS JOIN LATERAL (
        SELECT author_id, type FROM messages
        WHERE channel_id = latest.channel_id AND id > latest.id AND deleted_at IS NULL AND type IN ('default', 'reply', 'system_join')
        ORDER BY id LIMIT 1
      ) next
      CROSS JOIN LATERAL (
        SELECT coalesce((
          SELECT id FROM messages
          WHERE channel_id = latest.channel_id AND id < latest.id AND deleted_at IS NULL AND type IN ('default', 'reply')
          ORDER BY id DESC LIMIT 1
        ), 0) AS id
      ) prior
      JOIN messages arrival ON arrival.channel_id = latest.channel_id AND arrival.id > prior.id AND arrival.id <= latest.id
      WHERE latest.channel_id = wrote_in.channel_id AND latest.type = 'system_join' AND latest.deleted_at IS NULL
        AND next.type <> 'system_join' AND next.author_id = u.id AND arrival.type = 'system_join' AND arrival.deleted_at IS NULL
      -- Channel by channel, and not through all arrivals there are.
      OFFSET 0
    ) greeted
    WHERE greeted.author_id IS DISTINCT FROM u.id
  ) AS greeted,
  (SELECT count(*) FROM poke_tallies WHERE initiator_id = u.id) AS poked,
  (SELECT count(*) FROM poke_tallies WHERE recipient_id = u.id) AS poked_by,
  pets.pet_level, pets.perfect_day,
  (SELECT count(*) FROM channels c JOIN dm_recipients r ON r.channel_id = c.id WHERE r.user_id = u.id AND c.e2ee_enabled) AS encrypted,
  EXISTS (
    SELECT 1 FROM messages WHERE author_id = u.id AND type = 'system_disappearing'
      AND metadata ->> 'initiatorId' = u.id::text AND (metadata ->> 'timerSeconds')::int > 0
  ) AS vanishing,
  (SELECT count(*) FROM audit_log_entries WHERE actor_id = u.id AND action = 'member.join' AND changes ->> 'via' = 'discovery') AS discovered,
  (SELECT count(*) FROM parent_child_links WHERE parent_id = u.id AND status = 'active') AS children,
  coalesce(voice.joins, 0)::bigint AS voice_joins, coalesce(voice.total_seconds, 0)::bigint AS voice_seconds
FROM users u
LEFT JOIN user_voice_stats voice ON voice.user_id = u.id
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE deleted_at IS NULL) AS messages,
    count(*) FILTER (WHERE deleted_at IS NULL AND extract(hour FROM created_at) BETWEEN 1 AND 4) AS at_night,
    -- Taking a message back doesn't undo that they were there that day.
    count(DISTINCT (created_at AT TIME ZONE 'UTC')::date) FILTER (
      WHERE type IN ('default', 'reply') AND webhook_id IS NULL AND metadata ->> 'kind' IS DISTINCT FROM 'streak_warning'
    ) AS days
  FROM messages WHERE author_id = u.id AND type NOT IN ('system_disappearing', 'system_pet')
) said
CROSS JOIN LATERAL (
  SELECT coalesce(sum((m.metadata ->> 'durationMs')::bigint), 0)::bigint AS call_ms, count(*) FILTER (WHERE m.metadata ->> 'missed' = 'false') AS calls
  FROM messages m JOIN dm_recipients r ON r.channel_id = m.channel_id
  WHERE r.user_id = u.id AND m.type = 'system_call' AND m.metadata ->> 'kind' = 'call'
) called
CROSS JOIN LATERAL (
  SELECT coalesce(max(p.level), 0)::bigint AS pet_level, coalesce(bool_or(p.tasks_done & 31 = 31), false) AS perfect_day
  FROM dm_pets p JOIN users other ON other.id = CASE WHEN p.user_a_id = u.id THEN p.user_b_id ELSE p.user_a_id END
  WHERE (p.user_a_id = u.id OR p.user_b_id = u.id) AND p.status IN ('active', 'asleep') AND NOT other.is_bot
) pets
WHERE u.id = $1",
};

/// Goes up with a release that brings badges for what people did long ago. The
/// first look after it only notes what they have, or they would all hear of
/// several at once. The same number as ACHIEVEMENT_CATALOG in Node.
pub const CATALOG: i32 = 1;

/// `by`: who wants to know.
pub async fn facts(app: &App, who: Id, by: Id) -> Result<Option<Facts>, Failed> {
    let _theirs = app.badges.turns.next(by).await;
    let _one = app.badges.one.acquire().await.expect("never closed");
    app.searches.one(&FACTS, [(&who as _, Type::INT8), (&CATALOG, Type::INT4)]).await
}

/// Id, name, what for, what stands on it, the goal, and how much there is.
type Kind = (&'static str, &'static str, &'static str, &'static str, i64, fn(&Facts) -> i64);

/// In the order of the shelf.
const KINDS: [Kind; 54] = [
    ("chatterbox_100", "Chatterbox", "Sent 100 messages.", "100", 100, |f| f.messages),
    ("chatterbox_1000", "Chatterbox", "Sent 1,000 messages.", "1k", 1_000, |f| f.messages),
    ("chatterbox_10000", "Chatterbox", "Sent 10,000 messages.", "10k", 10_000, |f| f.messages),
    ("chatterbox_100000", "Chatterbox", "Sent 100,000 messages.", "100k", 100_000, |f| f.messages),
    ("night_owl", "Night Owl", "Sent 500 messages between 1–5 AM.", "🌙", 500, |f| f.at_night),
    ("regular_30", "Regular", "Sent messages on 30 different days.", "30", 30, |f| f.days),
    ("regular_100", "Regular", "Sent messages on 100 different days.", "100", 100, |f| f.days),
    ("regular_365", "Regular", "Sent messages on 365 different days.", "365", 365, |f| f.days),
    ("first_responder", "First Responder", "Replied within 10 seconds, 100 times.", "⚡", 100, |f| f.fast_replies),
    ("crowd_pleaser_3", "Crowd Pleaser", "3 different people reacted to one of your messages.", "3", 3, |f| f.reactions),
    ("crowd_pleaser_5", "Crowd Pleaser", "5 different people reacted to one of your messages.", "5", 5, |f| f.reactions),
    ("pollster_3", "The People Have Spoken", "A poll you made got votes from 3 different people.", "3", 3, |f| f.votes),
    ("pollster_5", "The People Have Spoken", "A poll you made got votes from 5 different people.", "5", 5, |f| f.votes),
    ("social_5", "Social Circle", "Made 5 friends.", "5", 5, |f| f.friends),
    ("social_10", "Social Circle", "Made 10 friends.", "10", 10, |f| f.friends),
    ("social_25", "Social Circle", "Made 25 friends.", "25", 25, |f| f.friends),
    ("social_50", "Social Circle", "Made 50 friends.", "50", 50, |f| f.friends),
    ("marathon", "Marathon", "Kept a 365-day messaging streak.", "🔥", 365, |f| f.longest_streak),
    ("inseparable_7", "Inseparable", "Kept a 7-day DM streak.", "7", 7, |f| f.longest_streak),
    ("inseparable_30", "Inseparable", "Kept a 30-day DM streak.", "30", 30, |f| f.longest_streak),
    ("inseparable_100", "Inseparable", "Kept a 100-day DM streak.", "100", 100, |f| f.longest_streak),
    ("kindred_2", "Kindred Spirits", "Kept a 7-day DM streak with 2 different people.", "2", 2, |f| f.streaks),
    ("kindred_3", "Kindred Spirits", "Kept a 7-day DM streak with 3 different people.", "3", 3, |f| f.streaks),
    ("kindred_5", "Kindred Spirits", "Kept a 7-day DM streak with 5 different people.", "5", 5, |f| f.streaks),
    ("founder", "Founder", "Created a server that reached 25 members.", "🏛️", 25, |f| f.members),
    ("founder_100", "Founder", "Created a server that reached 100 members.", "100", 100, |f| f.members),
    ("founder_500", "Founder", "Created a server that reached 500 members.", "500", 500, |f| f.members),
    ("voice_of_people", "Voice of the People", "Spent 100 hours in calls.", "🎙️", 100, |f| f.call_ms / 3_600_000),
    ("ring_ring", "Ring Ring", "Completed 50 calls.", "📞", 50, |f| f.calls),
    ("locked_in", "Locked In", "Added a passkey to your account.", "🔑", 1, |f| f.passkeys),
    ("double_locked", "Double Locked", "Passkey and two-factor authentication both enabled.", "🛡️", 2, |f| f.passkeys.min(1) + i64::from(f.codes)),
    ("tagged", "Tagged", "Wearing a name tag.", "🏷️", 1, |f| f.tagged.into()),
    ("framed", "Framed", "Avatar frame equipped.", "🖼️", 1, |f| f.framed.into()),
    ("signature_look", "Signature Look", "Avatar, banner, bio, and name tag all set.", "✨", 4, |f| f.look),
    ("welcome_committee", "Welcome Committee", "First to greet a newcomer after their welcome.", "👋", 1, |f| f.greeted),
    ("welcome_committee_10", "Welcome Committee", "First to greet 10 newcomers.", "10", 10, |f| f.greeted),
    ("welcome_committee_50", "Welcome Committee", "First to greet 50 newcomers.", "50", 50, |f| f.greeted),
    ("poke_sent_1", "Nudge Nudge", "Poked someone.", "👉", 1, |f| f.poked),
    ("poke_sent_3", "Nudge Nudge", "Poked 3 different people.", "3", 3, |f| f.poked),
    ("poke_sent_5", "Nudge Nudge", "Poked 5 different people.", "5", 5, |f| f.poked),
    ("poke_received_5", "Poke Magnet", "Poked by 5 different people.", "🧲", 5, |f| f.poked_by),
    ("pet_keeper_1", "Zekk Keeper", "Helped hatch a Zekk Pet.", "🐣", 1, |f| f.pet_level),
    ("pet_keeper_5", "Zekk Keeper", "Helped a Zekk Pet grow into a Kid.", "5", 5, |f| f.pet_level),
    ("pet_keeper_10", "Zekk Keeper", "Helped a Zekk Pet grow into a Teen.", "10", 10, |f| f.pet_level),
    ("pet_keeper_15", "Zekk Keeper", "Helped a Zekk Pet grow into an Adult.", "15", 15, |f| f.pet_level),
    ("pet_keeper_25", "Zekk Keeper", "Helped a Zekk Pet grow into a Legendary.", "25", 25, |f| f.pet_level),
    ("pet_perfect_day", "Perfect Day", "Every Zekk Pet task done in one day.", "☀️", 1, |f| f.perfect_day.into()),
    ("off_the_record", "Off the Record", "In an end-to-end encrypted DM.", "🔒", 1, |f| f.encrypted),
    ("vanishing_act", "Now You See Me", "Turned on disappearing messages.", "👻", 1, |f| f.vanishing.into()),
    ("discovered", "Discovered", "Joined a server through Discovery.", "🧭", 1, |f| f.discovered),
    ("guardian_angel", "Guardian Angel", "Supervising a child account to keep them safe.", "👼", 1, |f| f.children),
    ("first_contact", "First Contact", "Joined a voice channel.", "📡", 1, |f| f.voice_joins),
    ("event_horizon", "Event Horizon", "Spent an hour in voice channels.", "⚫", 60, |f| f.voice_seconds / 60),
    ("event_horizon_600", "Event Horizon", "Spent 10 hours in voice channels.", "10h", 600, |f| f.voice_seconds / 60),
];

/// What these are for can go away with someone else: their vote, or a pet when
/// they leave the DM. Whoever was that far once stays that far.
const FOR_GOOD: [&str; 9] = [
    "Regular", "Crowd Pleaser", "The People Have Spoken", "Kindred Spirits", "Nudge Nudge", "Poke Magnet", "Zekk Keeper", "Perfect Day", "Now You See Me",
];

const YEAR: i64 = 31_557_600_000;
/// Whoever was here by the end of August 2026 was here from the start.
const PUBLIC_LAUNCH: Millis = Millis(1_788_220_800_000);

/// Those they have, then those they lack, the closest first.
pub fn shelf(facts: &Facts) -> Vec<Badge> {
    // Our clock may be behind the database's.
    let years = ((Millis::now().0 - facts.created_at.0) / YEAR).max(0);
    let for_years = (1..=years + 1).map(|year| Badge {
        id: format!("veteran_{year}").into(),
        name: if year == 1 { "One Year Strong".into() } else { format!("{year} Years Strong").into() },
        description: if year == 1 { "Member for 1 year.".into() } else { format!("Member for {year} years.").into() },
        marker: year.to_string().into(),
        value: year.min(years),
        earned: year <= years,
        goal: year,
    });
    // Too late for everyone else, so they aren't shown it.
    let from_the_start = (facts.created_at < PUBLIC_LAUNCH).then(|| Badge {
        id: FROM_THE_START.into(),
        name: "Founding Member".into(),
        description: "Signed up before the public launch.".into(),
        marker: "🌱".into(),
        value: 1,
        earned: true,
        goal: 1,
    });
    let was_once = |name: &str| KINDS.iter().filter(|k| k.1 == name && facts.had.iter().any(|id| id == k.0)).map(|k| k.4).max();
    let others = KINDS.iter().map(|&(id, name, description, marker, goal, so_far)| {
        let once = if FOR_GOOD.contains(&name) { was_once(name) } else { None };
        let value = so_far(facts).max(once.unwrap_or(0));
        Badge { id: id.into(), name: name.into(), description: description.into(), marker: marker.into(), value, earned: value >= goal, goal }
    });
    let mut shelf: Vec<Badge> = for_years.chain(from_the_start).chain(others).collect();
    let how_close = |b: &Badge| if b.earned { f64::INFINITY } else { b.value as f64 / b.goal as f64 };
    shelf.sort_by(|a, b| how_close(b).total_cmp(&how_close(a)));
    shelf
}

/// What others see of it. The numbers would tell how much someone writes and
/// how many friends they have, and so would what they are closest to.
pub fn for_others(mut shelf: Vec<Badge>) -> Vec<Badge> {
    shelf.sort_by(|a, b| match (a.earned, b.earned) {
        (false, false) => (&a.name, a.goal).cmp(&(&b.name, b.goal)),
        _ => b.earned.cmp(&a.earned),
    });
    shelf.iter_mut().for_each(|b| b.value = 0);
    shelf
}

// ── What is new ─────────────────────────────────────────────────────────────

/// Had from the first moment on: there is nothing to tell.
const FROM_THE_START: &str = "founding_member";

row! {
    struct New { id: String }
}

const REMEMBER: Query = Query {
    name: "remember badges",
    sql: "
INSERT INTO user_achievements (user_id, achievement_id) SELECT $1, unnest($2::text[])
ON CONFLICT DO NOTHING
RETURNING achievement_id AS id",
};
const FROM_NOW_ON: Query = Query {
    name: "tell of badges from now on",
    sql: "UPDATE users SET achievements_seeded = true, achievements_catalog = greatest(achievements_catalog, $2) WHERE id = $1",
};

/// After something that may have earned them one. Nobody waits for it.
pub fn look_over(app: Arc<App>, who: Id) {
    let work = app.clone();
    app.tasks.run(async move {
        if let Err(why) = tell_what_is_new(&work, who).await {
            log!(Warn, "badges: cannot look over them", err = why.to_string());
        }
    });
}

async fn tell_what_is_new(app: &Arc<App>, who: Id) -> Result<(), Failed> {
    let Some(facts) = facts(app, who, who).await? else { return Ok(()) };
    let mut news = shelf(&facts);
    news.retain(|b| b.earned);
    let ids: Vec<&str> = news.iter().map(|b| &*b.id).collect();
    let new: Vec<New> = app.db.all(&REMEMBER, [(&who as _, Type::INT8), (&ids, Type::TEXT_ARRAY)]).await?;
    if !facts.up_to_date {
        return app.db.run(&FROM_NOW_ON, [(&who as _, Type::INT8), (&CATALOG, Type::INT4)]).await;
    }
    if !facts.wants_to_know {
        return Ok(());
    }
    news.retain(|b| b.id != FROM_THE_START && new.iter().any(|n| n.id == b.id));
    let news = highest(news);
    let Some(first) = news.first() else { return Ok(()) };

    #[derive(Serialize)]
    struct Unlocked<'a> {
        id: &'a str,
        name: &'a str,
        description: &'a str,
        marker: &'a str,
    }
    for Badge { id, name, description, marker, .. } in &news {
        app.publish("ACHIEVEMENT_UNLOCK", &Audience::User { user_id: who }, &Unlocked { id, name, description, marker });
    }
    let (title, body, tag) = match news.len() {
        1 => ("Achievement unlocked 🏆".into(), format!("{} — {}", first.name, first.description), format!("achv-{}", first.id)),
        n => (format!("{n} achievements unlocked 🏆"), news.iter().map(|b| &*b.name).collect::<Vec<_>>().join(", "), "achv-unlocks".into()),
    };
    let data = Map::from_iter([("kind".into(), json!("achievement")), ("achievementId".into(), json!(first.id))]);
    notify(app.clone(), who, Notification { title, body, tag, url: "/".into(), data, ..Notification::default() }).await;
    Ok(())
}

/// Several steps of one kind at once are one piece of news.
fn highest(new: Vec<Badge>) -> Vec<Badge> {
    let is_highest = |b: &&Badge| !new.iter().any(|other| other.name == b.name && other.goal > b.goal);
    new.iter().filter(is_highest).cloned().collect()
}

/// A look reads a lot, of many messages. So there is one at a time, and nobody
/// waits for all that somebody else has asked for.
pub struct Looks {
    turns: Turns,
    one: Semaphore,
    /// Whom we have looked over within the last minute.
    lately: Mutex<HashMap<Id, Instant>>,
}

const A_WHILE: Duration = Duration::from_secs(60);

/// After something people do all the time.
pub fn look_over_once_a_minute(app: Arc<App>, who: Id) {
    if app.badges.is_due(who) {
        look_over(app, who);
    }
}

/// The same for many, one after the other. Returns when it is done.
pub async fn look_over_each(app: &Arc<App>, whose: impl IntoIterator<Item = Id>) {
    for who in whose {
        if app.badges.is_due(who)
            && let Err(why) = tell_what_is_new(app, who).await
        {
            log!(Warn, "badges: cannot look over them", err = why.to_string());
        }
    }
}

impl Looks {
    pub fn new() -> Looks {
        Looks { turns: Turns::new(1), one: Semaphore::new(1), lately: Mutex::default() }
    }

    fn is_due(&self, who: Id) -> bool {
        let mut lately = self.lately.lock().expect("never poisoned");
        let now = Instant::now();
        if lately.get(&who).is_some_and(|at| now.duration_since(*at) < A_WHILE) {
            return false;
        }
        lately.insert(who, now);
        if lately.len() > 5000 {
            lately.retain(|_, at| now.duration_since(*at) <= A_WHILE);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn badge(name: &'static str, goal: i64, value: i64) -> Badge {
        Badge { id: format!("{name}_{goal}").into(), name: name.into(), description: "".into(), marker: "".into(), value, earned: value >= goal, goal }
    }

    #[test]
    fn others_are_not_told_how_far_someone_is() {
        let shelf = vec![badge("b", 1, 4), badge("a", 2, 2), badge("z", 10, 9), badge("c", 20, 9), badge("c", 10, 1)];
        let seen: Vec<_> = for_others(shelf).into_iter().map(|b| (b.id, b.value, b.earned)).collect();
        let expected = [("b_1", true), ("a_2", true), ("c_10", false), ("c_20", false), ("z_10", false)];
        assert_eq!(seen, expected.map(|(id, earned)| (id.into(), 0, earned)));
    }

    #[test]
    fn only_the_highest_step_is_news() {
        let news = highest(vec![badge("a", 1, 9), badge("b", 5, 9), badge("a", 3, 9), badge("a", 2, 9)]);
        assert_eq!(news.iter().map(|b| &*b.id).collect::<Vec<_>>(), ["b_5", "a_3"]);
    }

    #[test]
    fn looks_someone_over_once_a_minute() {
        let looks = Looks::new();
        assert!(looks.is_due(Id(1)));
        assert!(looks.is_due(Id(2)));
        assert!(!looks.is_due(Id(1)));
        looks.lately.lock().unwrap().insert(Id(1), Instant::now().checked_sub(A_WHILE).unwrap());
        assert!(looks.is_due(Id(1)));
        // Those from longer ago don't fill the memory.
        let long_ago = Instant::now().checked_sub(A_WHILE * 2).unwrap();
        looks.lately.lock().unwrap().extend((10..6000).map(|n| (Id(n), long_ago)));
        assert!(looks.is_due(Id(3)));
        assert_eq!(looks.lately.lock().unwrap().len(), 3);
    }
}
