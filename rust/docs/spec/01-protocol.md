# 01. The wire protocol and one connection's life

Scope: everything between the TCP connection on `/gateway` and the moment a
session is forgotten. The HTTP upgrade and its per-address limit, the WebSocket
layer, the JSON frames, HELLO, IDENTIFY, RESUME, heartbeats, op 3, sequence
numbers and the replay buffer, every timer, every limit, every close code, and
what each app does with all of it.

Not here: who receives an event and the internal signals (spec 02), the IDENTIFY
queries and the content of READY (spec 03), the status dot (spec 04), what a
connect or a disconnect sets off elsewhere, deployment, settings and log texts
(spec 05), the tests (spec 06). [critic] marks what the review of 2026-12-22 changed
(`07-critic.md`).

**Sources.** `G/` = `apps/api/src/gateway/`, `L/` = `apps/api/src/lib/`,
`R/` = `apps/api/src/routes/`, `web` = `packages/client/src/gateway.ts`,
`ios` = `ios-native/Zekktris/Gateway.swift`,
`android` = `android-native/app/src/main/kotlin/com/zekktris/data/Gateway.kt`.
Line numbers are those of the working tree of 2026-12-22: commit `4efeece6` plus
uncommitted changes. `G/frameBudget.ts` is new and not committed; `connection.ts`,
`server.ts` and `limits.ts` have uncommitted changes. `R/` and the native
`AppStore` files were being edited: search by name there.

**Versions.** ws 8.20.0, jose 5.10.0, nanoid 5.1.11. The probes ran on Node 26.2.0;
production is `node:20-alpine` with the same ws (`ops/Dockerfile.api:20`).

**Evidence.** Everything marked [ran] was observed on the running code, the rest is
read. The probes are in `rust/probes/01-protocol/`:

| File | What it shows |
|---|---|
| `protocol-vectors.json` | **test fixture**: 63 inbound byte strings with the exact answer, limit keys, client addresses, access tokens good and bad, budget and replay-buffer cases |
| `proto.ts`, `.out` | upgrade answers, malformed input, WebSocket errors, budget, close handshake, IDENTIFY timeout |
| `limit.ts`, `.out`, `limit-notrust.out` | the 429, header precedence, the Redis call, limit keys, User-Agents |
| `life.probe.test.ts`, `life.out` | IDENTIFY, RESUME, takeover, op 3, revoked sessions, stalled reader, heartbeat lapse, shutdown; also the SQL |
| `more.probe.test.ts`, `more.out` | RESUME after every kind of close, two RESUMEs racing, per-user limit |
| `slowdb.ts`, `slowdb2.ts`, `.out` | heartbeats while the database hangs, and what ends the wait |
| `units.ts`, `.out` | budget arithmetic, edges of the replay buffer, shape of session ids |
| `webclient.ts`, `.out`, `expired.probe.test.ts`, `expired.out` | the real web client against each close code, refused tokens and a token that runs out |
| `ios*.swift`, `ios.out`, `iosserver2.log`, `rawserver.log` | URLSession's message limit, its headers, how it reports and sends closes |
| `caddy.sh`, `caddy.out` | what the bundled Caddy forwards and returns, both `EDGE_PROXY` modes |
| `ports.sh`, `ports.out` | how many connections one Caddy can open to one address |
| `hidden/` | heartbeats of the web client in a hidden Chrome tab, with a 40 s and a 75 s limit |

**Words.**

- *Sign-in session*: a row of table `sessions`, the `sid` of an access token. Weeks long.
- *Gateway session*, or just *session*: what READY names in `session_id`. It has a
  sequence counter, a replay buffer and a snapshot, and can outlive its socket.
- *Live*: a session with an open socket. *Ghost*: a session whose socket is gone and
  which is kept for RESUME (Node: `detached`).
- *Handshake*: the handling of one IDENTIFY or one RESUME.

---

## 1. The short version

1. Only `GET /gateway` with an `Upgrade` header is served. Before the WebSocket
   handshake each client address is counted: 120 a minute, then HTTP 429.
2. The server speaks first: HELLO, at once. An app that gets none waits without a time
   limit.
3. Frames are JSON in unfragmented text messages. No compression, no subprotocol.
4. The client sends IDENTIFY, or RESUME if it has a session. The handshake asks the
   database, so it must run **beside** the reading of the socket: heartbeats keep
   being answered while it waits.
5. IDENTIFY ends in READY, in INVALID_SESSION plus close 4004, or in a bare close.
   **INVALID_SESSION after an IDENTIFY makes the web and desktop app stop for good**,
   until the page is reloaded. Send it only when the token, the sign-in session or the
   account is really refused. A database error is a bare close, 4000.
6. Every DISPATCH carries `s`, counting from 1 in each session, and goes into a replay
   buffer whether or not a socket is attached.
7. Any end of a socket leaves a ghost for 60 s. RESUME brings it back: missed frames
   with their old numbers, then RESUMED.
8. RESUME also takes a session away from a socket that still looks alive. The app
   notices a dead line after 10 s, the server only after 40 to 50 s, so this is the
   normal case on phones.
9. A socket may send 60 frames a second, 120 at once. A socket that doesn't read is cut
   when 4 MiB wait for it.
10. No app looks at the close code. All reconnect after 1 to 1.5 s, doubling to 30 s.

---

## 2. Opening the socket

### 2.1 Checks in order

G/server.ts:384-428. Only requests that carry both `Connection: … upgrade …` and an
`Upgrade` header get here. Header names and the word `upgrade` are matched without
case, and `Connection: keep-alive, Upgrade` is fine [ran].

| # | Check | If it fails [ran, but for 3] |
|---|---|---|
| 1 | the request target up to the first `?` is exactly `/gateway` | TCP connection closed without any answer. That includes `/gateway/`, `/GATEWAY`, `/%67ateway` and `http://host/gateway`. Not counted by the limit |
| 2 | per-address limit (2.4) | 429 (2.2) |
| 3 | the service is not shutting down | TCP connection closed without an answer |
| 4 | method is `GET` | 405, body `Invalid HTTP method` |
| 5 | `Upgrade` is `websocket`, any case, nothing else in the header | 400, `Invalid Upgrade header` |
| 6 | `Sec-WebSocket-Key` matches `^[+/0-9A-Za-z]{22}==$` | 400, `Missing or invalid Sec-WebSocket-Key header` |
| 7 | `Sec-WebSocket-Version` is 13 or 8 | 400, `Missing or invalid Sec-WebSocket-Version header`, plus `Sec-WebSocket-Version: 13, 8` |
| 8 | `Sec-WebSocket-Protocol`, if sent, is a valid list | 400, `Invalid Sec-WebSocket-Protocol header` |

- Requests refused by checks 4 to 8 have already been counted by the limit [ran].
- `Origin` is not checked and must not be: the credential is the token in the first
  frame, not a cookie, and the native apps send no origin.
- Cookies, `Authorization` and the query string are ignored.
- A plain `GET /gateway` without an upgrade reaches the REST app and gets its 404 JSON
  [ran]. Nothing depends on it.
- Nothing tests `/gateway` from outside: no health check, no script.

Rust may answer 404 for a wrong path and may refuse version 8 (no app uses it). Two answers
are new: 426 for a plain `GET /gateway` and 503 when the service is full (spec 05, 9.6 and
10.2). To an app every answer but 101 is the same: it tries again later.

### 2.2 The answers, byte for byte [ran]

Success. The first offered subprotocol, if any, would be echoed as
`Sec-WebSocket-Protocol`; no app offers one. An offered `permessage-deflate` is ignored.

