import type * as GLD from '@/models/game-layer-data.models'

// Canonical vehicles: the query-facing identity of a vehicle, shared by every camo/faction/mod copy whose
// loadout is near-identical. Preprocess builds these tables from every source's unit records
// (buildVehicleTables); they ship in layer-data.json and back the Vehicle_*/VehicleType_* filter columns,
// which lower into membership tests over the artifact's UnitRecord_1/2 columns (see layer-engine.models.ts).
export type VehicleComponents = {
	// canonical vehicle names, the value list of the Vehicle_* columns
	vehicles: string[]
	// vehicle class vocabulary (TRAN/LOGI/MRAP/...), the value list of the VehicleType_* columns
	vehicleTypes: string[]
	// per canonical vehicle, its class as an index into vehicleTypes
	vehicleTypeIds: number[]
	// every Units record by object name; UnitRecord_1/2 column values index into this
	unitRecords: string[]
	// per unit record, the canonical vehicles in its composition, sorted ascending
	unitRecordVehicles: number[][]
}

// ---------------------------- runtime lookups ----------------------------

export function hasVehicleData(components: Partial<VehicleComponents>): components is VehicleComponents {
	return !!components.vehicles && !!components.unitRecords && !!components.unitRecordVehicles
}

// unit records whose composition contains any of the given canonical vehicles. The scan is over ~1.4k
// records with ~8 vehicles each, cheap enough to run per lowering.
export function unitRecordIdsForVehicles(vehicleIds: ReadonlySet<number>, components: VehicleComponents): number[] {
	const out: number[] = []
	for (let i = 0; i < components.unitRecordVehicles.length; i++) {
		if (components.unitRecordVehicles[i].some((id) => vehicleIds.has(id))) out.push(i)
	}
	return out
}

export function vehicleIdsForTypes(typeIds: ReadonlySet<number>, components: VehicleComponents): Set<number> {
	const out = new Set<number>()
	for (let i = 0; i < components.vehicleTypeIds.length; i++) {
		if (typeIds.has(components.vehicleTypeIds[i])) out.add(i)
	}
	return out
}

// Which canonical vehicle a unit record's rows each are. Preprocess clusters records app-wide and ships only the
// vehicle set per unit record, so the row-to-vehicle link is rebuilt here: within one record the display name
// identifies the vehicle, because no record holds two canonical vehicles whose names normalize alike (asserted in
// vehicles.models.test.ts, over every row of the artifact). A row that matches no vehicle, or more than one, is
// left undefined for the caller to fall back on.
export function canonicalVehiclesForUnitRecord(
	unitRecordName: string,
	rows: readonly GLD.Vehicle[],
	components: VehicleComponents,
): (number | undefined)[] {
	const recordId = unitRecordIndex(components).get(unitRecordName)
	if (recordId === undefined) return rows.map(() => undefined)
	const inRecord = new Set(components.unitRecordVehicles[recordId])
	const byName = canonicalNameIndex(components)
	return rows.map((row) => {
		const candidates = byName.get(normalizeVehicleName(vehicleDisplayName(row)))?.filter((id) => inRecord.has(id))
		return candidates?.length === 1 ? candidates[0] : undefined
	})
}

