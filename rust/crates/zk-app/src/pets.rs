//! The pet that the two people of a DM raise together, by writing to each
//! other every day (apps/api/src/services/pets.ts; the apps know its rules
//! too: packages/shared/src/pets.ts).

use crate::app::App;
use crate::badges::look_over;
use crate::dms::{audience, everyone_in, listen};
use crate::locks::lock;
use crate::messages::{Notice, Stored, posted, write};
use crate::receipts::still_behind;
use crate::streaks::{Streak, streak};
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Day, Failed, Json, Millis, Query, Transaction, Type};
use zk_core::id::Id;
use zk_core::{js, row};

/// For so many days they have to write to each other before they can have one.
pub const STREAK: i32 = 3;
/// So many days an invitation waits for its answer.
const WAITS: i64 = 7;
/// So many days it takes until one that isn't fed runs away.
const RUNS_AWAY: i64 = 4;

/// What can be done for it each day.
struct Task {
    key: &'static str,
    bit: i32,
    points: i32,
}

const BOTH_HI: Task = Task { key: "both_hi", bit: 1, points: 10 };
const CHATTY: Task = Task { key: "chatty", bit: 2, points: 10 };
const VOICE: Task = Task { key: "voice", bit: 4, points: 5 };
const PHOTO: Task = Task { key: "photo", bit: 8, points: 5 };
const POKE: Task = Task { key: "poke", bit: 16, points: 5 };
const TASKS: [Task; 5] = [BOTH_HI, CHATTY, VOICE, PHOTO, POKE];
const ALL: i32 = 0b11111;
/// The messages that each has to write for `chatty`.
const CHAT: i32 = 10;

#[derive(PartialEq)]
struct Stage {
    name: &'static str,
    from_level: i64,
    label: &'static str,
}

const EGG: Stage = Stage { name: "egg", from_level: 0, label: "Egg" };
const STAGES: [Stage; 6] = [
    Stage { name: "legendary", from_level: 25, label: "Legendary" },
    Stage { name: "adult", from_level: 15, label: "Adult" },
    Stage { name: "teen", from_level: 10, label: "Teen" },
    Stage { name: "kid", from_level: 5, label: "Kid" },
    Stage { name: "baby", from_level: 1, label: "Baby" },
    EGG,
];

/// All the points it takes to reach a level.
fn points_for(level: i64) -> i64 {
    25 * level + 5 * level * (level - 1) / 2
}

fn level_at(points: i32) -> i32 {
    let mut level = 0;
    while points_for(level + 1) <= points.into() {
        level += 1;
    }
    level as i32
}

pub const COLOURS: [&str; 6] = ["default", "sunset", "forest", "crimson", "blossom", "amethyst"];

/// For a pet that nobody chose one for.
pub fn colour_of(dm: Id) -> &'static str {
    COLOURS[(dm.0.unsigned_abs() % 6) as usize]
}

row! {
    #[derive(Debug, Clone, PartialEq)]
    pub struct Pet {
        pub channel_id: Id,
        pub user_a_id: Id,
        pub user_b_id: Id,
        /// `invited`: one has asked the other to have one. Then `active` or
        /// `asleep`.
        pub status: String,
        pub invited_by: Option<Id>,
        pub name: String,
        pub points: i32,
        level: i32,
        pub adopted_at: Option<Millis>,
        pub last_fed_day: Option<Day>,
        /// What follows is about this day only.
        pub task_day: Option<Day>,
        pub count_a: i32,
        pub count_b: i32,
        pub tasks_done: i32,
        created_at: Millis,
        color: Option<String>,
    }
}

macro_rules! columns {
    () => {
        "channel_id, user_a_id, user_b_id, status, invited_by, name, points, level, adopted_at, last_fed_day, task_day, count_a, count_b, tasks_done, created_at, color"
    };
}

const PET: Query = Query { name: "pet", sql: concat!("SELECT ", columns!(), " FROM dm_pets WHERE channel_id = $1") };

/// `None` also for an invitation that nobody has answered in time.
pub async fn pet(db: &Connection, dm: Id, now: Millis) -> Result<Option<Pet>, Failed> {
    Ok(stored(db, dm).await?.filter(|pet| !pet.has_run_out(now)))
}

async fn stored(db: &Connection, dm: Id) -> Result<Option<Pet>, Failed> {
    db.one(&PET, [(&dm, Type::INT8)]).await
}

