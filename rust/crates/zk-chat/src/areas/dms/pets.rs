//! What people do about the pet of their DM. Its rules are in `crate::pets`.

use crate::app::App;
use crate::dms::{Mine, everyone_in, mine, must_be_let_write};
use crate::mutes::must_not_be_muted;
use crate::people::name_of;
use crate::pets::{CLEAR_AWAY, COLOURS, News, Pet, STREAK, Shown, begin, clear_away, colour_of, pet, pet_name, save, tell, tell_news};
use crate::refusal::{Refusal, bad_request, conflict, forbidden, too_often};
use crate::request::{Answer, Cx, ok, ok_with};
use crate::streaks::streak;
use crate::watch_words::{Written, look_for};
use serde::Serialize;
use serde_json::json;
use std::time::Duration;
use zk_core::db::{Connection, Day, Millis, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;

/// Each is read by both.
const INVITATIONS: Limit = Limit { name: "dm-pet-invite", most: 10, within: Duration::from_secs(60 * 60) };
const NAMES: Limit = Limit { name: "dm-pet-rename", most: 10, within: Duration::from_secs(60 * 60) };

async fn dm_of_two(db: &Connection, dm: Id, me: Id) -> Result<Mine, Refusal> {
    let mine = mine(db, dm, me).await?;
    if mine.is_between_two() { Ok(mine) } else { Err(bad_request("Zekk Pets are only available in 1:1 direct messages")) }
}

/// Before anything that both will read. `None`: nobody else is left there.
async fn other_one(db: &Connection, mine: &Mine, me: Id) -> Result<Option<Id>, Refusal> {
    must_not_be_muted(db, me).await?;
    let other = mine.other.filter(|_| !mine.other_is_gone);
    if let Some(other) = other {
        must_be_let_write(db, me, other).await?;
    }
    Ok(other)
}

fn has_left() -> Refusal {
    conflict("The other person has left this conversation")
}

fn is_too_short(days: i32) -> Refusal {
    conflict(&format!("Keep a {STREAK}-day streak going to adopt a Zekk Pet")).with(json!({ "streak": days, "minStreak": STREAK }))
}

pub async fn show(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct State {
        pet: Option<Shown>,
        /// They can have one.
        eligible: bool,
        streak: i32,
        min_streak: i32,
        /// Whatever they do about it isn't refused from the start.
        can_act: bool,
    }
    let dm = cx.path_id("channelId")?;
    let (db, now) = (cx.db.connection().await?, Millis::now());
    let mine = dm_of_two(&db, dm, me).await?;
    let pet = pet(&db, dm, now).await?.map(|p| p.shown(now));
    let streak = streak(&db, dm).await?.map_or(0, |s| s.days(Day::of(now)));
    let can_act = match other_one(&db, &mine, me).await {
        Ok(other) => other.is_some(),
        Err(why) if why.fault.is_some() => return Err(why),
        Err(_) => false,
    };
    ok(&State { eligible: pet.is_none() && streak >= STREAK && can_act, pet, streak, min_streak: STREAK, can_act })
}

/// Keeps the change with what there is to tell about it, and tells it. Also
/// answers with the message that says so.
async fn finish(cx: &Cx, tx: Transaction, pet: &Pet, now: Millis, me: Id, news: News<'_>) -> Result<(Shown, Id), Refusal> {
    let dm = pet.channel_id;
    let notice = news.write(cx, &tx, pet, Some(me)).await?;
    let id = notice.id;
    let everyone = everyone_in(&tx, dm).await?;
    tx.commit().await?;
    let shown = pet.shown(now);
    tell(cx, dm, &everyone, Some(&shown));
    tell_news(cx, dm, &everyone, me, vec![notice]).await?;
    Ok((shown, id))
}

/// Neither has closed the DM or deleted their account. Whoever is about to do
/// that waits for us, and takes the pet along.
const BOTH_ARE_THERE: Query = Query {
    name: "are both in the dm",
    sql: "
SELECT u.id FROM users u WHERE id IN ($2, $3) AND deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM dm_recipients WHERE channel_id = $1 AND user_id = u.id)
ORDER BY u.id FOR SHARE",
};

/// One of the two has closed the DM. If they write to each other again it is in
/// a new one, so nobody could feed the pet any more, or take the invitation.
pub async fn leave_with(app: &App, dm: Id) {
    let gone = async { clear_away(app, begin(app, dm).await?, dm).await };
    if let Err(why) = gone.await {
        log!(Warn, "pet drop on DM close failed", channelId = dm, err = why.to_string());
    }
}

