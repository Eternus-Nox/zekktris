# The gateway: what others can rely on

`crates/zk-gateway` holds the apps' live connections. The API (Node, and
`zk-server` for what has moved) publishes events on Redis; the gateway hands them
to whoever may see them. How to run it is in [`docs/GATEWAY.md`](../../docs/GATEWAY.md).
This page is for whoever changes something on either side.

Two gateways exist until Node goes: this one, and the one inside the API
(`apps/api/src/gateway`). They speak the same protocol and one can take over from
the other at any time. `apps/api/test/conformance` judges both with the same
scenarios.

## In short

- Every event is one JSON text on the Redis channel `zekktris:gateway`. The
  payload is copied into the frame as it came, never decoded: half emoji, numbers
  and the order of keys stay as the apps have always got them.
- The channel is **one ordered stream**, and order is part of the contract.
  Signals travel in it too and take effect at their place.
- Redis keeps nothing for a listener that is away. An event that gets lost is a
  message somebody sees later. A lost signal is worse: somebody who was banned
  goes on reading. So publishers count, and the gateway checks the count.
- Nothing on the channel is signed. Whoever can publish to this Redis can send
  anything to anyone. It stays reachable from the server's own containers only.

## What is on the bus

```json
{"i":"5f0c…","t":"MESSAGE_CREATE","d":{…},"a":{"kind":"channel","channelId":"301","guildId":"201"},"n":17}
```

| | |
|---|---|
| `i` | who published it: a random name, new at every start |
| `t` | the event. A name the gateway doesn't know is delivered all the same |
| `d` | the payload, already as the apps get it |
| `a` | who it is for. Ids are text |
| `n` | the publisher's count of events, this one included, also of those Redis wasn't there for |

| `a.kind` | Who gets it |
|---|---|
| `user`, `users` | all devices of these people |
| `dmRecipient` | that person, while they have that DM open. For what differs from person to person, like the DM itself |
| `guild` | everyone in the server |
| `channel` | with `guildId`: who is in the server **and** sees the channel. Without: the people of the DM. With `butNot`: only those who can't see that other channel |
| `multiUser` | everyone in any of the servers, and these people, once each |
| `presence` | a change of status, once per server shared and once besides. `self` holds what somebody picked, for their own devices alone. Never log it |

An audience that a later version may add is logged, dropped and counted. A signal
without a readable audience is an error.

### Signals

Their names begin with `_zk.internal.` and no app ever gets them. They go out
**after the commit**: whoever hears one reads the database.

| Signal | `d` | What happens |
|---|---|---|
| `membership` | `op`: `guild_add` (with `viewableChannelIds`), `guild_remove`, `guild_drop`, `dm_add`, `dm_remove` | applied at once, without a question to the database. Doing it twice changes nothing. `dm_add` also goes before every message in a DM: a connection that has drifted finds its way back |
| `viewability_invalidate` | `scope` `guild` or `user` | who sees which channel is worked out anew. Each device gets `CHANNEL_DELETE` and `CHANNEL_CREATE` for the difference |
| `force_disconnect` | `userId` | all devices are closed with 4004. They may come back, and are checked again |
| `session_disconnect` | `userId` and the sign-in | the same for one sign-in |
| `dm_delivery` | the message | whether somebody is there who got it; then "delivered" is written |
| `tick` | nothing, or `last` | how far the publisher got. Every 5 s, and once as its last word |

**The rule that matters most:** an event that comes after
`viewability_invalidate` is delivered with a view at least as new as that signal.
A new forum post is announced milliseconds after its channel, and somebody who
has just lost a channel must not get its next message. So the loop that delivers
waits for the refresh, half a second at most (then it goes on with the old view,
says so in the log and catches up). Don't take the wait away, and don't let
refreshes run side by side for the same server: every shortcut that was tried
left somebody with a wrong view for good.

## When something gets lost

| | |
|---|---|
| A number is missing, or a tick says more than was heard | everybody is checked and loaded anew |
| A publisher is silent for 30 s without a last word | the same: it may have died between saving a ban and announcing it |
| The line to Redis was cut | the same, unless every publisher is heard again within 15 s and none has a gap |
| The gateway restarts | the apps come back by themselves and load everything |