const INVITE: Query = Query {
    name: "invite to a pet",
    sql: concat!(
        "INSERT INTO dm_pets (channel_id, user_a_id, user_b_id, status, invited_by, color, created_at, updated_at)
VALUES ($1, $2, $3, 'invited', $4, $5, $6, $6) RETURNING ",
        columns!()
    ),
};

pub async fn invite(tx: &Connection, dm: Id, me: Id, other: Id, colour: &str, now: Millis) -> Result<Pet, Failed> {
    let of = [(&dm as _, Type::INT8), (&me.min(other) as _, Type::INT8), (&me.max(other) as _, Type::INT8), (&me as _, Type::INT8)];
    let [dm, a, b, me] = of;
    Ok(tx.one(&INVITE, [dm, a, b, me, (&colour, Type::TEXT), (&now, Type::TIMESTAMPTZ)]).await?.expect("an INSERT returns its row"))
}

const SAVE: Query = Query {
    name: "save a pet",
    sql: "
UPDATE dm_pets SET status = $2, name = $3, points = $4, level = $5, adopted_at = $6, last_fed_day = $7, task_day = $8, count_a = $9, count_b = $10,
  tasks_done = $11, updated_at = $12
WHERE channel_id = $1",
};

pub async fn save(tx: &Connection, pet: &Pet, now: Millis) -> Result<(), Failed> {
    let values = [
        (&pet.channel_id as _, Type::INT8),
        (&pet.status as _, Type::TEXT),
        (&pet.name as _, Type::TEXT),
        (&pet.points as _, Type::INT4),
        (&pet.level as _, Type::INT4),
        (&pet.adopted_at as _, Type::TIMESTAMPTZ),
        (&pet.last_fed_day as _, Type::TEXT),
        (&pet.task_day as _, Type::TEXT),
        (&pet.count_a as _, Type::INT4),
        (&pet.count_b as _, Type::INT4),
        (&pet.tasks_done as _, Type::INT4),
        (&now as _, Type::TIMESTAMPTZ),
    ];
    tx.run(&SAVE, values).await
}

/// What the apps get. In the order in which Node writes it.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    channel_id: Id,
    status: String,
    invited_by: Option<Id>,
    name: String,
    color: &'static str,
    level: i32,
    stage: &'static str,
    points: i32,
    level_floor: i64,
    next_level_at: i64,
    mood: &'static str,
    tasks: Vec<Duty>,
    fed_today: bool,
    last_fed_day: Option<Day>,
    /// The last day on which it can be woken.
    wake_by: Option<Day>,
    adopted_at: Option<Millis>,
    today: Day,
    day_ends_at: Millis,
}

#[derive(Debug, PartialEq, Serialize)]
struct Duty {
    key: &'static str,
    done: bool,
    points: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<Progress>,
}

#[derive(Debug, PartialEq, Serialize)]
struct Progress {
    a: Written,
    b: Written,
    goal: i32,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Written {
    user_id: Id,
    count: i32,
}

impl Pet {
    fn stage(&self) -> &'static Stage {
        STAGES.iter().find(|s| i64::from(self.level) >= s.from_level).unwrap_or(&EGG)
    }