pub async fn invite(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body_or_none().await?;
    let colour = sent.maybe_one_of("color", &COLOURS);
    sent.done()?;
    let db = cx.db.connection().await?;
    let mine = dm_of_two(&db, dm, me).await?;
    let other = other_one(&db, &mine, me).await?.ok_or_else(has_left)?;
    INVITATIONS.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let now = Millis::now();
    let tx = begin(cx, dm).await?;
    let there: Vec<Id> = tx.all(&BOTH_ARE_THERE, [(&dm, Type::INT8), (&me, Type::INT8), (&other, Type::INT8)]).await?;
    if there.len() != 2 {
        return Err(has_left());
    }
    if pet(&tx, dm, now).await?.is_some() {
        return Err(conflict("This conversation already has a Zekk Pet or an open invite"));
    }
    // One that nobody has answered may still lie around.
    tx.run(&CLEAR_AWAY, [(&dm, Type::INT8)]).await?;
    let days = streak(&tx, dm).await?.map_or(0, |s| s.days(Day::of(now)));
    if days < STREAK {
        return Err(is_too_short(days));
    }
    let egg = crate::pets::invite(&tx, dm, me, other, colour.unwrap_or_else(|| colour_of(dm)), now).await?;
    let by = name_of(&tx, me).await?;
    ok_with("pet", &finish(cx, tx, &egg, now, me, News::Invited { by: &by }).await?.0)
}

pub async fn accept(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let mine = dm_of_two(&db, dm, me).await?;
    other_one(&db, &mine, me).await?.ok_or_else(has_left)?;

    let now = Millis::now();
    let tx = begin(cx, dm).await?;
    let nothing = || conflict("There is no Zekk Pet invite to accept");
    let egg = pet(&tx, dm, now).await?.filter(|p| p.status == "invited").ok_or_else(nothing)?;
    if egg.invited_by == Some(me) {
        return Err(forbidden("Only the person you invited can accept"));
    }
    if ![egg.user_a_id, egg.user_b_id].contains(&me) {
        return Err(nothing());
    }
    let streak = streak(&tx, dm).await?.ok_or_else(|| is_too_short(0))?;
    if streak.days(Day::of(now)) < STREAK {
        return Err(is_too_short(streak.days(Day::of(now))));
    }
    let other = egg.invited_by.unwrap_or(if me == egg.user_a_id { egg.user_b_id } else { egg.user_a_id });
    let pet = egg.adopted(now, &streak);
    save(&tx, &pet, now).await?;
    let (by, with) = (name_of(&tx, me).await?, name_of(&tx, other).await?);
    ok_with("pet", &finish(cx, tx, &pet, now, me, News::Adopted { by: &by, with: &with }).await?.0)
}

/// Or whoever asked has changed their mind. The other one only learns that
/// there is no invitation any more, so nothing stands in the way of it.
pub async fn decline(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    dm_of_two(&db, dm, me).await?;
    let tx = begin(cx, dm).await?;
    if pet(&tx, dm, Millis::now()).await?.is_some_and(|p| p.status != "invited") {
        return Err(conflict("Only an open invite can be declined"));
    }
    clear_away(cx, tx, dm).await?;
    ok_with("pet", &None::<Shown>)
}

pub async fn rename(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let name = sent.text("name", 0..=200);
    sent.done()?;
    let db = cx.db.connection().await?;
    let mine = dm_of_two(&db, dm, me).await?;
    let name = pet_name(&name).ok_or_else(|| bad_request("Pet names are 1 to 24 characters, with no control characters"))?;
    let is_a_pet = |p: &Pet| p.status != "invited";
    let nothing = || conflict("There is no Zekk Pet to rename");
    let now = Millis::now();
    let before = pet(&db, dm, now).await?.filter(is_a_pet).ok_or_else(nothing)?;
    if before.name == name {
        return ok_with("pet", &before.shown(now));
    }
    other_one(&db, &mine, me).await?;
    NAMES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let tx = begin(cx, dm).await?;
    let mut pet = pet(&tx, dm, now).await?.filter(is_a_pet).ok_or_else(nothing)?;
    if pet.name == name {
        return ok_with("pet", &pet.shown(now));
    }
    pet.name = name;
    save(&tx, &pet, now).await?;
    let by = name_of(&tx, me).await?;
    let (shown, notice) = finish(cx, tx, &pet, now, me, News::Renamed { by: &by }).await?;
    let app = cx.app();
    cx.tasks.run(async move {
        let written = Written { text: &pet.name, before: "", by: me, to: mine.other, channel: dm, message: notice };
        if let Err(why) = look_for(&app, &written).await {
            log!(Warn, "cannot look for watch words", channelId = dm, err = why.to_string());
        }
    });
    ok_with("pet", &shown)
}