// Turns counts of layers per unit record into counts of layers per vehicle or vehicle type. A layer counts once
// toward every vehicle (or type) its unit record fields, so the counts do not add up to the layer total. Layers
// with no unit record, or one that fields nothing, are counted under null. Sorted by count, descending.
export function vehicleValueCounts(
	recordCounts: readonly (readonly [number | null, number])[],
	kind: 'vehicles' | 'vehicleTypes',
	components: VehicleComponents,
): { value: string | null; count: number }[] {
	const byType = kind === 'vehicleTypes'
	const names = byType ? components.vehicleTypes : components.vehicles
	const counts = new Uint32Array(names.length)
	// the last record (1-based) that counted each type, so a record with two vehicles of one type counts it once
	const countedFor = byType ? new Uint32Array(names.length) : undefined
	const typeIds = components.vehicleTypeIds
	let none = 0
	for (let i = 0; i < recordCounts.length; i++) {
		const recordId = recordCounts[i][0]
		const count = recordCounts[i][1]
		const vehicleIds = recordId === null ? undefined : components.unitRecordVehicles[recordId]
		if (vehicleIds === undefined || vehicleIds.length === 0) {
			none += count
			continue
		}
		if (countedFor === undefined) {
			for (let j = 0; j < vehicleIds.length; j++) counts[vehicleIds[j]] += count
			continue
		}
		const stamp = i + 1
		for (let j = 0; j < vehicleIds.length; j++) {
			const typeId = typeIds[vehicleIds[j]]
			if (countedFor[typeId] === stamp) continue
			countedFor[typeId] = stamp
			counts[typeId] += count
		}
	}
	const out: { value: string | null; count: number }[] = []
	for (let i = 0; i < counts.length; i++) {
		if (counts[i] > 0) out.push({ value: names[i], count: counts[i] })
	}
	if (none > 0) out.push({ value: null, count: none })
	return out.sort((a, b) => b.count - a.count)
}

export function vehicleTypeName(vehicleId: number, components: VehicleComponents): string {
	return components.vehicleTypes[components.vehicleTypeIds[vehicleId]]
}

// What the layer data knows of a vehicle blueprint, keyed by its class name without the `_C` suffix, which is
// how the game log spells the actor (BP_M60T_WPMC). `vehicle` is the canonical name, undefined where no unit row
// using the blueprint resolved to exactly one canonical vehicle. `ticketValue` is undefined where no row gives one, or
// the rows disagree.
export type ClassInfo = { vehicle: string | undefined; vehicleType: string | undefined; ticketValue: number | undefined }

const classIndexCache = new WeakMap<Record<string, GLD.Unit>, Map<string, ClassInfo>>()

// Built over every unit, not one layer's two, because a vehicle can be on the field without its unit being
// played (seed layers, admin-spawned vehicles). A blueprint shared by rows resolving to different canonical
// vehicles keeps the first; camo and faction copies share one canonical vehicle, so this is rare.
export function classIndex(factionUnits: Record<string, GLD.Unit>, components: Partial<VehicleComponents>): Map<string, ClassInfo> {
	let index = classIndexCache.get(factionUnits)
	if (index) return index
	index = new Map()
	const withData = hasVehicleData(components) ? components : undefined
	for (const unit of Object.values(factionUnits)) {
		const canonical = withData
			? canonicalVehiclesForUnitRecord(unit.unitObjectName, unit.vehicles, withData)
			: unit.vehicles.map(() => undefined)
		unit.vehicles.forEach((row, i) => {
			const id = canonical[i]
			const info: ClassInfo = {
				vehicle: id === undefined ? undefined : withData!.vehicles[id],
				vehicleType: id === undefined ? undefined : vehicleTypeName(id, withData!),
				ticketValue: row.ticketValue,
			}
			for (const className of row.classNames) {
				const key = className.replace(/_C$/, '')
				const existing = index!.get(key)
				const ticketValue = existing && existing.ticketValue !== info.ticketValue ? undefined : info.ticketValue
				if (!existing || (existing.vehicle === undefined && info.vehicle !== undefined)) index!.set(key, { ...info, ticketValue })
				else if (existing.ticketValue !== ticketValue) index!.set(key, { ...existing, ticketValue })
			}
		})
	}
	classIndexCache.set(factionUnits, index)
	return index
}

const classesByVehicleCache = new WeakMap<Map<string, ClassInfo>, Map<string, string[]>>()

// the inverse of classIndex: every blueprint (without `_C`) that is a copy of one canonical vehicle
export function classesByVehicle(index: Map<string, ClassInfo>): Map<string, string[]> {
	let inverse = classesByVehicleCache.get(index)
	if (inverse) return inverse
	inverse = new Map()
	for (const [className, info] of index) {
		if (info.vehicle === undefined) continue
		const classes = inverse.get(info.vehicle)
		if (classes) classes.push(className)
		else inverse.set(info.vehicle, [className])
	}
	classesByVehicleCache.set(index, inverse)
	return inverse
}