    fn colour(&self) -> &'static str {
        COLOURS.iter().find(|c| Some(**c) == self.color.as_deref()).copied().unwrap_or_else(|| colour_of(self.channel_id))
    }

    /// How much each has written on that day, and what they have done.
    fn done_on(&self, day: Day) -> (i32, i32, i32) {
        if self.task_day == Some(day) { (self.count_a, self.count_b, self.tasks_done) } else { (0, 0, 0) }
    }

    fn mood(&self, now: Millis) -> &'static str {
        let today = Day::of(now);
        let (a, b, done) = self.done_on(today);
        let late = is_late(now);
        match self.status.as_str() {
            "asleep" => "asleep",
            "invited" => "happy",
            _ if self.last_fed_day == Some(today) => if done & ALL == ALL { "thriving" } else { "happy" },
            _ if (a > 0) != (b > 0) => "lonely",
            _ if late && self.last_fed_day == Some(today.later(-1)) => "grumpy",
            _ => "hungry",
        }
    }

    pub fn shown(&self, now: Millis) -> Shown {
        let today = Day::of(now);
        let (a, b, done) = self.done_on(today);
        let written = |who, count: i32| Written { user_id: who, count: count.min(CHAT) };
        let duty = |task: &Task| Duty {
            key: task.key,
            done: done & task.bit != 0,
            points: task.points,
            progress: (task.bit == CHATTY.bit).then(|| Progress { a: written(self.user_a_id, a), b: written(self.user_b_id, b), goal: CHAT }),
        };
        Shown {
            channel_id: self.channel_id,
            status: self.status.clone(),
            invited_by: self.invited_by,
            name: self.name.clone(),
            color: self.colour(),
            level: self.level,
            stage: self.stage().name,
            points: self.points,
            level_floor: points_for(self.level.into()),
            next_level_at: points_for(i64::from(self.level) + 1),
            mood: self.mood(now),
            tasks: if self.status == "invited" { Vec::new() } else { TASKS.iter().map(duty).collect() },
            fed_today: self.last_fed_day == Some(today),
            last_fed_day: self.last_fed_day,
            wake_by: self.last_fed_day.filter(|_| self.status == "asleep").map(|fed| fed.later(RUNS_AWAY - 1)),
            adopted_at: self.adopted_at,
            today,
            day_ends_at: today.later(1).begins(),
        }
    }

    /// An invitation.
    fn has_run_out(&self, now: Millis) -> bool {
        self.status == "invited" && self.created_at <= Millis(now.0 - WAITS * DAY)
    }

    /// Nothing brings it back then.
    fn runs_away(&self, today: Day) -> bool {
        self.status != "invited" && self.last_fed_day.is_some_and(|fed| fed <= today.later(-RUNS_AWAY))
    }

    /// What becomes of it when nobody does anything, if there is none any more
    /// or the apps have something to show, and the notice about that. `before`:
    /// when they were told last, if the clock has changed something since.
    fn left_alone(&self, before: Option<Millis>, now: Millis) -> Option<(Option<Pet>, Option<News<'static>>)> {
        let today = Day::of(now);
        if self.has_run_out(now) {
            return Some((None, None));
        }
        if self.runs_away(today) {
            return Some((None, Some(News::RanAway)));
        }
        if self.status == "active" && self.last_fed_day.is_some_and(|fed| fed < today.later(-1)) {
            return Some((Some(Pet { status: "asleep".into(), ..self.clone() }), Some(News::Asleep)));
        }
        before.filter(|before| self.looks_different(*before, now)).map(|_| (Some(self.clone()), None))
    }

    /// Whether the apps would show it differently now, and not only its clock.
    fn looks_different(&self, before: Millis, now: Millis) -> bool {
        let shown = self.shown(now);
        self.status != "invited" && Shown { today: shown.today, day_ends_at: shown.day_ends_at, ..self.shown(before) } != shown
    }

    /// After both have said hi to each other on the day it was adopted, they
    /// needn't do it again.
    pub fn adopted(self, now: Millis, streak: &Streak) -> Pet {
        let today = Day::of(now);
        let hi = |day: Option<Day>| i32::from(day == Some(today));
        let egg = Pet {
            status: "active".into(),
            adopted_at: Some(now),
            last_fed_day: streak.last_counted_day,
            task_day: Some(today),
            count_a: hi(streak.last_day_a),
            count_b: hi(streak.last_day_b),
            tasks_done: 0,
            points: 0,
            ..self
        };
        egg.after(today, 0).0
    }

    /// After something was done for it, and what there is to tell about that.
    fn after(&self, today: Day, did: i32) -> (Pet, Vec<News<'static>>) {
        let (count_a, count_b, before) = self.done_on(today);
        let both_wrote = |n, task: &Task| if count_a.min(count_b) >= n { task.bit } else { 0 };
        let tasks_done = before | did | both_wrote(1, &BOTH_HI) | both_wrote(CHAT, &CHATTY);
        let new = |task: &&Task| task.bit & tasks_done & !before != 0;
        let points = self.points + TASKS.iter().filter(new).map(|t| t.points).sum::<i32>();
        self.grown(Pet { points, task_day: Some(today), count_a, count_b, tasks_done, ..self.clone() }, new(&&BOTH_HI).then_some(today))
    }

    /// With one more message of theirs on that day.
    fn counting(&self, who: Id, at: Millis) -> Pet {
        let today = Day::of(at);
        let (count_a, count_b, tasks_done) = self.done_on(today);
        // From right before it was adopted: that one was counted then.
        let is_counted = self.adopted_at.is_some_and(|adopted| at < adopted && Day::of(adopted) == today);
        let more = |n: i32| if is_counted { n.max(1) } else { n + 1 }.min(CHAT);
        let (count_a, count_b) = if who == self.user_a_id { (more(count_a), count_b) } else { (count_a, more(count_b)) };
        Pet { task_day: Some(today), count_a, count_b, tasks_done, ..self.clone() }
    }

    /// After a day on which both wrote, though it has done things on a later one
    /// by now. Of that day nothing is known any more but that it was fed.
    fn fed_late(&self, day: Day) -> (Pet, Vec<News<'static>>) {
        let was_there = self.adopted_at.is_some_and(|adopted| Day::of(adopted) <= day);
        let points = self.points + if was_there { BOTH_HI.points } else { 0 };
        self.grown(Pet { points, ..self.clone() }, Some(day))
    }

    /// `pet`: what is known so far of how it is now.
    fn grown(&self, mut pet: Pet, fed: Option<Day>) -> (Pet, Vec<News<'static>>) {
        let mut news = Vec::new();
        pet.level = level_at(pet.points);
        if fed.is_some() {
            pet.last_fed_day = fed;
            if pet.status == "asleep" {
                pet.status = "active".into();
                news.push(News::Awake);
            }
        }
        if pet.stage() != self.stage() {
            news.push(if *self.stage() == EGG { News::Hatched } else { News::Evolved });
        }
        (pet, news)
    }
}