```
HTTP/1.1 101 Switching Protocols\r\n
Upgrade: websocket\r\n
Connection: Upgrade\r\n
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n
\r\n
```

(The accept value is the one for key `dGhlIHNhbXBsZSBub25jZQ==`.)

Over the limit (G/server.ts:411-415). The number is
`max(1, ceil(retry_after_ms / 1000))`. Then the server closes.

```
HTTP/1.1 429 Too Many Requests\r\n
Retry-After: 60\r\n
Connection: close\r\n
Content-Length: 0\r\n
\r\n
```

The 400s and the 405 have the headers `Connection: close`, `Content-Type: text/html`,
`Content-Length`, then the body text.

### 2.3 The client's address

L/request.ts:34-56, 73-81. All cases [ran], also as `clientIp` in the vectors.

```
if TRUST_PROXY is "true" or "1":
    v = X-Real-IP, trimmed                             if not empty: return v
    v = X-Forwarded-For, the part after the LAST comma, trimmed
                                                       if not empty: return v
return the TCP peer's address
```

- Several lines of one header are first joined with `, `.
- Never the leftmost X-Forwarded-For entry: the client writes that one itself.
- `X-Forwarded-For: 1.1.1.1, 2.2.2.2,` ends in an empty part, so the peer is used.
- With `TRUST_PROXY` off, both headers are ignored.
- Node uses the header text as it is. **Rust should use it only if it parses as an
  address, and the peer otherwise.**
- `Cf-Connecting-Ip` is never read here. Caddy reads it (2.6).
- Node listens on `0.0.0.0`, so a peer is plain IPv4. If Rust listens on `[::]`, turn a
  peer `::ffff:a.b.c.d` into `a.b.c.d` first.

An unknown address (peer already gone) is not limited.

### 2.4 The limit key and the limiter

**Key** (L/request.ts:90-104). One IPv6 customer owns a whole /64, so IPv6 counts per /64:

```
contains '.', or is not IPv6        -> the text as given (IPv4, ::ffff:203.0.113.7, 64:ff9b::1.2.3.4)
first 5 groups 0 and the 6th ffff   -> the text as given (::ffff:cb00:7107 is one IPv4 client)
otherwise                           -> the first 4 groups, lower-case hex without leading zeros,
                                       joined by ':', then "::/64"
```

`2001:0DB8:0001:0002:FFFF::9` gives `2001:db8:1:2::/64`, `2001:db8::5` gives
`2001:db8:0:0::/64`, `::1` gives `0:0:0:0::/64`. 16 cases are in the vectors
(`limitKeys`).

**Two limits**, both per 60 s (G/limits.ts:29-52):

| Redis key | Limit | Counted |
|---|---|---|
| `zekktris:ratelimit:gateway-connect-ip:<key>` | `GATEWAY_CONNECTS_PER_MINUTE_PER_IP`, default 120 | each upgrade with the right path |
| `zekktris:ratelimit:gateway-identify-user:<user id>` | `GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER`, default 60 | each IDENTIFY and each RESUME whose token is valid, together |

A limit of 0 switches that limit off without a Redis call. An empty setting means the
default; anything but a whole number from 0 stops the start (env.ts:311-326).

**Algorithm** (L/rateLimit.ts:57-63, 141-158): a fixed window that starts with the first
hit. One atomic script, one key, one argument, the window in ms:

```lua
local c = redis.call('INCR', KEYS[1])
if c == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return {c, redis.call('PTTL', KEYS[1])}
```

`EVAL <script> 1 zekktris:ratelimit:gateway-connect-ip:203.0.113.7 60000`

- `c > limit`: refused. Retry after `PTTL` ms, or the whole window if `PTTL` is 0 or
  negative.
- The counter keeps rising while refused, but the window doesn't move.
- **Any Redis error lets the request through**: error reply, no connection, or no answer
  within 1000 ms (L/rateLimit.ts:84-89, 145-157). Commands fail at once while Redis is
  disconnected; nothing is queued. A Redis fault must never lock everyone out.

Keep names, window and script: old Node replicas and the gateway then share one budget
during the switch. (Without `REDIS_URL` Node counts in memory, per process. The gateway
always has Redis.)

If a limit is hit the app just backs off. The defaults must survive a household behind
one address and every tab reconnecting after a deploy (env.ts:299-326).

### 2.5 After the 101

HELLO goes out in the same step as the 101 (G/server.ts:492, G/connection.ts:184-185).
Bytes that arrived behind the request, before the 101, are the first WebSocket bytes:
hand them on [ran]. Set `TCP_NODELAY`; ws does.

An unfinished request must not hold a connection for long. Node allows 60 s for the
headers and 16 KiB of them.

### 2.6 Behind Caddy

`ops/Caddyfile:223-235` proxies the path `/gateway` with `header_up X-Real-IP {client_ip}`;
compose sets `TRUST_PROXY: "true"` (docker-compose.yml:224). What arrives, by mode [ran,
Caddy 2.11.4]:

| `EDGE_PROXY` | `X-Real-Ip` | `X-Forwarded-For` |
|---|---|---|
| `none` (default) | the TCP peer. A client's own `X-Real-IP`, `X-Forwarded-For`, `Cf-Connecting-Ip` change nothing | the TCP peer |
| `cloudflare`, peer in Cloudflare's ranges or 172.16.0.0/12 | the value of `Cf-Connecting-Ip` | what the client sent, then `, ` and the peer |

- In `cloudflare` mode the last X-Forwarded-For entry is the tunnel's own address, the
  same for everybody. Reading X-Real-IP first is what makes the limit work there.
- With `TRUST_PROXY` off, or with X-Real-IP lost on the way in `cloudflare` mode, everybody
  shares one key and the 121st connect of a minute locks everyone out. Log it when a
  private address reaches the limit.
- The request reaches us as HTTP/1.1 with `Connection: Upgrade`, `Upgrade: websocket`,
  the original `Host`, and the client's `Sec-Websocket-Extensions`.
- Close codes, reasons and a cut TCP connection pass through unchanged. The 429 passes
  with its `Retry-After`. If we close without an answer, the client gets 502.
- Caddy compares paths without case, so `/GATEWAY` arrives as such.

**One upstream port is not enough.** Caddy opens one TCP connection to us per app, and Linux
allows one container only as many connections to one address and port as it has local ports:
28,232. With the range cut to 100 ports the 101st app got 502 [ran, `ports.out`]. Spec 05,
10.3 therefore uses four ports. The limits and sessions here must be shared by all of them:
an app that comes back may land on another port.

After a restart everybody connects within half a second (14.3). Use a listen backlog of
4096 or more.

---

## 3. The WebSocket layer

Settings (G/server.ts:111-123): message limit 65,536 bytes, automatic pong off, no
compression, UTF-8 checked, 30 s for the close handshake.

### 3.1 What ws refuses [ran]

The close frame has **no reason text**, and the server ends its side of the TCP
connection right after it. What the client sends afterwards is thrown away.

| Input | Close |
|---|---|
| unmasked frame; any reserved bit set (RSV1 too: no compression); opcode 3 to 7 or 11 to 15; continuation without a start; new text or binary inside a split message; split ping, pong or close; control frame over 125 bytes; close frame with 1 byte, or with a code outside 1000-1003, 1007-1014, 3000-4999 | 1002 |
| text message, or close reason, that is not valid UTF-8 | 1007 |
| message over 65,536 bytes, all fragments together | 1009 |

