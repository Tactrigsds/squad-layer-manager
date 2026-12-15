using CUE4Parse.FileProvider;
using CUE4Parse.UE4.Assets;
using CUE4Parse.UE4.Versions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Serilog;

// Extracts a SquadLayerList-schema layers.json (see data/sources/*/layers.json) straight from cooked game files:
// the local Squad install plus a workshop mod directory. This is a port of SquadLayerList's exporter.py, which can
// only run inside the Squad SDK's editor; here the same assets are read from the shipped IoStore containers via
// CUE4Parse. Squad's containers are unencrypted and cook with versioned properties, so no AES key or usmap needed.
//
// usage: LayerExtractor <modDir> [--game <squadInstall>] [--out <file>]
//        LayerExtractor --vanilla [--game <squadInstall>] [--out <file>]
//        LayerExtractor --plan <modDir> [--game <squadInstall>]
//   <modDir>   a workshop item directory (steamapps/workshop/content/393380/<id>) or any directory of mod paks
//   --vanilla  export the base game's layers. Omit <modDir>: a mounted mod can shadow base game assets
//   --plan     list which of the mod's .ucas containers hold layer data. Works from the .utoc indexes alone
//              (fetch-workshop-mod.sh downloads those first, then only the containers this prints)

var argv = new List<string>(args);
string? TakeOpt(string name)
{
	var i = argv.IndexOf(name);
	if (i < 0 || i + 1 >= argv.Count) return null;
	var v = argv[i + 1];
	argv.RemoveRange(i, 2);
	return v;
}
var gameDir = TakeOpt("--game")
	?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local/share/Steam/steamapps/common/Squad");
var outPath = TakeOpt("--out");
var vanilla = argv.Remove("--vanilla");
var plan = argv.Remove("--plan");
var command = argv.FirstOrDefault(a => a.StartsWith("list:") || a.StartsWith("dump:") || a.StartsWith("textures:") || a == "kit-icons");
var modDir = argv.FirstOrDefault(a => a != command);
if (modDir == null && (plan || !vanilla))
{
	throw new Exception("usage: LayerExtractor <modDir> [--game <squadInstall>] [--out <file>] [--vanilla] [--plan]");
}
var gamePaks = Path.Combine(gameDir, "SquadGame/Content/Paks");
if (!Directory.Exists(gamePaks))
{
	throw new Exception($"no Squad install at {gameDir} (missing SquadGame/Content/Paks); pass --game <squadInstall>");
}

Log.Logger = new LoggerConfiguration().WriteTo.Console(standardErrorFromLevel: Serilog.Events.LogEventLevel.Verbose).MinimumLevel.Error().CreateLogger();

// the package paths extraction reads out of a mod; --plan reports the containers that hold them, and a partial
// fetch that has only those containers still extracts completely
// GLD is Galactic Contention's spelling of Gameplay_Layer_Data. SuperMod prefixes its folder (0_Gameplay_Layer_Data),
// so that marker has no leading slash, and spells FactionSetups as FactionsSetups.
var neededPathMarkers = new[] { "Gameplay_Layer_Data/", "/GLD/", "/Settings/FactionSetups/", "/Settings/FactionsSetups/", "/Settings/Factions/", "/Settings/Availability/", "/Settings/Vehicle/", "/Gameplay/Rulesets/" };

// the gamemodes with a defending side; mirrors ASYMM_GAMEMODES in src/models/layer.models.ts
var asymmetricGamemodes = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Invasion", "Insurgency", "Destruction" };

if (plan)
{
	// a .utoc holds the container's entire directory index; the .ucas holds only bulk data. Stubbing empty .ucas
	// files lets the provider mount and list index-only fetches.
	foreach (var utoc in Directory.EnumerateFiles(modDir!, "*.utoc", SearchOption.AllDirectories))
	{
		var ucas = Path.ChangeExtension(utoc, ".ucas");
		if (!File.Exists(ucas)) File.Create(ucas).Dispose();
	}
}

var provider = new DefaultFileProvider(
	new DirectoryInfo(gamePaks),
	modDir != null ? new[] { new DirectoryInfo(modDir) } : Array.Empty<DirectoryInfo>(),
	SearchOption.AllDirectories,
	true,
	// Squad cooks UE5.4, unencrypted, with versioned properties. An engine upgrade needs this bumped; a switch to
	// unversioned cooks would also need a .usmap
	new VersionContainer(EGame.GAME_UE5_4));
provider.Initialize();
provider.Mount();
Console.Error.WriteLine($"mounted {provider.MountedVfs.Count} containers, {provider.Files.Count} files");

if (plan)
{
	var gamePakDir = Path.GetFullPath(gamePaks);
	foreach (var vfs in provider.MountedVfs.OrderBy(v => v.Name, StringComparer.Ordinal))
	{
		if (Path.GetFullPath(vfs.Path).StartsWith(gamePakDir)) continue;
		if (!vfs.Files.Keys.Any(f => neededPathMarkers.Any(f.Contains))) continue;
		Console.WriteLine(Path.ChangeExtension(Path.GetFileName(vfs.Path), ".ucas"));
	}
	return;
}

bool IsModPath(string key) => key.StartsWith("SquadGame/Plugins/Mods/", StringComparison.OrdinalIgnoreCase);

// every by-name asset lookup scans this instead of provider.Files.Keys: vanilla must not resolve into the mounted
// mod's files, a mod's own asset must beat a same-named base game one, and ordinal order keeps the pick stable
// across machines where raw enumeration order is not. Keys repeat across a mod's per-platform cooks of the same
// packages, hence the Distinct.
var searchKeys = provider.Files.Keys
	.Where(k => !(vanilla && IsModPath(k)))
	.Distinct()
	.OrderByDescending(IsModPath)
	.ThenBy(k => k, StringComparer.Ordinal)
	.ToList();

// list:<substring> prints matching mounted file paths instead of extracting; for poking at a mod's layout
if (command != null && command.StartsWith("list:"))
{
	var needle = command["list:".Length..];
	var matches = provider.Files.Keys
		.Where(k => k.Contains(needle, StringComparison.OrdinalIgnoreCase))
		.Distinct()
		.OrderBy(k => k, StringComparer.Ordinal)
		.ToList();
	foreach (var k in matches.Take(200)) Console.WriteLine(k);
	if (matches.Count > 200) Console.WriteLine($"... {matches.Count - 200} more; narrow the substring");
	return;
}

// ---------------------------------------------------------------- helpers

