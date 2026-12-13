# Layer rotation

These settings decide what SLM plays next: the next layer, the repeat rules, generated votes, saved rotations, and how
SLM picks layers at random.

## Next layer

The _Next Layer_ tab holds two settings, both off by default. They decide how SLM reacts when the server's next
layer changes underneath it.

_Override the next layer when it is set outside SLM_ covers the case where something other than SLM sets the next
layer, such as an in-game admin or another RCON tool. On, SLM sets it straight back to the next layer in the queue and
warns every in-game admin, naming the admin who set it when the server log does. Off, SLM adopts the change instead, and
puts that layer at the front of the queue.

The setting also applies when the server changes its next layer without logging the change. SLM checks the server's
next layer every few seconds, and acts on a mismatch with the queue that lasts longer than 20 seconds.

_Warn admins when the next layer changes_ sends every in-game admin the new next layer whenever it changes. A change
SLM overrides gets its own warning instead, so turning both on sends one warning per change.

SLM also warns every in-game admin when one of the following happens, regardless of these settings:

- a match starts on a layer other than the next layer the server last reported, and no in-game vote picked it.
- the server refuses the next layer SLM sets. SLM repeats this warning every 2 minutes and keeps retrying the layer.

![the Next Layer tab of the pool configuration window](../../images/configuring/pool_configuration_next_layer.png)

## Generated and automatic votes

Use the _Generation & Votes_ tab to set whether SLM generates layers or votes when the queue runs out, and when votes
start.

_Generate layers_ is on by default. With the setting off, SLM generates nothing: the queue stays empty until a user adds
to it, and SLM does not queue layer requests. Turning the setting back on with an empty queue generates a layer or vote
straight away.

With _Generate votes_ on, SLM generates a vote between 3 layers instead of a single layer when the queue runs out.

![the Generation & Votes tab, with generated votes switched on](../../images/configuring/pool_config_generation.png)