- Exactly 65,536 bytes is accepted, 65,537 is not.
- The length in the header is enough for 1009; the payload needn't arrive.
- **iOS sends close code 1006** when it gives up on a dead line [ran]. That is not
  allowed on the wire and gets 1002. It is an ordinary close: the session stays
  resumable, and the app resumes a second later.

### 3.2 Text, binary, fragments

- Text and binary messages are handled alike: the bytes are read as UTF-8 JSON
  (G/server.ts:462). In a binary message invalid UTF-8 becomes U+FFFD instead of an error
  [ran]. No app sends binary.
- Fragments are joined; control frames in between are answered at once [ran]. No app
  sends fragments.
- **We send only text, one JSON object per message, never fragmented.** Android ignores
  binary messages (android:174) and the web app can't read them.

### 3.3 Ping and pong

- A ping is answered with a pong with the same payload (G/server.ts:471-474).
- While a pong still waits in the write queue, further pings share it and are not
  answered (G/connection.ts:535-547). RFC 6455 allows answering only the latest; Node
  answers the first. Either is fine.
- The server never sends pings. Pongs that arrive are ignored.
- Both cost budget (12.1). No app sends pings today.

### 3.4 Closing

**We close** (G/connection.ts:577-587). In this order: mark closed, stop the timers, queue
the close frame behind whatever still waits, turn the session into a ghost (11). From
then on **ignore everything the client sends** (G/server.ts:455). When its close frame
arrives, or after 30 s, drop the TCP connection [ran: 30 s].

**The client closes.** Echo its code and reason (an empty close frame gets an empty one),
then close TCP [ran]. A connection cut without a close frame is simply gone.

**We cut** (`terminate`, only for a stalled reader, 12.2): no close frame, TCP closed at
once, the queue thrown away.

In Node a session becomes a ghost only when TCP is closed, if the client closed or ws
refused a frame. Rust should do it as soon as it knows; nobody can tell.

---

## 4. Frames

```
{"op":<int>,"t":<event name>,"d":<payload>,"s":<int>}
```

`t` and `s` only on op 0. Fields that don't apply are left out, not `null`.

| op | Name | Direction |
|---|---|---|
| 0 | DISPATCH | server |
| 1 | HEARTBEAT | client |
| 2 | IDENTIFY | client |
| 3 | PRESENCE_UPDATE | client |
| 4 | RESUME | client |
| 5 | RECONNECT | never sent. Only Android would react; web [ran] and iOS ignore it |
| 6 | INVALID_SESSION | server |
| 7 | HELLO | server |
| 8 | HEARTBEAT_ACK | server |

### 4.1 Reading a client frame

G/server.ts:514-559. All [ran]; `inbound` in the vectors.

1. Parse as JSON. Not JSON, not an object, or `op` missing or not a number: close 4000
   `malformed frame`.
2. Op 1, 2, 3, 4 as below. Any other number: close 4000 `unsupported op <n>`.

What Node's parser accepts and a Rust parser may not:

| Input | Node |
|---|---|
| keys in any order. **iOS's order changes from run to run**, `d` often comes before `op` [ran] | fine |
| unknown keys anywhere | ignored |
| the same key twice | the last one counts. serde's derived structs answer "duplicate field" |
| `{"op":1.0}`, `{"op":1e0}` | op 1. A `u8` field refuses them |
| `"\ud800"`, `1e999`, 300 nested arrays inside `d` | fine. `serde_json::Value` refuses all three |
| `\/` in a string (iOS writes it) | `/` |
| white space around it (space, tab, CR, LF) | fine |
| byte order mark, trailing comma, `NaN`, trailing NUL | malformed |

Keep `d` as raw text (`&RawValue`) and parse it only once `op` is known. That settles the
surrogates, the big number and the nesting. No app repeats a key or writes `op` as a float,
so refusing those with `malformed frame` is fine too.

### 4.2 What clients send

```
{"op":1,"d":{"seq":12}}
{"op":1,"d":{"seq":null}}
{"op":2,"d":{"token":"<jwt>","properties":{"os":"mac","browser":"chrome","device":"web"},"presence":{"active":true}}}
{"op":3,"d":{"active":false}}
{"op":4,"d":{"token":"<jwt>","session_id":"MysFT3DAh6GYXYV8qyq0R","seq":8,"presence":{"active":true}}}
```

- `presence` is left out by older apps, and until the app has reported once.
- `properties` is not used by Node. `os`, `browser`, `device`: web `mac`/`windows`/`linux`/
  `android`/`ios`/`unknown`, `chrome`/`firefox`/`edge`/`safari`/`unknown`, `web` (the desktop
  app sends the same as Chrome); iOS `iOS`, `Zekktris-iOS`, `ios`; Android `Android`,
  `Zekktris-Android`, `android`.
- All fields are untrusted: any of them can be missing or of another type.

### 4.3 What the server sends, byte for byte [ran]

| Frame | JSON | On the wire |
|---|---|---|
| HELLO | `{"op":7,"d":{"heartbeat_interval":30000}}` | `81297b226f70223a372c2264223a7b226865617274626561745f696e74657276616c223a33303030307d7d` |
| HEARTBEAT_ACK | `{"op":8}` | `81087b226f70223a387d` |
| INVALID_SESSION | `{"op":6,"d":{"resumable":false}}` | `81207b226f70223a362c2264223a7b22726573756d61626c65223a66616c73657d7d` |
| RESUMED | `{"op":0,"t":"RESUMED","d":{"session_id":"MysFT3DAh6GYXYV8qyq0R"},"s":11}` | |

`resumable` is always `false`. No app reads it.

READY of an account with nothing, 1,060 bytes. This is also the order of the 35 fields
of `user`:

```
{"op":0,"t":"READY","d":{"session_id":"Ttc_UKDdS5mJ6hBBl1RWt","user":{"id":"393744980365021184","email":"u-393744980365021184@test.local","emailVerified":false,"username":"u_393744980365021184","displayName":"Seed User","avatarUrl":null,"bannerUrl":null,"bio":null,"avatarDecoration":null,"status":"online","chosenStatus":"online","effectiveStatus":"offline","customStatus":null,"customStatusEmoji":null,"customStatusExpiresAt":null,"isAdmin":false,"isModerator":false,"locale":"en-US","guildOrder":null,"guildFolders":[],"dmReadReceiptsEnabled":true,"achievementsPublic":true,"notifyAchievements":true,"notifyReactions":true,"allowDmsFromServerMembers":false,"publicKey":null,"tagLabel":null,"tagColor":null,"staffColor":null,"staffGlow":false,"showSubscriptionTier":true,"dateOfBirth":null,"canChangeDob":false,"createdAt":"2026-12-22T12:41:58.776Z","updatedAt":"2026-12-22T12:41:58.776Z"},"guilds":[],"private_channels":[],"read_state":[],"voice_states":[],"features":{"presence_activity":true,"zekk_pet":true,"poke_state":true,"send_attempts":true}},"s":1}
```

The lists, from a fuller account:

```
"guilds":[{"id":"393742604233084928"}]
"private_channels":[{"id":"393742604312776704"}]
"read_state":[{"channelId":"393742604279222272","lastMessageId":"1234567890123456789","mentionCount":3},{"channelId":"393742604312776704","lastMessageId":null,"mentionCount":0}]
"voice_states":[{"userId":"393742604216307712","channelId":"393742604295999488","guildId":"393742604233084928","sessionId":"vs-1","selfMute":true,"selfDeaf":false}]
```

Right behind READY and RESUMED the device gets its own status (spec 04, section 8):