// "/Game/X" content paths map onto the base game; "/<Plugin>/X" onto whichever plugin root has the package
IEnumerable<string> CandidateFilePaths(string packagePath)
{
	if (!packagePath.StartsWith('/'))
	{
		yield return packagePath;
		yield break;
	}
	var slash = packagePath.IndexOf('/', 1);
	if (slash < 0) yield break;
	var root = packagePath[1..slash];
	var rest = packagePath[(slash + 1)..];
	if (root == "Game")
	{
		yield return $"SquadGame/Content/{rest}.uasset";
		yield break;
	}
	yield return $"SquadGame/Plugins/Mods/{root}/Content/{rest}.uasset";
	yield return $"SquadGame/Plugins/Expansions/{root}/Content/{rest}.uasset";
	yield return $"SquadGame/Plugins/{root}/Content/{rest}.uasset";
}

var exportsCache = new Dictionary<string, JArray?>();
JArray? LoadExports(string path)
{
	if (exportsCache.TryGetValue(path, out var cached)) return cached;
	JArray? result = null;
	var candidates = CandidateFilePaths(path).Where(provider.Files.ContainsKey).ToList();
	if (candidates.Count == 0)
	{
		Console.Error.WriteLine($"warn: no game file for {path}");
	}
	else
	{
		try
		{
			var pkg = provider.LoadPackage(candidates[0]);
			result = JArray.FromObject(pkg.GetExports(), JsonSerializer.CreateDefault());
		}
		catch (Exception e)
		{
			Console.Error.WriteLine($"warn: failed to load {path}: {e.Message}");
		}
	}
	exportsCache[path] = result;
	return result;
}

// object paths look like "/Game/Settings/X.X" or "/Game/Settings/X.0"; the package is the part before the last dot
string? PackageOfObjectPath(string? objectPath)
{
	if (string.IsNullOrEmpty(objectPath)) return null;
	var dot = objectPath.LastIndexOf('.');
	return dot > 0 ? objectPath[..dot] : objectPath;
}

string? RefPackage(JToken? reference) =>
	PackageOfObjectPath(reference?["AssetPathName"]?.ToString() ?? reference?["ObjectPath"]?.ToString());

string BaseName(string path) => path[(path.LastIndexOf('/') + 1)..];

// "Class'Package:Export'" -> "Package:Export"; null when the shape is anything else, rather than crashing on it
string? QuotedName(JToken? objectName)
{
	var parts = objectName?.ToString().Split('\'');
	return parts?.Length >= 3 ? parts[^2] : null;
}

// dump:<substring> prints the raw exports of the first mounted package matching the substring; for working out
// which property holds a value
if (command != null && command.StartsWith("dump:"))
{
	var needle = command["dump:".Length..];
	var file = searchKeys
		.Where(k => (k.EndsWith(".uasset") || k.EndsWith(".umap")) && k.Contains(needle, StringComparison.OrdinalIgnoreCase))
		.OrderBy(k => k.Length)
		.FirstOrDefault();
	if (file == null)
	{
		Console.Error.WriteLine($"no package matching {needle}");
		return;
	}
	Console.Error.WriteLine($"dumping {file}");
	var dumped = LoadExports(file)?.ToString(Formatting.Indented) ?? "null";
	if (outPath != null) File.WriteAllText(outPath, dumped);
	else Console.WriteLine(dumped);
	return;
}

// Writes a Texture2D package's top mip to <dir>/<package name>.dds, as the raw block-compressed payload under a DDS
// header. The UI icons this is for are single-format and small, and any image tool reads DDS, which keeps the
// decoders out of here.
bool WriteTextureDds(string file, string dir)
{
	CUE4Parse.UE4.Assets.Exports.Texture.UTexture2D? texture;
	try
	{
		texture = provider.LoadPackage(file).GetExports()
			.OfType<CUE4Parse.UE4.Assets.Exports.Texture.UTexture2D>().FirstOrDefault();
	}
	catch (Exception e)
	{
		Console.Error.WriteLine($"warn: failed to load {file}: {e.Message}");
		return false;
	}
	var mip = texture?.GetFirstMip();
	if (texture == null || mip?.BulkData.Data == null)
	{
		Console.Error.WriteLine($"warn: no texture mip in {file}");
		return false;
	}
	var format = texture.Format.ToString();
	var fourCc = format switch
	{
		"PF_DXT1" => "DXT1",
		"PF_DXT3" => "DXT3",
		"PF_DXT5" => "DXT5",
		_ => null,
	};
	if (fourCc == null && format != "PF_B8G8R8A8")
	{
		Console.Error.WriteLine($"warn: {BaseName(file)} is {format}, only DXT1/3/5 and B8G8R8A8 are written");
		return false;
	}
	var target = Path.Combine(dir, Path.GetFileNameWithoutExtension(file) + ".dds");
	using var stream = File.Create(target);
	using var writer = new BinaryWriter(stream);
	writer.Write(0x20534444); // "DDS "
	writer.Write(124); // header size
	writer.Write(0x1 | 0x2 | 0x4 | 0x1000 | 0x80000); // caps|height|width|pixelformat|linearsize
	writer.Write(mip.SizeY);
	writer.Write(mip.SizeX);
	writer.Write(mip.BulkData.Data.Length);
	writer.Write(0); // depth
	writer.Write(0); // mipmap count
	for (var i = 0; i < 11; i++) writer.Write(0); // reserved
	writer.Write(32); // pixel format size
	if (fourCc != null)
	{
		writer.Write(0x4); // DDPF_FOURCC
		writer.Write(System.Text.Encoding.ASCII.GetBytes(fourCc));
		for (var i = 0; i < 5; i++) writer.Write(0); // bit counts and masks, unused for fourcc
	}
	else
	{
		writer.Write(0x1 | 0x40); // DDPF_ALPHAPIXELS | DDPF_RGB
		writer.Write(0); // no fourcc
		writer.Write(32); // bits per pixel
		writer.Write(0x00ff0000); // red mask, BGRA byte order
		writer.Write(0x0000ff00);
		writer.Write(0x000000ff);
		writer.Write(unchecked((int)0xff000000));
	}
	writer.Write(0x1000); // DDSCAPS_TEXTURE
	for (var i = 0; i < 4; i++) writer.Write(0); // remaining caps and reserved
	writer.Write(mip.BulkData.Data);
	return true;
}

// textures:<substring> writes every matching Texture2D to <out> as DDS
if (command != null && command.StartsWith("textures:"))
{
	var needle = command["textures:".Length..];
	var dir = outPath ?? ".";
	Directory.CreateDirectory(dir);
	var written = searchKeys
		.Where(k => k.EndsWith(".uasset") && k.Contains(needle, StringComparison.OrdinalIgnoreCase))
		.Count(file => WriteTextureDds(file, dir));
	Console.Error.WriteLine($"wrote {written} texture(s) to {dir}");
	return;
}

