//! Newcomers are greeted, if the server wants that
//! (apps/api/src/services/welcome.ts).

use crate::app::App;
use crate::messages::{Notice, posted, write};
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const WORDS: &str = "Welcome to the server, {user}! 👋";

row! {
    struct Greeting { channel: Id, words: Option<String> }
}

/// In the channel for that, or else in the one for such things, or else in the
/// first.
const GREETING: Query = Query {
    name: "greeting",
    sql: "
SELECT c.id AS channel, g.welcome_message_template AS words
FROM guilds g JOIN channels c ON c.guild_id = g.id AND c.type = 'guild_text' AND c.deleted_at IS NULL
WHERE g.id = $1 AND g.deleted_at IS NULL AND g.welcome_message_enabled
ORDER BY c.id = g.welcome_channel_id DESC NULLS LAST, c.id = g.system_channel_id DESC NULLS LAST, c.position, c.id LIMIT 1",
};

const MENTION: Query = Query { name: "mention someone", sql: "INSERT INTO message_user_mentions (message_id, user_id) VALUES ($1, $2)" };

/// Goes on by itself. Without it they are in, too.
pub fn greet(app: Arc<App>, guild: Id, who: Id) {
    let all = app.clone();
    app.tasks.run(async move {
        if let Err(why) = say(&all, guild, who).await {
            log!(Warn, "welcome message failed", guildId = guild, joinerId = who, err = why.to_string());
        }
    });
}

async fn say(app: &App, guild: Id, who: Id) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let Some(Greeting { channel, words }) = db.one(&GREETING, [(&guild, Type::INT8)]).await? else { return Ok(()) };
    let text = words.as_deref().unwrap_or(WORDS).replace("{user}", &format!("<@{who}>"));
    let tx = app.db.begin().await?;
    let mut message = write(app, &tx, &Notice { channel, author: who, kind: "system_join", text: &text, about: None }).await?;
    tx.run(&MENTION, [(&message.id, Type::INT8), (&who, Type::INT8)]).await?;
    message.mentioned_user_ids.push(who);
    tx.commit().await?;
    posted(app, &db, &Audience::Channel { channel_id: channel, guild_id: Some(guild), but_not: None }, message).await
}
