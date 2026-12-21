# Published tools

Every tool offered by Mine AI MCP owns its contract, input validation, and
physical result. Tools are grouped below by the job they perform.

Every settled runtime action output includes `survivalPolicy`: the current revision, the
defaults, the effective policy, every live override with its lifetime and
reason, the automatic response in progress, and any constraint.

Foreground calls require `submission_id`. Supply optional `wait_timeout_ms`
(integer 0–120000) for an initial full result or pending progress, or omit it for
an acceptance handle. Retrieve unfinished work with `wait_for_action` before
submitting another foreground action. Returning the full result automatically releases the gate. See [async usage](async-actions.md).

### `wait_for_action`

Supply `action_id` and `timeout_ms` (integer 0–120000). Returns the full typed
foreground output on settlement, or live progress and changes during
the wait on timeout. Progress and every settled foreground output include the
current best carried tool and armour snapshot. `duringWait.toolChanges` contains
only replacements, acquisitions, losses, repairs, and durability use since that
wait began. Zero polls immediately. Timeout and client cancellation
leave execution running. Its result union is generated from registered actions.

`progress.combatResources` retains confirmed arrows fired/recovered, durability
use by slot, shield blocks, food eaten, scaffold placements, and observed held-item
changes across combat takeovers and resumption. `duringWait.combatResources`
reports each waiter's own interval. Counts remain available when an action ends
partial or failed. Arrow firing currently requires a normal-arrow inventory
decrement, so Infinity shots are not counted.

`progress.reflexActivity` lists survival states occupied during the action:
reflex responses entered, responses a reflex withheld with the exclusion (a
`prohibited` exclusion names the survival policy field), and combat phases, each
with entries and time in state. `duringWait.reflexActivity` reports each
waiter-local interval. Whenever that activity includes hostile or dragon
reflex work, a combat phase, or a policy-prohibited response, the Markdown adds
a **Survival policy in effect** reminder listing the live overrides (or stating
that defaults apply) with the policy revision; settled results also carry the
`survival` status observed at retrieval for the same purpose.

## Survival policy control

### `set_survival_policy`

The survival policy is the one place the model shapes what the bot does on its
own: every reflex reads its rules from here. Fields are grouped by domain,
`navigation` (preferred scaffold blocks and hostile route avoidance), `combat` (engagement, hiding, recovery, retreat, melee, bow, shield, terrain,
health thresholds, tactical budgets) and `food` (`raw`: when uncooked food may
be eaten automatically). New reflex knobs join an existing group or add one.

Use this control while idle or busy. `set` merges the named fields as
overrides, each carrying the lifetime given with it, so an encounter-scoped
combat tweak never disturbs a session-long food setting. `clear` removes
overrides by path, such as `combat.hide` or `food.raw.allow`, and `reset`
restores every default. `expected_revision` comes from `survivalPolicy` in any
reply, and every edit carries a `reason` in the model's own words, kept beside
the override and in the policy's history. Lifetimes are the connected
`session`, the named active `encounter`, an `until` health or carried-item
condition, `for` a fixed duration, or `standing`. Standing overrides survive
death and dimension changes until the model changes, clears or resets them,
or the bot disconnects. Death and dimension change clear every other lifetime
and end the encounter; normal actions never touch overrides.

Changing policy awaits affected physical cleanup. Prohibiting hiding releases
its hold but leaves the shelter in place. Other permitted defence can continue;
fire, breath, and footing reflexes remain independent. See the
[policy contract](../../src/survival/policy/contract.ts) and the
[survival policy guide](../survival/survival-policy.md).

`combat.fight_margin` (default `1.5`, finite range `0`–`10`) is the minimum
melee advantage for an automatic fight: effective health divided by the
estimated health lost while clearing the contacts. Below it the bot evades
as `outmatched`. A usable permitted bow bypasses this melee estimate while
no contact is in melee reach. A hunt's quarry and immediate contact defence
keep their own rules. After an answered evade, the bot hides if possible or
defends in reach. Explosive contacts use measured explosion data: a weapon no
stronger than bare hands, or multiple explosives without a permitted usable
ranged weapon, trigger `explosive`. The interruption explains the estimate;
completed combat notifications show the margin, threshold and carried weapon.

`combat.prefer_ranged` defaults to `false`. In an admitted fight, `true` uses a
permitted bow and arrows outside melee reach and seeks a clear standing firing
line. Contact still uses melee; losing or reserving the arrows, or prohibiting
`combat.bow`, restores the ordinary melee approach. `false` keeps the existing
selection, including bows beyond six blocks and against ranged attackers.
This preference does not change which threats admit an automatic response.

`combat.guard_min_health` sets the health below which stationary projectile
guard is refused. It accepts `0`–`20` or `null` (the default), which follows
the policy's `combat.critical_health`. At `0` health alone never refuses guard.

`navigation.hostile_avoidance_multiplier` scales capped hostile proximity
costs during ordinary navigation and evasion: `1` is normal, `2` doubles the
cost, `0.5` halves it, and `0` removes proximity cost. It accepts finite,
nonnegative numbers. Species radii, critical-health exposure cost and engagement
decisions stay unchanged; deliberate combat approaches remain exempt. Each
route search reads the current value; an edit does not force an existing route
to replan. Use the usual lifetimes to make caution temporary.

`navigation.dig_straight_down` (default `true`) lets a route dig the block
beneath the bot's own feet and descend in its own column. Set it to `false` and
every route the bot plans (`navigate`, `collect_block`, `build_structure`,
automatic responses) descends only by digging a staircase, so the bot never
opens a shaft it could fall through into a cave. It does not change which
target blocks an action breaks. Setting only this field leaves every other
override in place:

```json
{
  "operation": "set",
  "expected_revision": "<current survivalPolicy.revision>",
  "changes": { "navigation": { "dig_straight_down": false } },
  "lifetime": { "kind": "session" },
  "reason": "Never dig straight down"
}
```

Like every override it ends on death, dimension change or disconnect; read it
back from `survivalPolicy.effective.navigation` in any reply or from
`view_status` `mobility.digStraightDown`.

`navigation.scaffold_blocks` is an ordered list of at most 16 registered block
item names used by automatic navigation, footing, fire escape, blast barriers,
and disposal-hole closure. The first carried name is preferred. The default is
`["dirt", "cobblestone", "cobbled_deepslate", "netherrack", "basalt", "end_stone"]`;
an empty list disables automatic scaffold placement. Scoped overrides and
`clear` work on the whole list.

`food.raw` decides when automatic eating (the hunger reflex and combat
recovery) may spend uncooked food such as beef, porkchop, or potato. By default
it is kept for cooking until hunger is at most 6, where sprinting stops, or
health is below 10 while hunger is under the regeneration bar of 18. Set
`food.raw.allow` to `always` or `never`, or move `hunger_at_most` and
`health_below`. When only raw food is carried the reflex's stand-down premise
names the floor it is waiting for. Explicit `eat_food` requests are never
affected.

## Tools that fight another player

### `fight_player`

Fights one named player or bot through the same combat controller the reflexes
use, and stops on an end condition the caller passes. The player must be loaded
within 8 blocks (`[FIGHT_TARGET_FAR]` and `[FIGHT_TARGET_NOT_LOADED]` refuse
without marking anyone; the tool never walks to them, so use `go_to_player`
first). Starting a fight marks the player as a foe: from then on, if they hit the
bot, the bot's own reflexes hit back, until `call_off_fight` drops the mark or
the bot dies. A reflex never attacks a marked player who has not hit the bot, and
never a player who is not marked.

```json
{ "player": "Rival", "stop_when": { "hits_landed": 3, "my_health_at_most": 8, "game_seconds": 60 } }
```

Every `stop_when` field is optional and the fight ends at the first that holds
(`outcome: goal_met`, `met` names it): `target_farther_than` (blocks, 3 to 64; a gap the fight's own hits made does not
count, nor does a player still in reach; a player who logs out or leaves ends the fight as `target_lost`), `my_health_at_most`, `target_health_at_most` (their health as the
bot sees it), `hits_landed` (server-confirmed hits during this fight) and
`game_seconds` (world time, 20 ticks a second at any server speed; it ends once at
least that long has passed, up to one more second, the world clock's step). The health floor comes first:
below `combat.engage_min_health` the controller recovers before it swings, so a
`my_health_at_most` under the floor ends the fight as `too_hurt`.

Outcomes: `goal_met`, `target_died`, `target_lost`, `called_off`, `bot_died`,
`too_hurt`, `no_damage`, `no_hit`, `unreachable`, `interrupted`, `failed`. The
result carries hits landed and taken, swings, both healths and whether the mark
stays. A fight that ends any way except `called_off` or the bot's death keeps the mark.
`no_damage` (swings, and no hit on them in the whole fight) is remembered for that player and
a repeat is refused with `[FIGHT_NO_DAMAGE]` until a hit by a player is seen on
them, they leave or die, or the bot reconnects.

### `call_off_fight`

Drops a player's foe mark and ends a running `fight_player` against them as
`called_off`. It is a control action, so it runs while `fight_player` holds the
body. The result has `wasMarked` and `fightEnded`; both false changes nothing.
After it a hit from that player wakes only the brain.

## Tools that observe the bot and world

### `view_status`

Use `view_status` to obtain an instantaneous snapshot of the bot's live
state before planning or after physical execution. It accepts no tool-specific
arguments. Success proves the bot sampled its vitals, world time, exact
position, compass heading, carried items (each carried food with the hunger points and saturation one
restores, from game data, and the cooked form it smelts into with its hunger points; the raw-food rule of the
survival policy in force), best tool/armour (item, rank in its family, durability), and nearby entities, while refreshing
the `bot_status`, `bot_inventory`, and `bot_tools` tables in SQLite. Nearby entities are the
players online, the hostiles the combat policy counts within sixteen blocks, every
loaded dropped item nearest first (up to sixteen), and a summary of every loaded mob
species with its count, whether it is in the game's hostile category (the one `collect_mob_drop` refuses without
a shield), and the nearest one's entity ID, distance and position, at any distance. Defined in
[src/actions/view-status/contract.ts](../../src/actions/view-status/contract.ts).