// kit-icons writes <out>/kit-icons.json, mapping each role's name (the name RCON reports a player's role by) to
// the name of its kit icon, and each of those icons to <out>/<icon>.dds. A role's icon is the UI_Icon column of the
// DataTable row its Data property names. Any role whose icon cannot be resolved or written fails the run, so a
// game update that moves them cannot ship a partial set.
if (command == "kit-icons")
{
	var dir = outPath ?? ".";
	Directory.CreateDirectory(dir);
	var iconByRole = new SortedDictionary<string, string>(StringComparer.Ordinal);
	var iconFiles = new SortedDictionary<string, string>(StringComparer.Ordinal);
	var failures = new List<string>();
	foreach (var file in searchKeys.Where(k => k.EndsWith(".uasset") && k.Contains("/Settings/Roles/", StringComparison.OrdinalIgnoreCase)))
	{
		var role = LoadExports(file)?.FirstOrDefault(e => e["Type"]?.ToString() == "BP_SQRoleSettings_C" && e["Name"]?.ToString().StartsWith("Default__") == false);
		if (role == null) continue;
		var name = role["Name"]!.ToString();
		var data = role["Properties"]?["Data"];
		var table = RefPackage(data?["DataTable"]);
		var row = table == null ? null : LoadExports(table)?.FirstOrDefault(e => e["Type"]?.ToString() == "DataTable")?["Rows"]?[data!["RowName"]?.ToString() ?? ""] as JObject;
		var iconPackage = RefPackage(row?.Properties().FirstOrDefault(p => p.Name.StartsWith("UI_Icon_") && !p.Name.StartsWith("UI_Icon_Simplified_"))?.Value);
		var iconFile = iconPackage == null ? null : CandidateFilePaths(iconPackage).FirstOrDefault(provider.Files.ContainsKey);
		if (iconFile == null)
		{
			failures.Add($"{name} ({file}): no UI_Icon texture in its DataTable row");
			continue;
		}
		var icon = BaseName(iconPackage!);
		// a mod can override a base game role of the same name, and searchKeys lists the mod's first
		iconByRole.TryAdd(name, icon);
		iconFiles.TryAdd(icon, iconFile);
	}
	foreach (var (icon, file) in iconFiles)
	{
		if (!WriteTextureDds(file, dir)) failures.Add($"{icon} ({file}): texture not written");
	}
	if (failures.Count > 0)
	{
		foreach (var failure in failures) Console.Error.WriteLine($"error: {failure}");
		Environment.Exit(1);
	}
	File.WriteAllText(Path.Combine(dir, "kit-icons.json"), JsonConvert.SerializeObject(iconByRole, Formatting.Indented));
	Console.Error.WriteLine($"wrote {iconByRole.Count} role(s) and {iconFiles.Count} icon(s) to {dir}");
	return;
}

// FText serializes as one of several shapes depending on how it was authored
string TextToString(JToken? text)
{
	if (text == null || text.Type != JTokenType.Object) return text?.ToString() ?? "";
	return text["LocalizedString"]?.ToString()
		?? text["SourceString"]?.ToString()
		?? (text["CultureInvariantString"]?.Type == JTokenType.String ? text["CultureInvariantString"]!.ToString() : "");
}

// blueprint enums serialize as "SQEAlliance::NewEnumerator21"; their display names live in the enum asset
var enumDisplayNames = new Dictionary<string, string>();
var loadedEnums = new HashSet<string>();
void LoadEnumDisplayNames(string enumName)
{
	if (!loadedEnums.Add(enumName)) return;
	var file = searchKeys.FirstOrDefault(k => k.EndsWith($"/{enumName}.uasset", StringComparison.OrdinalIgnoreCase));
	if (file == null) return;
	var exports = LoadExports(file);
	var map = exports?.FirstOrDefault(e => e["Type"]?.ToString() == "UserDefinedEnum")?["Properties"]?["DisplayNameMap"];
	if (map == null) return;
	foreach (var entry in map)
	{
		enumDisplayNames[$"{enumName}::{entry["Key"]}"] = TextToString(entry["Value"]);
	}
}
string EnumName(JToken? value)
{
	var raw = value?.ToString() ?? "";
	if (!raw.Contains("::")) return raw;
	// mods define their own enum types; the type name in the value is enough to find and load the asset
	LoadEnumDisplayNames(raw.Split("::")[0]);
	if (enumDisplayNames.TryGetValue(raw, out var display) && display != "") return display;
	return raw.Split("::")[^1];
}

JToken? FindRowField(JToken row, string field)
{
	if (row is not JObject obj) return null;
	foreach (var prop in obj.Properties())
	{
		// user-defined struct fields carry a "_<index>_<guid>" suffix
		if (prop.Name == field || prop.Name.StartsWith(field + "_")) return prop.Value;
	}
	return null;
}

LoadEnumDisplayNames("SQEAlliance");
LoadEnumDisplayNames("ESQFactionSetupType");
LoadEnumDisplayNames("ESQVehicle");
LoadEnumDisplayNames("ESQVehicleTag");
LoadEnumDisplayNames("ESQVehicleSpawnerSize");

// An asset omits an enum property that holds its default, the enumerator with value 0. That enumerator is not
// always NewEnumerator0: ESQVehicle's value 0 is NewEnumerator7 (AH).
string EnumDefault(string enumName)
{
	var file = searchKeys.FirstOrDefault(k => k.EndsWith($"/{enumName}.uasset", StringComparison.OrdinalIgnoreCase));
	var names = file != null ? LoadExports(file)?.FirstOrDefault(e => e["Type"]?.ToString() == "UserDefinedEnum")?["Names"] as JObject : null;
	return names?.Properties().FirstOrDefault(p => p.Value.ToObject<long>() == 0)?.Name ?? "";
}

// SquadLayerList spells vehicle enum values in SCREAMING_SNAKE ("QuadBike" -> "QUAD_BIKE", "Low Caliber" -> "LOW_CALIBER")
string SllEnumName(JToken? value)
{
	var name = EnumName(value);
	return System.Text.RegularExpressions.Regex.Replace(name, "(?<=[a-z0-9])(?=[A-Z])", "_").Replace(' ', '_').ToUpperInvariant();
}

// ---------------------------------------------------------------- faction alliances and names

// FactionTable rows give faction display names; Faction_<id> assets give the alliance
var factionNames = new Dictionary<string, string>();
foreach (var tableFile in searchKeys.Where(k => k.EndsWith("FactionTable.uasset")))
{
	var rows = LoadExports(tableFile)?.FirstOrDefault(e => e["Type"]?.ToString() == "DataTable")?["Rows"];
	if (rows is not JObject rowsObj) continue;
	foreach (var row in rowsObj.Properties())
	{
		var display = TextToString(FindRowField(row.Value, "DisplayName"));
		if (display != "") factionNames.TryAdd(row.Name, display);
	}
}