"Loaded anew" is a fresh `READY` on the same connection. All apps take a second
`READY` as "forget what you have". Besides, every minute the gateway asks the
database whether any connected sign-in was ended or anybody banned, whatever the
bus said.

**Whoever publishes has to**: use one connection and one queue; count what it
drops; tick; hand over the event right after the commit and before it answers;
and say its last word when everything under way is done. `zk_core::bus::Publisher`
does the counting and ticking.

## What it reads and writes

| Where | What |
|---|---|
| Postgres, writes | `users.status`, `users.last_seen_at`, `messages.delivered_at`, and the "away" that old apps set by themselves (`chosen_status`, `chosen_status_auto`). Never a row with a new id |
| Postgres, reads | what `READY` needs, who sees what, sign-ins and bans |
| `zekktris:presence:u:<person>` | how many devices are connected, in use and away, from every gateway, refreshed every 15 s, stale after 45 s |
| `zekktris:gateway:gone` | people whose last device has been away for 45 s. The API takes them out of calls and stages, and deletes the entry |
| `zekktris:gateway:achievements` | people who connected. The API looks over their badges |
| `zekktris:gateway:stats` | numbers for the admin page |
| `zekktris:ratelimit:gateway-…` | connections per address, sign-ins per person |

It never touches `zekktris:cluster:leader`: the API's jobs run on whoever holds
it, and all of them would stop without an error. It doesn't know LiveKit.

**Migrations.** The API changes the database while the gateway runs. The gateway
waits for a lock 200 ms at a time and lets go in between, so that a migration gets
its turn (Postgres then logs "canceling statement due to lock timeout"; that is
harmless). A migration may not drop, rename or change the type of a column that
the gateway reads in the same release in which the gateway stops reading it. Make
it two releases.

## Who is online

Nobody's app decides that. The status is worked out from what the person picked
and what their devices say of themselves, on all gateways together, and written to
`users.status`. Others are told of changes only.

| A device says | It means |
|---|---|
| `{"active":true}`, or nothing at all (very old apps) | it is used, or it is in a call |
| `{"active":false,"away":true}` | it is on the screen, and nobody has touched it for some minutes |
| `{"active":false}` | nobody is there: the app is in the background, or the phone is locked |

Offline if none is used or away, whatever was picked. Online was picked: online if
one is used, else idle. Any other pick is shown as it is. To be connected alone
counts for nothing: a phone in a pocket is, for hours.

- A gateway writes its own counts **before** it reads those of the others.
- A device that closes, or says less than before, counts as it was for 10 s more, so
  that nobody sees a change from wifi to mobile or a look at another app. More
  counts at once.
- Whether somebody who has lost the connection is still in a call is decided after
  45 s. Until then their entry says so (`h`). Their status doesn't wait for it.
- A status that another process announces is never passed on. The person is worked
  out anew from the database.
- After a crash, people who stay away read as offline after a minute.

## Times and limits

| | |
|---|---|
| Sign in after connecting | within 15 s |
| Come back to a session | within 60 s. Up to 1,024 frames, 256 KB and 3 minutes are kept for it |
| A device that doesn't read | cut off when 4 MB are waiting for it |
| A person | 50 devices at once |
| `READY` | below 1 MB for an iPhone, which takes no larger message: somebody with more gets it without the read markers |
| Longest message from an app | 64 KB |
| Stopping | everyone is sent 1001 and gone within 25 s |

| Code | Meaning for the app |
|---|---|
| 1001 | the server is going away: come back |
| 4000 | something went wrong: come back and sign in |
| 4004 | signed out, banned or deleted: don't come back with this token |
| 4005 | signed in twice on one connection |
| 4008 | too fast, or too many devices |
| 4009 | nothing heard for too long |

## How it is tested

- `cargo test -p zk-gateway`, with a database for some. The files in
  `tests/vectors` were written by Node.
- `apps/api/test/conformance`: 600 scenarios from outside, against either gateway.
- `crates/zk-load`: thousands of connections, and what they cost.
