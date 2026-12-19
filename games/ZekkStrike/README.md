# ZekkStrike

A multiplayer first-person shooter for **Unreal Engine 5** that mixes a bright, chunky
Fortnite-style look with Call of Duty-style gunplay. Every map is large and
procedurally generated from a seed. It ships with seven modes: Free For All, Team
Deathmatch, Duos, Capture the Flag, Search & Destroy, Kill Confirmed and Gun Game.

The whole project is **C++ and config only**. There are no `.uasset` files: meshes are
built from engine primitives and procedural geometry, and sounds are synthesised.
So it diffs cleanly in git and opens in any UE 5.x install.

> **Status:** first full pass of the code. It has **not been compiled yet**, because
> it was written without access to an Unreal toolchain. Expect a round of compile
> fixes the first time you build it. Paste the errors back to Claude and they
> will get fixed.

---

## Getting it running

1. Install **Unreal Engine 5.5** (5.4 or later should also work, see below) from the Epic Games Launcher, plus
   **Visual Studio 2022** with the *Game development with C++* workload.
2. Right-click `ZekkStrike.uproject` and choose **Generate Visual Studio project files**.
   If you have a different engine version, first use **Switch Unreal Engine version...**
3. Open `ZekkStrike.sln`, set the configuration to **Development Editor | Win64** and build.
4. Open `ZekkStrike.uproject` and press **Play**.
   - The editor opens the empty `/Engine/Maps/Entry` map. The game's menu builds itself at runtime.
   - For multiplayer testing in the editor, set *Net Mode → Play As Listen Server* with 2+ players.
5. To package, use **Platforms → Windows → Package Project**. `DefaultGame.ini` already cooks the
   engine primitives the game uses.

Engine notes: the code uses `SetNetUpdateFrequency` (added in 5.5). On 5.4, replace it with
`NetUpdateFrequency = 1.f;` in `ZSMapGenerator.cpp`.

---

## Controls

| Action | Keyboard / mouse | Gamepad |
|---|---|---|
| Move / look | WASD / mouse | Left / right stick |
| Fire / aim down sights | LMB / RMB | RT / LT |
| Sprint (tap to toggle) | Left Shift | L3 |
| Jump | Space | A |
| Crouch, or slide while sprinting | C / Left Ctrl | B |
| Reload | R | X |
| Swap weapon | Q / mouse wheel / 1 / 2 | Y |
| Melee | V | R3 |
| Frag grenade | G | RB |
| Call in killstreak | 4 | D-pad right |
| Plant / defuse (S&D) | F / E (hold) | D-pad down (hold) |
| Scoreboard | Tab | View |
| Pause (resume / change class / quit) | Esc / P | Menu |

Menus: W/S or arrows to move, A/D to change a value, Enter to confirm, Esc to go back, and R for
the extra action (new random seed, remove an attachment, random name).

---

## What's in the game

### Gunplay (Call of Duty style)
- Hitscan bullets with damage falloff, headshot multipliers and body/leg hitboxes.
- Aim-down-sights with real FOV zoom. Optics set the magnification, and sensitivity scales
  with the zoom so tracking feels the same through any sight.
- Recoil: vertical kick plus a horizontal pattern that recovers over time. Spread blooms
  with sustained fire and grows while moving or in the air.
- Sprint-to-fire delay, slides, a quick melee (backstabs one-shot),
  bouncing frag grenades, and health regen.
- Fire modes: full auto, semi auto, and 2- or 3-round burst.
- Launchers fire real explosive rounds (a straight-flying rocket and an arcing grenade
  launcher) instead of hitscan bullets. They can hurt you too.

#### Weapons (30)

