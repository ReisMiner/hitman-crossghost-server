// Store products each signed-in game reports through ProfileService/SetClientEntitlements.
// The Epic build asks Epic (EOS_Ecom_QueryOwnership) which products from
// GetPlatformEntitlements the player owns and reports only the owned ones (Epic
// catalog item ids). The Steam build never sends the report (its
// ZEntitlementManagerWindows skips it), so CrossGhost checks Steam guests itself
// before joining; the Steam table below only applies if a Steam report arrives.
// Saved per profile so a server restart keeps them; the game reports again on
// every sign-in.

const path = require('path');
const { mkdir } = require('fs/promises');
const { readFile, writeFile } = require('atomically');
const { UUIDRegex } = require('../utils.js');
const { PLATFORM_PRODUCTS } = require('./platformEntitlements.js');

// The store product that unlocks each location, from the game's own tables
// (HITMAN3.exe 3.300, the Epic and Steam entitlement managers). Contracts name
// the locations they need in Metadata.Entitlements.
const EPIC = {
    H1: '0b59243cb8aa420691b66be1ecbe68c0', // HITMAN 1 Standard
    SAPIENZA: 'c141ab4a97c44cffb876695ea42fc7c5', // Episode: Sapienza
    H2: '391d08a543dc43a083eb50246916a291', // Access Pass: HITMAN 2 Standard
    H2_EXPANSION: 'afa4b921503f43339c360d4b53910791', // Access Pass: HITMAN 2 Expansion
    DUBAI: '06d4d61bbb774ca99c1661bee04fbde0',
    DARTMOOR: '2e4ad3e9aa9b4dcfa709b3f3b44cbf94',
    BERLIN: 'a9b1afdd05584441aeec75ba230b2e54',
    CHONGQING: '66246e4364134f4689da72e9c6731687',
    MENDOZA: '4216cdf59dbc4f19af227be076520202',
    CARPATHIAN: '8a690003855745e884d5040c6bc9ede8',
};
const STEAM = {
    H1: '1843460', // Access Pass: HITMAN 1 GOTY Edition
    SAPIENZA: '3345740', // not in GetPlatformEntitlements, so the game never reports it
    H2: '1829592', // Access Pass: HITMAN 2 Standard
    H2_EXPANSION: '1829590', // Access Pass: HITMAN 2 Expansion
    DUBAI: '1829605',
    DARTMOOR: '1829604',
    BERLIN: '1829603',
    CHONGQING: '1829602',
    MENDOZA: '1829601',
    CARPATHIAN: '1829600',
};
function locationProducts(p) {
    return {
        LOCATION_PARIS: p.H1,
        LOCATION_COASTALTOWN: p.SAPIENZA,
        LOCATION_MARRAKECH: p.H1,
        LOCATION_BANGKOK: p.H1,
        LOCATION_COLORADO: p.H1,
        LOCATION_HOKKAIDO: p.H1,
        LOCATION_NEWZEALAND: p.H2,
        LOCATION_MIAMI: p.H2,
        LOCATION_COLOMBIA: p.H2,
        LOCATION_MUMBAI: p.H2,
        LOCATION_NORTHAMERICA: p.H2,
        LOCATION_NORTHSEA: p.H2,
        LOCATION_AUSTRIA: p.H2,
        LOCATION_GREEDY: p.H2_EXPANSION,
        LOCATION_OPULENT: p.H2_EXPANSION,
        LOCATION_SALTY: p.H2_EXPANSION,
        LOCATION_CAGED: p.H2_EXPANSION,
        LOCATION_GOLDEN: p.DUBAI,
        LOCATION_ROCKY: p.DUBAI,
        LOCATION_ANCESTRAL: p.DARTMOOR,
        LOCATION_EDGY: p.BERLIN,
        LOCATION_WET: p.CHONGQING,
        LOCATION_ELEGANT: p.MENDOZA,
        LOCATION_TRAPPED: p.CARPATHIAN,
    };
}
const LOCATION_PRODUCTS = { epic: locationProducts(EPIC), steam: locationProducts(STEAM) };
// The same table by product name (H1, H2, ...): the products a CrossGhost Steam
// player reports in its matchmaking lobby id (matchmaker.js).
const LOCATION_PACKS = locationProducts(Object.fromEntries(Object.keys(STEAM).map(name => [name, name])));