const DAY: i64 = 24 * 60 * 60 * 1000;

/// The streak ends at midnight, UTC.
fn is_late(now: Millis) -> bool {
    now.0.rem_euclid(DAY) >= 18 * 60 * 60 * 1000
}

/// Whether the clock alone may have changed a mood: it was midnight since, or
/// it has become late.
fn is_another_part_of_the_day(before: Millis, now: Millis) -> bool {
    let part = |at| (Day::of(at), is_late(at));
    part(before) != part(now)
}

/// As both will read it. `None` if nothing is left of it, or too much.
pub fn pet_name(raw: &str) -> Option<String> {
    // What nobody sees, and what turns the text around it.
    let hidden = |c: &char| matches!(c, '\u{200B}' | '\u{2060}'..='\u{2064}' | '\u{FEFF}' | '\u{200E}' | '\u{200F}' | '\u{061C}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}');
    let raw: String = raw.chars().filter(|c| !hidden(c)).collect();
    let name = raw.split(js::is_space).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ");
    let holds_together = |c| matches!(c, '\u{200C}' | '\u{200D}' | ' ');
    (!name.chars().all(holds_together) && name.chars().count() <= 24 && !name.contains(char::is_control)).then_some(name)
}

// ── What both get to know ───────────────────────────────────────────────────

/// Each is a message of its own kind in the DM.
#[derive(Debug, Clone, Copy)]
pub enum News<'a> {
    Invited { by: &'a str },
    Adopted { by: &'a str, with: &'a str },
    Renamed { by: &'a str },
    Awake,
    Asleep,
    RanAway,
    Hatched,
    Evolved,
}

/// Older apps show the text like that of any message. So that no name in it
/// makes a link, mentions someone or looks encrypted, something invisible
/// comes in between.
fn plain(name: &str) -> String {
    name.replace('\\', "\\\u{2060}")
        .replace(']', "]\u{2060}")
        .replace('<', "<\u{2060}")
        .replace("@everyone", "@\u{2060}everyone")
        .replace("@here", "@\u{2060}here")
        .replace("zkE2EE/", "zkE2EE\u{2060}/")
}

impl News<'_> {
    fn event(self) -> &'static str {
        match self {
            News::Invited { .. } => "invited",
            News::Adopted { .. } => "adopted",
            News::Renamed { .. } => "renamed",
            News::Awake => "awake",
            News::Asleep => "asleep",
            News::RanAway => "ran_away",
            News::Hatched => "hatched",
            News::Evolved => "evolved",
        }
    }

    fn text(self, pet: &Pet) -> String {
        let name = plain(&pet.name);
        match self {
            News::Invited { by } => format!("{} wants to raise a Zekk Pet together. 🥚", plain(by)),
            News::Adopted { by, with } => format!("{} and {} adopted a Zekk Pet! 🥚", plain(by), plain(with)),
            News::Renamed { by } => format!("{} renamed the pet to {name}.", plain(by)),
            News::Awake => format!("{name} woke up! 🎉"),
            News::Asleep => format!("{name} fell asleep. 😴 Say hi to each other within 2 days to wake it up."),
            News::RanAway => format!("{name} ran away. Keep a {STREAK}-day streak to adopt a new one."),
            News::Hatched => format!("{name} hatched! 🐣"),
            News::Evolved => {
                let label = pet.stage().label;
                let article = if label.starts_with(['A', 'E', 'I', 'O', 'U']) { "an" } else { "a" };
                format!("{name} grew into {article} {label}!")
            }
        }
    }

    /// It moves nobody's mark, and no notification goes out. `who`: whose doing
    /// it is, if it is anyone's.
    pub async fn write(self, app: &App, tx: &Connection, pet: &Pet, who: Option<Id>) -> Result<Stored, Failed> {
        let about = json!({
            "kind": "pet",
            "event": self.event(),
            "petName": pet.name,
            "stage": pet.stage().name,
            "actorId": who,
            "petColor": pet.colour(),
        });
        let author = who.unwrap_or(pet.user_a_id);
        write(app, tx, &Notice { channel: pet.channel_id, author, kind: "system_pet", text: &self.text(pet), about: Some(Json::of(&about)) }).await
    }
}

