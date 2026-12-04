// Entitlements each signed-in game reports through ProfileService/SetClientEntitlements.
// The game resolves ownership with Steam/Epic itself and reports its internal
// names (e.g. LOCATION_GREEDY), the same names contracts list in Metadata.Entitlements.
// Kept in memory: the game reports again on every sign-in.

const path = require('path');
const { readFile } = require('atomically');
const { UUIDRegex } = require('../utils.js');

const MAX_PROFILES = 5000;
const MAX_ENTRIES = 512;
const reported = new Map(); // profileId -> Set<string>, oldest report first

function setReported(profileId, entitlements) {
    if (!Array.isArray(entitlements)) return null;
    const names = entitlements.filter(name => typeof name === 'string' && name.length <= 128).slice(0, MAX_ENTRIES);
    reported.delete(profileId);
    if (reported.size >= MAX_PROFILES) reported.delete(reported.keys().next().value);
    const owned = new Set(names);
    reported.set(profileId, owned);
    return owned;
}

// Only a report that uses the contracts' LOCATION_* names can be checked.
function isCheckable(owned) {
    return [...owned].some(name => name.startsWith('LOCATION_'));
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

// The contract's required entitlements this profile does not own. Empty when
// it owns them all, or when its ownership is unknown (never blocks blindly).
async function missingForContract(profileId, contractId) {
    const owned = reported.get(profileId);
    if (!owned || !isCheckable(owned)) return [];
    return (await contractEntitlements(contractId)).filter(name => !owned.has(name));
}

module.exports = { setReported, isCheckable, missingForContract };