var factionAlliances = new Dictionary<string, string>();
string AllianceOf(string factionId)
{
	if (factionAlliances.TryGetValue(factionId, out var cached)) return cached;
	var file = searchKeys.FirstOrDefault(k => k.EndsWith($"/Faction_{factionId}.uasset", StringComparison.OrdinalIgnoreCase));
	// SuperMod prefixes its faction ids (SU_BAF) but not its Faction_ assets (Faction_BAF), and keeps both its own
	// asset and the base game's, so the mod's is preferred
	var unprefixed = factionId.Contains('_') ? factionId[(factionId.IndexOf('_') + 1)..] : null;
	if (file == null && unprefixed != null)
	{
		var candidates = searchKeys.Where(k => k.EndsWith($"/Faction_{unprefixed}.uasset", StringComparison.OrdinalIgnoreCase)).ToList();
		file = candidates.FirstOrDefault(IsModPath) ?? candidates.FirstOrDefault();
	}
	var alliance = "INDEPENDENT";
	if (file != null)
	{
		var export = LoadExports(file)?.FirstOrDefault(e => e["Properties"]?["Alliance"] != null);
		if (export != null) alliance = EnumName(export["Properties"]!["Alliance"]);
	}
	else
	{
		Console.Error.WriteLine($"warn: no Faction_{factionId} asset; alliance defaults to INDEPENDENT");
	}
	factionAlliances[factionId] = alliance;
	return alliance;
}

// ---------------------------------------------------------------- layers

// Whether the layer's world uses world partition, which makes it a distinct layer from its twin on the same map
// (Yehorivka_AAS_v1_WP beside Yehorivka_AAS_v1). Null where the world is not on disk: a partial mod fetch leaves
// worlds out, and SuperMod's maps (/Rassvet, /BelayaMap, ...) ship as separate workshop items.
var missingWorlds = 0;
// the mount roots ("/Rassvet") of the worlds that are not on disk, which name the mods they ship in
var missingWorldRoots = new SortedDictionary<string, int>(StringComparer.Ordinal);
IPackage? LoadWorld(JObject props)
{
	var world = RefPackage((props["Worlds"] as JArray)?.FirstOrDefault());
	var file = world == null ? null : CandidateFilePaths(world).Select(p => Path.ChangeExtension(p, ".umap")).FirstOrDefault(provider.Files.ContainsKey);
	if (file == null)
	{
		missingWorlds++;
		if (world != null)
		{
			var root = world[..(world.IndexOf('/', 1) is var slash and > 0 ? slash : world.Length)];
			missingWorldRoots[root] = missingWorldRoots.GetValueOrDefault(root) + 1;
		}
		return null;
	}
	return provider.LoadPackage(file);
}

// the gamemodes whose layers are played over a graph of capture zones linked to the two mains
var objectiveGamemodes = new HashSet<string> { "AAS", "RAAS", "Invasion", "Skirmish" };

var layerFiles = searchKeys
	.Where(k =>
		(k.Contains("Gameplay_Layer_Data/", StringComparison.OrdinalIgnoreCase)
			|| k.Contains("/GameplayLayerData/", StringComparison.OrdinalIgnoreCase)
			|| k.Contains("/GLD/", StringComparison.OrdinalIgnoreCase))
		&& k.EndsWith(".uasset"))
	// the base game ships maps under three roots: SquadGame/Content, Plugins/Expansions/<Map> and a bare
	// Plugins/<Map> (Al Basrah). Only Plugins/Mods is a mod, so vanilla is everything else (searchKeys has
	// already dropped the mod's files when vanilla).
	.Where(k => vanilla || IsModPath(k))
	.Where(k => !BaseName(k).Contains("LayerTable"))
	.OrderBy(k => k, StringComparer.Ordinal)
	.ToList();
Console.Error.WriteLine($"found {layerFiles.Count} layer packages");

// every faction setup referenced by any layer ends up in Units
var referencedSetups = new Dictionary<string, string>(); // package path -> row name (filled while walking layers)
var maps = new JArray();
// index into maps -> package name, for a mod's layers
var modPackageNames = new Dictionary<int, string>();