```
{"op":0,"t":"PRESENCE_UPDATE","d":{"user_id":"393742604098867200","status":"online","guild_id":"393742604233084928"},"s":2}
{"op":0,"t":"PRESENCE_UPDATE","d":{"user_id":"393742604098867200","status":"online","guild_id":null,"chosen_status":"online"},"s":3}
```

### 4.4 JSON text

Written by `JSON.stringify`; `serde_json` agrees except where noted.

- No white space. Keys in the order shown. No app depends on the order.
- Ids and permission bits are decimal strings. A key whose value is `undefined` is
  dropped, `null` is written.
- Escapes: `\"` `\\` `\b` `\f` `\n` `\r` `\t`, other control characters as `\u001f` with
  lower-case hex. Everything else is raw UTF-8, including `/`, `<`, U+007F, U+2028 [ran].
- A lone UTF-16 surrogate is written as `\ud83d`. JavaScript code that cuts strings can
  produce one, and **`serde_json` refuses it when it parses into a `String`**. So splice
  event payloads from the bus as raw text, never parse and rebuild them (spec 02).
- Times: `Date.toISOString()`, always `YYYY-MM-DDTHH:MM:SS.mmmZ`. Postgres microseconds
  are cut, not rounded: `…00.123999` gives `…00.123Z` [ran].
- Numbers in the frames we build ourselves are integers. If a float ever appears:
  JavaScript writes `1`, not `1.0`, and `1e+21`, not `1e21`.

---

## 5. States, timers, order

### 5.1 States of a socket

| State | Heartbeat, ping | op 3 | IDENTIFY, RESUME | Other op | Events |
|---|---|---|---|---|---|
| waiting (HELLO sent) | answered | ignored | start the handshake | close 4000 | none |
| handshake running | answered | ignored | close 4005 `already authenticated` | close 4000 | none |
| live | answered | applied | close 4005 `already authenticated` | close 4000 | delivered |
| closing (we sent close) | ignored | ignored | ignored | ignored | buffered |

- One handshake per socket at a time, and none after one succeeded (G/server.ts:534-546,
  G/connection.ts:221-231). A refused RESUME goes back to *waiting*.
- A close or a cut during a handshake: the handshake's result is thrown away. It must not
  register anything, and a RESUME must not touch the old session (G/server.ts:686, 948).

### 5.2 Every timer

| Timer | Length | Starts | Ends in |
|---|---|---|---|
| IDENTIFY timeout | 15,000 ms | HELLO. **Not** restarted by a refused RESUME | close 4009 `IDENTIFY not received in time`, unless a handshake has succeeded by then [ran: 15,004 ms] |
| Heartbeat check | every 10,000 ms from HELLO on | HELLO | close 4009 `heartbeat lapsed` when the last heartbeat (or the connect) is **more than** 40,000 ms ago. So 40 to 50 s after the last one [ran: 48,975 ms] |
| op 3 spacing | 2,000 ms | an applied change | the held value is applied (9) |
| Close handshake | 30,000 ms | our close | TCP dropped |
| Ghost | 60,000 ms | end of the socket; each new end starts a new 60 s | session forgotten |
| Replay buffer age | 180,000 ms | per frame | frame dropped, checked when a frame is added |
| Limit windows | 60,000 ms | first hit | |
| Redis answer | 1,000 ms (limits) | | request let through |
| Close grace | 5,000 ms | one of a person's sockets ends | presence (spec 04) |
| Voice grace | 45,000 ms, up to 40 repeats | the last socket of a person ends | voice clean-up (spec 05) |

Values: G/types.ts:116-130, G/resume.ts:29-51, G/connection.ts:184-211, G/server.ts:80,
190-195; the 30 s are the default of ws (`CLOSE_TIMEOUT`).

The heartbeat check runs before IDENTIFY too, but 15 s come first. It ticks every 10 s
rather than every 30 so that a dead client is found after at most 50 s instead of 70
(G/connection.ts:195-210). In Rust use a monotonic clock, and one timer wheel instead of a
timer per socket. **Never close before 40 s, always by 50 s**; exactly 40 s would be
stricter than today.

### 5.3 What must happen in one step

Node runs each of these without giving way to anything else. In Rust no event may be
delivered to the session between the parts:

1. **READY is queued and the session is indexed** (G/server.ts:723-758). READY has `s` 1;
   an event queued earlier would break the numbers, an event between the two would be lost.
2. **The whole RESUME swap**, from looking up the old session to dropping it (8.2).
3. **A frame gets its number, enters the buffer and is queued on the socket**, in that
   order, so numbers rise on the wire without exception.
4. **A socket's end turns the session into a ghost.** No frame may see "no socket, not a
   ghost".
5. **A refused RESUME frees the handshake slot before INVALID_SESSION is written.** The app
   answers within microseconds with IDENTIFY; if the slot is still taken, it gets 4005.

One way to get 1 to 4 for free: divide people over workers by user id, let one task per
worker own all sessions of its people (live and ghosts) and take events, socket ends and
finished handshakes from one queue.

Each socket has one outgoing FIFO. Acks, pongs and the close frame wait in it like
everything else; don't let them overtake (12.2 says why).

---

## 6. HEARTBEAT

`{"op":1,…}`: note the time, then send `{"op":8}` (G/server.ts:1055-1058). Node doesn't look
at `d`. Section 10.3 has a use for `d.seq`; whatever else is in there must change nothing.

- **Answered in every state**, before IDENTIFY and while the database is being asked. The
  web app sends its first one within 2 s of HELLO and again whenever its window gets the
  focus. Every app drops a socket whose ack takes more than 10 s, so an unanswered
  heartbeat during a slow IDENTIFY becomes a reconnect loop. With a database that never
  answered, acks still came back within a few ms [ran].
- **Shared.** While an ack is still in the write queue, further heartbeats get none of
  their own; every app takes any ack that arrives after its heartbeat
  (G/connection.ts:506-528). A client that heartbeats without reading would otherwise pile
  up acks. In Rust: a flag set when an ack is queued, cleared when it has been written to
  the socket.

---

## 7. IDENTIFY

G/server.ts:563-857. *Refuse(reason)* means: send INVALID_SESSION, then close 4004 with
the reason, then ignore everything.

| # | Step | If it fails |
|---|---|---|
| 1 | `d.token` is a non-empty string | refuse `missing token` |
| 2 | the token is valid (7.1) | refuse `invalid token` |
| 3 | the per-user limit (2.4) | close 4008 `rate limited`. **No INVALID_SESSION** |
| 4 | the sign-in session exists and has no `revoked_at` | refuse `session revoked` |
| 5 | load the account and the snapshot (spec 03) | |
| 6 | the account row exists | refuse `user not found` |
| 7 | not banned, not deleted (7.2) | refuse `account unavailable` |
| 8 | the socket is still open | stop, leave nothing behind |
| 9 | new session: id, counter 0, empty buffer, snapshot, activity | |
| 10 | read `voice_states` for READY (spec 03) | |
| 11 | READY, `s` 1, and index the session, in one step (5.3) | |
| 12 | what a connect sets off (specs 04 and 05) | |

- **Any database error or other failure on the way: close 4000 `internal error`, no
  INVALID_SESSION** (G/server.ts:462-468) [ran]. Unreachable Postgres took 10 s to fail.
- Every IDENTIFY must end in READY, a refusal or a close. No app has a time limit for
  READY; as long as acks come it waits forever.
- The limit comes after the token check, so nobody can use up someone else's budget, and
  before any query.