// Locations every account may play in Ghost Mode, owned or not: free accounts
// (the free starter pack) keep these. The ICA Facility needs no entitlement at
// all. CrossGhost does not check them for Steam guests either (game_maps.h).
const FREE_LOCATIONS = new Set(['LOCATION_COASTALTOWN', 'LOCATION_NEWZEALAND', 'LOCATION_MIAMI', 'LOCATION_COLOMBIA']);

// The product this platform's game checks for an entitlement, or null when it
// cannot be checked: unknown, or not one the game is asked about (never reported).
function productFor(platform, name) {
    const products = Object.hasOwn(LOCATION_PRODUCTS, platform) ? LOCATION_PRODUCTS[platform] : null;
    const product = products && Object.hasOwn(products, name) ? products[name] : null;
    return product && PLATFORM_PRODUCTS[platform].includes(product) ? product : null;
}

const MAX_CACHED = 5000;
const MAX_PRODUCTS = 512;
const cache = new Map(); // "gameVersion/profileId" -> { platform, owned: Set }, oldest first

function reportFile(gameVersion, profileId) {
    return path.join('userdata', gameVersion, 'entitlements', `${profileId}.json`);
}

function remember(key, report) {
    cache.delete(key);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
    cache.set(key, report);
}

function toReport(platform, products) {
    const owned = products.filter(p => typeof p === 'string' && p.length <= 128).slice(0, MAX_PRODUCTS);
    return { platform: typeof platform === 'string' ? platform : '', owned: new Set(owned) };
}

// Stores a game's report. Returns it, or null when the body is not a report.
async function setReported(gameVersion, profileId, platform, products) {
    if (typeof profileId !== 'string' || !UUIDRegex.test(profileId) || !Array.isArray(products)) return null;
    const report = toReport(platform, products);
    remember(`${gameVersion}/${profileId}`, report);
    const file = reportFile(gameVersion, profileId);
    try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ platform: report.platform, products: [...report.owned] }), { fsyncWait: false });
    } catch (err) {
        console.error(`SetClientEntitlements: could not save the report for ${profileId}: ${err.message}`);
    }
    return report;
}

async function getReported(gameVersion, profileId) {
    const key = `${gameVersion}/${profileId}`;
    if (cache.has(key)) return cache.get(key);
    if (typeof profileId !== 'string' || !UUIDRegex.test(profileId)) return null;
    try {
        const saved = JSON.parse(await readFile(reportFile(gameVersion, profileId)));
        if (!saved || !Array.isArray(saved.products)) return null;
        const report = toReport(saved.platform, saved.products);
        remember(key, report);
        return report;
    } catch {
        return null; // never reported
    }
}

// The locations a report shows as not owned (for the log).
function unownedLocations(report) {
    const products = Object.hasOwn(LOCATION_PRODUCTS, report.platform) ? LOCATION_PRODUCTS[report.platform] : {};
    return Object.keys(products).filter(name => {
        const product = productFor(report.platform, name);
        return product && !report.owned.has(product);
    });
}

async function contractEntitlements(contractId) {
    if (typeof contractId !== 'string' || !UUIDRegex.test(contractId)) return [];
    try {
        const contract = JSON.parse(await readFile(path.join('contractdata', `${contractId}.json`)));
        const required = contract.Metadata && contract.Metadata.Entitlements;
        return Array.isArray(required) ? required.filter(name => typeof name === 'string') : [];
    } catch {
        return [];
    }
}

// The contract's required entitlements this profile does not own. Empty when it
// owns them all, when they are all free (FREE_LOCATIONS), or when ownership is
// unknown: no report, an empty report (a failed store query), or a platform or
// location without a known product.
async function missingForContract(gameVersion, profileId, contractId) {
    const report = await getReported(gameVersion, profileId);
    if (!report || report.owned.size === 0) return [];
    return (await contractEntitlements(contractId)).filter(name => {
        if (FREE_LOCATIONS.has(name)) return false;
        const product = productFor(report.platform, name);
        return product && !report.owned.has(product);
    });
}

// The contract's required locations not covered by `packs`, a Set of product
// names (H1, H2, DUBAI, ...) the player says it owns. Free locations and
// locations without a known product are never missing.
async function missingForPacks(packs, contractId) {
    return (await contractEntitlements(contractId)).filter(name => {
        if (FREE_LOCATIONS.has(name) || !Object.hasOwn(LOCATION_PACKS, name)) return false;
        return !packs.has(LOCATION_PACKS[name]);
    });
}

module.exports = { setReported, unownedLocations, missingForContract, missingForPacks };