foreach (var layerFile in layerFiles)
{
	var exports = LoadExports(layerFile);
	var layer = exports?.FirstOrDefault(e => e["Properties"]?["TeamConfigs"] != null);
	if (layer == null) continue;
	var props = (JObject)layer["Properties"]!;
	// Layers are named by their DataTable row, which is the name the game knows them by. The package name differs
	// from it in Jensens Range, whose packages carry a Training_ infix, and in SuperMod, whose packages carry a size
	// and region suffix (SU_Anvil_RAAS_v1_L_Heli_Afghan under the row SU_Anvil_RAAS_v1). A mod's row name can also
	// be copied along with the asset and left stale (Resurgence files RS_Yehorivka_Invasion_v2 under the row
	// RS_Yehorivka_Domination_v1, and both rows exist), so a mod's layers whose row is shared fall back to their
	// package name once every layer has been read.
	var rowName = props["Data"]?["RowName"]?.ToString();
	var packageName = BaseName(PackageOfObjectPath(layer["Package"]?.ToString()) ?? layerFile.Replace(".uasset", ""));
	var levelName = !string.IsNullOrEmpty(rowName) ? rowName : packageName;
	if (!vanilla) modPackageNames[maps.Count] = packageName;

	string SetupRowName(string setupPackage)
	{
		if (referencedSetups.TryGetValue(setupPackage, out var known)) return known;
		var setup = LoadExports(setupPackage)?.FirstOrDefault(e => e["Properties"]?["FactionId"] != null);
		var rowName = setup?["Properties"]?["Data"]?["RowName"]?.ToString() ?? BaseName(setupPackage);
		referencedSetups[setupPackage] = rowName;
		return rowName;
	}

	var teamConfigs = new JObject();
	foreach (var configRef in (props["TeamConfigs"] as JArray) ?? new JArray())
	{
		var exportName = QuotedName(configRef["ObjectName"])?.Split(':')[^1];
		var config = exports!.FirstOrDefault(e => e["Name"]?.ToString() == exportName)?["Properties"] as JObject;
		if (config == null) continue;
		// the config's Index names its slot; cooked data omits it for the default, Team_One. Position in the
		// TeamConfigs array is not authoritative, and neutral (civilian) configs are not a playable slot.
		var slot = config["Index"]?.ToString() ?? "ESQTeam::Team_One";
		var teamNumber = slot.EndsWith("Team_One") ? 1 : slot.EndsWith("Team_Two") ? 2 : 0;
		if (teamNumber == 0) continue;
		var setupPackage = RefPackage(config["SpecificFactionSetup"]);
		// the blueprint decides attack/defend at runtime; in the data it shows as which role of default setup the
		// team was given (LargeMap-Offense vs LargeMap-Defense). A team is one or the other, so anything not
		// defending attacks: the symmetric modes take their setups from SmallMap, which carries neither marker.
		var defending = setupPackage?.Contains("-Defense", StringComparison.OrdinalIgnoreCase) ?? false;
		var team = new JObject
		{
			["index"] = teamNumber,
			["playerPercent"] = config["PlayerPercentage"]?.ToObject<double>() ?? 50,
			["tickets"] = config["Tickets"]?.ToObject<double>() ?? 0,
			["disabledVeh"] = config["DisableVehicleDuringStaggingPhase"]?.ToObject<bool>() ?? false,
			["isAttackingTeam"] = !defending,
			["isDefendingTeam"] = defending,
			["allowedAlliances"] = new JArray(((config["Allowed Alliances"] as JArray) ?? new JArray()).Select(EnumName)),
		};
		if (setupPackage != null) team["defaultFactionUnit"] = SetupRowName(setupPackage);
		teamConfigs[$"team{teamNumber}"] = team;
	}

	// an asymmetric layer always has a defender, but only says so in the setup paths when the two sides draw on
	// different tiers. Where both draw on the same one there is no marker to read, and team two defends.
	if (asymmetricGamemodes.Contains(props["GameMode"]?["RowName"]?.ToString() ?? "")
		&& teamConfigs["team1"] is JObject firstTeam && teamConfigs["team2"] is JObject secondTeam
		&& !firstTeam["isDefendingTeam"]!.ToObject<bool>() && !secondTeam["isDefendingTeam"]!.ToObject<bool>())
	{
		secondTeam["isAttackingTeam"] = false;
		secondTeam["isDefendingTeam"] = true;
	}

	var separated = props["bSeparatedFactionsList"]?.ToObject<bool>()
		?? (props["FactionsListTeamTwo"] is JArray { Count: > 0 });
	var factions = new JArray();
	foreach (var (list, teamIndex) in new[] { (props["FactionsList"], 1), (props["FactionsListTeamTwo"], 2) })
	{
		if (list is not JArray entries) continue;
		foreach (var entry in entries)
		{
			var factionId = entry["Key"]?.ToString();
			if (string.IsNullOrEmpty(factionId)) continue;
			var defaultSetupPackage = RefPackage(entry["Value"]?["Faction"]);
			var types = new JArray(((entry["Value"]?["Types"] as JArray) ?? new JArray()).Select(t => t["Key"]?.ToString()).OfType<string>());
			factions.Add(new JObject
			{
				["factionId"] = factionId,
				["defaultUnit"] = defaultSetupPackage != null ? SetupRowName(defaultSetupPackage) : null,
				["availableOnTeams"] = separated ? new JArray(teamIndex) : new JArray(1, 2),
				["types"] = types,
			});
			foreach (var type in (entry["Value"]?["Types"] as JArray) ?? new JArray())
			{
				var typeSetup = RefPackage(type["Value"]);
				if (typeSetup != null) SetupRowName(typeSetup);
			}
		}
	}

	var gameFlags = props["GameFlags"] as JObject;
	var gamemode = props["GameMode"]?["RowName"]?.ToString() ?? "";
	var world = LoadWorld(props);
	var objectives = world == null ? null : ExtractObjectives(world, levelName);
	if (world != null && objectives == null && objectiveGamemodes.Contains(gamemode))
	{
		Console.Error.WriteLine($"warn: {levelName} has no capture zones linked to its mains");
	}
	var map = new JObject
	{
		["Name"] = levelName.Replace('_', ' '),
		["rawName"] = levelName,
		["levelName"] = levelName,
		["gamemode"] = gamemode,
		["mapId"] = props["LevelId"]?.ToString() ?? "",
		["mapName"] = props["LevelId"]?.ToString() ?? "",
		["biome"] = "",
		["mapSize"] = "",
		["lightingLevel"] = "",
		["commander"] = !(gameFlags?["CommanderDisabled"]?.ToObject<bool>() ?? gameFlags?["bCommanderDisabled"]?.ToObject<bool>() ?? false),
		["persistentLightingType"] = props["PersistentLightingType"]?["RowName"]?.ToString(),
		["worldPartitioned"] = world?.GetExports().Any(e => e.ExportType == "WorldPartition"),
		["factions"] = factions,
		["separatedFactionsList"] = separated,
		["teamConfigs"] = teamConfigs,
	};
	if (objectives != null) map["objectives"] = objectives;
	maps.Add(map);
}

var sharedRowNames = modPackageNames.Keys
	.GroupBy(i => maps[i]["rawName"]!.ToString())
	.Where(g => g.Count() > 1)
	.SelectMany(g => g);
foreach (var i in sharedRowNames)
{
	var packageName = modPackageNames[i];
	maps[i]["Name"] = packageName.Replace('_', ' ');
	maps[i]["rawName"] = packageName;
	maps[i]["levelName"] = packageName;
}

// ---------------------------------------------------------------- units

double RestrictionValue(JToken? reference, params string[] fields)
{
	var package = RefPackage(reference);
	if (package == null) return 0;
	var export = LoadExports(package)?.FirstOrDefault(e => e["Properties"] != null);
	foreach (var field in fields)
	{
		var value = export?["Properties"]?[field];
		if (value == null || value.Type == JTokenType.Null) continue;
		if (value.Type is JTokenType.Integer or JTokenType.Float) return value.ToObject<double>();
		// FTimespan; the layer lists speak minutes
		if (value["Ticks"] != null) return value["Ticks"]!.ToObject<double>() / 1e7 / 60;
	}
	return 0;
}