- `session_id` is 21 characters of `A-Za-z0-9_-` from a secure random source (nanoid).
  Apps treat it as opaque text.
- What the session keeps for spec 04: `active` = `d.presence.active` if that is a boolean,
  else true; `reports_activity` = whether it was one; `legacy_auto_away` from the
  User-Agent (7.3); and whether a RESUME was tried on this socket before.
- It also keeps the token's `sid`, for closing the sockets of one browser (13).

SQL of step 4 as sent [ran]:

```sql
select "revoked_at" from "sessions" where "sessions"."id" = $1 limit $2   -- sid, 1
```

`expires_at` is not looked at, nor whether the row belongs to the token's user: the token
is signed.

### 7.1 The access token

`apps/api/src/auth/tokens.ts:30-90`, jose 5.10.0. 20 tokens with results are in the
vectors (`jwt`).

- Compact JWT. Header `alg` must be `HS256`; `typ` is not looked at; an unknown `crit`
  entry refuses. The key is the text of `JWT_SECRET` as UTF-8, not decoded.
- `iss` = `zekktris`. `aud` = `zekktris-web`, or a list containing it.
- `exp`: refused when `exp <= now` (whole seconds, now rounded down). **No leeway.**
- `nbf`, if present: refused when `nbf > now`. `iat`, if present, must be a number; a
  future one is accepted.
- `sub` (user id) and `sid` (sign-in session id) must be strings of decimal digits.

The audience matters: the same key signs 30-day "intent" tokens (`aud`
`zekktris-intents`) for Siri and widgets, and those must never open a gateway session.

`{"alg":"HS256","typ":"JWT"}.{"sid":"393742604375691264","sub":"393742604098867200","iat":1797942752,"exp":1797943652,"iss":"zekktris","aud":"zekktris-web"}`

### 7.2 Banned or deleted

`services/instanceBans.ts:36-42`:

```
banned  =  banned_at is set  and  (banned_until is null  or  banned_until > now)
refused =  banned  or  deleted_at is set
```

A timed ban that has run out is no ban, even before the hourly clean-up clears it.

### 7.3 Old apps, by User-Agent

L/legacyClients.ts:21-25, read from the upgrade request. `legacy_auto_away` is **false** for

- `^(ktor-client|okhttp/)`, any case, or
- `^Mozilla/` (this case) and no match of `\bElectron/`

and true for everything else, a missing header included. Cases in the vectors
(`legacyAutoAway`). Used by spec 04, section 5.

---

## 8. RESUME

G/server.ts:881-1024.

### 8.1 Before the swap

| # | Step | If it fails |
|---|---|---|
| 1 | note "a RESUME was tried on this socket" (spec 04) | |
| 2 | `token` a non-empty string, `session_id` a string, `seq` a number | INVALID_SESSION, **socket stays open**, no budget used |
| 3 | the token is valid | refuse `invalid token` (INVALID_SESSION, close 4004) |
| 4 | the per-user limit, shared with IDENTIFY | close 4008 `rate limited`, no INVALID_SESSION |
| 5 | sign-in session not revoked | refuse `session revoked` |
| 6 | account exists; not banned or deleted | refuse `user not found` / `account unavailable` |
| 7 | the new socket is still open | stop; the old session is untouched, its 60 s go on |
| 8 | the swap (8.2) | INVALID_SESSION, **socket stays open** |

```sql
select "revoked_at" from "sessions" where "sessions"."id" = $1 limit $2
select "banned_at", "banned_until", "deleted_at" from "users" where "users"."id" = $1 limit $2
```

A database error: close 4000 `internal error` [ran]. After step 2 or 8 the app sends
IDENTIFY on the same socket and gets a new session [ran].

**Refusals at 3, 5 and 6 must close, and nothing that arrives after them may be answered.**
The web app reacts to INVALID_SESSION by sending IDENTIFY at once, with the same expired
token. If that is answered with a second INVALID_SESSION, the app stops for good. If it
is ignored and the socket closes, the app comes back after one or two seconds, and a visible
page has usually fetched a new token by then. Both [ran] with the real client
(`webclient.out`, B and C). It happens whenever a page that was asleep for longer than a
token lives, 15 minutes, wakes up.

### 8.2 The swap, one step

```
old = ghosts[session_id]
if none:
    old = the live session of this user with that session_id, if can_resume(old, seq)
    if some: take it over (8.3)
if none, or old.user != user, or not can_resume(old, seq):
    free the handshake slot, send INVALID_SESSION, stop

new socket takes over from old: session_id, counter, buffer, snapshot, active,
                                reports_activity
auth session id = sid of the token just used
legacy_auto_away = from the new request's User-Agent
if d.presence.active is a boolean: active = it, reports_activity = true
send every buffered frame with s > seq, unchanged, in order
(send the status changes missed, if presence is kept out of the buffer: spec 04, 16.4 c)
send {"op":0,"t":"RESUMED","d":{"session_id":"…"},"s":<next>}
index the new socket (cancels the ghost's timer and any pending voice clean-up)
drop the old one
```

Then, outside the step: presence recompute and the last-seen stamp (spec 04).

- The number test comes **before** a takeover, so a request that can't be served leaves
  the old socket alone (G/server.ts:955-972) [ran].
- Someone else's `session_id` is refused and changes nothing for its owner [ran]. Looking
  sessions up by user and id together gives the same answers.
- The frames were filtered by permission when they were buffered; don't filter again.
- `session_id` stays the same over any number of RESUMEs. RESUMED repeats it.
- The user keeps counting as connected throughout: no disconnect is reported for the old
  socket, one connect for the new (G/registry.ts:267-286).
- If the new socket dies in the middle, the session is a ghost again with everything
  still in the buffer; the next RESUME gets it. Never drop frames because they were
  "sent".

`can_resume(seq)` is in 10.2. `seq` is compared as a number: Node takes `1.5` and replays
from 2 [ran]; apps only send integers they got from us. Negative or huge: refused.

### 8.3 Taking a session from a live socket

The normal case on phones (Wi-Fi to mobile, a suspended app): nobody closed the old
socket and the server hasn't noticed yet.

The old socket gets close 4000 `resumed on a new connection` [ran] and follows 3.4. It is
marked first, so its end creates no ghost and reports no disconnect.

- If the browser closes the old socket and opens the new one at once, close and RESUME can
  arrive in either order. Both must work [ran].
- Two RESUMEs for one session at the same time: the second takes the session from the
  first. Exactly one socket ends up live, and it has every frame [ran].

---

## 9. Op 3

`{"op":3,"d":{"active":<bool>}}` (G/server.ts:1035-1044, G/connection.ts:330-357). Full
rules and the reason in spec 04, section 7.

- Before READY, or with `active` missing or not a boolean: ignored, socket stays open
  [ran].
- `reports_activity` becomes true.
- A value waiting: replace it (even by the current value). Otherwise, equal to the current
  value: ignored. Otherwise, last change 2,000 ms ago or more: apply now. Otherwise hold it
  until the 2,000 ms are over; if it then equals the current value, nothing happens.
- Held values die with the socket. A resumed socket starts with a fresh window.

false, true, false, true within 150 ms gave two changes, 2.0 s apart: idle, then online
[ran].

---

## 10. Sequence numbers and the replay buffer

### 10.1 Numbers

- One counter per session, starting at 0; each DISPATCH takes the next number. READY has
  1. HELLO, acks and INVALID_SESSION have none and don't enter the buffer.
- READY, RESUMED and the `CHANNEL_CREATE`/`CHANNEL_DELETE` of a permission change count
  like any event.
