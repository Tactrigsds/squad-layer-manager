# Building custom layer data

SLM reads its layers from a pair of artifacts: `layers_v<version>.bin.gz`, the layer table with its scores, and
`layer-data_v<version>.json`, the maps, factions, units and column definitions the table refers to.
[Layer data](../guide/operations/layer_data.md) describes how SLM loads a pair. This page describes how to build one,
to support a mod the shipped pair does not cover, or to score layers your own way.

`pnpm preprocess` (`src/scripts/preprocess.ts`) builds both halves of the pair from three inputs:

| Input                        | Holds                                                        | Tracked in git |
| ---------------------------- | ------------------------------------------------------------ | -------------- |
| `data/sources/<name>/`       | every layer and the factions and units it can be played with | yes            |
| `data/layers_v<version>.csv` | the scores, one row per layer and matchup                    | no (~150MB)    |
| `layer-db.json`              | the definitions of the score columns the csv carries         | no             |

The sources decide which layers exist. The csv and `layer-db.json` only attach values to layers the sources produce. A
layer without a csv row is still in the table, with no scores.

## Setting up

Work in a checkout of SLM with its dependencies installed (`pnpm install`). The csv and `layer-db.json` are not in the
repo, so fetch the ones the shipped pair was built from.

Each Layer Data release on GitHub carries the csv it was built from:

```sh
gh release download layer-db-v10.6.0 -R Tactrigsds/squad-layer-manager -p '*.csv' -D data
```

Preprocess bakes the column definitions it used into `layer-data.json`, so the shipped pair carries its own
`layer-db.json`:

```sh
jq '{columns: .extraColumns}' assets/layers/layer-data_v10.6.0.json > layer-db.json
```

## Building

```sh
LAYERS_OUTPUT_DIR=./out pnpm preprocess
```

Preprocess writes both halves of the pair into `LAYERS_OUTPUT_DIR`, which defaults to `assets/layers`, the pair the
image ships. Set it to keep the build out of the checkout's own artifacts.

The version of a build comes from the csv's file name: `data/layers_v10.6.0.csv` builds `layers_v10.6.0.bin.gz` and
`layer-data_v10.6.0.json`. With several csvs in `data/`, the highest semver wins unless `LAYERS_VERSION` pins one.
Rename the csv to give a custom build a version of its own, such as `layers_v10.6.0-myscores.1.csv`.

| Variable               | Default                               | Purpose                                      |
| ---------------------- | ------------------------------------- | -------------------------------------------- |
| `EXTRA_COLS_CSV_PATH`  | `data/layers_v{{LAYERS_VERSION}}.csv` | the scores csv, and the version of the build |
| `LAYER_DB_CONFIG_PATH` | `./layer-db.json`                     | the score column definitions                 |
| `LAYERS_OUTPUT_DIR`    | `assets/layers`                       | where the pair is written                    |
| `LAYERS_VERSION`       | `@latest`                             | pins which csv version to build              |

Without a `layer-db.json`, preprocess builds a table with no score columns.

## Extracting layers from the game