const unitClassesCache = new WeakMap<GLD.Unit, Set<string>>()

// the blueprints (without `_C`) a unit fields, for telling which side a vehicle belongs to
export function unitClasses(unit: GLD.Unit): Set<string> {
	let classes = unitClassesCache.get(unit)
	if (!classes) {
		classes = new Set(unit.vehicles.flatMap((row) => row.classNames.map((c) => c.replace(/_C$/, ''))))
		unitClassesCache.set(unit, classes)
	}
	return classes
}

const unitRecordIndexCache = new WeakMap<readonly string[], Map<string, number>>()

function unitRecordIndex(components: VehicleComponents): Map<string, number> {
	let index = unitRecordIndexCache.get(components.unitRecords)
	if (!index) {
		index = new Map(components.unitRecords.map((name, id) => [name, id]))
		unitRecordIndexCache.set(components.unitRecords, index)
	}
	return index
}

const canonicalNameIndexCache = new WeakMap<readonly string[], Map<string, number[]>>()

// canonical names of split clusters carry a disambiguating suffix the source name never had, so each vehicle is
// indexed under its bare name too
function canonicalNameIndex(components: VehicleComponents): Map<string, number[]> {
	let index = canonicalNameIndexCache.get(components.vehicles)
	if (!index) {
		index = new Map()
		components.vehicles.forEach((name, id) => {
			const bare = name.replace(/\s*\([^)]*\)$/, '').replace(/ \d+$/, '')
			for (const key of new Set([normalizeVehicleName(name), normalizeVehicleName(bare)])) {
				const ids = index!.get(key)
				if (ids) ids.push(id)
				else index!.set(key, [id])
			}
		})
		canonicalNameIndexCache.set(components.vehicles, index)
	}
	return index
}

// ---------------------------- preprocess: the merge pass ----------------------------
// Query identity = normalized display name, guarded by loadout signals (class + weapon tags). Within a
// name group, records whose faction/cosmetic-stripped blueprint models overlap are the same loadout and
// merge, with conflicts in their metadata resolved by weighted majority; disjoint model sets are genuinely
// different vehicles sharing a label and stay separate under disambiguated names. The explicit tables
// below carry the human-reviewed dispositions (2026-08 vehicle identity review) the rule cannot infer.

const WEAPON_TAGS = new Set(['ATGM', 'AGL', 'RWS', 'LOW_CALIBER'])

// ---------------------------- locomotion ----------------------------
// A tracked IFV and a wheeled one are different vehicles to a player, and the source records no such field.
// The map icon is the signal: it is picked per vehicle, it names the running gear ("map_trackedifv" against
// "map_ifv"), and it is what the player reads off the map anyway. Mod sources spell their own icons but keep
// the tracked/wheeled tokens, so the rule below degrades to 'other' rather than guessing.

export type Locomotion = 'tracked' | 'wheeled' | 'boat' | 'air' | 'other'

// icons that name a role rather than a chassis. map_antiair is the tracked AA mount on every source that uses
// it (MT-LB, BTR-ZD, BMP-1, T-55, Shilka); wheeled AA has its own truck/jeep icons.
const TRACKED_ICONS = new Set(['map_tank', 'map_antiair'])
const WHEELED_ICONS = new Set(['map_ifv', 'map_apc', 'T_map_apc_open_turret'])
const WHEELED_ICON_TOKENS = /jeep|truck|car|motorcycle|moto|quad|bike|speeder/

function locomotionOf(vehicle: GLD.Vehicle): Locomotion {
	const icon = vehicle.icon.toLowerCase()
	if (vehicle.spawnerSize === 'BOAT' || icon.includes('boat')) return 'boat'
	if (vehicle.spawnerSize === 'HELICOPTER' || icon.includes('helo') || icon.includes('helicopter')) return 'air'
	if (icon.includes('tracked') || TRACKED_ICONS.has(vehicle.icon)) return 'tracked'
	if (icon.includes('wheeled') || WHEELED_ICONS.has(vehicle.icon) || WHEELED_ICON_TOKENS.test(icon)) return 'wheeled'
	return 'other'
}