| Class | Weapons |
|---|---|
| Assault rifles | VX-7, Kestrel, Trident (3-burst), Mako, Grizzly, Paladin (2-burst) |
| SMGs | Hornet, Ratchet, Wasp, Buzzsaw (60-round drum), Lynx (burst) |
| LMGs | Bulwark, Rhino, Sawtooth |
| Marksman rifles | Ranger DMR, Arbiter, Frontier (lever action) |
| Sniper rifles | Longshot (bolt), Vulture (semi-auto), Quickdraw (light bolt) |
| Shotguns | Breacher (pump), Thumper (full auto), Double Cross (double barrel) |
| Handguns (secondary) | Pit Viper, Stinger, Thunderclap, Rattler (burst), Ace .50 |
| Launchers (secondary) | Sledge RPG, Popper GL |
- Server-authoritative: the shooter's machine predicts the shot instantly, then the host
  re-traces it and applies damage.

### Gunsmith (customisable guns)
- Three create-a-class slots, each with a primary, a secondary and three perks.
- Six attachment slots: Muzzle, Barrel, Optic, Underbarrel, Magazine and Stock. Like the
  modern CoD Gunsmith, **at most 5** can be equipped at once.
- Every attachment changes stats (damage range, recoil, ADS speed, mobility, mag size,
  and so on). The stat bars show the gain or loss in green or red.
- 12 camos. The weapon turns on a turntable in the menu as you build it.
- Class changes mid-match go through the pause menu. They apply instantly if you just
  spawned, otherwise on your next life.

### Perks
Pick one from each tier per class, in the class editor.

| Tier 1 | Tier 2 | Tier 3 |
|---|---|---|
| **Lightweight**: move 7% faster | **Quickhands**: reload and swap 25% faster | **Steady Aim**: 30% tighter hip fire |
| **Scavenger**: kills refill a mag for each gun and a grenade | **Hardline**: killstreaks cost one less kill | **Tactician**: an extra grenade |
| **Flak Jacket**: half damage from explosives | **Ghost**: hidden from enemy UAVs and radar pings | **Recon**: enemies you hit show on your team's radar |

### Killstreaks
Earned by kills in a row without dying. Press **4** to call one in. Bots use theirs straight away.

| Kills | Killstreak | What it does |
|---|---|---|
| 3 | UAV | Every enemy shows on your team's radar for 30 s (except Ghost users) |
| 5 | Mortar Strike | Five shells land on enemy positions. Red circles warn everyone 2.5 s before impact. |
| 7 | Attack Drone | A team-coloured drone circles over the enemy for 35 s and shoots anyone in the open |

Killstreaks are switched off in Gun Game.

### Large, randomly generated maps
Every match rolls a new seed. The same seed always gives the same map, so you can share
seeds. Map sizes:

| Size | Width |
|---|---|
| Medium | ~300 m |
| Large | ~450 m |
| Huge | ~650 m |

Each map has:
- Rolling low-poly terrain with mixed biomes (meadow, autumn, desert, snow) and snowy peaks.
- A mountain ring around the edge.
- Roads that connect the points of interest:
  - **towns**: streets of 1- and 2-storey houses with enterable rooms, ramps, windows and parked cars
  - **outposts**: watchtowers with ramps, and barrier rings
  - **farms**: barn, silo, fields and fences
  - **container yards**: stacked shipping containers
  - **ruins**
  - **team bases** and **bomb sites**
- Trees, rocks, bushes and clouds.

Only the seed is sent over the network. Every machine builds the identical map locally.

### Modes

| Mode | Rules |
|---|---|
| Free For All | First to 30 kills (10 min) |
| Team Deathmatch | Two teams, first to 75 kills. Spawns start at opposite bases, then go dynamic (spawn away from enemies, near teammates, never in enemy sight). |
| Duos | Teams of two, first duo to 30. A second human player is paired with the first. |
| Capture the Flag | Take the enemy flag to your own stand while your flag is home. Dropped flags return when touched by a teammate, or after 25 s. First to 3 captures. |
| Search & Destroy | One life per round. Attackers plant at A or B (5 s); defenders stop them or defuse (7 s). The bomb fuse is 45 s, rounds are 2:30, first team to 4 rounds wins, and sides swap at halftime. |
| Kill Confirmed | Two teams. Every kill drops a dog tag: your team grabs it to score the kill, the victim's team grabs it to deny it. Tags vanish after 30 s. First to 50. |
| Gun Game | Free for all. Everyone starts with the same gun, and each kill moves you to the next of 18 guns. A melee kill or a suicide sends you back one. First to get a kill with the final gun wins. |