`situation.inCave` is a fresh observation at the bot's floored feet: `true` in a
cave, `false` outside, or `null` when unloaded cells or the 512-block-read budget
prevent classification. It does not wait for the runtime's five-second
`cave_entered` / `cave_left` history sampler; every status call gets a fresh budget.

`situation.foes` lists the players the bot has marked with `fight_player`, loaded or not; the text prints them as
"Fighting (marked)" and leaves the line out when there are none.

Each nearby hostile's `threat` gives estimated damage per hit, hits to kill the bot and hits the bot needs,
and whether it explodes. `nearby.fight` is null with no nearby hostiles; otherwise it reports the best carried
melee weapon, margin, estimated health lost and ticks to clear damaging contacts, ticks to die, current
`fightMargin`, effective health including absorption, and the combat data source. A null margin or damage
means it could not be priced, not that a threat is safe. `unknownMelee` marks varying melee damage with no observed hit;
an unknown contact makes the combined margin unknown and refuses automatic melee engagement. The totals include damaging contacts within contact
range or observed attacking, not explosives; observed hits override attribute damage when available.

Every inventory stack carries `families` (sorted, empty when none): the item's
kinds such as `sword`, `pickaxe`, `helmet`, `food` or `bed`, taken from the
server's tags, else the tags shipped for the bot's version, plus the vanilla
override of items no tag groups. The result's `item_families` says which:
`{ source: "server" | "shipped" | "none", version, overrides }`, and the text
prints it as "Item families: server tags (1.21.4) + override minecraft". The
same data is in `bot_inventory.families` (JSON array) and
`bot_status.item_families_json`.

The condition facts (plan p4-03) are read in the game, never advice. `vitals.armour` and
`vitals.armourToughness` are the server's armour points (0 with no piece worn, null when a piece is worn and
the server told none). `armourWorn` is the four slots (`head`, `torso`, `legs`, `feet`) with the item or null;
`armourCarried` lists the armour pieces carried in the inventory and hotbar, not worn, summed per item with the
slot each is for (`gear`/`tools.armour` is the best carried piece, worn or not: not "worn"). `gearBetter` lists
the slots (`hand`, `off-hand`, `head`, `torso`, `legs`, `feet`) whose carried gear ranks above what the slot holds
now, each with its `item` and `sourceSlot` (the window slot it sits in); `[]` when the bot wears and holds its best.
`gearCraftable` lists the best improvement per slot craftable from carried items, with `table` true when a crafting
table is needed and none is carried. Slots are planned independently and may require the same ingredients. `toolUpgrade` adds `ready` (the next tier can be crafted now), `table` (a crafting table is needed and none is carried) and `missing` (the item and count the plan still lacks; `[]` when ready).
`light` is the
sky and block light at the feet and, when the feet are below full sky light, `openSkyAbove`, the blocks up to the first cell of
full sky light; each is null where the client holds no light data (never 0 for unknown). `combat` is the fight
reflex's gear: `melee` (null: bare hands), the best `bow` with or without arrows, the `arrows` carried and the
`shield`, and `exposure`, the share of fight risk left by its gear (0.15–1; 1 means no gear). `rangedItems` names the first registry bow and arrow with a recipe consuming no item of its own family; either is null when none exists. `respawn` is the bed slept in this session, else where the bot last woke after a death, else the world spawn,
with its distance (null in another dimension). The last wake is an observation, not a promise of the next respawn.
The text carries the other condition facts as one `Condition facts:` line under the best tools; exposure is in the structured result.

The `mobility` section answers what the carried inventory unlocks, which the
stack list alone does not say: a route falls at most three blocks unassisted,
a longer descent is planned only as a water-bucket drop of up to eighty blocks
onto a loaded safe floor, and the same carried bucket is what the footing
reflex spends to save a fall nobody planned. Scaffold placement, which is what
lets a route pillar up or bridge a gap, needs an admitted carried block.

The rendered section is deliberately two lines, because it renders on every
status read: an available movement costs only its count, and the consequence
is spelled out just where something is lost — `no_water_bucket`, or
`water_evaporates_here` in the Nether, or `policy_disabled` when `bucket_drops`
or `bucket_fall_save` is switched off in the survival policy. A third line
appears only when `dig_straight_down` is switched off, saying routes descend by
staircase. The structured
`mobility` field carries the full detail either way. These are the planner's
standing limits, not a claim about the terrain: an available drop still needs
a safe landing under it.

The connected runtime also refreshes these two tables automatically after
inventory, equipment, window, and lifecycle events (batched over 250 ms), with
a one-second heartbeat for idle status. External readers can query SQLite
without calling a tool. Check `bot_status.updated_at` for freshness; rows remain
as the last observation after disconnect. Open-container player slots are mapped
back to player-inventory coordinates. The table is current state, not an item history.

The `endFight` section lists every loaded crystal ID and position, loaded
dragon health and phase, a perch-only head-position estimate, and observed
dragon breath clouds. An empty list means nothing is loaded, not that the
dragon or crystals have been killed.

### `view_blocks`

Use `view_blocks` to read blocks without moving. `find` names up to
eight block kinds (block names, or block tags: `logs` is the natural logs) and lists, for each, the nearest matches across every loaded
chunk with their distance and the blocks above and below; the count found is
reported whatever the `limit`, which defaults to twelve per name, up to a thousand (`more` says there are
more: counting every stone loaded once stalled the runtime). `box` reads every cell
of a small box around a point, drawn as one grid per layer with a legend, up to
nine across and seven high, with `kinds`: for each block name in the box, the tool class it is mined with
(its game-data `mineable/<tool>` material: pickaxe, shovel, axe, hoe, or none) and whether it is solid. `cells`
reads exact cells. `kinds` describes named blocks from game data alone: tool class, solidity, the tools without
which they drop nothing, and the game's block tags they belong to (`logs`, `crops`, `mineable/axe`...), extracted
from the server jar per version (`src/world/data/block-tags/`). Every block is reported
with its name and whether it is solid, open, or liquid, and a liquid's source or
flowing level. Success proves the report came from the live loaded world; a
name Minecraft has no block for fails the read. Defined in
[src/actions/view-blocks/contract.ts](../../src/actions/view-blocks/contract.ts).

Light levels are not yet published: a native 1.21.4 probe observed changed
glowstone blocks while Mineflayer's cached block-light readings stayed zero,
even though the server's saved chunk contained nonzero light data. Exposing
those cached values as current light would misrepresent spawn conditions.

### `view_frontier`

Use `view_frontier` to render a spatial ASCII map of explored chunks and
identify the nearest unexplored border. Arguments include `perspective`
(`"biome"`, `"surface_water"`, or `"all"`), map dimensions `width` and
`height`, and an optional zoom scale `chunks_per_cell`. Success proves the
server rendered the map from SQLite chunk records and computed the distance and
compass heading to the nearest uncommitted chunk. Defined in
[src/actions/view-frontier/contract.ts](../../src/actions/view-frontier/contract.ts).

### `query_bot_data`

Use `query_bot_data` to inspect detailed world observations, historical
records, container contents, or Minecraft registry facts using SQL. The only
argument is `sql`, which requires exactly one read-only SQLite `SELECT` or
`WITH` statement. Success proves the query executed within safety bounds and
returned matching rows without altering the database. Defined in
[src/actions/query-bot-data/contract.ts](../../src/actions/query-bot-data/contract.ts).

### `read_recent_events`

Use `read_recent_events` to inspect durable game events such as chat
messages, player deaths, and hostile encounters. The primary argument is `limit`
(1 to 100, default 20). Success proves the server returned an oldest-first page
of unread events and atomically advanced the bot's read cursor to the highest
returned event ID. It remains available during foreground execution; its event
cursor is independent of foreground result retrieval. Defined in
[src/actions/read-recent-events/contract.ts](../../src/actions/read-recent-events/contract.ts).

### `place_sign`

Place one carried sign at integer `x`, `y`, `z`, with its front toward `facing`
(`north`, `south`, `east`, or `west`). `attach` defaults to `ground`; `wall`
uses the full supporting block behind the text. `sign_item` selects a carried
registry member of the sign family, otherwise the first carried member is used.
Supply `lines` with one to four strings, each at most 45 characters without CR
or LF; omitted lines become empty strings.

The action waits for the server's editor permission before writing and confirms
the four front lines from a new block entity answer. Its `sign` evidence gives
the target, observed block and lines, requested facing and attachment, `placed`,
and `confirmed`. A placed sign without confirmed text returns `partial`
`PLACE_SIGN_TEXT_UNCONFIRMED`; read it before deciding what to do next. Missing
items list the family's `members`. Occupied cells return `existing` (including
front and back lines for a sign). With `fill_blank: true`, an existing sign known
blank on both sides is opened with one click and filled without using a sign item;
its evidence has `placed: false`. Text on either side refuses with `CELL_TAKEN`.
Unknown text refuses with `PLACE_SIGN_TEXT_UNKNOWN`; no editor after the click
returns `PLACE_SIGN_NO_EDITOR`. A cut preserves the one-click budget, and an
unconfirmed edit is read back before another write is considered.
Unloaded targets, missing support and foreign protected regions refuse placement.

### `read_signs`

Read one loaded cell with all of `x`, `y`, and `z`, or scan nearby loaded signs with `max_distance` (1–64, default 16) and `limit` (1–32, default 16). Each reading includes the block, position, four front and back lines, and `known`, which is false when the sign's text has not loaded. An unloaded cell is refused.

### `view_protected_regions`

List the protected regions this bot's digging and building respect, in its current dimension, near a point: all of `x`, `y` and `z`, or none for the bot's block. `radius` (1–1024, default 128) is the horizontal distance from the point to a region's nearest side; `peers_only: true` lists only other bots' regions. Each row gives `regionId`, `dimension`, `min`, `max`, `owner`, `label`, `heldBy` (the bot that stored it) and `peer`. An own region carries the id `unprotect_region` takes; another bot's region of this world has `peer: true` and `regionId: null`, since its id belongs to that bot's data. Rows come nearest first, own before peer at equal distance, at most 200; `truncated` is true when more were near. Read-only; it runs beside the foreground action and always succeeds.