// classes worth splitting by running gear: the ones where the same role covers vehicles that play differently
const LOCOMOTION_SPLIT_TYPES = new Set(['APC', 'IFV', 'LOGI'])

const LOCOMOTION_SUFFIXES: Record<Locomotion, string> = {
	tracked: 'TRACKED',
	wheeled: 'WHEELED',
	boat: 'BOAT',
	air: 'AIR',
	other: 'OTHER',
}

function refineVehType(vehType: string, locomotion: Locomotion): string {
	if (LOCOMOTION_SPLIT_TYPES.has(vehType)) return `${vehType}_${LOCOMOTION_SUFFIXES[locomotion]}`
	// boats are their own class wherever they land: the source files RHIBs under the runabout classes
	return locomotion === 'boat' ? 'BOAT' : vehType
}

// records whose display name is wrong in the source data, keyed by rowName
const ROW_NAME_OVERRIDES: Record<string, string> = {
	// mislabeled "BRDM-2"; a Spandrel-blueprint tank destroyer. Kept apart from "BRDM-2 Spandrel" per review.
	'SAA_BRDM-2-Konkurs': 'BRDM-2 Konkurs',
	// display names say Logistics but both are the TRAN variant
	'EIMF_Light-Truck_TRAN': 'Transport - Light Vehicle',
	SU_Lynx_TRAN: 'Lynx Transport',
	// same display name as the plain Tigr-M Kord but an RWS loadout on a BRDM-2 turret
	'EIMF_Tigr-M-Kord_BRDM-2_Turret': 'Tigr-M Kord BRDM-2 Turret',
}

// Cross-name merges: pairs whose blueprint models overlap under matching guards but whose labels
// differ beyond punctuation, judged case by case from the model-overlap sweep. Generic pool labels
// (Transport Truck, Light-vehicle HMG, Truck MSP, ...) deliberately stay apart from the specific
// vehicles they contain: the class column answers the generic query.
const NAME_MERGES: Record<string, string> = {
	// Galactic Contention skin/context copies
	laatdev: 'LAAT',
	laatskirmish: 'LAAT',
	hmpdev: 'HMP',
	hmpskirmish: 'HMP',
	miniskiffblue: 'Mini Skiff',
	tx130apc: 'TX-130',
	tx130ge: 'TX-130',
	tx130geapc: 'TX-130',
	arc170ge: 'ARC170',
	vwingge: 'V-Wing',
	attege: 'ATTE',
	// alternate labels for the same specific vehicle
	m1a1abrams: 'M1A1',
	uralbm21grad: 'BM-21 Grad',
	truckbm21: 'BM-21 Grad',
	brdmspandrel: 'BRDM-2 Spandrel',
	btr60bmp1turret: 'BTR-60 BMP-1',
	btrmdmkord: 'BTR-MDM Kord',
	suvdvbtrmdmkord: 'BTR-MDM Kord',
	bob: 'BoB - IED',
	ctm131qjy88: 'CTM131 Transport QJY88',
	ctm131qjz89: 'CTM131 Transport QJZ89',
	motorbike: 'Dirtbike',
	tigerarhrocketpods: 'EC-665 HAP - Rocketpods',
	gas66msv: 'GAZ-66 MSV',
	lightvehiculem2: 'Light Vehicle M2',
	lightvehiclekord: 'Safir Kord',
	simirlmg: 'Safir LMG',
	safirmg3: 'Safir LMG',
	m35a2guntruck: 'M35A2 Transport',
	m35a2logistics: 'M35A2 Transport',
	mtlbzu23: 'MT-LB ZU-23-2',
	// relabelled MTLB by the game after 10.5.1; the name saved vehicle filters already compare against stays
	mtlblogistics: 'MT-LB Logistics',
	mtlbvmk: 'MT-LB VMK',
	apczu23: 'APC ZU-23-2',
	pbr: 'RHIB M2',
	shilka: "ZSU 23-4 'Shilka'",
	tigrrws: 'Tigr-M RWS Kord',
	uh1hmg3: 'UH-1H',
	uh60: 'UH-60M',
	z9: 'Z-9A',
	uralzis3: 'Ural-375 Zis-3',
	vabm2: 'VAB Open Top .50 Cal',
	zbl08hj73c: 'ZBL08',
	zsd05qjz89: 'ZSD05',
	zsd89apcqjz89: 'ZSD89 QJZ89',
	zsd89apcqlz87: 'ZSD89 QLZ87',
	zsd89ii: 'ZSD89II IFV',
	zsl10qjz89: 'ZSL10',
	uaz469spg9: 'UAZ SPG9',
	uaz469logistics: 'UAZ Logistics',
	uaz469transport: 'Transport UAZ',
	logisticskamaz: 'KamAZ 5350 Logistics',
	logisticskamaz5350: 'KamAZ 5350 Logistics',
	transportkamaz: 'KamAZ 5350 Transport',
	moderntechnicalub32: 'Technical UB-32',
	simir: 'Simir UB-32',
	truckzu23: 'Truck ZU-23-2',
	technicalzu: 'Technical ZU-23',
	technicalzu232: 'Technical ZU-23',
	// word-order variants of the same pool
	logisticsapc: 'APC Logistics',
	logisticstechnical: 'Technical Logistics',
	transporttechnical: 'Technical Transport',
	lightvehicletransport: 'Transport Light Vehicle',
	lightvehiclelogistics: 'Logistics Light Vehicle',
	logisticsmodernpickup: 'Logistics Pickup Truck',
	transportmodernpickup: 'Transport Pickup Truck',
	pickuptruck: 'Transport Pickup Truck',
	simirlogi: 'Logistics Light Vehicle',
}