Bots fill empty slots at Easy, Normal or Hard. They:
- strafe and ADS
- miss more on lower difficulties
- react slower when surprised from behind
- push objectives: flag running and defending, bomb planting and defusing, site holds

### Scoring and HUD
- Score popups:
  - Kill, Headshot and Assist
  - First Blood, Revenge, Buzzkill and Longshot
  - Double, Triple and Fury kills, plus kill streaks
  - Objective events (captures, plants, defuses)
- CoD-style radar: teammates always show, and enemies show when they fire an unsuppressed gun.
- Also on screen: killfeed, hitmarkers (kill and headshot variants), damage direction
  indicators, sniper scope overlay, objective markers with distances, scoreboard with ping,
  death cam on your killer, and S&D spectating.

---

## Multiplayer: "best ping hosts", like Call of Duty

There are no dedicated servers. One player **hosts** (an Unreal listen server) and the
others connect to them. Hosting is decided by connection quality:

1. **Online Quickplay** searches for lobbies of the chosen mode and measures the ping to each one.
2. You join the lobby with the **lowest ping**.
3. If no lobby is within **150 ms**, or none exists, **you become the host** and other
   players will find you.

So players always land on the best-connected host available
(`Source/ZekkStrike/Online/ZSSessionSubsystem.cpp`). Parties use the same rule with
measured pings between every member (see **Parties** below).

- **LAN** works out of the box (OnlineSubsystemNull). Start Quickplay on two PCs on the same network.
- **Internet**: enable the `OnlineSubsystemSteam` plugin in `ZekkStrike.uproject` and uncomment the
  Steam block at the bottom of `Config/DefaultEngine.ini`. App ID 480 is Valve's test app.
  Steam must be running.

### Parties
Main menu > **PARTY**. Squad up before a match, then everyone plays on the same team:

- **CREATE PARTY** opens a small party lobby on your PC. You are the leader. The party
  gets a 5-letter code, e.g. `K7QXM`.
- Friends pick **PARTY** and join you from the list. That's LAN parties with
  OnlineSubsystemNull, or Steam lobbies once Steam is on. On Steam, **INVITE FRIENDS**
  opens the overlay, and accepting an invite joins the party from anywhere, even mid-match.
  Up to 8 members.
- The leader picks mode, map size, player count, bot skill and **Private / Public**.
  - **Private**: just the party plus bots, hidden from quickplay.
  - **Public**: quickplay players can join and take the bots' places.
- Members can edit their classes in the lobby and **READY UP**. The leader presses
  **START MATCH**.

**Who hosts: the best connection to the whole party.** When the leader presses start:

1. Every member pings every other member. It's a small UDP echo on ports **7787-7796**
   (`Online/ZSPingProbe.cpp`). The leader already knows its own ping to each member.
2. That builds a full ping matrix. `UZSSessionSubsystem::RankHosts` orders the members by
   the lowest worst-case ping to everyone else, using the average as a tie-break.
3. A member nobody could reach is never picked. They probably can't accept game
   connections either, because of a strict NAT or no port forward. If no member-to-member
   pings get through, the leader hosts: everyone is already connected to them.
4. Everyone leaves the lobby. The elected host opens the match and the rest of the party
   joins them. This uses the host-migration machinery, so if the first choice fails to
   come up, the next-best member hosts instead.
5. Teams are decided up front. The whole party goes on one side if it fits, otherwise it
   is split evenly. Duos are paired. Play starts once the whole party has loaded in, with
   a **WAITING FOR YOUR PARTY** banner (up to 40 s).