/// How it is now; `None` if there is none any more. Straight after the commit
/// and before anything is waited for: the apps believe whatever comes last.
pub fn tell(app: &App, dm: Id, everyone: &[Id], pet: Option<&Shown>) {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Update<'a> {
        channel_id: Id,
        pet: Option<&'a Shown>,
    }
    if !everyone.is_empty() {
        app.publish("DM_PET_UPDATE", &Audience::Users { user_ids: everyone.to_vec() }, &Update { channel_id: dm, pet });
    }
}

pub async fn tell_news(app: &App, dm: Id, everyone: &[Id], who: Id, news: Vec<Stored>) -> Result<(), Failed> {
    if news.is_empty() {
        return Ok(());
    }
    listen(app, dm, everyone);
    let db = app.db.connection().await?;
    for notice in news {
        let id = notice.id;
        posted(app, &db, &audience(dm), notice).await?;
        still_behind(app, &db, dm, id, who).await?;
    }
    Ok(())
}

/// One change at a time.
pub async fn begin(app: &App, dm: Id) -> Result<Transaction, Failed> {
    let tx = app.db.begin().await?;
    lock(&tx, "pet", dm).await?;
    Ok(tx)
}

pub const CLEAR_AWAY: Query = Query { name: "clear a pet away", sql: "DELETE FROM dm_pets WHERE channel_id = $1 RETURNING 1" };

/// Whatever there is, and tells both that it is gone.
pub async fn clear_away(app: &App, tx: Transaction, dm: Id) -> Result<(), Failed> {
    if tx.any(&CLEAR_AWAY, [(&dm, Type::INT8)]).await? {
        let everyone = everyone_in(&tx, dm).await?;
        tx.commit().await?;
        tell(app, dm, &everyone, None);
    }
    Ok(())
}

const IS_THERE: Query = Query { name: "is there a pet", sql: "SELECT 1 FROM dm_pets WHERE channel_id = $1" };

/// What one of them has done.
#[derive(Debug, Clone, Copy)]
pub enum Care {
    Poked,
    Wrote { with_voice: bool, with_photo: bool },
}

impl Care {
    fn tasks(self) -> i32 {
        match self {
            Care::Poked => POKE.bit,
            Care::Wrote { with_voice, with_photo } => i32::from(with_voice) * VOICE.bit | i32::from(with_photo) * PHOTO.bit,
        }
    }
}