### `view_item_family`

Use `view_item_family` with `family` (an item family such as `sign`) to list its `members` in registry order. The result includes the requested `family` and does not change the world.

### `view_crafting_requirements`

Use `view_crafting_requirements` to evaluate a recipe tree before
attempting to craft items. The argument is `items`, an array of requested item
names and counts. Success proves the planner analyzed available inventory,
determined required intermediary steps, identified missing leaf ingredients, and
checked whether a crafting table is needed, without modifying inventory.
The optional `avoid` array softly penalizes missing leaf units before seen evidence
and `prefer`; it does not assert that a material is absent. Carried units remain
usable, and when all alternatives need avoided leaves the best concrete unmet plan
is still returned. Defined in
[src/actions/view-crafting-requirements/contract.ts](../../src/actions/view-crafting-requirements/contract.ts).

### `view_smelting_recipes`

Use `view_smelting_recipes` to learn what a furnace makes before smelting with
`smelt_item`. The argument is `items`, 1 to 16 item names looked up as furnace
outputs. Success reports, per item, the recipes that make it (any one of their
`inputs` cooks into `count` of the item, in `cookingTicks`; none when no furnace
makes it) and every furnace fuel with how many items one of it smelts. Recipes
come from the game's own data: `src/world/data/smelting/<version>.json`,
generated from the vanilla server jar by `src/world/smelting-extract.ts` (tags
resolved); a server newer than every shipped file uses the nearest older one
(`dataVersion` says which). Fuel values are the game's hard-coded burn times.
`[UNKNOWN_SMELT_ITEMS]` names items Minecraft does not have;
`[SMELTING_DATA_UNAVAILABLE]` means no data ships for this version or any older
one. Reads nothing in the world. Defined in
[src/actions/view-smelting-recipes/contract.ts](../../src/actions/view-smelting-recipes/contract.ts).

### `view_block_drops`

Use `view_block_drops` to learn where an item comes from before gathering it,
or what a block drops. The arguments are `items`, `blocks`, `mobs` and `names`,
up to 16 names each, at least one name in all four. Success reports, per item, the blocks an
ordinary break by hand gathers it from, each with `chance` (how often one break
yields it, at no fortune) and `planted` (the block is a crop the item grows
into, such as wheat for wheat seeds, listed after the wild sources), and the
`mobs` that drop it when killed, each with `chance` and `hostile` (the game's
hostile category: a fight, not a hunt), from the entity loot tables
(`src/world/data/mob-drops/<version>.json`, `src/world/mob-drops-extract.ts`;
conditions on the kill, such as a player kill or a fire, are left out); and per
block, every drop in loot order with the `tool` it needs (`silk_touch`,
`shears`, `shears or silk_touch`, or an item) and the block `state` it needs
(a crop's ripe `age`). Drops come from the game's own loot tables:
`src/world/data/block-drops/<version>.json`, generated from the vanilla server
jar by `src/world/block-drops-extract.ts`; a server newer than every shipped
file uses the nearest older one, an older patch of the same minor version the
nearest newer one (`dataVersion` says which). `collect_block`
reads the same data for the item a break yields and how many breaks a request
may take. `[UNKNOWN_DROP_NAMES]` names what Minecraft does not have;
`[DROP_DATA_UNAVAILABLE]` means no data ships for this version or any older
one. `mobs` gives, per mob, whether it spawns in the bot's dimension (`spawnsInDimension`,
a boolean), how many are `loaded` now, and (when none are loaded) its kept `sightings`
places, newest first; also `hostile`, `spawnData` (whether this version ships spawn data),
`biomes` (the biome spawner lists it is in, in this dimension), `elsewhere` (the other
dimensions it spawns in), `explored` (the nearest explored chunk of one of those
biomes, from the frontier) and `fight` (the species melee margin, when priced). The
chance is left out. `names` tells, per word, whether it is a `block`, `item`,
`mob`, `creature` (a mob whose game category ends in ` mobs`),
or `biome` of this version, with the biome's `biomeDimension` and
`biomeCategory`; a word that is none of them lists its `closest` Minecraft
names. The blocks part reads only the game data; an item's `mobs` read what
`mobs` reads (loaded entities, sightings, the frontier and the bot's gear); `names`
reads the server's biome names and the game data (biome dimension, category, closest
names). Defined in
[src/actions/view-block-drops/contract.ts](../../src/actions/view-block-drops/contract.ts).

## Notes

### `note_save`

Save one `note` with required `context` explaining the motivation and circumstances
for remembering it. The host adds the bot identity, UTC `rememberedAt`, dimension,
feet position, and `worldAgeTicks`. Each call appends a note to `main.notes` in the
current world's bot data. Notes survive restarts when bot-data storage is persistent.
Saving uses the foreground task slot. Defined in
[src/actions/note-save/contract.ts](../../src/actions/note-save/contract.ts).

`worldAgeTicks` is the latest server-reported world age, not time of day or personal
playtime. It excludes time while the world is stopped, persists across server
restarts, and still advances when the world ticks without the bot. It is `null`
before the first server time update. At normal speed, 20 ticks equal one second.

### `note_read`

Return the latest `n` notes for this bot, newest first (`n` defaults to 10 and must
be a positive integer). Each result includes all the saved fields. Reads are
available during another action and do not mark, change, or delete notes. There is
no automatic expiry. For older notes or different filters, query `main.notes` with
`query_bot_data`. Defined in
[src/actions/note-read/contract.ts](../../src/actions/note-read/contract.ts).

### `note_delete`

Delete this bot's own notes by id (`note_ids`, 1 to 500 positive integers, from
`note_read` or `main.notes`). Another bot's notes are never deleted: ids that are not
this bot's, or no longer exist, come back in `notDeleted`, the rest in `deleted`.
Deleting cannot be undone and uses the foreground task slot. Defined in
[src/actions/note-delete/contract.ts](../../src/actions/note-delete/contract.ts).

### `memory_save`