When joining someone else's match, the party is passed along (`?party=<code>`) and the host
puts you on your friends' team when there's room. That also holds after each map rotation.
After the match, the leader's lobby re-opens with the same code and members rejoin it
automatically. **REJOIN PARTY** is there if the leader wasn't back yet.

Limits:
- Public party matches are hosted by the party. Parties don't merge into other people's
  lobbies yet; solo quickplay players join them instead.
- Internet pings between members need UDP 7787 reachable, the same as hosting needs 7777.
  On Steam networking the addresses aren't IPs, so the probe can't run and the leader hosts.
- If the leader leaves, the party lobby closes.

The code is in `Online/ZSParty.cpp` (the lobby game mode and the election),
`Online/ZSPingProbe.cpp`, `UZSSessionSubsystem::CreateParty / FindParties / JoinParty`,
and the Party screens in `Player/ZSMenuPlayerController.cpp`.

### Host migration
The match runs on the host's PC. If the host leaves, the match **moves to another player's
PC** and carries on, like Call of Duty:

1. While playing, the host ranks the other players by ping, best first. That list is
   replicated to everyone.
2. Every client keeps a fresh copy of the match once a second: mode, seed, map size,
   scores, clock, S&D round and sides, and every player's team and stats (bots included).
3. When the host goes away, clients notice: straight away if the host quit from the menu,
   or after about 8 s if the connection just dropped.
4. **Successor #1 becomes the new host.** Their PC rebuilds the same map from the seed,
   restores the scores and clock, and advertises the match under its migration id.
   Everyone else searches for that id and rejoins.
5. If #1 never shows up, #2 takes over after a few seconds, and so on.
6. On the new host, play is paused with a **HOST MIGRATION** banner until everyone is
   back (up to 20 s), then resumes after a 3 s countdown. Players come back with their
   own team, score, kills and deaths. Anyone who didn't make it is replaced by a bot.

Limits:
- An interrupted Search & Destroy round is replayed.
- CTF flags and Kill Confirmed tags go back to their starting state.
- If the host leaves during the end-of-match screen, everyone just returns to the menu.

The code is in `UZSSessionSubsystem::BeginMigration` and `AZSGameMode::RestoreFromMigration`.

---

## Code map

| Folder | What lives there |
|---|---|
| `Core/` | Shared types, input actions (built in code), the primitive art kit, save data / game instance |
| `Weapons/` | Weapon database (stats, models, attachments, camos, Gun Game ladder), weapon actor (first + third person), grenades, launcher rounds |
| `Player/` | Character (movement, gunplay, damage, procedural animation), movement component, controllers, player state |
| `Game/` | Base game mode (teams, spawns, scoring, killstreaks, bots, rotation, migration restore), the seven modes, killstreak actors, game state, menu mode and stage |
| `World/` | Map generator, low-poly mesh builder, CTF flags, S&D bomb and sites, Kill Confirmed dog tags |
| `AI/` | Bot controller |
| `UI/` | In-game HUD and menu HUD (Canvas based, so no widget assets) |
| `Online/` | Session matchmaking (best-ping host selection), host migration, parties (lobby, ping probes, host election) |
| `FX/` | Tracers, impacts, explosions and synthesised audio |

### Using Lyra / Project Titan assets later
The art is intentionally placeholder-but-stylish (engine primitives in bright colours).
Lyra's characters, animations and weapon meshes, or Project Titan's environment kits,
can replace them piece by piece:
- `AZSCharacter::BuildBody` and `AZSWeapon::BuildSet` are the only places that build visuals.
- Swap in skeletal meshes and anim blueprints there.
- Feed `AZSMapGenerator` real meshes for houses and trees instead of procedural boxes.

Useful console variables:

| Variable | Effect |
|---|---|
| `zs.Volume 0..1` | Master volume |
| `zs.Audio 0` | Mute the synthesised audio |
| `zs.FlipWinding 1` | Use if generated map geometry ever renders inside out on a new engine version |