// the tickets a team loses when an enemy destroys one of its vehicles, keyed by the vehicle setting's VehicleType and
// one of its VehicleTags (the Light/Medium/Heavy weight class); BP_Ruleset_Vehicle applies it to every gamemode
var ticketLossRules = new List<(string VehicleType, string[] Tags, int Loss)>();
var ticketTableFile = searchKeys.FirstOrDefault(k => k.EndsWith("/KillDeathRulesetEnemyTable.uasset", StringComparison.OrdinalIgnoreCase));
var ticketRows = ticketTableFile != null ? LoadExports(ticketTableFile)?.FirstOrDefault(e => e["Type"]?.ToString() == "DataTable")?["Rows"] as JObject : null;
if (ticketRows == null) Console.Error.WriteLine("warn: no KillDeathRulesetEnemyTable; vehicles get no ticketValue");
foreach (var (_, row) in ticketRows ?? new JObject())
{
	var loss = FindRowField(row!, "OwnerTicketLoss");
	if (loss == null) continue;
	ticketLossRules.Add((
		FindRowField(row!, "VehicleType")?.ToString() ?? "",
		((FindRowField(row!, "VehicleTag") as JArray) ?? new JArray()).Select(t => t.ToString()).ToArray(),
		loss.ToObject<int>()));
}
int? TicketValue(JToken? setting)
{
	var type = setting?["VehicleType"]?.ToString();
	if (type == null) return null;
	var tags = ((setting!["VehicleTags"] as JArray) ?? new JArray()).Select(t => t.ToString()).ToHashSet();
	foreach (var rule in ticketLossRules)
		if (rule.VehicleType == type && rule.Tags.All(tags.Contains)) return rule.Loss;
	return null;
}

var units = new JObject();
foreach (var (setupPackage, rowName) in referencedSetups.OrderBy(kv => kv.Value, StringComparer.Ordinal))
{
	if (units.ContainsKey(rowName)) continue;
	var exports = LoadExports(setupPackage);
	var setup = exports?.FirstOrDefault(e => e["Properties"]?["FactionId"] != null);
	if (setup == null)
	{
		Console.Error.WriteLine($"warn: no faction setup export in {setupPackage}");
		continue;
	}
	var props = (JObject)setup["Properties"]!;
	var factionId = props["FactionId"]!.ToString();

	// the setup's own DataTable row carries the unit display name
	var displayName = rowName;
	var tablePackage = RefPackage(props["Data"]?["DataTable"]);
	if (tablePackage != null)
	{
		var rows = LoadExports(tablePackage)?.FirstOrDefault(e => e["Type"]?.ToString() == "DataTable")?["Rows"];
		var row = rows?[rowName];
		if (row != null)
		{
			var text = TextToString(FindRowField(row, "DisplayName"));
			if (text != "") displayName = text;
		}
	}

	// each characteristic is a row reference into FactionCharacteristicTable, whose row holds the display text
	var characteristics = new JArray();
	foreach (var reference in (props["Characteristics"] as JArray) ?? new JArray())
	{
		var characteristicRow = reference["RowName"]?.ToString();
		var characteristicTable = RefPackage(reference["DataTable"]);
		if (string.IsNullOrEmpty(characteristicRow) || characteristicTable == null) continue;
		var row = LoadExports(characteristicTable)?.FirstOrDefault(e => e["Type"]?.ToString() == "DataTable")?["Rows"]?[characteristicRow];
		if (row == null) continue;
		characteristics.Add(new JObject
		{
			["key"] = characteristicRow,
			["description"] = TextToString(FindRowField(row, "DisplayText")),
		});
	}

	var vehicles = new JArray();
	foreach (var vehicleRef in (props["Vehicles"] as JArray) ?? new JArray())
	{
		var exportName = QuotedName(vehicleRef["ObjectName"])?.Split(':')[^1];
		var availability = exports!.FirstOrDefault(e => e["Name"]?.ToString() == exportName)?["Properties"];
		if (availability == null) continue;
		var settingName = QuotedName(availability["Setting"]?["ObjectName"]) ?? "";
		// an entry with no setting is an empty slot (SuperMod's VDV2_LD_Armored-Boats has one): no vehicle spawns
		if (settingName == "") continue;

		// the vehicle's identity lives in its Setting asset (Settings/Vehicle/<faction>/<name>.uasset): the class
		// enums, the per-biome blueprint versions, and a DataTable row with the display name and icon
		var settingPackage = RefPackage(availability["Setting"]);
		var setting = settingPackage != null
			? LoadExports(settingPackage)?.FirstOrDefault(e => e["Properties"]?["VehicleVersions"] != null || e["Properties"]?["VehicleType"] != null)?["Properties"]
			: null;
		if (setting == null && settingPackage != null) Console.Error.WriteLine($"warn: no vehicle setting export in {settingPackage}");

		var vehicleRowName = setting?["Data"]?["RowName"]?.ToString() ?? settingName;
		var vehicleName = vehicleRowName;
		var vehicleIcon = "";
		var vehicleTablePackage = RefPackage(setting?["Data"]?["DataTable"]);
		if (vehicleTablePackage != null)
		{
			var row = LoadExports(vehicleTablePackage)?.FirstOrDefault(e => e["Type"]?.ToString() == "DataTable")?["Rows"]?[vehicleRowName];
			if (row != null)
			{
				// SuperMod pads some display names with spaces ("MRAP M2 ") and leaves others blank
				var text = TextToString(FindRowField(row, "DisplayName")).Trim();
				if (text != "") vehicleName = text;
				// the SLL convention is the texture's object name, the part after the dot ("pkg/map_x.T_map_x" -> "T_map_x")
				var iconPath = FindRowField(row, "Icon")?["AssetPathName"]?.ToString();
				if (!string.IsNullOrEmpty(iconPath) && iconPath != "None") vehicleIcon = iconPath[(iconPath.LastIndexOf('.') + 1)..];
			}
		}

		var classNames = new SortedSet<string>(StringComparer.Ordinal);
		var spawnCommands = new SortedSet<string>(StringComparer.Ordinal);
		foreach (var version in (setting?["VehicleVersions"] as JArray) ?? new JArray())
		{
			var bpPath = FindRowField(version, "Vehicle")?["AssetPathName"]?.ToString();
			if (string.IsNullOrEmpty(bpPath) || bpPath == "None") continue;
			classNames.Add(bpPath[(bpPath.LastIndexOf('.') + 1)..]);
			spawnCommands.Add($"AdminCreateVehicle {bpPath}");
		}

		var vehicle = new JObject
		{
			["name"] = vehicleName,
			["rowName"] = vehicleRowName,
			["type"] = vehicleName,
			// SQRestriction_Count carries the cap in BaseAvailability; SQRestriction_Delay's InitialDelay is the
			// match-start delay and Delay the respawn time, both FTimespans the layer lists speak in minutes
			["count"] = RestrictionValue(availability["LimitedCount"], "BaseAvailability"),
			["delay"] = RestrictionValue(availability["Delay"], "InitialDelay"),
			["respawnTime"] = RestrictionValue(availability["Delay"], "Delay"),
			["vehType"] = setting != null
				? SllEnumName(setting["VehicleType"] ?? EnumDefault("ESQVehicle"))
				: settingName.Contains('-') ? settingName.Split('-')[^1] : "",
			["spawnerSize"] = setting != null ? SllEnumName(setting["SpawnerSize"] ?? EnumDefault("ESQVehicleSpawnerSize")) : "",
			["icon"] = vehicleIcon,
			["classNames"] = new JArray(classNames),
			["tags"] = new JArray(((setting?["VehicleTags"] as JArray) ?? new JArray()).Select(SllEnumName)),
			["spawnCommands"] = new JArray(spawnCommands),
		};
		if (TicketValue(setting) is { } ticketValue) vehicle["ticketValue"] = ticketValue;
		vehicles.Add(vehicle);
	}

	units[rowName] = new JObject
	{
		["unitObjectName"] = rowName,
		["factionName"] = factionNames.GetValueOrDefault(factionId, factionId),
		["factionID"] = factionId,
		["shortName"] = factionId,
		["displayName"] = displayName,
		["description"] = "",
		["unitBadge"] = "",
		["alliance"] = AllianceOf(factionId),
		["actions"] = (props["Actions"] as JArray)?.Count ?? 0,
		["intelOnEnemy"] = props["Intelligence On Enemy"]?.ToObject<double>() ?? props["IntelligenceOnEnemy"]?.ToObject<double>() ?? 0,
		["useCommanderActionNearVehicle"] = props["CanUseCommanderActionNearVehicle"]?.ToObject<bool>() ?? false,
		["hasBuddyRally"] = props["HasBuddyRally"]?.ToObject<bool>() ?? false,
		["roles"] = new JArray(),
		["vehicles"] = vehicles,
		["characteristics"] = characteristics,
	};
}

