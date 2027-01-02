//! A server in a file, and a new one out of such a file
//! (apps/api/src/services/guildBackup.ts).
//!
//! In it is how a server is set up, with its pictures: none of its people, and
//! nothing they wrote. So what is denied or allowed to one person alone stays
//! out too. Whoever brings a file in gets another server, their own.

use crate::app::App;
use crate::audit::Deed;
use crate::files::kind_of_picture;
use crate::names::{name_from_file, text_from_file};
use crate::people::must_still_be_there;
use crate::refusal::{Refusal, bad_request, internal};
use crate::rights::gives_power;
use crate::rules::{Fields, Given, Notes, exactly, flag, id_or, link, list, object, one_of, or_null, text, whole};
use crate::servers::LONGEST_DESCRIPTION;
use crate::store::{Arriving, MB, Stored};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use serde_json::json;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use tokio::fs;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::json::Value;
use zk_core::{js, row};

const FORMAT: &str = "zekktris.guild-backup";
const VERSION: i32 = 1;
/// No threads: they belong to what people wrote.
const KINDS: [&str; 6] = ["guild_text", "guild_category", "guild_voice", "guild_stage", "guild_forum", "guild_link"];
/// With two of that size there is room for all the rest: a file with more than
/// 8 MB can't be brought back.
const LARGEST_PICTURE: u64 = MB * 5 / 2;
/// In seconds, between two messages of one person.
const LONGEST_PAUSE: i32 = 21_600;

/// `key` is whatever tells the roles and channels in one file apart.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    format: &'static str,
    version: i32,
    exported_at: Millis,
    source_guild_id: Option<String>,
    guild: About,
    roles: Vec<Role>,
    channels: Vec<Channel>,
    overrides: Vec<Exception>,
    images: Pictures,
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct About {
        name: String,
        description: Option<String>,
        afk_timeout_seconds: i32,
        welcome_message_enabled: bool,
        welcome_message_template: Option<String>,
        rules_content: Option<String>,
        system_channel_key: Option<String>,
        afk_channel_key: Option<String>,
        welcome_channel_key: Option<String>,
    }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Role {
        key: String,
        is_everyone: bool,
        name: String,
        color: i32,
        position: i32,
        permissions: Id,
        hoist: bool,
        mentionable: bool,
        self_assignable: bool,
        description: Option<String>,
    }
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Channel {
        key: String,
        #[serde(rename = "type")]
        kind: String,
        name: Option<String>,
        topic: Option<String>,
        position: i32,
        nsfw: bool,
        rate_limit_per_user: i32,
        link_url: Option<String>,
        parent_key: Option<String>,
    }
}

row! {
    /// What a role may do in one channel, or may not.
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Exception { channel_key: String, role_key: String, allow: Id, deny: Id }
}