- The number is added at the end of the JSON: everything before `,"s":N}` is the same for
  all recipients (G/connection.ts:488-504).
- The counter goes on while the session is a ghost.
- Apps store the last `s` they saw and send it back. They don't check for holes.

### 10.2 Node's buffer

G/resume.ts. A list of (number, finished JSON text, time). Adding a frame then drops from
the front, in this order:

1. frames older than 180,000 ms (strictly);
2. frames beyond the newest 1,024;
3. frames while the total is over 262,144, but never the newest one. "Total" counts
   JavaScript string length, so UTF-16 units, not bytes.

```
can_resume(seq) = seq <= counter
                  and (seq == counter  or  (buffer not empty and seq >= first_number - 1))
```

Cases in the vectors (`replay`).

### 10.3 What to build

Keep the promises, not the storage. What a RESUME can rely on: up to 60 s after the
socket ended, everything it missed, unless that was more than 1,024 frames or 256 KiB.
Keeping more is allowed, less isn't. (Spec 06, G7 and G8 pin Node's exact limits; loosen
those two if you keep more.)

- **Store the shared bytes once.** Node keeps a complete text per recipient, because the
  number is inside it. Keep a reference to the event's bytes plus the number and add
  `,"s":N}` when writing. In a guild with 10,000 people online that is the difference
  between 10,000 copies of a message and one.
- **Don't store READY.** In Node it is the first frame in the buffer and stays there until an
  event arrives more than three minutes later; for a big account that is hundreds of KB,
  held for as long as the account is quiet. An app that didn't get READY doesn't know the
  session id, so nobody can ask for it.
- **Don't store RESUMED** either. A replayed one only makes the phones reload once more.
- **Presence frames** should stay out too (spec 04, 16.4). [critic] Only together with the
  list of missed status changes that 8.2 sends before RESUMED. Left out without it, a phone
  that was away for 30 s shows old dots until each person changes again.
- So numbers in the buffer have holes, and "first number minus one" no longer works.
  Remember `lost`, the highest number a client must already have, or it can't resume:

  ```
  sending READY number n                    ->  lost = n      (the first: 1)
  a stored frame n is dropped by a limit    ->  lost = n
  RESUMED or a presence frame is left out   ->  no change

  can_resume(seq) = lost <= seq <= counter
  ```

  That gives Node's answers for every number an app can send. A second READY, sent to make
  apps reload (spec 02, 12.3), falls under the first line: who missed it must IDENTIFY.
- **Let heartbeats empty the buffer.** Every app puts the last number it got into `d.seq` of
  its heartbeat (web:583, ios:407, android:345), and its RESUME never asks for less. So on a
  heartbeat with a whole number `n` and `lost < n <= counter`: drop every frame up to `n` and
  set `lost = n`. A live session then keeps about half a minute of events instead of three
  minutes, and a quiet one keeps nothing. Node doesn't do this.
- Frames older than 150 s can go in any case. A missed frame is asked for at most 110 s after
  it was sent, 50 s until the server notices the dead socket and 60 s as a ghost; 145 s with
  the longer patience of open question 3.

---

## 11. When a socket ends

G/registry.ts:127-230. Any end counts the same: close by either side with any code, a
refused frame, a cut line, our own cut. [ran] for 1000, 1009, 4000, 4004, 4008 and a TCP
reset: RESUME worked after each.

| The socket ends | What is left |
|---|---|
| before IDENTIFY, or while a handshake runs | nothing. An old session a RESUME was asking for stays as it was |
| after READY or RESUMED was queued | a ghost for 60 s |
| because its session was taken over | nothing; the session lives on |

A ghost:

- receives events like a live session: number, buffer, no write. Signals change its
  snapshot too (spec 02);
- does not count as connected (spec 04 holds the person online for a while, by other
  means);
- keeps `session_id`, counter, buffer, snapshot, `active`, `reports_activity`,
  `legacy_auto_away`;
- ends by RESUME, after 60 s, or when the service stops. Ending by time reports nothing,
  except for old apps (spec 04, 5);
- there is at most one per `session_id`.

**Even after 4004.** Changing the password closes all of a person's sockets; the devices
that are still signed in come back with RESUME and miss nothing [ran]. RESUME checks the
sign-in session again, so the others can't.

**The cap.** Node keeps at most 20,000 ghosts and drops the oldest above that
(G/resume.ts:51, G/registry.ts:183-186). With 50,000 people a proxy restart would throw
away 30,000 sessions and turn cheap RESUMEs into full IDENTIFYs. Make the cap a setting,
by memory, or at least as large as the expected number of people.

**Events reported to specs 04 and 05**, from inside the step that changes the state:

| Event | When |
|---|---|
| connected(user) | READY or RESUMED queued |
| last socket gone(user, active, reports_activity or not legacy_auto_away) | a live session ended and the user has no other live one here |
| one of several gone(user) | a live session ended and another is live |
| old app's ghost gone(user) | 60 s over, not `reports_activity`, and `legacy_auto_away` |

---

## 12. Limits on one socket

### 12.1 Incoming: 4008

G/frameBudget.ts, G/server.ts:441-481. One bucket per socket for messages, pings and pongs.

- Starts full with 120 tokens, gains 60 a second, never holds more than 120.
- A message, ping or pong costs `1 + floor(bytes / 1024)`: 1 up to 1,023 bytes, 2 from
  1,024, 65 for 65,536.
- Not enough tokens: close 4008 `rate limited`. The message is not handled.
- Counted before parsing. After the close nothing is counted or handled.

```
tokens = min(120, tokens + max(0, now_ms - last_ms) * 60 / 1000);  last_ms = now_ms
if tokens < cost: refuse        else tokens -= cost
```

The 121st small message in one instant is refused; one more is allowed after 17 ms, not
after 16 [ran]. Cases in the vectors (`budget`).

Why 60: the busiest honest client is a desktop app in a call on an idle machine, whose
activity flips with its voice meter, up to 20 op 3 a second (G/frameBudget.ts:15-23).

**Don't copy:** Node counts a split message only when it is complete, so fragments are
free: 100,000 empty fragments cost nothing [ran]. Charge 1 token for every frame, or allow
at most 16 fragments.

### 12.2 Outgoing: cut without a close frame

G/connection.ts:556-573. Before each write look at what already waits in this socket's
queue. If it is **more than 4,194,304 bytes plus the size of this socket's READY**, cut the
connection (3.4) and make the session a ghost.

- Tested before the write, so one large frame never trips it by itself.
- READY is added because it can be megabytes for a big account and may still be draining
  over a slow line. RESUMED sockets have no READY, so 4 MiB flat.
- The frame gets its number and enters the buffer **before** the test, so it isn't lost.
- The app sees a broken connection and comes back. Its RESUME is usually refused, because
  more than the buffer holds went missing [ran: cut at 4.2 MB, 4 frames of 60 KB left].
- Node counts text in UTF-16 units; count bytes.

Why acks must not overtake: every app gives up when an ack takes more than 10 s, and the
ack waits behind the backlog. That is how a client on a line that is too slow finds out.

Largest message an iPhone accepts: **1,048,576 bytes** [ran]. One byte more and
`URLSessionWebSocketTask` fails, the app reconnects, gets the same READY and fails again,
forever. READY reaches that size at roughly 11,700 read markers (89 bytes each). iOS
doesn't use `read_state` (14.1). See open question 1.

---

## 13. Close codes

Everything the server closes with. Reason texts are exact. Hex in `proto.out` and
`life.out`.

