//! The event bus: the Redis channel `zekktris:gateway`. What one process has
//! to tell the apps, or the others, goes here; gateways hand it on.

use crate::id::Id;
use crate::json::{Object, write_list};
use crate::redis::{Commands, Failed, Redis, Reply};
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::interval;

pub const CHANNEL: &str = "zekktris:gateway";

/// How often a process says how much it has published. Whoever counted less
/// has missed something.
const TICK: Duration = Duration::from_secs(5);
const TICKS: &str = "_zk.internal.tick";
const NOBODY: Audience = Audience::User { user_id: Id(0) };

/// Who an event is for.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Audience {
    User { user_id: Id },
    /// One person, while they have that DM open.
    DmRecipient { user_id: Id, channel_id: Id },
    Users { user_ids: Vec<Id> },
    Guild { guild_id: Id },
    /// Those who can see the channel, or the people of a DM (no guild). With
    /// `but_not` only those of them who can't see that other channel.
    Channel { channel_id: Id, guild_id: Option<Id>, but_not: Option<Id> },
    /// Everyone in any of the guilds, and these people, once each.
    MultiUser { guild_ids: Vec<Id>, user_ids: Vec<Id> },
    /// A change of status, told once per guild shared and once besides.
    Presence {
        guild_ids: Vec<Id>,
        dm_channel_ids: Vec<Id>,
        user_ids: Vec<Id>,
        #[serde(rename = "self")]
        own: Option<OwnStatus>,
    },
}

/// The status someone picked, for their own connections alone: it says
/// "invisible" where everyone else is told "offline". Never logged.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnStatus {
    pub user_id: Id,
    pub chosen_status: String,
}

impl std::fmt::Debug for OwnStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "OwnStatus({})", self.user_id.0)
    }
}

impl Audience {
    fn write(&self, out: &mut String) {
        let ids = |out: &mut String, ids: &[Id]| write_list(out, ids, |out, id| out.push_str(&format!("\"{id}\"")));
        let mut o = Object::new(out);
        match self {
            Audience::User { user_id } => _ = o.text("kind", "user").id("userId", user_id.0),
            Audience::DmRecipient { user_id, channel_id } => {
                o.text("kind", "dmRecipient").id("userId", user_id.0).id("channelId", channel_id.0);
            }
            Audience::Users { user_ids } => ids(o.text("kind", "users").key("userIds"), user_ids),
            Audience::Guild { guild_id } => _ = o.text("kind", "guild").id("guildId", guild_id.0),
            Audience::Channel { channel_id, guild_id, but_not } => {
                o.text("kind", "channel").id("channelId", channel_id.0).maybe_id("guildId", guild_id.map(|g| g.0));
                if let Some(other) = but_not {
                    o.id("butNot", other.0);
                }
            }
            Audience::MultiUser { guild_ids, user_ids } => {
                ids(o.text("kind", "multiUser").key("guildIds"), guild_ids);
                ids(o.key("userIds"), user_ids);
            }
            Audience::Presence { guild_ids, dm_channel_ids, user_ids, own } => {
                ids(o.text("kind", "presence").key("guildIds"), guild_ids);
                ids(o.key("dmChannelIds"), dm_channel_ids);
                ids(o.key("userIds"), user_ids);
                if let Some(own) = own {
                    let mut o = Object::new(o.key("self"));
                    o.id("userId", own.user_id.0).text("chosenStatus", &own.chosen_status);
                    o.end();
                }
            }
        }
        o.end();
    }
}

/// One process that publishes.
pub struct Publisher {
    redis: Redis,
    me: String,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// So many events so far, also those that Redis wasn't there for.
    published: u64,
    over: bool,
}

impl Publisher {
    /// Tells the others how it stands from here on, on the current runtime.
    /// `me` is another name every start: the count begins again.
    pub fn start(redis: Redis, me: String) -> Arc<Publisher> {
        let publisher = Arc::new(Publisher { redis, me, state: Mutex::default() });
        let ticking = publisher.clone();
        tokio::spawn(async move {
            let mut ticks = interval(TICK);
            loop {
                ticks.tick().await;
                let state = ticking.state.lock().expect("never poisoned");
                if state.over {
                    return;
                }
                drop(ticking.send(TICKS, &NOBODY, "{}", state.published, Duration::ZERO));
            }
        });
        publisher
    }