Each choice of a generated vote is on a different map. SLM draws the choices under the pool filter, the _Constrain
generated pool for_ filters and the repeat rules, the same as a single generated layer. When a
[layer request](../../features/layer_selection.md#layer-requests) is pending, SLM generates the requested layer on its
own. When the repeat rules leave fewer than 2 maps, SLM generates a single layer.

Use _Vote Display Options_ to choose the parts of each layer that players see when a generated vote starts. The map is
always shown, because the map is the one part the choices are certain to differ by.

With _Start votes automatically_ on, SLM starts the vote at the front of the queue once the match has run for _Delay
into the match_, 20 minutes by default. Write the delay as a number and a unit, such as `90s`, `20m` or `1h`. Turn
the setting off to leave every vote for an admin to start.

## Disabling SLM updates

SLM normally writes the next layer to the server over RCON. Use _Disable SLM Updates_, in the _Server Actions_ menu,
to stop SLM writing the next layer. The queue still runs and tracks what is played. SLM never sets the map itself,
and stops sending the recurring reminders and announcements that describe the queue as the rotation. Disable
updates to run SLM alongside something else that owns the rotation.

![Disable SLM Updates in the Server Actions menu](../../images/configuring/disable_slm_updates.png)

While updates are off, the queue panel carries an _SLM Updates Disabled_ alert naming who turned them off. Use
_Re-enable SLM Updates_ to turn them back on. Both need `squad-server:disable-slm-updates`.

![the SLM Updates Disabled alert above the queue](../../images/configuring/slm_updates_disabled.png)

SLM also stands down on its own when Squad's built-in vote is deciding the next layer, or when it infers that
voting was turned on with `AdminEnableVoting 1`. It reports that voting is enabled, and stops updating the next
layer until someone turns updates back on. Turning them back on disables voting.

![the dashboard while an in-game vote decides the next layer](../../images/features/ingame_vote.png)

## Repeat rules

A _repeat rule_ sets how soon a map, layer or faction may be played again, counting across both the queue and the
recent match history. Each rule covers one attribute.

Repeat rules are kept in _repeat rulesets_. A repeat ruleset is a named list of repeat rules that several servers and
rotations can share. Each server uses one repeat ruleset, and a new server gets a repeat ruleset of its own, named after
the server.

To change a server's repeat rules:

1. Open the _Repeat Rules_ tab of the pool configuration window.
2. Pick a repeat ruleset under _Repeat ruleset_, or keep the one shown.
3. Edit the rules.
4. Press _Save Changes_.

_Save Changes_ saves the rules into the repeat ruleset, so every server using that repeat ruleset gets the new rules.

Use _New repeat ruleset_, beside the picker, to create a repeat ruleset. It starts with a copy of the rules of the
repeat ruleset picked under _Copy rules from_, which is the one shown unless another is picked, or with the default
repeat rules. The server switches to the new repeat ruleset once _Save Changes_ is pressed. Use the pencil beside the picker to rename the repeat ruleset
shown. The settings page lists every repeat ruleset under _Repeat Rulesets_. A repeat ruleset can only be deleted
there, and only while no server or rotation uses it.

These are the rules a new server's repeat ruleset starts with:

![the repeat rules a new server's repeat ruleset starts with](../../images/configuring/default_repeat_rules.png)

They treat a layer as a repeat when it reuses:

- its `Map` within 4 matches
- its `Layer`, which is the map, gamemode and version together, within 7 matches
- its `Faction`, on the same side, within 3 matches

Repeat rules treat RAAS and FRAAS as one gamemode, `(F)RAAS`. A `Gamemode` rule counts RAAS after FRAAS as a
repeat, and a `Layer` rule counts `Narva_FRAAS_v1` after `Narva_RAAS_v1` as a repeat. _Target Values_ offers
`(F)RAAS` and layers such as `Narva_(F)RAAS_v1` as single entries that cover both.

A rule on a team-specific attribute such as `Faction` or `Unit` reads that side's own history, not both. One side can
still play a faction the other side played recently.

Use _Target Values_ to narrow a rule to named values:

![a repeat rule narrowed to Skorpo, over 10 matches](../../images/configuring/skorpo_repeat_rule.png)

That rule covers Skorpo alone, over 10 matches. A _Within_ of 0 turns a rule off.

A rule always hides its repeats behind the layer table's _Hide Repeats_. _Options_ decides what else it does:

- _Indicate_ marks a layer that breaks the rule wherever it is shown: the repeat icon on the queue item and in the
  layer table, and the underline on the field that repeats.
- _Warn_ warns the editor before saving a layer that breaks the rule, and warns in-game admins when one is about
  to be played.
- _Autogen_ applies the rule when autogenerating layers as well. It is on for all three defaults, and off for the
  Skorpo rule above.
- _Cross-team_ pools both teams together, so a value one team played counts as a repeat when the other team plays
  it. Only a rule on a team-specific attribute can take it.

A rule is named after its attribute, unless _Add label_ gives it a name of its own.

A seeding or training layer never breaks a repeat rule. A repeat rule looks back only as far as the most recent
seeding or training layer, whether played or queued. A vote ends the lookback the same way only when every choice is
a seeding or training layer.

### Fixing repeats

While editing the queue, use _Fix Repeats_ (the wand icon) to clear repeat warnings automatically. SLM reorders the
queue and swaps layers' teams to clear as many warnings as possible, with as few changes as possible. Moving a layer
one place and swapping a layer's teams each count as one change. SLM never swaps the teams of:

- an Invasion, Destruction or Insurgency layer
- a layer whose swapped matchup falls outside the pool
- a layer with a tag that has _Prevent swaps_ turned on

A layer that another admin is editing stays where it is. The changes stay in the draft until the queue is saved.

A repeat rule checks a layer against every choice of an earlier vote that has not taken place yet, because any of
those choices could still be played. Once the vote picks a winner, or ends with too few votes, the rule checks only
the layer the vote settled on. Aborting a vote puts all of its choices back in play.

## Undoing edits

Use _Undo_ and _Redo_ in the queue's header, or Ctrl+Z and Ctrl+Y (⌘Z and ⇧⌘Z on a Mac), to step back and forward
through your own edits to the queue. A saved rotation's editor provides the same buttons and keys. Click in an
editor before pressing the keys, so the keys reach that editor. Inside a text field, Ctrl+Z and Ctrl+Y undo and redo
the typing instead.

An undo takes back only your own edits. Another admin editing the queue at the same time keeps their edits, unless that
admin changed the same layer after the edit being undone. After a layer is deleted, the queue is cleared or the queue's edits are
discarded, SLM shows a message with an _Undo_ button. An edit can still be undone after a save. The undo is then a new
change that needs saving. Once another admin discards the queue's edits, there is nothing left to undo.

## Saved rotations

To create a rotation, press _New Rotation_ on the _Rotations_ page, and enter its name, ID and description in the
dialog that opens. Close the dialog to add layers first, and open it again with the pencil beside the name. Press
_Create_ to save the rotation with its layers. Other admins cannot see a new rotation's layers until it is created.

Creating a rotation needs `rotations:create`. Whoever created a rotation can edit it, along with the users and roles
added to it as contributors. `rotations:write-all` allows editing every rotation. Rotation tags, which group rotations on
the _Rotations_ page, are defined on the settings page under _Rotation tags_.

A note on an item added from a saved rotation shows a rotation icon in place of an author. Only an admin with
`queue:manage-all-notes` can change such a note.

### Rotation files

The toggle beside a rotation's _Layers_ heading switches between _Builder_, which shows the layers as a list, and _Text_
and _YAML_, which show them as plain text or YAML. The text holds the layers alone, without the rotation's name,
description, rotation tags or repeat ruleset. Both formats write a layer as the line SLM sends with `AdminSetNextLayer`, so a
layer line copied from one format pastes into the other.

```yaml
# Opening layer. Keep it light while the server fills.
- Gorodok_RAAS_v1 USA+Motorized RGF+Armored
- layer: Narva_AAS_v2 BAF+CombinedArms VDV+AirAssault
  tags: [Event Night]
- vote:
     - GooseBay_RAAS_v2 CRF+CombinedArms AFU+LightInfantry
     - Mutaha_TC_v1 TLF+Armored ADF+Mechanized
  display: [map, factions]
  duration: 3m
```

In YAML, each `#` line directly above a layer or a vote choice is a note on it. Tags are written by label. A vote's
first choice is its default. `display` sets what the vote shows players, from `map`, `gamemode`, `layer`, `factions`
and `units`, and `duration` sets how long the vote runs. A vote without them uses the server's vote settings.

Plain text holds one layer per line, with `#` lines as notes on the next layer. A `# TAGS:` line names the next
layer's tags by label, separated by `,`. A vote starts with a `# VOTE:` line, which takes the same `display` and
`duration` settings, separated by `;`. The vote's choices follow it, indented, and the vote ends at the next line that
is not indented.

```text
# Opening layer. Keep it light while the server fills.
Gorodok_RAAS_v1 USA+Motorized RGF+Armored
# TAGS: Event Night
Narva_AAS_v2 BAF+CombinedArms VDV+AirAssault
# VOTE: display map, factions; duration 3m
  GooseBay_RAAS_v2 CRF+CombinedArms AFU+LightInfantry
  Mutaha_TC_v1 TLF+Armored ADF+Mechanized
```

Typing into the text starts editing, as _Start Editing_ does. A change applies to the rotation's layers when typing
pauses. SLM lists every line it cannot read under _Problems_, underlines it in the text, and holds the change back until
each one is fixed. Click a problem to move the cursor to its line. A tag label that matches no tag also holds the change
back, until the label is created as a new tag, dropped, or mapped onto an existing tag. While a change is held back,
the view cannot be switched and the rotation cannot be saved.

The expand button beside _Reset_ fills the screen with the text. Press Esc to return to the page.

Use _Open File..._, or drop a `.yaml`, `.cfg` or `.txt` file onto a rotation's layers, to add the file's layers. Pick
_Add to start_ or _Add to end_ to put them before or after the rotation's layers, or _Replace_ to replace the
rotation's layers with them. A rotation with no layers takes the file's layers without asking. The result is shown as
text in the file's format, so any line SLM cannot read is listed there.

Use _Copy_ and _Download_ to take a rotation's layers out as text. In the _Builder_, _Open File..._, _Copy_ and
_Download_ are in the ⋯ menu, which offers each of _Copy_ and _Download_ as plain text or YAML. In _Text_ and _YAML_,
_Copy_ and _Download_ use the text on screen. Plain text downloads as a `.cfg` file.

_Add Rotation_ on the queue reads the same formats on its _Paste_ tab.

## Randomization

_Layer Generation Weights_ controls how SLM picks layers at random. It covers layer generation, which runs when
the queue runs out of layers, vote generation, and the layer table's random sort.

Generation walks down a configurable pick order of layer columns and matchups:

![the pick order of Layer Generation Weights](../../images/configuring/layer_weights_pick_order.png)

At each step it draws one value at random, using the weights configured for that column, and the draw narrows the pool
the next step draws from:

![the weight of each map, and the share of picks it works out to](../../images/configuring/layer_weights_maps.png)

An unlisted value weighs 0.1. Matchups are unordered, so `[ADF, PLA]` and `[PLA, ADF]` are one entry.

Generation keeps going down the pick order until one layer remains, or until the pick order runs out, in which case
it picks one of the remaining layers at random.

The weights are relative, not probabilities. SLM normalizes them against the values actually available at pick time, and
a value with no layers left is never picked. Your background filtering and the values already picked both narrow what
remains, so configured weights do not map cleanly onto the resulting distributions.