| Code | Reason | When | Before it | Source |
|---|---|---|---|---|
| 4000 | `malformed frame` | not a JSON object with a numeric `op` | | G/server.ts:523 |
| 4000 | `unsupported op <n>` | other op; `<n>` as JavaScript prints it | | :556 |
| 4000 | `internal error` | a handshake failed for a reason of ours | nothing | :467 |
| 4000 | `resumed on a new connection` | taken over (8.3) | | G/registry.ts:271 |
| 4000 | `send failed` | a write threw. Can't happen on an open socket | | G/connection.ts:444 |
| 4004 | `missing token` | IDENTIFY only | INVALID_SESSION | G/server.ts:570 |
| 4004 | `invalid token` | 7.1 | INVALID_SESSION | :583, 909 |
| 4004 | `session revoked` | | INVALID_SESSION | :615, 924 |
| 4004 | `user not found` | | INVALID_SESSION | :645, 938 |
| 4004 | `account unavailable` | banned or deleted | INVALID_SESSION | :659, 943 |
| 4004 | `account disabled` | signal `force_disconnect`: ban, sign-out by staff, password change or reset, a session revoked | nothing | G/dispatch.ts:1320 |
| 4004 | `account deleted` | account deleted. After the split this becomes `account disabled` (spec 02, 8.3) | nothing | R/admin.ts:785, R/users.ts:2957 |
| 4005 | `already authenticated` | second IDENTIFY or RESUME (5.1) | nothing | G/server.ts:535 |
| 4008 | `rate limited` | too many handshakes for this user, or 12.1 | nothing | :448, 591, 914 |
| 4009 | `IDENTIFY not received in time` | 5.2 | nothing | G/connection.ts:191 |
| 4009 | `heartbeat lapsed` | 5.2 | nothing | :208 |
| 1000 | `page hide beacon` | the browser said its tab closed: `POST /auth/disconnect-beacon`, only sockets with that `sid`. Becomes signal `session_disconnect` (spec 02, 7.6) | nothing | R/auth.ts:1115 |
| 1001 | `server shutting down` | every socket, identified or not [ran] | nothing | G/registry.ts:104 |
| 1002, 1007, 1009 | none | 3.1 | | ws |
| the client's | the client's | answer to its close | | ws |
| none | | stalled reader (12.2); wrong path; service stopping during the upgrade | | |

Codes 4004 and 1000 with signals close **live** sockets only; ghosts stay.

---

## 14. What the apps do

Desktop is Electron showing the same web page, so "web" covers it. Nothing else opens a
gateway socket: not the watch, the widgets, the extensions or the service worker.

### 14.1 Fields that are read

| Frame | web, desktop | iOS | Android |
|---|---|---|---|
| any | | `s` on **any** frame, so never put `s` on other ops (ios:239) | |
| HELLO | `heartbeat_interval`, default 30000 | same | same |
| READY | `session_id`, `features` (all four flags), `voice_states` | `session_id`, `features` (all four), `user.chosenStatus`, `voice_states` | `session_id`, `features` (not `send_attempts`), `user.chosenStatus`, `read_state`, `voice_states` |
| RESUMED | `session_id` | same | same |
| INVALID_SESSION | nothing | nothing | nothing |
| close | nothing (logged in development) | nothing | nothing |

web:404-471, apps/web/src/state/AppState.tsx:5812-5906; ios:233-354, AppStore.swift
`handleEvent` cases READY and RESUMED; android:172-283, AppStore.kt `onReady`.

- Not read by any current app: `guilds`, `private_channels`, `read_state` on web and iOS,
  everything in `user` but `chosenStatus`. Older installed builds are unknown, so keep them.
- `features.presence_activity` must be `true`, not just present. Without it iOS and the
  desktop app go back to setting the status themselves.
- RESUMED carries no `features`; apps keep those of the last READY.
- A second READY makes every app reload its lists over REST.

### 14.2 What they do when it goes wrong

| | web, desktop | iOS | Android |
|---|---|---|---|
| any close code, a cut line, 429, 502 | wait, connect again, RESUME if it has a session [ran: 12 codes and a cut line] | same. iOS reports each as a failed read [ran] | same |
| INVALID_SESSION after RESUME | IDENTIFY on the same socket, token as it is | same | same |
| INVALID_SESSION after IDENTIFY | **stops until the page is reloaded** or somebody signs in. Showing the tab, focus and network changes don't revive it [ran] | refreshes the token once and connects again at once; if that fails, tries every 30 s, doubling to 5 min | refreshes the token, closes, normal waiting; if that fails, 30 s doubling to 5 min |
| no ack within 10 s | new socket at once, waiting time reset | waits, connects again | same as iOS |
| no HELLO | waits without a limit: heartbeats start with HELLO | same | same |
| no READY after IDENTIFY | waits as long as acks come | same | same |
| `Retry-After` | ignored | ignored | ignored |

**An expired token is enough to stop the web app.** Tokens live for 15 minutes and only a
REST call that gets a 401 renews them. A tab hidden for longer than that makes no such call
(its polls pause: MessageView.tsx:400-417, Shell.tsx:594-599), is thrown out by the
heartbeat check (14.3) and returns with the old token: RESUME refused, IDENTIFY refused,
stopped. When the person comes back, a fresh token, showing the tab and focusing it change
nothing: no socket until a reload. Client and gateway did exactly this [ran, `expired.out`];
that the page renews nothing while hidden is read. A page opened with an old stored token is
in the same race. Node does this today. The phones renew the token instead. See open
question 2.

### 14.3 Timing

| | web, desktop | iOS | Android |
|---|---|---|---|
| first heartbeat after HELLO | 0 to 2 s | 0 to 30 s | 0 to 30 s |
| then every | `heartbeat_interval` | same | same |
| wait before a reconnect | 1, 2, 4, 8, 16, 30 s, plus 0 to 0.5 s | same | same |
| reset to 1 s by | READY, RESUMED | same | same |

- After a restart everyone is back within 1 to 1.5 s, and again 2 s later if refused.
- Reconnects without a drop are frequent: the web app opens a new socket **every time its
  tab becomes visible** (closing the old one with 4000 `force reconnect`), iOS and Android
  every time the app comes to the front. Each is an upgrade plus a RESUME.
- **A hidden Chrome tab can't keep its socket.** After five minutes Chrome runs a hidden
  page's timers only once a minute. The heartbeat comes too late, the 40 to 50 s check closes
  with 4009, the app resumes. Measured with the real client in Chrome 159 against the same
  rule: closed 349 s after hiding, then every 232 s [ran, `hidden/hidden.out`]. That is 15
  needless RESUMEs an hour per hidden tab; 10,000 such tabs make 43 a second. The desktop
  app switches this throttling off (desktop/src/main.ts:343). See open question 3.

### 14.4 How they close

| | |
|---|---|
| web | 1000 `client stopping` (sign-out), 4000 `force reconnect` |
| iOS | 1001 without text; 1006, which is illegal, when no ack came [ran] |
| Android | 1000 with `no-token`, `invalid-session`, `hb-timeout`; 1011 `Client failure` when it drops the socket on coming to the front (a constant in its library, Ktor 3.0.3; not run) |

### 14.5 Rules this gives

1. HELLO right after the 101, always.
2. Every heartbeat answered well within 10 s, in every state.
3. INVALID_SESSION after IDENTIFY only for a real refusal (7). Never for a database error,
   a limit, an overload or a shutdown.