// the name a vehicle record is known by, after the tables above correct it. An empty display name falls back to
// the rowName; those records are each their own vehicle.
export function vehicleDisplayName(vehicle: GLD.Vehicle): string {
	const rawName = vehicle.name !== '' ? vehicle.name : vehicle.rowName
	return ROW_NAME_OVERRIDES[vehicle.rowName] ?? NAME_MERGES[normalizeVehicleName(rawName)] ?? rawName
}

// classes for records whose cooked Setting omits the default-valued VehicleType (GC starfighters)
const VEH_TYPE_OVERRIDES: Record<string, string> = {
	arc170: 'AH',
	vwing: 'AH',
	trifighter: 'AH',
	// the game's WPMC Loach settings carry no VehicleType since the update after 10.5.1
	loachscout: 'AH',
	loachcassmall: 'AH',
}

// blueprint name tokens that vary between copies of the same vehicle: finishes, camos, damage/door/tent
// variants, mod markers. Faction ids are stripped separately, derived from the data.
const COSMETIC_TOKENS = new Set([
	'bp',
	'c',
	'spm',
	'supermod',
	'su',
	'naval',
	'parent',
	'pixel',
	'camo',
	'optic',
	'bag',
	'bench',
	'naked',
	'woodland',
	'desert',
	'black',
	'white',
	'blue',
	'green',
	'brown',
	'red',
	'yellow',
	'snorkel',
	'armoured',
	'armored',
	'closed',
	'open',
	'opened',
	'nodoor',
	'noroof',
	'notent',
	'noarch',
	'tentclosed',
	'tentopened',
	'nosportback',
	'nobackdoor',
	'nopassengertrunk',
	'noback',
	'nocanva',
	'noarmature',
	'rs',
	'insurgents',
	// faction spellings the blueprints use that no factionID quite matches
	'rus',
	'aus',
	'aussie',
	'brit',
	'us',
	'uk',
])

// same name and same guards would merge these, but the pools mix genuinely different chassis
// (GMV/UAZ/M998/Safir); they stay split per stripped blueprint model, per the review
const CHASSIS_SPLIT_NAMES = new Set(['logisticslightvehicle'])