// ---------------------------------------------------------------- objectives

// The exports of a world that describe its objectives. A world holds tens of thousands of exports, so only these are
// serialized. A world-partitioned layer keeps them in the same package: the cook leaves gameplay actors out of the
// streamed cells.
JArray ObjectiveExports(IPackage world)
{
	var result = new JArray();
	var serializer = JsonSerializer.CreateDefault();
	foreach (var export in world.GetExports())
	{
		var type = export.ExportType;
		var relevant = type.Contains("CaptureZone") || type.Contains("Graph") || type.Contains("Bleed") || type.Contains("Ticket") || type.Contains("Initializer")
			// a zone's root, whose AttachParent names the RAAS cluster the zone is a candidate for
			|| (export.Name == "DefaultSceneRoot" && export.Outer?.Load()?.ExportType.Contains("CaptureZone") == true);
		if (relevant) result.Add(JObject.FromObject(export, serializer));
	}
	return result;
}

// "Type'Level:PersistentLevel.Actor'" or "Type'Level:PersistentLevel.Actor.Component'" -> "Actor"
string? ActorName(JToken? objectName)
{
	const string marker = "PersistentLevel.";
	var path = QuotedName(objectName);
	var at = path?.IndexOf(marker, StringComparison.Ordinal) ?? -1;
	return at < 0 ? null : path![(at + marker.Length)..].Split('.')[0];
}

void CollectLinks(JToken token, List<(string, string)> links)
{
	if (token is JObject obj)
	{
		if (obj["NodeA"] is JObject nodeA && obj["NodeB"] is JObject nodeB
			&& ActorName(nodeA["ObjectName"]) is string a && ActorName(nodeB["ObjectName"]) is string b)
		{
			links.Add((a, b));
		}
		foreach (var (_, child) in obj) if (child != null) CollectLinks(child, links);
	}
	else if (token is JArray array)
	{
		foreach (var child in array) CollectLinks(child, links);
	}
}

// A component's setting: the layer's override, else the one its template sets. An actor blueprint's component
// (BP_AASGraph's GraphTicketComponent_GEN_VARIABLE) is the template of the component placed in a layer, and the chain
// ends at the component class's own default.
JToken? ComponentSetting(JToken export, string property)
{
	for (var depth = 0; depth < 16; depth++)
	{
		var value = export["Properties"]?[property];
		if (value != null) return value;
		var templatePackage = PackageOfObjectPath(export["Template"]?["ObjectPath"]?.ToString());
		var templateName = QuotedName(export["Template"]?["ObjectName"])?.Split(':')[^1];
		if (templatePackage == null || templateName == null || templatePackage.StartsWith("/Script/")) break;
		var template = LoadExports(templatePackage)?.FirstOrDefault(e => e["Name"]?.ToString() == templateName);
		if (template == null) break;
		export = template;
	}
	var package = PackageOfObjectPath(QuotedName(export["Class"]));
	return package == null || package.StartsWith("/Script/") ? null : InheritedDefault(package, property);
}