/// `at`: when they did. The streak has heard of it already.
pub async fn care(app: &Arc<App>, dm: Id, who: Id, what: Care, at: Millis) -> Result<(), Failed> {
    // In most DMs there is none.
    if !app.db.any(&IS_THERE, [(&dm, Type::INT8)]).await? {
        return Ok(());
    }
    let (now, today) = (Millis::now(), Day::of(at));
    let tx = begin(app, dm).await?;
    let Some(before) = pet(&tx, dm, now).await? else { return Ok(()) };
    let is_theirs = [before.user_a_id, before.user_b_id].contains(&who);
    if before.status == "invited" || before.runs_away(today) || !is_theirs {
        return Ok(());
    }
    let (after, news) = match what {
        // Somebody was faster, and for them it was after midnight.
        Care::Poked if before.task_day > Some(today) => return Ok(()),
        Care::Wrote { .. } if before.task_day > Some(today) => {
            let is_fed = before.last_fed_day >= Some(today);
            if is_fed || !streak(&tx, dm).await?.is_some_and(|streak| streak.counts(today)) {
                return Ok(());
            }
            before.fed_late(today)
        }
        Care::Poked => before.after(today, what.tasks()),
        Care::Wrote { .. } => before.counting(who, at).after(today, what.tasks()),
    };
    if after == before {
        return Ok(());
    }
    save(&tx, &after, now).await?;
    let mut notices = Vec::new();
    for news in &news {
        notices.push(news.write(app, &tx, &after, Some(who)).await?);
    }
    let everyone = everyone_in(&tx, dm).await?;
    tx.commit().await?;

    let shown = after.shown(now);
    if shown != before.shown(now) {
        tell(app, dm, &everyone, Some(&shown));
    }
    let told = tell_news(app, dm, &everyone, who, notices).await;
    // There are badges for a new stage, and for a day on which all was done.
    // Tomorrow nobody could tell any more that it was.
    let is_done = |pet: &Pet| pet.done_on(today).2 & ALL == ALL;
    if after.stage() != before.stage() || is_done(&after) && !is_done(&before) {
        look_over(app.clone(), after.user_a_id);
        look_over(app.clone(), after.user_b_id);
    }
    told
}

// ── What only the clock does ────────────────────────────────────────────────

/// Those whom a day without food, or nobody's answer, has something to do with.
/// `$4`: all that there are.
const LEFT_ALONE: Query = Query {
    name: "pets left alone",
    sql: "
SELECT channel_id AS id FROM dm_pets
WHERE CASE status WHEN 'invited' THEN created_at <= $1 WHEN 'active' THEN last_fed_day < $2 OR $4 ELSE last_fed_day <= $3 OR $4 END
ORDER BY channel_id",
};

async fn left_alone(db: &Connection, all: bool, now: Millis) -> Result<Vec<Id>, Failed> {
    let today = Day::of(now);
    let asked = [
        (&Millis(now.0 - WAITS * DAY) as _, Type::TIMESTAMPTZ),
        (&today.later(-1) as _, Type::TEXT),
        (&today.later(-RUNS_AWAY) as _, Type::TEXT),
        (&all as _, Type::BOOL),
    ];
    db.all(&LEFT_ALONE, asked).await
}

/// Invitations run out, one that wasn't fed for a whole day falls asleep, and
/// two days later it runs away. `before`: when this was done last. At midnight
/// and in the evening some have another mood than before, and the apps that show
/// one are told.
pub async fn look_after_all(app: &Arc<App>, before: Option<Millis>, now: Millis) -> Result<(), Failed> {
    let before = before.filter(|before| is_another_part_of_the_day(*before, now));
    for dm in left_alone(&app.db.connection().await?, before.is_some(), now).await? {
        if let Err(why) = look_after(app, dm, before, now).await {
            log!(Warn, "cannot look after a pet", channelId = dm, err = why.to_string());
        }
    }
    Ok(())
}