Save one structured memory: `kind` (lowercase letters, digits and underscores, the caller's own word),
optional `subject` (what it is about within its kind, up to 200 characters), `version` (the caller's version of its
`data` shape, 1 or more), `data` (a JSON object, at most 16 KiB), `note` (one sentence for people, 1 to 2000
characters) and `replace` (default false). The host adds the bot identity, UTC `savedAt`, dimension, feet position
and `worldAgeTicks`. With `replace: true`, this bot's older memories of the same kind and subject are deleted in the
same write and counted in `replaced`, so an update cannot lose the memory. The runtime knows no kinds: it stores what
it is given in `main.memories`. Runs beside the foreground action. Defined in
[src/actions/memory-save/contract.ts](../../src/actions/memory-save/contract.ts).

### `memory_forget`

Delete this bot's own memories by id (`memory_ids`, 1 to 500 positive integers, from `main.memories`). Another bot's
memories are never deleted: ids that are not this bot's, or no longer exist, come back in `notForgotten`, the rest in
`forgotten`. Forgetting cannot be undone. Runs beside the foreground action. Defined in
[src/actions/memory-forget/contract.ts](../../src/actions/memory-forget/contract.ts).

### `protect_region`

Protect a box of blocks in the current dimension from this bot's own digging and
scaffolding: every route refuses to break or place a block inside it, `collect_block`
never takes a block inside it (the refusal reason names the region), and walking
through and opening doors stay allowed. Give `corner_a` and `corner_b`, or `center`
and `radius` (0-31); each side is at most 64 blocks and at most 64 regions exist.
`owner` is whose build it is (a player's name; omitted, the bot's own).
`build_structure` still works inside regions its own bot owns and refuses a request
with cells in anyone else's (`[BUILD_PROTECTED_REGION]`). Every bot of the same world
also respects the regions the other bots stored (read from their bot-data files every
5 s, named "<bot>'s protected area" with no id), whoever the `owner` is. The same box for the same
owner returns the existing region with `created: false`. Errors: `[REGION_TOO_LARGE]`,
`[REGION_LIMIT_REACHED]`. Regions persist in `main.protected_regions`. Runs beside the
foreground action. Defined in
[src/actions/protect-region/contract.ts](../../src/actions/protect-region/contract.ts).

### `unprotect_region`

Remove one protected region by `region_id`, so routes may dig and place there again.
Errors: `[REGION_NOT_FOUND]`, and `[REGION_NOT_HELD]` for a region another bot stored
(only that bot can remove it). Runs beside the foreground action. Defined in
[src/actions/unprotect-region/contract.ts](../../src/actions/unprotect-region/contract.ts).

## Tools that move the bot across terrain

### `navigate`

Use `navigate` to walk, jump, bridge, or dig to an absolute world
location. Primary arguments are `x`, `z`, optional feet coordinate `y` (omit to
target ground level), acceptance `range`, `scaffold` to allow block placement,
and `build` to deliberately scaffold into mid-air. `keep_items` lists item ids
(at most 64) the route must not place as scaffold: blocks the caller keeps for
later work. The fallback scaffold, which bridges with a common carried block
when none of the policy's scaffold blocks is carried, skips them too. An id that
names no carried block changes nothing. `reserve_items` lists up to 64
`{item, count}` entries (count 1 to 2304) the route may place only while it
carries more than `count` of that item: blocks kept for later work by count, so
a spare above the need may still bridge. The fallback scaffold honours it too,
and an item named in `keep_items` is never placed whatever its count here.
Success proves the bot's
feet arrived within the specified range of the destination.
When digging is enabled, the route continues after a selected tool's tier is lost (pickaxe, shovel, axe, hoe, sword). The result reports each loss and the remaining tool in
`navigation.toolsLost`. If progress slows to a crawl, the slow-walk window
ends the route with `[NAVIGATION_SLOW]`.

Routes never set off across deep open water (water at least three deep, nine or more blocks across both ways: the
sea, wide lakes; rivers and coasts are swum), for every action that moves the bot; a bot already out on it swims
back. When a `navigate` route stops short and the straight way on crosses deep open water, it fails with
`[NAVIGATION_DEEP_WATER]` naming where the water starts, or, with a boat carried, walks to the water's edge at the
water's level, puts the boat in, rides it straight across, gets off at the far shore, takes the boat back and goes on
(`boatBlocks` in the evidence; `[NAVIGATION_BOAT_FAILED]` when the crossing could not be made). With a boat carried and
24 or more blocks of deep open water on the straight way, the boat is taken at once instead of a way round. At the far
shore the boat goes along to a bank at most one block above the water, or a step is cut into the bank from the boat.
Kelp, seagrass and waterlogged blocks count as water.

Active portal cells are not navigation destinations. Use `enter_nether_portal`
or `enter_end_portal` with the active portal block's explicit `x`, `y`, `z`.
Both actions wait for the server to position the bot in the destination.
`enter_nether_portal` crosses between the Overworld and Nether;
`enter_end_portal` crosses between the Overworld and End. Entry remains
separate from `activate_portal`.
If the final portal step or the positioned-arrival signal remains absent for
30 seconds, the action settles with `PORTAL_ENTRY_TIMEOUT` and its observations.

An immediate return request made while the bot still occupies its arrival
portal is refused with `PORTAL_ALREADY_INSIDE`: remaining inside can refresh
the native portal cooldown indefinitely. Leave the opening, allow the cooldown
to expire, then call the same portal action for the return.

Entry to the Nether or End returns `PORTAL_LOW_SUPPLIES` before movement
when fewer than **16 auto-edible food items** or **32 arrows** (regular, spectral or tipped) are
carried. Food uses the hunger reflex's allowed foods; counts are items, not
stacks or hunger points. The response includes both observed counts. Retry
with `allow_low_supplies: true` to proceed deliberately despite the warning.
Returning to the Overworld is exempt. These are preparation thresholds, not
physical requirements for a portal to work.

For example, `enter_nether_portal({x: 126, y: 63, z: 292})` walks into that
portal and waits for arrival. Add `allow_low_supplies: true` to override its
supply warning.

Before entering the End, `enter_end_portal` requires a personal respawn bed
confirmed by a native sleep event in the current session within
`respawn_within` blocks (default 128). Mineflayer's `spawnPoint` is the world
spawn used by compasses, so it is not used as bed evidence. A loaded confirmed
bed is checked again before entry; an unloaded bed remains an earlier
observation, not proof that the block still exists. Missing, stale, or distant
evidence is refused unless `allow_distant_respawn: true`. Return to the
Overworld is exempt.

Results name the starting and ending dimensions. `remainingDistance` is null
after a dimension change; coordinates in different dimensions cannot supply a
meaningful remaining distance. Unexpected dimension changes on ordinary routes
still fail. Defined in
[src/actions/portal-entry/contract.ts](../../src/actions/portal-entry/contract.ts).

### `locate_stronghold`

Use two calls with the same `search_id` (default `stronghold`).
`phase: "estimate"` (default) records the initial two bearings and returns
success once triangulation provides an approximate X/Z position. Poor geometry
may require a wider baseline and another bearing. It stops before the journey.
The result includes straight-line distance and walking minutes at 4.3 blocks/s;
this is a baseline, not a computed path or terrain-aware ETA.

Prepare for the Ender Dragon: carved pumpkin, bow, 64 arrows (regular, spectral or tipped), 16
auto-edible food items, iron-or-better helmet/chestplate/leggings/boots and
sword or axe, and a shield. Equipped items count. `phase: "locate"` checks this
same checklist and reports missing items before moving. Supply them or set
`continue_without_recommended_items: true` to depart anyway.

The locate phase reuses SQL bearings, approaches the estimate, makes a local
refinement throw (reusing a saved local throw on resumption), then surveys
loaded columns within `search_radius` (128 blocks by default). Locate success
requires an observed `end_portal_frame` and records `stronghold_located`.
Estimate success is explicitly unconfirmed and does not create that event.
This locates the structure; it does not enter it or fill the portal.
Routes may dig but do not scaffold.
An airborne eye keeps being recorded after cancellation; stopping the runtime
retains the samples already received. Defined in
[src/actions/locate-stronghold/contract.ts](../../src/actions/locate-stronghold/contract.ts).

### `explore_frontier`

Use `explore_frontier` to push the boundary of explored territory into
unknown chunks. Arguments are `heading` in degrees (0° North, 90° East, 180°
South, 270° West) and `chunks` to extend (1 to 8). Success proves the bot walked
successive path legs and newly loaded chunk columns committed to SQLite along
that heading. Defined in
[src/actions/explore-frontier/contract.ts](../../src/actions/explore-frontier/contract.ts).

Exploration can detour sideways while advancing that heading. Its scaffold
placement penalty is 80, compared with 20 for ordinary navigation: each placed
block adds the cost of roughly 16 walking blocks, encouraging existing terrain
over long bridges. This is a route preference; necessary bridges remain allowed.

### `build_structure`

Use `build_structure` to make every cell of a structure hold its
block. Unknown block names reject the request before building and return
`structure: null`; they do not produce a completed empty audit.
`on_tool_loss` is `stop` by default and returns partial progress when clearing
wrong blocks loses a required tool tier. Set it to `continue` to keep the same
build running with the remaining tool.
The structure is given as `blocks`, a list of `{x, y, z, block_name}`
up to 256 cells, or as `portal_frame`, the interior's lowest corner and an
axis, which expands to 10 obsidian, four cobblestone corner supports, and six interior
cells that must be air. The supports remain in place and do not prevent activation.
Use explicit `blocks` for custom designs, including different corner materials.
A cell whose block is `air` is dug clear rather than placed, whatever
`remove_wrong_blocks` says. A cell may add `facing` (`north`, `south`, `east`,
`west`) for a block Minecraft orients by the player's facing, such as a door:
the bot looks that way while placing it, and the same block facing elsewhere
counts as a wrong block. A house door should face along its doorway, or its
open panel lies across the way through. A cell may also add `half` (`top`,
`bottom`, or `double` for a slab: two slabs in one cell) for stairs, slabs (their
`type`) and trapdoors, `axis` (`x`, `y`, `z`) for logs and other blocks with an
axis, `hinge` (`left`, `right`, with `facing`: the side the door's hinges are on)
for a door, and `open` (`true`, `false`) for a door, trapdoor or gate, used by
hand once placed. The bot gets them as a player
would (ADR-013): an axis from the face it places against (a horizontal beam
waits for a neighbour on its axis), a half from placing against the block above
or below, or from clicking a side face above or below its middle. A block in
another state counts as wrong, and the audit names its state. Stair corner
shapes are left to Minecraft. `keep` lists up to
2048 more cells routes may not dig while the call works (a house passes its claim
sign cells). `keep_region` names one of the bot's own protected regions, the box
the structure stands in: the call's routes dig no block standing inside it except
the call's own cells and the scaffold they placed, so a house built part by part
names its region instead of listing its earlier parts. A region of another owner,
another bot's or another dimension is refused before any block with
`[BUILD_KEEP_REGION]`. The call's own correct cells are always kept. `reserve_items` lists up to 64 `{item, count}` entries (count
1 to 2304): scaffold blocks the call's routes place only while they carry more
than `count` of them, kept for a later stage of the structure. The action is
a thin contract over the navigation library's build process, which is
Baritone's builder loop: it places and digs what is in reach from where the
bot stands, lowest first, and otherwise routes under one goal of every
workable cell that is re-evaluated as cells are placed, with the cells already
right protected from the route and never spent as scaffold. It never places a
block into its own cells or one that would seal it in; standing inside a
structure it is asked to close, it steps out first. `remove_wrong_blocks` digs
a cell holding the wrong block first. The result is an audit of cells placed,
dug, and still wrong, with the wrong cells grouped by why they were left —
holding another block, nothing to place against, block not carried, would seal
the bot in, or refused — and the materials short. Sending the same structure
again resumes or audits it. Defined in
[src/actions/build-structure/contract.ts](../../src/actions/build-structure/contract.ts).

### `activate_portal`

Use `activate_portal` with `x`, `y`, `z` of an obsidian frame block
(or a Nether interior cell), or an `end_portal_frame` block. It validates the
complete frame and uses carried `flint_and_steel` for a Nether portal, or
`ender_eye` for each empty End socket. End frames must form the twelve-block,
inward-facing ring, and the bot must carry enough eyes for all missing sockets.
The bot stays outside the opening while activating it. Entering is a separate
action.

Success requires observing every interior portal block: the Nether rectangle,
or all nine `end_portal` blocks. An already active portal succeeds without
items. Repeating after cancellation re-reads the world and skips filled sockets;
inserted eyes persist in frame block states, so no additional SQLite record is
needed. Results report portal cells before and after, plus filled End sockets.
Defined in
[src/actions/activate-portal/contract.ts](../../src/actions/activate-portal/contract.ts).

## Tools that gather materials

### `pick_up_items`

`pick_up_items` sweeps currently loaded dropped-item entities. Supply `item` to filter by exact registry name, or `x`, `y`, `z`, and `radius` (maximum 32) to choose an area. `recover_death_items: true` instead goes to the pile of the last death when it may still hold items, else to the newest earlier pile in the current dimension not yet looked for within 800 blocks, with radius 16; it is refused with `NOTHING_LOST` when there is none, and a recovery that reaches its pile marks the visit. The result reports net inventory gains and distinguishes unreachable items, full inventory, a confirmed take by another entity (`taken_by_other`, with its name in nullable `takenBy`), and disappearance without a confirmed gain.

Recovery refuses after five minutes of wall time as a conservative boundary. Minecraft advances a dropped item's despawn age only while its chunk is loaded, so wall-clock age cannot establish that older drops have despawned.

### `collect_block`

Use `collect_block` to mine blocks and pick up their dropped items.
Important arguments are `block_name` (an exact block name, or a block tag such as `logs`, which means the
natural logs of the trees; any other tag selects all its members, from the server jar's tags per version), the requested `count` of drops to gather,
optional specific coordinates `x`, `y`, and `z`, and `scaffold` permission.
Set `drop` to an item id when that particular drop is the goal, for example
`{block_name: "gravel", drop: "flint", count: 2}`. Only blocks whose ordinary
loot contains that item match, and only gains of that item count toward `count`,
progress, and completion. `collected.gainedByItem` also reports byproducts such
as gravel. The named drop's chance sets the break budget, still capped by
`max_breaks`; inventory capacity asks for room for that item. Same-need
substitution is disabled with `drop`. Without it, counting is unchanged.
An impossible drop is refused before work with `[COLLECT_UNKNOWN_DROP]`, naming
the available drops so another drop or tool can be chosen.
When every eligible source would yield itself with the policy's selected carried
silk-touch tool, that refusal names the silk-touch tool and its actual drops.
With exact coordinates, omit `count` or set it to `1`. Larger counts are rejected
before the action starts; omit all three coordinates to collect multiple blocks.
`on_tool_loss` defaults to `stop`, preserving the observed partial vein when the
best required harvest tier drops. `continue` lets the same request use its
remaining tool; losing the last usable tool still reports the physical stop.
Without coordinates it mines the closest matching blocks it can reach, wherever
they are, including blocks the bot placed itself; navigate to the area first
when a particular deposit matters. `max_distance` keeps the whole run within that
many blocks (horizontally) of where it started: no farther target, no exploring;
with none left in range it stops `[NO_TARGET_IN_RANGE]`, naming the nearest
loaded one beyond the range and its distance. A `block_name` that is no block and no tag (an item such as
`coal`, a misspelling, the singular `log`) fails at once with `[COLLECT_UNKNOWN_BLOCK]`, before any walking or digging:
it lists the blocks that drop the item, or says to craft or smelt it, or lists the closest names. `max_breaks` caps the blocks the run may
break (otherwise the drop chance sets the budget: a rare drop may break hundreds). Without coordinates a block inside a
place claimed by another's sign (a claim sign beside a door, read by the sign watch) is passed over, its owner named in
the rejection; a run left with only claimed blocks fails `[NO_REACHABLE_MATCHING_TARGETS]` and says to set
`ignore_claims: true` to take them anyway, or look elsewhere. `ignore_claims` (default `false`) takes them; exact
coordinates are never refused for a claim, and the bot's own claims are never passed over. The best carried tool for each block is
equipped automatically. The response lists every cell broken with its distance
from where the run started, so the model can see which deposit was mined.

Supply `cave_caution` (0 to 1) for a numeric preference, or `cave_boldness`
(`cautious`, `steady`, `bold`) to draw a preference from the persona and current
gear exposure. These inputs are mutually exclusive. With neither supplied,
collection keeps its usual scan and result. A supplied policy classifies sources
and ranks known cave targets by distance plus effective caution times 64 blocks.
On a play-safe inherited draw, a cave target is admitted only within a radius of
`max(16, 2 × (64 − 90 × gear exposure))` blocks from the bot, unrounded (gear exposure 1 gives 16);
a cave target farther out is refused. When the last scan admits no target and refused at least one cave block, the call
fails (or is partial) with `[CAVE_TARGETS_TOO_FAR]`, and its receipt gives the admitted radius and the refused count;
a new call draws again. A route-guard end or a missing-tool seal keeps its own code. Numeric
caution and an off draw still mine caves when those are the available targets.
Numeric effective caution is the supplied caution times gear exposure. Inherited policy draws once
per invocation from the shared caution curve: effective caution is 1 when the draw
is below the chance, otherwise 0. It adds the whole 64-block cost or none, without
multiplying by exposure or probability again. Cave chance uses danger 1 and factor
1; surface night uses the same chance (factor 1, ADR-030) and does not affect collection.

Weighing runs at any time and in any weather, with known time and weather, positive
effective caution and non-peaceful difficulty. Exact coordinates, peaceful
difficulty, zero caution, or unknown time/weather keep the usual target
order and report why. An inherited draw that turns preference off reports
`chance draw`; classification still runs. A cave is dry two-high air with at least four blocks over
its head; a target is classified by cave cells within three blocks. The reader
has a 512-read budget per scan. An unloaded or unread source stays unknown.

`collected.caves` reports the policy, exposure, effective caution, observed cave,
open and unknown breaks, candidate reach, and the maximum passed-over cave count
with that scan's nearest witness. Known sources also carry `brokenAt[].cave`.
These totals span resumes of the request; `caves.runs` retains one receipt per
invocation, including zero breaks, early stops, failures and cancellation, using
the gear observed at that invocation's start. Each inherited receipt adds `risk`
with curve version, danger, factor, precise chance, draw and `playSafe`, and
`eligibleScans`/`appliedScans` counting actual scan eligibility and evaluated
weighting independently of the final skip reason. Its result line preserves the
precise draw, even beside the chance boundary. A resumed request rebuilds its
reader and gear and draws again. Physical cave counters credit each cell only
once across resumes. Source labels are
retained at the observed break, so later roof changes cannot relabel the result;
unknown sources never count as open. A fresh request starts fresh totals.

While weighing, if every admitted candidate of the requested kind is known to
be in a cave, collection also searches for blocks whose ordinary drops serve
the same recipe need. `for_item` limits that need to one recipe result; without
it, a direct collect considers all interchangeable recipes. `allow_same_need`
defaults to true; set it to false when the item itself is the goal. Unknown or
empty candidate sets, an open requested-kind candidate, and disabled weighing
do not expand the search. Alternatives obey the same range and mining safety
checks. Their admitted drops count toward inventory gains and stay reserved
from scaffold and liquid isolation across resumes. `collected.caves.sameNeed`
names the asked drop, the alternative items actually gained, and `forItem`
(null when omitted); candidate names alone never populate it. Replan crafting
with the reported inventory when a substitute is gathered.

Unless `allow_full_inventory` is true, capacity is checked both at admission
and during collection. Admission asks whether any item the selector could yield
has room; once a drop is on the ground, the check asks whether that item can
enter, so a spare stack of one wood does not keep the bot waiting on a log of
another. If pickups fill the last compatible stack before the requested quantity
is reached, collection releases navigation and reports partial gains with
`INVENTORY_FULL` instead of waiting beside an uncollectable drop. Either way, a
drop the bot has stood in for three seconds without an inventory gain is given
up rather than held until the server despawns it.

A loaded group of matching targets walled in by blocks the collection policy cannot open is refused at admission. `[NO_REACHABLE_MATCHING_TARGETS]` names the surrounding blocks, their protection or other cause, and, for an unharvestable wall, the required tool class. The optional `sealed` receipt lists the boundary blocks, causes, tool classes and applicable tools; it combines boundaries when several groups are sealed. Carry an appropriate tool or choose another area. An exact-coordinate request is not refused by this group check.

When the collection's own route searches keep ending with the same blocked answer (four in a row, or fewer once 80 s have passed since the first of them; nothing broken, gained or reached and no nearer approach), the call fails with `[NO_REACHABLE_MATCHING_TARGETS]`, the most-met block, the tool class it needs and how far the bot walked; `sealed` carries the same boundary and `collected.routingRefusal` holds `{ unproductiveSearches, limit }`. A confirmed break, a gain, an arrival or a nearer approach starts the count again. Carry the named tool and collect again, or choose another area.

A target touching water needs a drainable face, dry working ground and enough carried building blocks before any walk; water directly above remains refused. `[TARGETS_UNDER_WATER]` means every match was refused in water and none was walked to; carry the named blocks or choose another area. A target with lava against it
is mined once each lava face has been closed with a carried block, so
collecting obsidian means carrying a stack of cobblestone. A target that cannot
be taken says why in numbers — `3 lava faces, 1 block carried` — rather than
naming a policy.

Name the block to break, not the item wanted. `cobblestone` and
`cobbled_deepslate` are the no-silk-touch drops of `stone` and `deepslate`,
which are almost everywhere underground, while naturally placed cobblestone is
structure-bound and most often the walls of a dungeon around a spawner. Asking
for `cobblestone` by name therefore routes the bot to that spawner. Ask for
`stone` when the item is the point; ask for `cobblestone` when those placed
blocks are.

Obsidian is the one block the bot makes rather than finds. Ask for obsidian
while carrying a water bucket and, when no obsidian is loaded, the loaded lava
pools become targets like any other: the route walks to a lip, the bot pours
through the pool at its floor so the water lands in the lava itself, breaks
the rock in the way first when a pool is under a lid, scoops the water back,
and mines what formed. There is no separate cast tool.

Success proves the requested quantity of items entered the bot's inventory
following observed mining and pickup. Defined in
[src/actions/collect-block/contract.ts](../../src/actions/collect-block/contract.ts).

### `collect_mob_drop`

Use `collect_mob_drop` to find and kill loaded mobs of one type for their drops.
Arguments are `mob_name`, the target `drop_name`, and the requested `count`.

A hostile `mob_name` is refused before the pursuit takes a step unless a shield
is carried and `combat.shield` permits raising it. Hostility is the entity
registry's own category, so it covers the species whose narrower `type` field
misreads them - hoglins, phantoms, slimes, magma cubes, ghasts - alongside the
obvious skeletons and creepers; passive quarry is never gated. The refusal is
`HUNT_NO_SHIELD` with termination `shield_required`, and it is re-checked on
every leg, so a shield that breaks mid-hunt stops the next one, and that refusal reads `Refused to go on: no shield remains after the hunt began` with the drops already carried. Passing
`allow_without_shield: true` admits the same request as a deliberate choice to
take unblocked hits; it is not a fallback to retry the refusal with.
The walk to the chosen mob is the hunt's own navigation process: it selects the
loaded match, preferring estimated supported loot landings over lava, and routes
to contact range with no radius bound — so a mob
sixty-five blocks off is reached, not refused — and gives up on one target after
two stopped routes rather than on the species. Each target is then fought from
contact range through the same combat controller the hostile reflex uses, so a
hunted blaze is met with the shield raised through its fireball bursts and an
enderman is fought from under a two-block roof when one is near; the reflex
leaves a fight the hunt is already fighting alone, and a hostile that reaches
the bot between kills is the reflex's fight, after which the hunt resumes. The
reflex fights, never evades, a mob of the hunted species while health permits
fighting; only the health and creeper rules withdraw from quarry. After
each kill the hunt picks up the requested drop, then whatever else fell, and it
starts by gathering requested drops already lying nearby, which is how a reflex
kill's drops reach the inventory. Combat uses the connected policy's weapon,
terrain, recovery and health permissions. It does not change those permissions
or reset an override when the collection finishes.
When permitted, low health suspends combat for protection and
recovery using carried supplies. A rejected shelter or fighting position is local
to that geometry; a failed construction can withdraw to a different recovery cell.
Exhausted recovery, missing required supplies, exhausted reachable targets, and
execution failures are explicit stopping facts. The action does not obtain new
supplies or explore for unloaded mobs. By default it returns when no loaded
quarry remains. Its evidence lists the quarry the client holds at return,
nearest first, and the drops still lying loaded at return; drops picked up or
gone are counted, not listed. `observe_for_ms` opts into a finite wait in the action, measured
from the first absence; fights and reflex suspension do not renew that window. It is game
time at 20 ticks a second (45 000 = 900 world ticks at any server speed), ending at the first
server time packet after it; a wall-clock backstop of 3 x (ticks + 20) x 50 ms ends it on a
stopped server; with no server time heard it is real milliseconds.

`camp_spawner: true` additionally remembers the nearest loaded spawner at
admission and requires a positive `observe_for_ms`. After an absence wait, it
navigates within three blocks of that same source and waits for at most the
same duration there. If already at the source, only the at-source wait applies.
New quarry resumes collection. No quarry at the deadline returns
`observation_exhausted` with partial inventory and the usual handoff evidence.
Each absence episode has those finite waits; this is not a total duration limit
on fights or navigation. Reflex suspension and displacement do not reset either
deadline. The remembered source, phase and deadlines appear in request evidence.
The action does not assume the spawner matches the requested species or that
lighting, space and spawn rules permit spawning. Missing/destroyed spawners and
failed return routes produce `spawner_unavailable` or `spawner_unreachable`.

For example, `{ "mob_name": "blaze", "drop_name": "blaze_rod", "count": 12,
"camp_spawner": true, "observe_for_ms": 45000 }` waits at most 45 seconds of game
time (900 world ticks) away before returning, then the same at the source without quarry.

The result separates `termination`, explaining collection's end, from `handoff`,
which records observed safety or an unsafe/interrupted withdrawal under the same policy. Success proves
the requested drop entered inventory and a safe handoff was observed; evidence also reports
the combat styles used, the ranged windups met with the shield, the other drops
collected, and every loaded mob the pursuit saw with its position and distance,
so a mob the routes could not reach can be walked to and hunted again. Defined
in [src/actions/hunt-mob/contract.ts](../../src/actions/hunt-mob/contract.ts).

### `destroy_end_crystal`

Incoming dragon body contact may use the shared automatic enclosure and recovery
when hide/terrain policy permits, supported dragon-resistant footing is observed,
and sufficient end stone or obsidian is carried. The same crystal action resumes
after the required health target is reached and the dragon has passed; normal
navigation opens its exit. With recovery prohibited, successful defence can
resume at the engagement health floor without eating or waiting to heal.
Landing uses the existing low approach instead of roofing the prepared head
sightline. Breath or lost cover invalidates the shelter.
Unavailable or exhausted required healing returns `END_SHELTER_STOPPED` with current
health, hunger, and the recovery reason instead of resuming attacks wounded.

Select one loaded crystal with `entity_id`, choose `weapon: "auto" | "bow" |
"melee"` (`auto` by default), and for melee `approach: "staircase" | "pillar"`
(`staircase` by default). Auto preserves inventory-based selection: a
permitted carried bow and arrow are preferred, then melee. Explicit bow refuses
with `weapon_unavailable` before movement when the bow or ammunition is missing.
Explicit melee skips shooting even while the bow and arrows remain carried.
The combat controller approaches a clear bow trajectory outside the crystal explosion radius, draws and fires, and
handles immediate dragon hazards locally. Success requires an observed death
or an explosion at that crystal's position. An unconfirmed shot reports
`shot_missed`; losing sight of an entity is not a death receipt. After a released
shot loses observation, the action returns near the recorded native tower and
waits for fresh server updates. A loaded site verified empty completes the
action; a crystal still present remains eligible for another attempt. The action
does not choose the next crystal. Native firing gaps can be used where a clear
trajectory exists. Bow navigation searches toward observed standing positions
with valid shots, rather than a fixed distance from the tower, and rechecks the
shot after arrival. Melee plans a fixed spiral staircase around the observed tower
and uses the same re-auditing builder as `build_structure`. It counts missing
end-stone blocks before building; `[CRYSTAL_STAIRCASE_SHORTFALL]` reports the
required, carried and additional amounts. Gather the shortfall and retry the
same crystal: completed treads are reused, missing treads repaired, and walking
routes preserve the staircase. Treads attach directly to obsidian where possible;
lower supports bridge the tower's corner gaps. End-stone placement must be permitted by policy.
The tower itself is never mined. On narrow towers the swing comes from the rim
one block below the pedestal's top face, where an intact bedrock or obsidian
pedestal shields the whole body; a guarded tower's one corner bar is the only
block cleared. On wider towers that rim is out of melee reach, so the bot steps
onto the top layer and swings from the disc cell farthest from the crystal that
still reaches it. The pedestal still blocks every blast ray to the lower body
there, and the action reproduces the server's explosion and armor arithmetic
before the swing: it refuses with `[CRYSTAL_BLAST_UNSAFE]` unless the estimated
damage after worn armor, plus a two-point margin, leaves health above
`combat.critical_health` (enchantments are not credited; a live swing in
diamond armor lost 5.7 health against an estimate of 5.3). A live reach and
line-of-sight check precedes every swing. The action then returns to supported
ground within four blocks of where the climb began, leaving the staircase in
place for reuse. `approach: "pillar"` skips the staircase: the route scaffolds
straight up beside the tower with carried blocks from the policy's scaffold list
to the same swing stance, refuses with `[CRYSTAL_PILLAR_SHORTFALL]` when too few
are carried, and digs back down through its own pillar on the return. It is
faster and needs fewer blocks than the spiral but leaves nothing to walk on for
a second visit; the staircase shortfall message quotes the pillar's block count
so a caller can choose. Failures remain explicit. Combat policy permissions
take precedence over the requested weapon. Pending and final evidence records
the crystal phase, chosen weapon, scaffold placement and recovery, cage digging,
time and distance of the first swing, the blast stance with its exposure and
estimated damage, health lost to the explosion, and the measured return to
ground. Route travel never counts as target damage or
survival. Defined in
[src/actions/destroy-end-crystal/contract.ts](../../src/actions/destroy-end-crystal/contract.ts).

End combat actions yield to ordinary hostile defense when another mob threatens
the bot. Such a takeover returns `[HOSTILE_CONTACT]` cancellation to the caller;
after defense releases the body, the caller may select its next action. A
cancelled perch request does not silently start a new perch window.

For resumable body requests, an exhausted automatic evade or an unreflected
deflection keeps the request suspended through the hostile reflex's next
decision. A further response decides resume or return. A decision with no
response resumes on stand-down, no contact or no sensed hostile when no incoming
projectile remains. Its receipt says the reflex stood down and names each live
held target and its current distance, including targets beyond sensing range.
Other non-response decisions return the request with its last receipt. The result's `interruptions` records
the ordered response receipts and the final chain summary, also on resume.

### `attack_dragon_perch`

Select one loaded dragon with `entity_id`. Call `prepare_dragon_perch` separately
to establish a reusable low staging notch. The attack uses its surface entrance
when the strafing dragon needs a sightline, then attempts the
existing passage below for landing. It
approaches the estimated settled head and swings upward with weapon cooldowns,
and responds to breath, projectiles and observed perched contact geometry.
Navigation can excavate an immediate head stance, using only permitted
dragon-resistant scaffold materials. Active attacking and retreat never repeat
general preparation. Scanning duration does not abort a usable head approach.
Head routes remain low, and jump clearance is checked for actual jumping
transitions so level walking beneath an overhead cloud remains available.
On observed takeoff it withdraws from danger and requires ten consecutive clear,
supported physics ticks before returning control. An incomplete retreat is a
failed action, with damage evidence retained. The call returns after takeoff,
observed dragon death, a physical failure, or caller cancellation. It reports
issued attacks separately from observed health change, time to first damage
from both request admission and observed perch entry, time in each stage,
minimum health and the last concrete attack blocker. Waiting has no action
deadline; a cancelled or lost observation is not a kill. This implements one
perch window, so the caller decides whether to repeat it. Defined in
[src/actions/attack-dragon-perch/contract.ts](../../src/actions/attack-dragon-perch/contract.ts).

### `shoot_dragon`

Select a loaded flying dragon with `entity_id`. Each call attempts at most one
full-charge bow shot from the current footing, then reports observed health loss
or a missed/unconfirmed shot. Repeat calls to keep attacking. It uses the carried
bow and arrows permitted by `combat.bow`, leads the estimated 5-by-3-block body,
checks the curved arrow path, and retains a released shot across interruptions.
Sitting dragons are immune to arrows; use the perch action or wait for takeoff.

`hitbox_margin` defaults to **0.5 blocks**, accepts **0–1.25**, and insets each
face of the predicted body. Larger values require more agreement between recent
motion estimates and conserve arrows by waiting for a steadier or closer pass.
It does not change the 64-block firing limit, swoop detection, or evasion distances.
Sudden turns and arrow spread can still cause misses. After 200 aiming ticks
without a usable shot, the action returns its blocker so the caller can reposition.
Defense can extend that time. Normal nonlethal damage does not clear a stale
native strafe target; bow damage provides a separate way to attack that dragon.

### `prepare_dragon_perch`

Select one loaded dragon with `entity_id` before it lands. While the dragon is
flying, the combat controller excavates one low approach outside the fountain
and opens its sightline to the expected body eye, without swinging. Preparation
creates an outward ascent with permitted dragon-resistant blocks and physically
walks down, up and back down without construction, allowing at most four seconds
per leg. A viewing shaft alone is not readiness. The controller retains the
selected notch across calls for the same dragon and dimension; every route still
checks current terrain and hazards. The call
returns when that staging notch is ready, or early when
the observed landing approach begins, so the caller can immediately start
`attack_dragon_perch`. Progress reports the prepared position, current stage,
and any physical blocker. A stopped preparation reports what blocked it and
never claims that the dragon was attacked or killed. `view_status` reports the
dragon's phase name, its estimated current perched head, and a separate tentative
landing head position. Landing direction can reverse; preparation is not a
guaranteed striking stance or protection from every cloud. A passage obstructed
by standing or jump exposure returns `[PERCH_PASSAGE_CLOUDED]` with coordinates
and advice to wait for clearance or choose another route. Preparation that takes
damage stops after defense instead of repeatedly attempting that excavation.
Defined in
[src/actions/prepare-dragon-perch/contract.ts](../../src/actions/prepare-dragon-perch/contract.ts).

### `use_container`

Use `use_container` to interact with stationary storage containers like
chests and barrels. Key arguments are `operation` (`"inspect"`, `"deposit"`,
`"withdraw"`, or `"organize"`), block coordinates `x`, `y`, `z`, transfer list
`items`, or target `item_order`. Success proves the container opened, the
requested transfer or reorganization completed, and the resulting slot layout
was committed to SQLite. Defined in
[src/actions/use-container/contract.ts](../../src/actions/use-container/contract.ts).

### `use_bucket`

Use `use_bucket` to scoop a water or lava source into a carried bucket,
or to pour a full bucket into one exact cell. Arguments are `action` (`fill` or
`pour`), `liquid` (`water` by default, or `lava`), and for a pour, or for a
fill that names its source, the cell coordinates `x`, `y`, `z`. A fill without
a cell scoops the nearest source found the way mining finds ore, through the
navigation module's exploration primitive: every loaded column is searched, and
when none holds one the bot explores outward for a bounded time before the
result says none was found and leaves the next move to the model. A named cell
is checked before the walk rather than after it, so a wrong cell fails in a
millisecond; a fill named at a flowing cell scoops the source feeding it when
one is within a few cells. Success proves the bot navigated within reach, the
bucket in its hand changed, and for a pour the cell holds the liquid; a pour
also reports the blocks the liquid made within ten blocks of it, by name
(`formed`: obsidian from lava sources, cobblestone from flowing lava, stone
where lava met water), counting only cells that held liquid. A full bucket's ray stops at a solid face and the liquid
lands in the cell in front of it, so a pour needs a face the bot can actually
see from where it stands. To obtain obsidian, ask `collect_block` for it while
carrying a water bucket — casting is part of mining, not of the bucket.
Defined in
[src/actions/use-bucket/contract.ts](../../src/actions/use-bucket/contract.ts).

### `tend_crops`

Use `tend_crops` to farm a rectangle of soil the way a player does. The
arguments are two corners `x1`, `z1`, `x2`, `z2` (at most 16 x 16 cells) and
`y`, the soil level (the dirt or farmland; crops grow at `y + 1`); `plant` is
the item to plant on empty farmland; `harvest` and `till` default to true.
The bot first walks the plot breaking ripe crops (ripe in the state the game's
loot tables drop the crop in: wheat at age 7, beetroots at age 3) and grass or
flowers standing on the soil, picks up what they dropped, then tills each soil
cell with the best carried hoe (right-click on the top face, confirmed by the
cell changing; coarse dirt takes two) and plants it with `plant`, or, without
`plant`, a cell harvested in this call with that crop's own seed (its unripe
drop) when carried. Unripe crops are left growing. Water, leveling and fences
are the caller's: a cell that is not soil is reported, not changed. Its routes
never dig farmland or crops and place no scaffold. Success means no cell was
left for a reason other than growing crops or water; the result counts what was
harvested, cleared, tilled and planted, the items gained, the cells skipped by
reason, the plot as it was found (`before.crops`, read once at the start of
the call, by block and age) and the plot afterwards (`after`: crops by block and
age, `ripeAge` — the age each standing crop block is ripe at, from its loot
table or else its last age —, empty farmland, farmland not hydrated, water).
`[TEND_NO_HOE]` and `[TEND_PLANT_MISSING]`
refuse before any work; `[TEND_STALLED]` ends a run where no cell changed for
3 600 world ticks (180 s at 20 tps), with a 180 s bound when the server clock stops
and a 543 s wall backstop. The result names both real seconds and observed world ticks. Defined in
[src/actions/tend-crops/contract.ts](../../src/actions/tend-crops/contract.ts).

## Tools that craft and smelt items

### `craft_item`

Set `temporary_workstation: true` to place a carried crafting table, execute the
whole batch at that table, and collect it before returning. This mode requires
a table already in inventory, even if one exists nearby; otherwise it returns
`WORKSTATION_NOT_CARRIED`. The `workstation` receipt records the placed position
and whether pickup was observed. Failed crafting also attempts pickup. If
pickup fails, the call cannot succeed and reports `WORKSTATION_NOT_RECOVERED`.
Cancellation releases control promptly and can leave the table behind.

A temporary furnace also requires a carried harvest tool; otherwise
`WORKSTATION_NO_HARVEST_TOOL` refuses before placement.

Use `craft_item` to craft finished goods through the recursive recipe
planner. The argument is `items`, a list of target item names and counts. When
a recipe needs a crafting table and none is within reach, a carried table is
placed on a cell chosen beside the bot and the result says where. If no table
is carried, one is crafted only when the inventory can also fund the requested
batch. `inventoryBefore` remains the original count; `usedForWorkstation`
separately records a carried table spent on preparation. Success
proves the planned recipe batch was executed and the requested items were
observed in the bot's inventory. Each item's `confirmed` says whether the
server sent the count it gained before the action stopped waiting; see
[Why does a receipt say a count was not confirmed?](concepts.md#why-does-a-receipt-say-a-count-was-not-confirmed).
Defined in
[src/actions/craft-item/contract.ts](../../src/actions/craft-item/contract.ts).

### `smelt_item`

An input without a shipped furnace recipe is refused with `SMELT_NOT_SMELTABLE`;
if it is a smelting output, the refusal lists its recipe inputs.

Use `smelt_item` to smelt raw ores or cook food inside an empty furnace.
Arguments are `item_name`, input `count`, `fuel_item_name`, and furnace
coordinates `x`, `y`, `z`. Success proves the input and fuel were inserted into
an empty furnace, cooking completed, residual fuel was recovered, and the
finished product entered inventory. Alternatively, omit all coordinates and
set `temporary_workstation: true` to place and recover a carried furnace for
the call. This has the same missing-workstation, cleanup, and cancellation
outcomes as temporary crafting. Recovery uses normal block collection, so a
furnace needs a suitable carried pickaxe. A furnace whose slots could not be
emptied is left intact and reported as unrecovered. Smelting accepts one input
type per call, with `count` selecting the batch size.

The pending checkpoint reports furnace input, buffered fuel, output, current
cook progress, active-fuel progress, and how long cook progress has remained
unchanged. The action does not assume twenty server ticks per second. It stops
when cooking completes, fuel is exhausted with input remaining, cook progress
truly stalls, or the outer safety bound is reached. A partial result names the
cooked output, raw input, and buffered fuel actually recovered, together with
the last observed cook and fuel progress. Slot recovery has its own bounded
settlement, so cancellation or disconnection cannot leave the request waiting
indefinitely. Defined in
[src/actions/smelt-item/contract.ts](../../src/actions/smelt-item/contract.ts).

## Tools that help the bot survive

### `eat_food`

Use `eat_food` to replenish hunger and saturation from carried supplies.
The argument is `food_name`, specifying an exact carried item. Success proves
the item was equipped and consumed through Mineflayer, and reports the observed
hunger, saturation, and inventory change. The result's `confirmed` says whether
the server sent the slot that lost the food before the action stopped waiting;
see [Why does a receipt say a count was not confirmed?](concepts.md#why-does-a-receipt-say-a-count-was-not-confirmed).
Defined in [src/actions/eat-food/contract.ts](../../src/actions/eat-food/contract.ts).

### `drop_item`

Drop named carried items, optionally walking to a named player before tossing
them. Each entry accepts `item_name` and an optional `count`; omitting the count
drops all carried stacks of that item; a count smaller than the copies of a tool gives up the most worn copy first. Worn armor and the off-hand are excluded,
and the held item requires `allow_equipped`. A toss on the ground (no hole, no player) is refused with `[DROP_GROUND_UNAVAILABLE]` while the bot is in the air: it could not walk off and would pick the items up again. Results report the observed inventory
decrease. Collection and hunting ignore the resulting item entities as targets.
With `to_player`, the bot walks up to the player and tosses only once they have stood still within 2 blocks for
10 ticks of world age (a tossed item can be taken only after its pickup delay, so a walking player is elsewhere by then);
a player who walks beyond 2 blocks is walked up to again. The walks and the wait share 10 s of wall clock: a player who
does not stand still in that time fails the call with `[DROP_RECIPIENT_MOVING]`, nothing tossed, and the next call can
hand over again once they stop. The other codes of a hand-over are `[DROP_PLAYER_NOT_FOUND]`, `[DROP_PLAYER_UNREACHABLE]`
and `[DROP_PLAYER_LEFT]`.
After a toss on the ground or to a player, the bot walks a few blocks off so it does not pick the items back up: at most
12 blocks of path or 5 s of wall clock for all its sides (the step back from a hole shares the same limit); a toss
cut short may lie within reach and read `[DROP_PICKED_UP]`. A hand-over the server reports as fully taken by the
named player counts as given whatever the bag shows after: the bag recount cannot lower it below what the player took.
Set `in_a_hole: true` to create a dry, enclosed disposal pit below pickup height
beside the bot. Underground, this can excavate an opening into a tunnel wall
before digging the pit. Existing suitable pits can be reused. The bot stays on
its supporting ground; liquid boundaries, falling blocks, and unbreakable terrain
can prevent preparation. This cannot be combined
with `to_player`. Hole disposal additionally verifies that the tossed items
landed at the bottom; the result includes the hole's bottom coordinates. The
bot then plugs the shaft above the discards with a carried full block (scaffold
material first; never a falling block or a workstation) and walks a few blocks
clear of the pit, so a following `collect_block` or other route does not lead
straight back into it. The result's `holeClosure` reports the block used, how
many were placed, the bot's final distance from the hole, and any reason the
hole stayed open; neither step changes the drop's status. When a hole drop would bury every
block that could plug it, up to 2 are kept carried for the plug; that item's
entry reports them as `keptForPlug`; the plug uses them, and if it could not they stay carried
for the next drop of that item to bury.
Defined in [src/actions/drop-item/contract.ts](../../src/actions/drop-item/contract.ts).

### `equip`

Use `equip` to wear armor, hold a tool or weapon, or put a shield in the
off-hand. The argument is `items`, up to six carried item names each with an
optional `destination`; armor goes to its own slot, a shield to the off-hand,
and anything else to the hand unless told otherwise. The result reports what
every equipment slot holds afterwards. Defined in
[src/actions/equip/contract.ts](../../src/actions/equip/contract.ts).

Instead of `items`, pass `{"best":true}` to wear the best carried armor in
head, torso, legs, and feet order, then put the best shield in the off-hand and
hold the best melee weapon. Ranking uses the game's measured armor points,
toughness, and damage per second, with remaining durability breaking ties.
Slots already holding their best are left alone. The selected list is resolved
once on the first attempt, and its copies are followed through earlier swaps
and reflex resumes. Finished entries remain in the report; the slot summary
always shows current equipment, including after a death. With nothing better,
the action succeeds with no entries and says `Nothing better is carried.`
Give either `items` or `best: true`; giving both or neither is refused.

To choose one copy, read the inventory slots and durability in `view_status`
and pass `source_slot`, for example
`{"items":[{"item_name":"shield","source_slot":24}]}`. The slot is checked when
that entry executes; a different item or empty slot fails without selecting a
fallback. Success verifies the selected item's properties in the destination.
Without a source slot, a matching equipped item is kept, otherwise the first
carried match is selected. Earlier entries can move items used by later entries.

### `sleep`

Use `sleep` to skip the night or set the player's respawn point. It
takes no tool-specific arguments. Success proves the bot reached a bed within 32
blocks or placed one from inventory, entered the bed without hostile
interference, and woke when morning arrived or the respawn point was set (a day take-back, below, proves none of these).
At night the call returns when you are out of bed: in the morning, or earlier
with the reason (`[BED_WOKE_AT_NIGHT]`: out of bed with the night still on;
`[BED_NIGHT_NOT_OVER]`: still in bed when the wait ended). The wait counts
server ticks, so a slow server gets the same game time.
A carried bed is placed only inside a
protected region you may build in or in a closed pocket underground; elsewhere the call uses a free bed standing in
such a region, else answers `[BED_NO_SAFE_ZONE]`. Before it sleeps in a bed it placed outside every protected region, it
closes a roof opened over its head with a carried building block, if it has one (only that one cell, and only when the
rest of the pocket around the bed is closed). The answer then names that block and its cell in `roofClosed`, and says
so in a sentence (a cancelled call carries no evidence, so it names neither). After a night slept to the morning, a bed that `sleep` itself placed
outside every protected region is broken and carried again (`bedTakeBack` says the outcome). A later `sleep` call by
day that would use such a bed standing in reach takes it back instead where possible (`succeeded` whatever the outcome, which `bedTakeBack` says; `respawnSet` false). A bed inside a
protected region, or placed another way, stays.
Defined in [src/actions/sleep/contract.ts](../../src/actions/sleep/contract.ts).

### `raw_action`

Use `raw_action` only as a bounded escape hatch when normal actions refuse and
the bot is wedged. Each call owns the foreground body for one attempt and does
not navigate or resume. Choose one operation:

- `look`: give either `yaw` and `pitch` in radians, or an `x`, `y`, `z` point.
- `dig`: give the exact reachable block cell. The held tool is used; digging is
  refused while the body is in lava.
- `place`: give a carried `block_name`, the support block's `x`, `y`, `z`, and
  its `face` (`up`, `down`, `north`, `south`, `east`, or `west`).
- `swing`: omit `entity_id` for one arm swing, or name a loaded entity for one
  attack.
- `use_item`: activate the held item in `hand` or `off-hand` for one tick, then
  release it.
- `control`: hold one control `state` for `ticks` from 1 through 40. Cancellation
  releases that state before the foreground body is returned.

The result reports observed before/after position, heading, inventory, and any
target block or entity. This deliberately bypasses route planning and the
ordinary actions' footing and terrain-policy refusals. Foreground survival
ownership, cancellation, server reach, and the no-dig-in-lava boundary still
apply.

### `place_block`

Use `place_block` to put down one carried block. With `block_name` and
coordinates `x`, `y`, `z` the bot navigates within reach of that exact cell,
verifies an adjacent solid support face, places the block, and confirms the
cell changed. With `block_name` alone it picks the nearest clear, supported
cell within reach of where it stands, which is how to put down a crafting
table, furnace, or chest without knowing the surroundings. A named cell holding
water or lava is filled rather than refused, because vanilla replaces a fluid
cell with the block placed into it; a cell chosen for the bot is always dry.
The result's
`confirmed` says whether the server sent the slot that lost the block before
the action stopped waiting; see
[Why does a receipt say a count was not confirmed?](concepts.md#why-does-a-receipt-say-a-count-was-not-confirmed).
Defined in
[src/actions/place-block/contract.ts](../../src/actions/place-block/contract.ts).

## Tools that manage session control

### `cancel_foreground_action`

Use `cancel_foreground_action` with `action_id` and `reason` to request that
specific objective stop. A necessary reflex can complete safe release; the
objective will not resume. A settled target is an idempotent no-op and an unknown
ID is refused. Wait for the result before replacement work. The MCP contract is
defined in [src/server/async-tools.ts](../../src/server/async-tools.ts).

### `send_message`

Use `send_message` to communicate with other players via in-game public
chat. The argument is `message`, containing the text string to broadcast.
The optional `to` (a Minecraft username, 1 to 16 letters, digits or underscores)
whispers the message to that one player instead, with at most 233 characters so
it fits one `/tell` command. The player must be online (matched without regard
to case); otherwise the call fails with `[PLAYER_NOT_ONLINE]`, nothing is sent,
and the result's `to` repeats the name asked for (on success, the name as the
server spells it). A message holding `§` or a control character (U+0000-U+001F, U+007F) is refused before anything is sent, because the
server disconnects a client for it and the bot does not reconnect; the refusal tells the model to remove them and send again.
The optional `shout: true` sends the message as `/shout <message>` (at most 249
characters; not with `to`). On a server with localized chat, plain talk is heard
only within a range and a shout reaches everyone, at a small hunger cost; a shout
is confirmed by the same chat echo as public talk. On a server without `/shout`
the server answers "Unknown or incomplete command" and the call fails at once
with `[SHOUT_UNAVAILABLE]`, nothing sent. Talk heard from another player on a
localized-chat server arrives as a system line `[From N blocks away] <Name>
text`; it is recorded as an incoming `chat` event with `payload.distance` (blocks).
Success proves the message was sent and the bot observed its own chat echo
returned by the server (for a whisper, the server's
`commands.message.display.outgoing` line carrying the same text). It does not use the body: it runs beside any foreground
action without being refused or cancelling it, and is a direct call (no
`submission_id` or `wait_timeout_ms`). Defined in
[src/actions/send-message/contract.ts](../../src/actions/send-message/contract.ts).

## Diagnostic tools available only in debug mode

These tools exist only when the host enables debug actions. In host options this
corresponds to `debugExecuteJavaScript: true` in
[src/actions/index.ts](../../src/actions/index.ts), enabled on the command line
via `--debug-execute-javascript` in
[src/server/config.ts](../../src/server/config.ts).

### `debug_set_pathfinder_telemetry`

Use `debug_set_pathfinder_telemetry` to toggle detailed navigation telemetry in
the host process stdout log. The argument is boolean `enabled`. Success proves
the listener attached or detached from Pathfinder events without taking the
foreground action slot. Defined in
[src/actions/debug-set-pathfinder-telemetry/contract.ts](../../src/actions/debug-set-pathfinder-telemetry/contract.ts).

### `debug_execute_javascript`

Use `debug_execute_javascript` to run raw JavaScript against the live Mineflayer
instance when standard tools cannot achieve the task. The argument is `code`,
containing an asynchronous function body with `bot`, `Vec3`, and `console` in
scope. Success proves the code evaluated and returned inspectable text within
output size limits. Defined in
[src/actions/debug-execute-javascript/contract.ts](../../src/actions/debug-execute-javascript/contract.ts).

### `barter`

Use `barter` with an observed adult `piglin_id`, desired `item_name`,
additional `count`, and explicit `gold_budget`. It collects loaded desired drops
before offering gold, including when the budget is zero. Native interaction
offers one ingot at a time to that piglin. An interrupted or unconfirmed offer
still reserves budget; resumption retains the original inventory baseline and
budget. Success requires the requested additional items in inventory. The
receipt reports actual carried gain, observed gold spent, and offers used; it
does not claim that gold loss alone proves a completed exchange. Defined in
[src/actions/barter/contract.ts](../../src/actions/barter/contract.ts).