// reviewed merges the rule cannot infer: guard metadata conflicts (mod retypes, missing tags) with
// blueprints renamed too far for the model overlap check
const FORCE_MERGE_NAMES = new Set(['loachscout', 'm1151technicaldshk', 'technicalbmp1'])

function guardSig(record: VehicleRecord): string {
	return `${record.vehType}|${record.weaponTags}`
}

// separators are dropped entirely, not spaced: sources spell the same vehicle "BMP-2", "BMP2" and
// "CSK131 QJZ-89"/"CSK131 QJZ89", and a space-preserving key would keep those apart
export function normalizeVehicleName(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function normalizeVehType(vehType: string, normName: string): string {
	if (VEH_TYPE_OVERRIDES[normName]) return VEH_TYPE_OVERRIDES[normName]
	// the cooked enum spells attack helicopters CAS; SquadLayerList's vocabulary is AH
	if (vehType === 'CAS') return 'AH'
	return vehType
}

type VehicleRecord = {
	key: string
	name: string
	normName: string
	vehType: string
	locomotion: Locomotion
	weaponTags: string
	models: Set<string>
	// the chassis token of the first blueprint, original case; names the extra clusters of a split group
	chassis: string
	refs: number
	// how many authoritative (vanilla) unit records reference it
	authRefs: number
}

export type VehicleTableStats = {
	records: number
	nameGroups: number
	canonical: number
	splitGroups: { name: string; names: string[] }[]
	typelessVehicles: string[]
	mixedLocomotion: string[]
}

function stripModel(className: string, factionTokens: ReadonlySet<string>): string {
	const tokens = className
		.replace(/_C$/, '')
		.split(/[_-]/)
		.map((token) => token.toLowerCase())
		.filter((token) => token !== '' && !COSMETIC_TOKENS.has(token) && !factionTokens.has(token))
	// joined without separators, so BP_LAV-25 and BP_LAV25 read as the same model
	return tokens.join('')
}

class UnionFind {
	parents: number[]
	constructor(size: number) {
		this.parents = Array.from({ length: size }, (_, i) => i)
	}
	find(i: number): number {
		while (this.parents[i] !== i) {
			this.parents[i] = this.parents[this.parents[i]]
			i = this.parents[i]
		}
		return i
	}
	union(a: number, b: number) {
		this.parents[this.find(a)] = this.find(b)
	}
}

// `authoritativeUnits` are the units whose vehicles decide a shared vehicle's name and class (see decidingRefs)
export function buildVehicleTables(
	factionUnits: Record<string, GLD.Unit>,
	opts?: { authoritativeUnits?: ReadonlySet<string> },
): VehicleComponents & { stats: VehicleTableStats } {
	const factionTokens = new Set<string>()
	for (const unit of Object.values(factionUnits)) {
		for (const token of unit.factionID.split(/[_-]/)) {
			factionTokens.add(token.toLowerCase())
			// mod factions carry era suffixes (UGF20, USA70) their blueprints spell without
			factionTokens.add(token.toLowerCase().replace(/\d+$/, ''))
		}
	}
	factionTokens.delete('')

	// collect distinct vehicle records, counting how many unit records reference each
	const records = new Map<string, VehicleRecord>()
	const unitRecordKeys = new Map<string, string[]>()
	for (const [unitName, unit] of Object.entries(factionUnits)) {
		const keys: string[] = []
		for (const vehicle of unit.vehicles) {
			const overridden = vehicleDisplayName(vehicle)
			const normName = normalizeVehicleName(overridden)
			const weaponTags = vehicle.tags
				.filter((tag) => WEAPON_TAGS.has(tag))
				.sort()
				.join(',')
			const vehType = normalizeVehType(vehicle.vehType, normName)
			const models = new Set(vehicle.classNames.map((c) => stripModel(c, factionTokens)).filter((m) => m !== ''))
			const chassis =
				vehicle.classNames
					.flatMap((c) =>
						c
							.replace(/_C$/, '')
							.split(/[_-]/)
							.filter((token) => {
								const lower = token.toLowerCase()
								return lower !== '' && !COSMETIC_TOKENS.has(lower) && !factionTokens.has(lower)
							}),
					)
					.at(0) ?? ''
			const locomotion = locomotionOf(vehicle)
			const key = [normName, vehType, locomotion, weaponTags, Array.from(models).sort().join('|')].join('#')
			let record = records.get(key)
			if (!record) {
				records.set(
					key,
					(record = { key, name: overridden, normName, vehType, locomotion, weaponTags, models, chassis, refs: 0, authRefs: 0 }),
				)
			}
			record.refs++
			if (opts?.authoritativeUnits?.has(unitName)) record.authRefs++
			keys.push(key)
		}
		unitRecordKeys.set(unitName, keys)
	}

	// group by name, cluster by blueprint-model overlap
	const groups = new Map<string, VehicleRecord[]>()
	for (const record of records.values()) {
		let group = groups.get(record.normName)
		if (!group) groups.set(record.normName, (group = []))
		group.push(record)
	}

	type Cluster = { records: VehicleRecord[]; name: string }
	const clusterOf = new Map<string, Cluster>()
	const allClusters: Cluster[] = []
	const stats: VehicleTableStats = {
		records: records.size,
		nameGroups: groups.size,
		canonical: 0,
		splitGroups: [],
		typelessVehicles: [],
		mixedLocomotion: [],
	}

	for (const group of groups.values()) {
		group.sort((a, b) => b.authRefs - a.authRefs || b.refs - a.refs || a.key.localeCompare(b.key))
		const uf = new UnionFind(group.length)
		const chassisSplit = CHASSIS_SPLIT_NAMES.has(group[0].normName)
		const forceMerge = FORCE_MERGE_NAMES.has(group[0].normName)
		for (let i = 0; i < group.length; i++) {
			for (let j = i + 1; j < group.length; j++) {
				if (forceMerge) {
					uf.union(i, j)
				} else if (chassisSplit || guardSig(group[i]) !== guardSig(group[j])) {
					// blueprint models arbitrate: overlap means the same loadout under sloppy metadata
					const [small, large] = group[i].models.size <= group[j].models.size ? [group[i], group[j]] : [group[j], group[i]]
					if (small.models.size > 0 && Array.from(small.models).some((m) => large.models.has(m))) uf.union(i, j)
				} else {
					uf.union(i, j)
				}
			}
		}

		const clusters = new Map<number, VehicleRecord[]>()
		for (let i = 0; i < group.length; i++) {
			const root = uf.find(i)
			let cluster = clusters.get(root)
			if (!cluster) clusters.set(root, (cluster = []))
			cluster.push(group[i])
		}
		let ordered = Array.from(clusters.values()).sort(
			(a, b) => authRefCount(b) - authRefCount(a) || refCount(b) - refCount(a) || a[0].key.localeCompare(b[0].key),
		)
		// a split record with no usable blueprints carries no evidence it differs; fold it into the dominant cluster
		if (ordered.length > 1) {
			const orphans = ordered.filter((cluster) => cluster.every((record) => record.models.size === 0))
			if (orphans.length < ordered.length) {
				ordered = ordered.filter((cluster) => !orphans.includes(cluster))
				ordered[0].push(...orphans.flat())
			}
		}
		const built = ordered.map((clusterRecords, index): Cluster => {
			// the dominant record names the cluster; splits beyond the first are suffixed by a model token
			// unique to them, so same-named different vehicles stay distinguishable in the value list
			let name = clusterRecords[0].name
			if (index > 0)
				name = `${name} (${distinguishingToken(
					clusterRecords,
					ordered.filter((c) => c !== clusterRecords),
				)})`
			return { records: clusterRecords, name }
		})
		if (built.length > 1) stats.splitGroups.push({ name: built[0].name, names: built.map((c) => c.name) })
		for (const cluster of built) {
			allClusters.push(cluster)
			for (const record of cluster.records) clusterOf.set(record.key, cluster)
		}
	}

	// canonical tables, alphabetical for a stable UI value list
	allClusters.sort((a, b) => a.name.localeCompare(b.name))
	// name collisions across groups can only come from the disambiguation suffixes; make them unique
	const takenNames = new Set<string>()
	for (const cluster of allClusters) {
		let name = cluster.name
		for (let n = 2; takenNames.has(name); n++) name = `${cluster.name} ${n}`
		cluster.name = name
		takenNames.add(name)
	}

	const vehicles = allClusters.map((cluster) => cluster.name)
	const clusterIndex = new Map(allClusters.map((cluster, i) => [cluster, i]))
	const vehicleTypeNames = allClusters.map((cluster) => {
		// weighted majority among non-empty classes; guard conflicts within a merged cluster resolve here
		const weight = decidingRefs(cluster.records)
		const vehType =
			weightedMajority(cluster.records, (record) => record.vehType, weight) ??
			weightedMajority(
				cluster.records,
				(record) => record.vehType,
				(record) => record.refs,
			)
		if (!vehType) stats.typelessVehicles.push(cluster.name)
		// voted separately, so a cluster that merged copies carrying a stray icon still takes the running gear
		// of its dominant records
		const locomotion = weightedMajority(cluster.records, (record) => record.locomotion, weight)!
		if (new Set(cluster.records.map((record) => record.locomotion)).size > 1) {
			stats.mixedLocomotion.push(`${cluster.name} -> ${locomotion}`)
		}
		return refineVehType(vehType ?? 'UNKNOWN', locomotion)
	})
	const vehicleTypes = Array.from(new Set(vehicleTypeNames)).sort()
	const vehicleTypeIds = vehicleTypeNames.map((name) => vehicleTypes.indexOf(name))

	const unitRecords = Array.from(unitRecordKeys.keys()).sort()
	const unitRecordVehicles = unitRecords.map((unitName) => {
		const ids = new Set(unitRecordKeys.get(unitName)!.map((key) => clusterIndex.get(clusterOf.get(key)!)!))
		return Array.from(ids).sort((a, b) => a - b)
	})

	stats.canonical = vehicles.length
	return { vehicles, vehicleTypes, vehicleTypeIds, unitRecords, unitRecordVehicles, stats }
}

// The weight a record's vote carries in its cluster: its authoritative references where the cluster has any. A mod
// ships many more units than vanilla, so without this a mod's copies outvote vanilla and reclassify a vanilla vehicle
// (IFV for the BTR-82A). Ranking by authRefs first does the same for names, which filters store.
function decidingRefs(records: VehicleRecord[]): (record: VehicleRecord) => number {
	return authRefCount(records) > 0 ? (record) => record.authRefs : (record) => record.refs
}

function weightedMajority<T extends string>(
	records: VehicleRecord[],
	of: (record: VehicleRecord) => T,
	weight: (record: VehicleRecord) => number,
): T | undefined {
	const counts = new Map<T, number>()
	for (const record of records) {
		const value = of(record)
		const w = weight(record)
		if (value === '' || w === 0) continue
		counts.set(value, (counts.get(value) ?? 0) + w)
	}
	return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]
}

function refCount(records: VehicleRecord[]): number {
	return records.reduce((sum, record) => sum + record.refs, 0)
}

function authRefCount(records: VehicleRecord[]): number {
	return records.reduce((sum, record) => sum + record.authRefs, 0)
}

// the dominant chassis token of the cluster, unless another cluster claims the same one
function distinguishingToken(cluster: VehicleRecord[], others: VehicleRecord[][]): string {
	const dominantChassis = (records: VehicleRecord[]): string => {
		const counts = new Map<string, number>()
		for (const record of records) {
			if (record.chassis === '') continue
			counts.set(record.chassis, (counts.get(record.chassis) ?? 0) + record.refs)
		}
		return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? ''
	}
	const chassis = dominantChassis(cluster)
	if (chassis !== '' && !others.some((records) => dominantChassis(records) === chassis)) return chassis
	return cluster[0].vehType !== '' ? cluster[0].vehType.toLowerCase() : 'variant'
}