    /// `data` is JSON. An event about something that was written goes out
    /// after the commit, or someone could look and not find it.
    pub fn publish(&self, name: &str, audience: &Audience, data: &str) {
        let mut state = self.state.lock().expect("never poisoned");
        state.published += 1;
        // With the lock held: the others take a number out of order for a gap.
        // Now or not at all, and nobody waits for the answer.
        drop(self.send(name, audience, data, state.published, Duration::ZERO));
    }

    /// The last word, once nothing more will be published. Without it a gateway
    /// has to assume that we died with something unsaid, and loads everyone
    /// again.
    pub async fn goodbye(&self) {
        let said = {
            let mut state = self.state.lock().expect("never poisoned");
            state.over = true;
            self.send(TICKS, &NOBODY, r#"{"last":true}"#, state.published, Duration::from_secs(1))
        };
        said.await.ok();
    }

    fn send(
        &self,
        name: &str,
        audience: &Audience,
        data: &str,
        count: u64,
        patience: Duration,
    ) -> impl Future<Output = Result<Vec<Reply>, Failed>> + use<> {
        let mut message = String::with_capacity(data.len() + 200);
        let mut o = Object::new(&mut message);
        o.text("i", &self.me).text("t", name).raw("d", data);
        audience.write(o.key("a"));
        o.raw("n", count);
        o.end();
        self.redis.send(Commands::one(&["PUBLISH", CHANNEL, &message]), patience)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redis::Address;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::time::{advance, pause, sleep};

    #[test]
    fn an_audience_is_written_as_the_api_writes_it() {
        for as_sent in [
            r#"{"kind":"user","userId":"9223372036854775807"}"#,
            r#"{"kind":"dmRecipient","userId":"1","channelId":"3"}"#,
            r#"{"kind":"users","userIds":["1","2"]}"#,
            r#"{"kind":"guild","guildId":"2"}"#,
            r#"{"kind":"channel","channelId":"3","guildId":"2"}"#,
            r#"{"kind":"channel","channelId":"3","guildId":null}"#,
            r#"{"kind":"channel","channelId":"3","guildId":"2","butNot":"4"}"#,
            r#"{"kind":"multiUser","guildIds":["2"],"userIds":[]}"#,
            r#"{"kind":"presence","guildIds":["2"],"dmChannelIds":["3"],"userIds":["1"],"self":{"userId":"1","chosenStatus":"dnd"}}"#,
            r#"{"kind":"presence","guildIds":[],"dmChannelIds":[],"userIds":[]}"#,
        ] {
            let mut written = String::new();
            serde_json::from_str::<Audience>(as_sent).unwrap().write(&mut written);
            assert_eq!(written, as_sent);
        }
    }

    /// Gateways go by these numbers, and by the last word.
    #[tokio::test]
    async fn numbers_what_it_publishes_and_says_goodbye() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap();
        let (redis, connection) = (Redis::start(address), listener.accept());
        let (mut stream, _) = connection.await.unwrap();
        let hearing = tokio::spawn(async move {
            let mut heard = String::new();
            while !heard.contains(r#""last""#) || !heard.ends_with("}\r\n") {
                let mut some = [0; 4096];
                let n = stream.read(&mut some).await.unwrap();
                heard.push_str(std::str::from_utf8(&some[..n]).unwrap());
            }
            stream.write_all(&b":1\r\n".repeat(heard.matches("PUBLISH").count())).await.unwrap();
            (stream, heard)
        });
        while !redis.is_up() {
            sleep(Duration::from_millis(1)).await;
        }
        let publisher = Publisher::start(redis, "me".into());
        publisher.publish("ONE", &Audience::Guild { guild_id: Id(5) }, r#"{"x":1}"#);
        publisher.publish("TWO", &Audience::Users { user_ids: vec![Id(6), Id(7)] }, "2");
        publisher.goodbye().await;
        let (_stream, heard) = hearing.await.unwrap();
        let said: Vec<&str> = heard.lines().filter_map(|l| l.split_once(r#"","t":"#)).map(|(_, rest)| rest).collect();
        assert_eq!(said, [
            r#""ONE","d":{"x":1},"a":{"kind":"guild","guildId":"5"},"n":1}"#,
            r#""TWO","d":2,"a":{"kind":"users","userIds":["6","7"]},"n":2}"#,
            r#""_zk.internal.tick","d":{"last":true},"a":{"kind":"user","userId":"0"},"n":2}"#,
        ]);
        // Another one after that would sound like somebody new.
        pause();
        advance(TICK).await;
        while Arc::strong_count(&publisher) > 1 {
            tokio::task::yield_now().await;
        }
    }
}