// Each team's first flags, the ones linked to its main, and the rules by which the layer's tickets move with its
// flags. A RAAS layer's first flags are every candidate zone of the clusters linked to the main, since the lane and
// the zone of each cluster are only picked when the match starts. Null for a layer with no zones linked to its mains.
JObject? ExtractObjectives(IPackage world, string levelName)
{
	var exports = ObjectiveExports(world);
	var mainTeam = new Dictionary<string, int>();
	var flagOf = new Dictionary<string, string>();
	var parentOf = new Dictionary<string, string>();
	var links = new List<(string, string)>();
	foreach (var e in exports)
	{
		var type = e["Type"]?.ToString() ?? "";
		if (e["Properties"] is not JObject props) continue;
		if (type.Contains("Initializer")) CollectLinks(props, links);
		var outer = e["Outer"]?["ObjectName"];
		var actor = ActorName(outer);
		if (actor == null) continue;
		if (type.StartsWith("SQCaptureZone") && type.EndsWith("Component") && !type.Contains("Resource"))
		{
			var actorType = outer!.ToString().Split('\'')[0];
			if (actorType.Contains("CaptureZoneMain"))
			{
				if (props["InitialTeam"]?.ToString() is "1" or "2") mainTeam[actor] = props["InitialTeam"]!.ToObject<int>();
			}
			else if (props["FlagName"] != null)
			{
				flagOf[actor] = TextToString(props["FlagName"]);
			}
		}
		else if (e["Name"]?.ToString() == "DefaultSceneRoot" && ActorName(props["AttachParent"]?["ObjectName"]) is string parent)
		{
			parentOf[actor] = parent;
		}
	}

	var firstFlags = new JObject();
	foreach (var (main, team) in mainTeam.OrderBy(m => m.Value))
	{
		var linked = links.Where(l => l.Item1 == main).Select(l => l.Item2)
			.Concat(links.Where(l => l.Item2 == main).Select(l => l.Item1))
			.ToHashSet();
		var names = flagOf
			.Where(f => linked.Contains(f.Key) || (parentOf.TryGetValue(f.Key, out var cluster) && linked.Contains(cluster)))
			.Select(f => f.Value)
			.Distinct()
			.OrderBy(n => n, StringComparer.Ordinal);
		firstFlags[$"team{team}"] = new JArray(names);
	}
	if (firstFlags["team1"] is not JArray { Count: > 0 } team1 || firstFlags["team2"] is not JArray { Count: > 0 } team2) return null;

	var result = new JObject();
	JToken? Find(string typePrefix) => exports.FirstOrDefault(e => e["Type"]?.ToString().StartsWith(typePrefix) == true);
	double? Num(JToken export, string property) => ComponentSetting(export, property)?.ToObject<double>();
	bool Bool(JToken export, string property) => ComponentSetting(export, property)?.ToObject<bool>() ?? false;
	if (Find("GraphNodeBasedBleedComponent") is JToken nodeBleed)
	{
		result["flagBleed"] = new JObject
		{
			["tickets"] = Num(nodeBleed, "TicketBleedPerLostFlagPerTick"),
			["intervalSeconds"] = Num(nodeBleed, "BleedTickFrequencyInSeconds"),
			["countNeutralizedAsLost"] = Bool(nodeBleed, "CountNeutralizedFlagAsLost"),
			["overUnevenFlag"] = Bool(nodeBleed, "BleedOverUnevenFlag"),
		};
		result["mercyBleed"] = new JObject
		{
			["tickets"] = Num(nodeBleed, "MercyBleedValuePerTick"),
			["intervalSeconds"] = Num(nodeBleed, "MercyBleedTickFrequencyInSeconds"),
		};
	}
	if (Find("GraphMercyBleedComponent") is JToken mercyBleed)
	{
		result["mercyBleed"] = new JObject
		{
			["tickets"] = Num(mercyBleed, "TicketLoss"),
			["intervalSeconds"] = Num(mercyBleed, "TickFrequencyInSeconds"),
		};
	}
	// a layer can switch the component off, which leaves captures worth nothing
	if (Find("GraphTicketComponent") is JToken tickets && (ComponentSetting(tickets, "bTicketLogicEnabled")?.ToObject<bool>() ?? true))
	{
		// the blueprint sets no default for InitialNeutralFlagTicketLoss, so it is the native class's 0
		result["captureTickets"] = new JObject
		{
			["gain"] = Num(tickets, "TicketGain"),
			["loss"] = Num(tickets, "TicketLoss"),
			["initialNeutralGain"] = Num(tickets, "InitialNeutralFlagTicketGain"),
			["initialNeutralLoss"] = Num(tickets, "InitialNeutralFlagTicketLoss") ?? 0,
		};
	}
	// a team bleeds for mercy once the enemy captures its first flag, since flags are captured in lattice order
	if (result["mercyBleed"] != null)
	{
		result["firstFlags"] = firstFlags;
		var shared = team1.Select(t => t.ToString()).Intersect(team2.Select(t => t.ToString())).ToList();
		if (shared.Count > 0) Console.Error.WriteLine($"warn: {levelName}: {string.Join(", ", shared)} is a first flag of both teams");
	}
	return result;
}

// ---------------------------------------------------------------- FOB radios

// A blueprint's default for a property, from the nearest class in its inheritance chain that sets it. The chain ends
// at the first native (/Script) class.
JToken? InheritedDefault(string package, string property)
{
	for (var depth = 0; depth < 16 && package != null; depth++)
	{
		var exports = LoadExports(package);
		if (exports == null) return null;
		var value = exports.FirstOrDefault(e => e["Name"]?.ToString().StartsWith("Default__") == true)?["Properties"]?[property];
		if (value != null) return value;
		var super = exports.FirstOrDefault(e => e["Type"]?.ToString() == "BlueprintGeneratedClass")?["Super"];
		var superPath = super?["ObjectPath"]?.ToString();
		if (superPath == null || superPath.StartsWith("/Script/")) return null;
		package = PackageOfObjectPath(superPath)!;
	}
	return null;
}

// The bleed-out rules of the FOB radios, which SLM uses to time a radio's destruction (the log never reports one).
// Every radio inherits them from BP_ForwardBase; a radio that overrides them is reported, and the first radio's are kept.
JObject? ExtractFobRadio()
{
	var radios = searchKeys
		.Where(k => k.EndsWith(".uasset") && k.Contains("/Deployables/Radios/") && BaseName(k).StartsWith("BP_FOBRadio", StringComparison.OrdinalIgnoreCase))
		.ToList();
	JObject? rules = null;
	string? rulesFrom = null;
	foreach (var radio in radios)
	{
		double? Read(string property) => InheritedDefault(radio, property)?.ToObject<double>();
		var enter = Read("EnterBleedingHealth");
		var exit = Read("ExitBleedingHealth");
		var bleedOut = Read("BleedOutTime");
		if (enter == null || exit == null || bleedOut == null)
		{
			Console.Error.WriteLine($"warn: {BaseName(radio)} has no bleed-out rules");
			continue;
		}
		var these = new JObject { ["enterBleedingHealth"] = enter, ["exitBleedingHealth"] = exit, ["bleedOutSeconds"] = bleedOut };
		if (rules == null)
		{
			rules = these;
			rulesFrom = BaseName(radio);
		}
		else if (!JToken.DeepEquals(rules, these))
		{
			Console.Error.WriteLine($"warn: {BaseName(radio)} bleeds out differently from {rulesFrom}: {these.ToString(Formatting.None)}; keeping {rules.ToString(Formatting.None)}");
		}
	}
	if (rules == null) Console.Error.WriteLine("warn: no FOB radio bleed-out rules found");
	return rules;
}

// ---------------------------------------------------------------- output

var output = new JObject
{
	["DefaultGameSettings"] = new JObject { ["ProjectName"] = "Squad", ["ProjectVersion"] = "extracted" },
	["Maps"] = maps,
	["Units"] = units,
	["Roles"] = new JObject(),
	["MeleeWeapons"] = new JArray(),
};
var fobRadio = ExtractFobRadio();
if (fobRadio != null) output["FobRadio"] = fobRadio;

if (missingWorlds > 0)
{
	Console.Error.WriteLine(
		$"warn: {missingWorlds} layers' worlds are not on disk, under {string.Join(", ", missingWorldRoots.Select(r => $"{r.Key} ({r.Value})"))}; their worldPartitioned is null");
}
Console.Error.WriteLine($"extracted {maps.Count} layers, {units.Count} units");
var json = output.ToString(Formatting.Indented);
if (outPath != null)
{
	File.WriteAllText(outPath, json);
	Console.Error.WriteLine($"wrote {outPath}");
}
else
{
	Console.WriteLine(json);
}