Each source's `layers.json` comes from the game's own files. `tools/layer-extractor` reads the cooked containers of a
Squad install and a mod with [CUE4Parse](https://github.com/FabianFG/CUE4Parse), and writes the maps, layers, faction
setups, units and vehicles they define in the [SquadLayerList](https://github.com/fantinodavide/SquadLayerList)
format. It needs no Squad SDK, and works on whatever version of the game and mods is on disk.

The extractor also writes a `FobRadio` block that SquadLayerList lacks: the FOB radios' bleed-out rules, which every
radio inherits from `BP_ForwardBase`. SLM times a radio's destruction from them, since the log never records one.
Preprocess takes the block from the vanilla source only. A layer data pair built before the block existed falls back
to the rules of Squad v10.6.3.

Each layer played over flags also gets an `objectives` block, read from its world's capture zones and graph:

- `firstFlags` lists, per team, the flags linked to the team's main. A RAAS layer lists every candidate zone of the
  clusters next to the main, because the game picks the lane and each cluster's zone when the match starts.
- `flagBleed`, `mercyBleed` and `captureTickets` record how tickets move with the flags. Each value is the layer's
  override, else the default set by the owning actor blueprint's component, else the component class's own default.
  `captureTickets` holds a gain and a loss for a flag taken from the opponent, and another pair for a flag that
  nobody held. The block is absent where the layer turns capture tickets off.

A world-partitioned layer keeps these actors in the layer's own package, so both kinds of layer extract the same way.
The extractor warns when an AAS, RAAS, Invasion or Skirmish layer yields no flags linked to its mains.

The extractor needs the .NET 10 SDK, which the repo's nix flake provides, and a Squad install. It looks for the game
at `~/.local/share/Steam/steamapps/common/Squad`. Pass `--game <squadInstall>` for an install elsewhere. Run it from
its directory:

```sh
cd tools/layer-extractor
nix develop path:../../nix -c dotnet run -- --vanilla --out ../../data/sources/vanilla/layers.json
```

### The base game

`--vanilla` exports the base game's layers, and takes about a minute. Re-export `data/sources/vanilla/layers.json`
after every game update that adds or changes layers, factions or units, then rebuild the pair.

An update can relabel a vehicle, or ship a vehicle setting without its vehicle type. Compare each unit's vehicle names
and classes in the new pair with the previous one, and pin anything that changed in the override tables of
`src/models/vehicles.models.ts`, such as `VEH_TYPE_OVERRIDES`. `pnpm release:layers <version> --dry-run --csv <path>`
builds a pair and stops, so it can be inspected before a release.

A pair is stamped with the game version it was exported from. The installed version is recorded in the game binary's
`ProductVersion`, such as `v10.7.0.727552.3539` for Squad v10.7.0. The first three numbers are the game version:

```sh
python3 -c "import re,sys; print(set(m.decode('utf-16le') for m in re.findall(rb'P\0r\0o\0d\0u\0c\0t\0V\0e\0r\0s\0i\0o\0n\0(?:\0\0)+v\0((?:[0-9.]\0)+)', open(sys.argv[1],'rb').read())))" \
  ~/.local/share/Steam/steamapps/common/Squad/SquadGame/Binaries/Win64/SquadGame-Win64-Shipping.exe
```

### Mods from the Steam Workshop

A mod is shipped only while it is updated for the current version of Squad. A mod last updated before the current game
version was released is left out of the pair, by removing its directory from `data/sources/`, until it is updated
again. These are the workshop items the mod sources come from, including the ones currently left out:

| Source                | Workshop id  |
| --------------------- | ------------ |
| `supermod`            | `3293347373` |
| `resurgence`          | `3687169051` |
| `galactic-contention` | `2428425228` |

Squad mods are published on the Steam Workshop, where each one has a numeric workshop id: the `id` in the mod's
workshop page URL. Pass the extractor the directory that holds the mod's files:

```sh
nix develop path:../../nix -c dotnet run -- <modDir> --out ../../data/sources/<name>/layers.json
```

The base game must still be installed, because a mod's layers refer to base game assets.

There are two ways to get a mod's files.

**Subscribe in Steam.** Steam downloads a subscribed mod into
`~/.local/share/Steam/steamapps/workshop/content/393380/<workshopId>`, where `393380` is Squad's app id. That
directory is the `<modDir>`. Steam downloads the whole mod, art included.

**Fetch only what the extractor reads.** `fetch-workshop-mod.sh` downloads about 5% of a mod, the dedicated-server
containers that hold layer data, with [DepotDownloader](https://github.com/SteamRE/DepotDownloader). It needs no Steam
account. Set `DEPOT_DOWNLOADER` if DepotDownloader is not at `~/.local/opt/depotdownloader/DepotDownloader`.

```sh
./fetch-workshop-mod.sh <workshopId> <outDir>
```

`<outDir>` is then the `<modDir>` to extract from.

### Inspecting game files

When an export comes out wrong, `list:<substring>` prints the mounted file paths that match, and `dump:<substring>`
prints the raw exports of the first matching package. Each takes `<modDir>` or `--vanilla`, such as
`dotnet run -- --vanilla list:FactionSetups`.

### Vehicle icons

The vehicle map icons under `src/assets/vehicle-icons` are extracted from the base game with
`textures:VehicleMapIcons`, then rebuilt with `pnpm build:vehicle-icons <dir>`. Mod vehicles have no icons.

### Kit icons

The kit icons under `src/assets/kit-icons`, and the role each one belongs to in `src/models/kit-icons.gen.ts`, are
extracted from the base game with `kit-icons`, then rebuilt with `pnpm build:kit-icons <dir>`:

```sh
dotnet run -- --vanilla kit-icons --out /tmp/kit-icons
pnpm build:kit-icons /tmp/kit-icons
```

`kit-icons` follows each role to its faction's role DataTable and reads the row's icon. It fails when a role's icon
cannot be found or written, so rerun it after a game update. A role the extraction has not seen, such as one from a
new faction or a mod, takes the icon of the base game roles with the same name (`Rifleman` for `MOD_Rifleman_01`).

## Custom scoring

### The csv

Each row of the csv scores one layer with one matchup. These columns identify the row:

| Column                   | Value                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `Layer`                  | the layer's name in game, such as `AlBasrah_AAS_v1` or `SU_GoingDark_Kohat_AAS_v1`                 |
| `Faction_1`, `Faction_2` | each team's faction, such as `ADF`                                                                 |
| `SubFac_1`, `SubFac_2`   | each team's unit type, such as `CombinedArms`. `Unit_1` and `Unit_2` are read when these are empty |
| `Scored`                 | optional. A row reading `False` is skipped                                                         |

Every other column is read only when `layer-db.json` defines it, and ignored otherwise. A row whose layer and matchup
the sources do not produce is skipped. Two rows for the same layer and matchup keep the first, with a warning. A
`Layer` value that names no layer and does not parse as one stops the build.

A RAAS row also scores the layer's FRAAS twin, and a row for a layer also scores its world partition (`_WP`) version,
so the csv needs neither.

### Column definitions

`layer-db.json` lists one definition per score column:

```json
{
	"columns": [
		{ "name": "Armor_1", "displayName": "Armor 1", "type": "float" },
		{ "name": "Armor_2", "displayName": "Armor 2", "type": "float" },
		{ "name": "Armor_Diff", "displayName": "Armor Diff", "type": "float" },
		{ "name": "Balance_Differential", "displayName": "Balance", "shortName": "BAL", "type": "float" },
		{ "name": "Z_Pool", "displayName": "Z Pool", "type": "boolean" }
	]
}
```

| Field         | Meaning                                                             |
| ------------- | ------------------------------------------------------------------- |
| `name`        | the csv header, and the column name filters and the layer table use |
| `displayName` | the column's label in the app                                       |
| `shortName`   | optional. A narrow label for table headers                          |
| `type`        | `float`, `integer` or `boolean`. String columns are rejected        |
| `precision`   | `float` only. Decimal places kept, 3 by default                     |

A name may not repeat a built-in column, such as `Map` or `Faction_1`. Preprocess writes a JSON schema for the file
to `assets/db-config-schema.json`, for editor completion.

### How the app shows scores

A score column is a column like any other: it can be shown in the layer table, filtered on, and sorted by. The layer
details panel also groups `float` columns by name:

| Name                   | Shown as                                            |
| ---------------------- | --------------------------------------------------- |
| `Balance_Differential` | the layer's headline balance score                  |
| `<X>_1` and `<X>_2`    | dimension `<X>` for each team                       |
| `<X>_Diff`             | the difference between the teams on dimension `<X>` |
| anything else          | listed with the layer's other scores                |

A dimension is charted per team only when `assets/score-ranges.json` lists it under `paired`, with the axis range to
draw it on. The `regular` entries set the range and pool cutoff drawn for `Balance_Differential` and `Asymmetry_Score`.
The file is compiled into the client, so charting a new dimension means editing it and building the image.

## Adding a mod

A mod adds a source: a directory under `data/sources/` holding the mod's `layers.json` and a `source.json` manifest.
[Mods from the Steam Workshop](#mods-from-the-steam-workshop) describes how to extract the mod's `layers.json`.

Preprocess takes each layer's map, gamemode, world partitioning, teams and factions from the export. The version is
read from the layer's name, because the game files record none. A variant the game files do not mark is also read from
the name, through the manifest's `versionSuffixes`: SuperMod's GoingDark (night) layers are versioned `V1GD`, as
world-partitioned layers are versioned `V1WP`. Layers that still share a map, gamemode and version, such as a mod's
size variants on one world, keep the shortest name's version, and the rest get a version derived from a hash of their
name.

`source.json` describes how to read the export. `data/sources/supermod/source.json` is a complete example.

| Field                   | Meaning                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `name`                  | the directory's name                                                           |
| `collection`            | the name and abbreviation of the collection every layer of the source lands in |
| `fraasVariants`         | whether to add a FRAAS twin for every RAAS layer                               |
| `mapAbbreviations`      | an abbreviation for every map the core table does not know                     |
| `gamemodeAbbreviations` | an abbreviation for every gamemode the core table does not know                |
| `gamemodeRenames`       | maps the export's spelling of a gamemode onto the catalog's                    |
| `mapRenames`            | maps the export's spelling of a map onto the catalog's                         |
| `versionSuffixes`       | a version suffix for every layer whose name has the given segment              |
| `extraUnitTypes`        | unit types beyond the core ones, with an abbreviation and short name           |
| `unitTypeOverrides`     | the unit type of a unit object whose name cannot be parsed                     |
| `layerOverrides`        | a value for a field a layer's export lacks, keyed by level name                |

Run `pnpm preprocess` after adding the source. It fails on the first gap in the manifest and names the layer, such as a
map with no abbreviation or two map layers that share a layer name. Add a manifest entry for each failure and run
it again.

A mod's layers have no scores until the csv has rows for them. Score them like any other layer, by their in-game name.

## Releasing

`pnpm release:layers <version>` builds the pair, runs the e2e suite against it, commits and pushes the pair to main,
then drafts a Layer Data release. The push needs a clean checkout of main. From a worktree, commit the pair on the
branch, run `pnpm release:layers <version> --no-preflight` to test the pair and draft the release without committing,
and publish the draft once the branch has merged.

## Deploying

Copy both halves of the pair into the `data/` directory of the deployment and restart SLM. A pair in `data/` takes
precedence over the one in the image. See [Layer data](../guide/operations/layer_data.md).

> [!WARNING]
> Filters, the layer table's columns and layer generation weights refer to score columns by name. When a new pair
> renames or removes a column, update every filter and setting that names it.