/// It is looked at again under its lock: somebody may be feeding it right now.
async fn look_after(app: &App, dm: Id, before: Option<Millis>, now: Millis) -> Result<(), Failed> {
    let tx = begin(app, dm).await?;
    let Some(pet) = stored(&tx, dm).await? else { return Ok(()) };
    let Some((after, news)) = pet.left_alone(before, now) else { return Ok(()) };
    match &after {
        None => tx.run(&CLEAR_AWAY, [(&dm, Type::INT8)]).await?,
        Some(after) if *after != pet => save(&tx, after, now).await?,
        Some(_) => {}
    }
    let mut notices = Vec::new();
    if let Some(news) = news {
        notices.push(news.write(app, &tx, after.as_ref().unwrap_or(&pet), None).await?);
    }
    let everyone = everyone_in(&tx, dm).await?;
    tx.commit().await?;
    tell(app, dm, &everyone, after.map(|pet| pet.shown(now)).as_ref());
    tell_news(app, dm, &everyone, pet.user_a_id, notices).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene::Scene;
    use tokio::io::AsyncReadExt as _;
    use tokio::net::TcpListener;
    use tokio::task::yield_now;
    use zk_core::bus::Publisher;
    use zk_core::db::{Db, for_tests};
    use zk_core::redis::{Address, Redis};

    const HOUR: i64 = 60 * 60 * 1000;

    /// Fed on the day before.
    fn pet(today: Day) -> Pet {
        Pet {
            channel_id: Id(1),
            user_a_id: Id(2),
            user_b_id: Id(3),
            status: "active".into(),
            invited_by: None,
            name: "Zekk".into(),
            points: 0,
            level: 0,
            adopted_at: None,
            last_fed_day: Some(today.later(-1)),
            task_day: None,
            count_a: 0,
            count_b: 0,
            tasks_done: 0,
            created_at: Millis(0),
            color: None,
        }
    }

    #[test]
    fn how_it_feels_in_the_evening() {
        let today = Day(20_000);
        let at = |pet: &Pet, hour: i64, ms: i64| pet.mood(Millis(today.begins().0 + hour * HOUR + ms));
        let fed_yesterday = pet(today);
        assert_eq!(at(&fed_yesterday, 0, 0), "hungry");
        assert_eq!(at(&fed_yesterday, 18, -1), "hungry");
        assert_eq!(at(&fed_yesterday, 18, 0), "grumpy");
        assert_eq!(at(&fed_yesterday, 24, -1), "grumpy");
        let fed_long_ago = Pet { last_fed_day: Some(today.later(-2)), ..pet(today) };
        assert_eq!(at(&fed_long_ago, 20, 0), "hungry");
        let one_has_written = Pet { task_day: Some(today), count_b: 1, ..pet(today) };
        assert_eq!(at(&one_has_written, 20, 0), "lonely");
        // What was written yesterday doesn't count.
        assert_eq!(at(&Pet { task_day: Some(today.later(-1)), ..one_has_written }, 20, 0), "grumpy");
        assert_eq!(at(&Pet { last_fed_day: Some(today), ..pet(today) }, 20, 0), "happy");
    }

    #[test]
    fn what_becomes_of_it_when_nobody_looks_after_it() {
        let today = Day(20_000);
        let now = Millis(today.begins().0 + 5 * HOUR);
        let left = |status: &str, fed: Option<i32>, more: fn(Pet) -> Pet| {
            let before = more(Pet { status: status.into(), last_fed_day: fed.map(|ago| today.later(-ago as i64)), ..pet(today) });
            let (after, news) = before.left_alone(None, now)?;
            Some((after.map(|after| after.status.to_string()), news.map(|news| news.event())))
        };
        for fed in [None, Some(0), Some(1)] {
            assert_eq!(left("active", fed, |pet| pet), None, "{fed:?}");
        }
        for fed in [2, 3] {
            assert_eq!(left("active", Some(fed), |pet| pet), Some((Some("asleep".into()), Some("asleep"))), "{fed}");
            assert_eq!(left("asleep", Some(fed), |pet| pet), None, "{fed}");
        }
        for (status, fed) in [("active", 4), ("asleep", 4), ("active", 400)] {
            assert_eq!(left(status, Some(fed), |pet| pet), Some((None, Some("ran_away"))), "{status} {fed}");
        }
        let waits = |pet| Pet { created_at: Millis(Day(19_993).begins().0 + 5 * HOUR + 1), ..pet };
        let has_waited = |pet| Pet { created_at: Millis(Day(19_993).begins().0 + 5 * HOUR), ..pet };
        assert_eq!(left("invited", None, waits), None);
        assert_eq!(left("invited", None, has_waited), Some((None, None)));
        // It is hungry since midnight, and the apps don't know yet.
        let was_fed = pet(today);
        let (after, news) = was_fed.left_alone(Some(Millis(now.0 - 6 * HOUR)), now).unwrap();
        assert!(after == Some(was_fed.clone()) && news.is_none());
        assert!(was_fed.left_alone(Some(Millis(now.0 - HOUR)), now).is_none());
    }

    #[test]
    fn moods_change_at_midnight_and_in_the_evening() {
        let at = |hour: i64| Millis(Day(20_000).begins().0 + hour * HOUR);
        for (before, now, changes) in [(0, 17, false), (17, 18, true), (18, 23, false), (23, 24, true), (17, 41, true), (19, 43, true)] {
            assert_eq!(is_another_part_of_the_day(at(before), at(now)), changes, "{before} {now}");
        }
    }

    #[tokio::test]
    async fn which_are_looked_at() {
        let Some(url) = for_tests() else { return };
        let db = Db::start(&url, 1);
        let run = async |sql: String| db.rows(&Query { name: "test", sql: sql.leak() }, &[]).await.unwrap();
        // Only this connection has it.
        run("CREATE TEMP TABLE dm_pets (LIKE public.dm_pets INCLUDING DEFAULTS)".into()).await;
        let now = Millis(Day(20_000).begins().0 + 5 * HOUR);
        let fed = |ago: i64| format!("'{}'", Day(20_000).later(-ago));
        for (n, (status, fed, waits)) in [
            ("invited", "NULL".into(), 7),
            ("invited", "NULL".into(), 6),
            ("active", fed(1), 9),
            ("active", fed(2), 9),
            ("asleep", fed(3), 9),
            ("asleep", fed(4), 9),
            ("active", "NULL".into(), 9),
        ]
        .into_iter()
        .enumerate()
        {
            let created = now.0 - waits * DAY;
            run(format!("INSERT INTO dm_pets (channel_id, user_a_id, user_b_id, status, last_fed_day, created_at) VALUES ({}, 1, 2, '{status}', {fed}, to_timestamp({created} / 1000.0))", n + 1)).await;
        }
        let connection = db.connection().await.unwrap();
        assert_eq!(left_alone(&connection, false, now).await.unwrap(), [1, 4, 6].map(Id));
        assert_eq!(left_alone(&connection, true, now).await.unwrap(), [1, 3, 4, 5, 6, 7].map(Id));
    }

    #[test]
    fn the_apps_hear_of_it_when_the_clock_changes_how_it_looks() {
        let today = Day(20_000);
        let at = |hour: i64| Millis(today.begins().0 + hour * HOUR);
        let hungry = pet(today);
        assert!(hungry.looks_different(at(17), at(18)), "grumpy in the evening");
        assert!(!hungry.looks_different(at(3), at(17)) && !hungry.looks_different(at(19), at(23)));
        let fed = Pet { last_fed_day: Some(today), ..pet(today) };
        assert!(!fed.looks_different(at(17), at(18)), "happy all day long");
        assert!(fed.looks_different(at(23), at(24)), "hungry on the next");
        let asleep = Pet { status: "asleep".into(), last_fed_day: Some(today.later(-2)), ..pet(today) };
        assert!(!asleep.looks_different(at(17), at(25)), "it sleeps, and nobody has done anything");
        let was_visited = Pet { task_day: Some(today), count_a: 1, ..asleep };
        assert!(was_visited.looks_different(at(23), at(24)), "what was done today is to do again tomorrow");
        let invited = Pet { status: "invited".into(), last_fed_day: None, ..pet(today) };
        assert!(!invited.looks_different(at(23), at(24)));
    }

    const GONE: [&str; 2] = ["DELETE FROM channels WHERE id = 7431", "DELETE FROM users WHERE id IN (7432, 7433)"];
    /// It was fed on the day before `Day(20_000)`.
    const THERE: [&str; 4] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7432,7433}'::int8[]) n",
        "INSERT INTO channels (id, type) VALUES (7431, 'dm')",
        "INSERT INTO dm_recipients (channel_id, user_id) VALUES (7431, 7432), (7431, 7433)",
        "INSERT INTO dm_pets (channel_id, user_a_id, user_b_id, status, last_fed_day) VALUES (7431, 7432, 7433, 'active', '2024-10-03')",
    ];

    #[tokio::test]
    async fn both_are_told_when_only_the_clock_has_changed_its_mood() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redis = Redis::start(Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap());
        let (mut stream, _) = listener.accept().await.unwrap();
        while !redis.is_up() {
            yield_now().await;
        }
        let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
        app.bus = Publisher::start(redis, "me".into());
        let app = Arc::new(app);
        let at = |hour: i64| Millis(Day(20_000).begins().0 + hour * HOUR);
        // After a start nobody knows, and until the evening it only waits.
        for (before, now) in [(None, 18), (Some(3), 17), (Some(17), 18)] {
            app.bus.publish("NEXT", &Audience::User { user_id: Id(0) }, "0");
            look_after_all(&app, before.map(at), at(now)).await.unwrap();
        }
        app.bus.publish("END", &Audience::User { user_id: Id(0) }, "0");
        let mut heard = String::new();
        while !heard.contains(r#""t":"END""#) {
            let mut some = [0; 4096];
            let n = stream.read(&mut some).await.unwrap();
            heard.push_str(std::str::from_utf8(&some[..n]).unwrap());
        }
        let told: Vec<bool> = heard.split(r#""t":"NEXT""#).skip(1).map(|part| part.contains(r#""channelId":"7431""#)).collect();
        assert_eq!(told, [false, false, true]);
        scene.ends().await;
    }
}