#[derive(Serialize)]
struct Pictures {
    icon: Option<Picture>,
    banner: Option<Picture>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Picture {
    data_base64: String,
    content_type: String,
    filename: String,
}

// ── Into a file ─────────────────────────────────────────────────────────────

row! {
    struct Shown { icon_url: Option<String>, banner_url: Option<String> }
}

const ABOUT: Query = Query {
    name: "server for a file",
    sql: "
SELECT icon_url, banner_url, name, description, afk_timeout_seconds, welcome_message_enabled, welcome_message_template, rules_content,
  system_channel_id::text AS system_channel_key, afk_channel_id::text AS afk_channel_key, welcome_channel_id::text AS welcome_channel_key
FROM guilds WHERE id = $1 AND deleted_at IS NULL",
};
const ROLES: Query = Query {
    name: "roles for a file",
    sql: "
SELECT id::text AS key, id = guild_id AS is_everyone, name, color, position, permissions, hoist, mentionable, self_assignable, description
FROM roles WHERE guild_id = $1 ORDER BY position, id",
};
const CHANNELS: Query = Query {
    name: "channels for a file",
    sql: "
SELECT id::text AS key, type::text AS kind, name, topic, position, nsfw, rate_limit_per_user, link_url, parent_id::text AS parent_key
FROM channels WHERE guild_id = $1 AND deleted_at IS NULL AND type::text = ANY($2) ORDER BY position, id",
};
const EXCEPTIONS: Query = Query {
    name: "exceptions for a file",
    sql: "
SELECT e.channel_id::text AS channel_key, e.target_id::text AS role_key, e.allow, e.deny
FROM permission_overrides e JOIN channels c ON c.id = e.channel_id JOIN roles r ON r.id = e.target_id AND r.guild_id = c.guild_id
WHERE c.guild_id = $1 AND c.deleted_at IS NULL AND c.type::text = ANY($2) AND e.target_type = 'role' ORDER BY e.channel_id, e.target_id",
};

/// `None`: there is no such server. In it are also the channels that others
/// can't see: whoever gets it has to be allowed to see all.
pub async fn of(app: &App, db: Connection, guild: Id, with_pictures: bool) -> Result<Option<Backup>, Failed> {
    let of_it = [(&guild as _, Type::INT8), (&&KINDS[..] as _, Type::TEXT_ARRAY)];
    let (found, roles, channels, overrides) = try_join!(
        db.one::<(Shown, About), 1>(&ABOUT, [(&guild, Type::INT8)]),
        db.all(&ROLES, [(&guild, Type::INT8)]),
        db.all(&CHANNELS, of_it.clone()),
        db.all(&EXCEPTIONS, of_it)
    )?;
    drop(db);
    let Some((shown, about)) = found else { return Ok(None) };
    let picture = async |address| if with_pictures { picture_at(app, address).await } else { None };
    Ok(Some(Backup {
        format: FORMAT,
        version: VERSION,
        exported_at: Millis::now(),
        source_guild_id: Some(guild.to_string()),
        guild: about,
        roles,
        channels,
        overrides,
        images: Pictures { icon: picture(shown.icon_url).await, banner: picture(shown.banner_url).await },
    }))
}

/// `None`: it isn't there any more, or it isn't ours. The file is good without.
async fn picture_at(app: &App, address: Option<String>) -> Option<Picture> {
    let address = address?;
    let (id, path) = address.strip_prefix("/cdn/")?.split_once('/')?;
    let path = js::decode_component(path)?;
    // Not out of its own folder.
    if path.split('/').any(|part| matches!(part, "" | "." | "..")) {
        return None;
    }
    let file = app.uploads.folder.join(Id::parse(id)?.to_string()).join(&path);
    fs::metadata(&file).await.ok().filter(|about| about.is_file() && about.len() <= LARGEST_PICTURE)?;
    let data = fs::read(&file).await.ok()?;
    let filename = path.rsplit('/').next()?.to_owned();
    Some(Picture { data_base64: STANDARD.encode(data), content_type: kind_of_picture(&filename).to_owned(), filename })
}

// ── And out of it ───────────────────────────────────────────────────────────

fn key(value: Given, notes: &mut Notes) -> String {
    text(1..=40)(value, notes)
}

fn number(value: Given, notes: &mut Notes) -> i32 {
    whole(i32::MIN.into()..=i32::MAX.into())(value, notes) as i32
}

fn colour(value: Given, notes: &mut Notes) -> i32 {
    within(0xFF_FFFF)(value, notes)
}

fn within(most: i64) -> impl Fn(Given, &mut Notes) -> i32 {
    move |value, notes| whole(0..=most)(value, notes) as i32
}

fn rights(value: Given, notes: &mut Notes) -> Id {
    id_or("expected a numeric string")(value, notes)
}

/// The fields in the order of Node's schema. `name`: what the server may be
/// called.
pub fn read(file: &mut Fields, name: impl Fn(Given, &mut Notes) -> String) -> Backup {
    file.must("format", exactly(Value::Text(FORMAT.to_owned())));
    file.must("version", exactly(Value::Number(VERSION.into())));
    file.maybe("exportedAt", text(0..=64));
    let long = || or_null(text(0..=4000));
    Backup {
        format: FORMAT,
        version: VERSION,
        exported_at: Millis::now(),
        source_guild_id: file.maybe("sourceGuildId", key),
        guild: file.must("guild", object(|about| About {
            name: about.must("name", &name),
            description: about.must("description", long()),
            afk_timeout_seconds: about.must("afkTimeoutSeconds", within(86_400)),
            welcome_message_enabled: about.must("welcomeMessageEnabled", flag),
            welcome_message_template: about.must("welcomeMessageTemplate", long()),
            rules_content: about.must("rulesContent", or_null(text(0..=20_000))),
            system_channel_key: about.must("systemChannelKey", or_null(key)),
            afk_channel_key: about.must("afkChannelKey", or_null(key)),
            welcome_channel_key: about.must("welcomeChannelKey", or_null(key)),
        })),
        roles: file.must("roles", list(1000, object(|role| Role {
            key: role.must("key", key),
            is_everyone: role.must("isEveryone", flag),
            name: role.text("name", 1..=100),
            color: role.must("color", colour),
            position: role.must("position", number),
            permissions: role.must("permissions", rights),
            hoist: role.must("hoist", flag),
            mentionable: role.must("mentionable", flag),
            self_assignable: role.must("selfAssignable", flag),
            description: role.must("description", long()),
        }))),
        channels: file.must("channels", list(2000, object(|channel| Channel {
            key: channel.must("key", key),
            kind: channel.must("type", one_of(&KINDS)).to_owned(),
            name: channel.must("name", or_null(text(0..=200))),
            topic: channel.must("topic", long()),
            position: channel.must("position", number),
            nsfw: channel.must("nsfw", flag),
            rate_limit_per_user: channel.must("rateLimitPerUser", within(86_400)),
            link_url: channel.must("linkUrl", or_null(link(2048))),
            parent_key: channel.must("parentKey", or_null(key)),
        }))),
        overrides: file.must("overrides", list(20_000, object(|exception| Exception {
            channel_key: exception.must("channelKey", key),
            role_key: exception.must("roleKey", key),
            allow: exception.must("allow", rights),
            deny: exception.must("deny", rights),
        }))),
        images: file.must("images", object(|images| Pictures {
            icon: images.must("icon", or_null(object(picture))),
            banner: images.must("banner", or_null(object(picture))),
        })),
    }
}

fn picture(picture: &mut Fields) -> Picture {
    Picture {
        data_base64: picture.text("dataBase64", 0..=28_000_000),
        content_type: picture.text("contentType", 0..=100),
        filename: picture.text("filename", 0..=300),
    }
}

/// Whether anything is in it twice.
fn twice<T: Eq + Hash>(items: impl Iterator<Item = T>) -> bool {
    let mut seen = HashSet::new();
    items.into_iter().any(|item| !seen.insert(item))
}

fn must_make_sense(file: &Backup) -> Result<(), Refusal> {
    let everyone = file.roles.iter().filter(|r| r.is_everyone).count();
    if everyone == 0 {
        return Err(bad_request("Backup is missing its base @everyone role"));
    }
    if everyone > 1
        || twice(file.roles.iter().map(|r| &r.key))
        || twice(file.channels.iter().map(|c| &c.key))
        || twice(file.overrides.iter().map(|e| (&e.channel_key, &e.role_key)))
    {
        return Err(bad_request("Backup has the same thing in it twice"));
    }
    Ok(())
}

/// The role that everyone has, has the id of the server. The names in the
/// lists of rows are those of the columns.
const RESTORE: Query = Query {
    name: "server out of a file",
    sql: "
WITH server AS (
  INSERT INTO guilds (id, name, description, icon_url, banner_url, owner_id, afk_timeout_seconds, welcome_message_enabled, welcome_message_template,
    rules_content, rules_updated_at, system_channel_id, afk_channel_id, welcome_channel_id, updated_at)
  SELECT id, name, description, icon_url, banner_url, owner_id, afk_timeout_seconds, welcome_message_enabled, welcome_message_template,
    rules_content, rules_updated_at, system_channel_id, afk_channel_id, welcome_channel_id, updated_at FROM jsonb_populate_record(NULL::guilds, $1)
  RETURNING id, owner_id
), owner AS (INSERT INTO guild_members (guild_id, user_id) SELECT id, owner_id FROM server
), roles AS (
  INSERT INTO roles (id, guild_id, name, color, position, permissions, hoist, mentionable, self_assignable, managed, description)
  SELECT id, guild_id, name, color, position, permissions, hoist, mentionable, self_assignable, managed, description FROM jsonb_populate_recordset(NULL::roles, $2)
), channels AS (
  INSERT INTO channels (id, guild_id, type, name, topic, position, nsfw, rate_limit_per_user, link_url, parent_id)
  SELECT id, guild_id, type, name, topic, position, nsfw, rate_limit_per_user, link_url, parent_id FROM jsonb_populate_recordset(NULL::channels, $3)
) INSERT INTO permission_overrides (channel_id, target_type, target_id, allow, deny)
  SELECT channel_id, 'role', target_id, allow, deny FROM jsonb_populate_recordset(NULL::permission_overrides, $4)",
};

/// A new server, which nobody was told about yet.
pub struct Restored {
    pub guild: Id,
    /// The one to begin with.
    pub first_channel: Option<Id>,
}

/// What the other routes would refuse is put right: the file is good all the
/// same. `another_name`: what it is to be called instead.
pub async fn restore(app: &App, me: Id, file: &Backup, another_name: Option<String>) -> Result<Restored, Refusal> {
    must_make_sense(file)?;
    let Pictures { icon, banner } = &file.images;
    let (icon, banner) = (store(app, me, icon.as_ref()).await?, store(app, me, banner.as_ref()).await?);

    let guild = app.ids.next();
    let roles: HashMap<&str, Id> = file.roles.iter().map(|r| (&*r.key, if r.is_everyone { guild } else { app.ids.next() })).collect();
    let channels: HashMap<&str, (Id, &Channel)> = file.channels.iter().map(|c| (&*c.key, (app.ids.next(), c))).collect();
    let named = |key: &Option<String>| key.as_deref().and_then(|key| channels.get(key)).copied();
    let of_kind = |key: &Option<String>, kind: &str| named(key).filter(|(_, c)| c.kind == kind).map(|(id, _)| id);

    let about = &file.guild;
    let rules = text_from_file(about.rules_content.as_deref(), 10_000);
    let new = json!({
        "id": guild,
        "name": another_name.as_ref().unwrap_or(&about.name),
        "description": text_from_file(about.description.as_deref(), LONGEST_DESCRIPTION),
        "icon_url": icon.as_ref().map(|p| &p.address),
        "banner_url": banner.as_ref().map(|p| &p.address),
        "owner_id": me,
        "afk_timeout_seconds": about.afk_timeout_seconds.clamp(60, 3600),
        "welcome_message_enabled": about.welcome_message_enabled,
        "welcome_message_template": text_from_file(about.welcome_message_template.as_deref(), 1000),
        "rules_content": rules,
        "rules_updated_at": rules.as_ref().filter(|rules| !rules.is_empty()).map(|_| Millis::now()),
        "system_channel_id": named(&about.system_channel_key).map(|(id, _)| id),
        "afk_channel_id": of_kind(&about.afk_channel_key, "guild_voice"),
        "welcome_channel_id": named(&about.welcome_channel_key).map(|(id, _)| id),
        "updated_at": Millis::now(),
    });

    // Anybody could take such a role for themselves, whoever the file is from.
    let powerful: HashSet<&str> = file.overrides.iter().filter(|e| gives_power(e.allow.0)).map(|e| &*e.role_key).collect();
    let new_roles = file.roles.iter().map(|r| {
        json!({
            "id": roles[&*r.key],
            "guild_id": guild,
            "name": if r.is_everyone { "@everyone".to_owned() } else { name_from_file(Some(&r.name), 100, "Role") },
            "color": r.color,
            "position": r.position,
            "permissions": r.permissions,
            "hoist": r.hoist,
            "mentionable": r.mentionable,
            "self_assignable": r.self_assignable && !r.is_everyone && !gives_power(r.permissions.0) && !powerful.contains(&*r.key),
            "managed": r.is_everyone,
            "description": text_from_file(r.description.as_deref(), 200),
        })
    });
    let new_channels = file.channels.iter().map(|c| {
        let in_a_category = Some(&c.parent_key).filter(|_| c.kind != "guild_category");
        json!({
            "id": channels[&*c.key].0,
            "guild_id": guild,
            "type": c.kind,
            "name": name_from_file(c.name.as_deref(), 100, "channel"),
            "topic": text_from_file(c.topic.as_deref(), 1024),
            "position": c.position,
            "nsfw": c.nsfw,
            "rate_limit_per_user": c.rate_limit_per_user.min(LONGEST_PAUSE),
            "link_url": c.link_url,
            "parent_id": in_a_category.and_then(|key| of_kind(key, "guild_category")),
        })
    });
    let exceptions = file.overrides.iter().filter_map(|e| {
        let (channel, role) = (channels.get(&*e.channel_key)?.0, roles.get(&*e.role_key)?);
        Some(json!({ "channel_id": channel, "target_id": role, "allow": e.allow, "deny": e.deny }))
    });
    let rows = [Json::of(&new), Json::of(&Vec::from_iter(new_roles)), Json::of(&Vec::from_iter(new_channels)), Json::of(&Vec::from_iter(exceptions))];

    let tx = app.db.begin().await?;
    tx.run(&RESTORE, rows.each_ref().map(|rows| (rows as _, Type::JSONB))).await?;
    must_still_be_there(&tx, &[me]).await?;
    let from = file.source_guild_id.as_ref().map_or_else(|| json!({}), |id| json!({ "restoredFrom": id }));
    Deed { guild, by: Some(me), what: "guild.create", to: ("guild", Some(guild)), changes: from }.note(app, &tx).await?;
    [icon, banner].into_iter().flatten().for_each(Stored::stays);
    tx.commit().await?;
    let first = file.channels.iter().filter(|c| c.kind == "guild_text").min_by(|a, b| in_order(a, b));
    Ok(Restored { guild, first_channel: first.map(|c| channels[&*c.key].0) })
}

fn in_order(a: &Channel, b: &Channel) -> Ordering {
    a.position.cmp(&b.position).then_with(|| a.key.encode_utf16().cmp(b.key.encode_utf16()))
}

async fn store(app: &App, me: Id, picture: Option<&Picture>) -> Result<Option<Stored>, Refusal> {
    let Some(Picture { data_base64, content_type, filename }) = picture else { return Ok(None) };
    let data = js::base64(data_base64);
    let name = if filename.is_empty() { "image" } else { filename };
    let kind = content_type.to_ascii_lowercase();
    let mut file = Arriving::start(app, name.to_owned(), kind, data.len() as u64).await.map_err(internal)?;
    file.take(&data).await.map_err(internal)?;
    let file = file.ended().await.map_err(internal)?;
    // Without a picture that nobody could see the file is still good.
    if file.header().await?.is_none() { Ok(None) } else { app.store(file, me).await.map(Some) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::read_dir;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::time::{sleep, timeout};
    use zk_core::random;

    /// No story can ask that: Node leaves them there for the sweep.
    #[tokio::test]
    async fn no_picture_stays_of_a_server_that_does_not_come_back() {
        let Some(app) = App::for_tests() else { return };
        let mut app = Arc::into_inner(app).unwrap();
        app.uploads.folder = std::env::temp_dir().join(random::hex());
        let everyone = Role {
            key: "1".into(), is_everyone: true, name: "all".into(), color: 0, position: 0, permissions: Id(0), hoist: false, mentionable: false,
            self_assignable: false, description: None,
        };
        let guild = About {
            name: "Small".into(), description: None, afk_timeout_seconds: 60, welcome_message_enabled: false, welcome_message_template: None,
            rules_content: None, system_channel_key: None, afk_channel_key: None, welcome_channel_key: None,
        };
        let picture = || Some(Picture { data_base64: "R0lGODlhAQABAAAAACwAAAAAAQABAAACAkQBADs=".into(), content_type: "image/gif".into(), filename: "a.gif".into() });
        let (roles, images) = (vec![everyone], Pictures { icon: picture(), banner: picture() });
        let file = Backup { format: FORMAT, version: VERSION, exported_at: Millis(0), source_guild_id: None, guild, roles, channels: Vec::new(), overrides: Vec::new(), images };

        // Nobody has that number.
        assert!(restore(&app, Id(1), &file, None).await.is_err());
        let folder = app.uploads.folder.clone();
        let gone = async {
            while read_dir(&folder).unwrap().count() > 0 {
                sleep(Duration::from_millis(5)).await;
            }
        };
        timeout(Duration::from_secs(5), gone).await.expect("they are still there");
        fs::remove_dir(folder).await.unwrap();
    }
}