4. A refused token on RESUME: INVALID_SESSION, close, silence (8.1).
5. Any other refused RESUME: INVALID_SESSION, keep the socket, accept IDENTIFY.
6. Every handshake ends in a frame or a close. If the task handling it dies, close 4000.
7. Text messages, one object each, under 1 MiB.
8. READY before any event; numbers rising; the last number the app reports is the last one
   it got.
9. Op 5 can't be used to move people away, and a different `heartbeat_interval` is obeyed
   by all three.

---

## 15. Do not copy

| Node today | Do instead | What apps depend on |
|---|---|---|
| The 15 s IDENTIFY timeout runs on while the database is asked [ran: IDENTIFY sent at once, heartbeats answered, closed with 4009 after 15.0 s]. A slow database thus closes sockets that did everything right; they come back at once and make it slower | Count only the time we wait for the client: stop the clock when IDENTIFY or RESUME arrives, let it run on after a refused RESUME. Needed anyway if READYs are paced after a restart (spec 04, 16.4) | nothing |
| A person's status is sent to everyone on every IDENTIFY and RESUME, changed or not (G/server.ts:836, 1008). Grows with the square of the people online | spec 04, 16.4 | their own frame with `chosen_status` behind READY and RESUMED |
| A complete copy of every frame per session, READY included | 10.3 | 60 s, 1,024 frames, 256 KiB |
| 20,000 ghosts at most | 11 | nothing |
| Fragments are free | 12.1 | nothing |
| Signals and events during a handshake are lost | spec 02, 7.5 | nothing |
| A socket that ends between step 9 and step 11 of IDENTIFY leaves a ghost nobody can resume, and its end counts as a disconnect | keep no ghost. [critic] But let its end count like that of any device: its presence entry went to Redis before READY (spec 04, 7.1), and nobody else takes it back | nothing |
| RESUME asks the database twice before it looks whether the session exists. After a restart no session exists, for anybody | right after the token check look the id up in memory; if unknown, count the attempt, answer INVALID_SESSION and keep the socket. IDENTIFY makes the same checks a moment later | the refusals of 8.1 for bad tokens |
| A ghost whose RESUME was refused stays for the rest of its 60 s | drop it: the app has thrown the id away. [critic] Only when its owner asked and too much was missing. A refused token, or someone else's request, must change nothing (8.2; spec 06, G6) | nothing |
| `X-Real-IP` used without checking that it is an address | 2.3 | nothing |

Copy although it looks odd:

- sessions stay resumable after 4004 and after a clean close (11);
- INVALID_SESSION says `resumable: false` even when only the RESUME failed;
- a heartbeat before IDENTIFY is answered;
- a refused RESUME leaves the socket open but a refused token closes it.

---

## 16. Traps in a Rust port

1. **Awaiting the handshake in the read loop.** Acks stop, apps drop the socket after 10 s,
   the load doubles. Read the socket and wait for the handshake in one `select!`.
2. **5.3, all five.** Races that Node can't have.
3. **JWT library defaults.** `jsonwebtoken` allows 60 s after `exp` and ignores `nbf` unless
   told otherwise (from memory; check your version). Set leeway 0, `exp <= now` refused,
   algorithm fixed to HS256, `iss` and `aud` required.
4. **WebSocket library defaults** (tungstenite, from memory; check yours): message limit
   64 MiB; read and write buffers of up to 128 KiB **per socket**, 12 GB for 50,000; an
   automatic pong for every ping; a protocol error returns an `Err` and sends **no close
   frame**, so 1002, 1007 and 1009 have to be written by hand. The apps would survive
   without them; the tests compare them.
5. **JSON** (4.1): order of keys, duplicate keys, surrogates, nesting, raw `d`.
6. **Compression** must stay off. Chrome, iOS and OkHttp all offer it. It costs a window of
   tens of KB per socket.
7. **Library timers per socket.** Three timers times 50,000 is fine in tokio, but a wheel
   with 1 s steps is enough for all but op 3.
8. **`session_id` and `sid`** are different things. Mixing them up closes the wrong sockets.
9. [critic] **Header lines.** Node limits their size (16 KiB) and has room for a thousand of
   them. Caddy alone makes 14 to 16 out of a bare upgrade (`caddy.out`); a browser and
   Cloudflare add some 15 more (estimated). A parser with a fixed number of slots
   (`httparse`) refuses a request with more: give it 100 or more.

---

## 17. One session from start to end [ran]

```
S  101
S  {"op":7,"d":{"heartbeat_interval":30000}}
C  {"op":2,"d":{"token":"…","properties":{…},"presence":{"active":true}}}
C  {"op":1,"d":{"seq":null}}
S  {"op":8}                                                    before READY
S  {"op":0,"t":"READY","d":{"session_id":"MysFT3DAh6GYXYV8qyq0R",…},"s":1}
S  {"op":0,"t":"PRESENCE_UPDATE","d":{…,"guild_id":"393742604233084928"},"s":2}
S  {"op":0,"t":"PRESENCE_UPDATE","d":{…,"guild_id":null,"chosen_status":"online"},"s":3}
…
S  {"op":0,"t":"MESSAGE_CREATE","d":{"id":"1",…},"s":8}
   the line dies; two events happen
C  new socket, HELLO
C  {"op":4,"d":{"token":"…","session_id":"MysFT3DAh6GYXYV8qyq0R","seq":8,"presence":{"active":false}}}
S  {"op":0,"t":"MESSAGE_CREATE","d":{"id":"2","content":"gap 1"},"s":9}
S  {"op":0,"t":"TYPING_START","d":{"channel_id":"393742604279222272","guild_id":"393742604233084928","user_id":"393742604216307712","timestamp":1797942754},"s":10}
S  {"op":0,"t":"RESUMED","d":{"session_id":"MysFT3DAh6GYXYV8qyq0R"},"s":11}
S  {"op":0,"t":"PRESENCE_UPDATE","d":{…,"status":"idle","guild_id":"393742604233084928"},"s":12}
S  {"op":0,"t":"PRESENCE_UPDATE","d":{…,"status":"idle","guild_id":null,"chosen_status":"online"},"s":13}
```

---

## 18. Open questions

1. **READY over 1 MiB on iPhones** (12.2). Such an account can't use realtime on iOS today.
   I suggest leaving `read_state` out when `properties.device` is `ios` and READY would pass
   1,000,000 bytes: iOS never reads that list. Agreed?
2. **The web app stops on an expired token** (14.2). Best fixed in
   `packages/client/src/gateway.ts`: renew the token once and connect again, as the phones do.
   The page comes from the server, so every browser and desktop app has it at the next load.
   Until then the gateway could help: if the token is good except for `exp` and
   `properties.device` is `web`, close 4004 **without** INVALID_SESSION; the app then tries
   again after a second. That is a difference on the wire. Wanted?
3. **Patience with hidden browser tabs** (14.3). The check at 40 to 50 s throws
   them out every four minutes. With a limit of 75 s the same tab kept its one socket
   for the whole 11 minutes, its heartbeats 57 to 60 s apart [ran, `hidden/hidden75.out`].
   I suggest 75 s for connections whose `properties.device` is `web`, 40 s for all others.
   Price: a browser whose line dies silently looks online 35 s longer. A closed tab still
   shows at once. Wanted? (Spec 06, C11 would then have two numbers.)
4. **Limits per person.** Node has none on open sockets (60 new ones a minute) and none on
   ghosts: one account can hold 60 at a time, each with a snapshot and up to 256 KiB of its
   own frames. I suggest at most 50 open sockets and 10 ghosts per person, the oldest goes
   first. Right numbers?
