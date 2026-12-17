// Copyright (C) 2020-2021 grappigegovert <grappigegovert@hotmail.com>
// Licensed under the zlib license. See LICENSE for more info

const express = require('express');
const path = require('path');
const uuid = require('uuid');
const { readFile } = require('atomically');

const eventHandler = require('./eventHandler.js');
const clientEntitlements = require('./clientEntitlements.js');
const { matchmaker, MatchmakingError, parseLobbyId } = require('./matchmaker.js');
const { generateUserCentricMultiple } = require('./menuData.js');

const app = express.Router();

app.post('/GetRequiredResourcesForPreset', express.json(), async (req, res) => {
    const allPresets = JSON.parse(await readFile(path.join('menudata', 'h3', 'menudata', 'multiplayerpresets.json')));
    const requestedPreset = allPresets.find(preset => preset.Id === req.body.id);
    if (!requestedPreset) {
        res.status(404).end();
        console.info('unknown multiplayer preset id requested');
        return;
    }

    const userData = JSON.parse(await readFile(path.join('userdata', req.gameVersion, 'users', `${req.jwt.unique_name}.json`)));
    const contractIds = requestedPreset.Data.Contracts;
    const userCentrics = await generateUserCentricMultiple(contractIds, userData, req.gameVersion);

    res.json(userCentrics.map(userCentric => ({
        Id: userCentric.Contract.Metadata.Id,
        DlcId: userCentric.Data.DlcName,
        Resources: [userCentric.Contract.Metadata.ScenePath, ...userCentric.Contract.Data.Bricks],
    })));
});

// Matches are only referenced by id from the game, so they used to live forever.
// Bound them: idle matches expire, and the count, players and data are capped.
const MATCH_IDLE_MS = 6 * 60 * 60 * 1000; // like a room's maximum age
const MAX_MATCHES = 2000;
const MAX_MATCH_PLAYERS = 8; // Ghost Mode uses 2
const MAX_MATCH_DATA_BYTES = 16 * 1024;
let activeMatches = new Map();

function cleanupMatches(now = Date.now()) {
    for (const [matchId, match] of activeMatches) {
        if (now - match.lastActivity > MATCH_IDLE_MS) activeMatches.delete(matchId);
    }
}

app.post('/RegisterToMatch', express.json(), async (req, res) => {
    console.log('RegisterToMatch request', JSON.stringify(req.body));
    // get a random contract from the list of possible ones in the selected preset
    let multiplayerPresets = JSON.parse(await readFile(path.join('menudata', 'h3', 'menudata', 'multiplayerpresets.json')));
    if (!req.body.presetId) {
        req.body.presetId = 'd72d7cc9-ee26-4c7d-857a-75abdc9ccb61'; // default to miami invite preset
    }
    let preset = multiplayerPresets.find(preset => preset.Id === req.body.presetId);
    if (!preset) {
        res.status(404).end();
        console.info('unknown multiplayer preset id requested');
        return;
    }

    let contractId = preset.Data.Contracts[Math.trunc(Math.random() * preset.Data.Contracts.length)];

    if (req.body.matchId === uuid.NIL) { // create new match
        if (activeMatches.size >= MAX_MATCHES) cleanupMatches();
        if (activeMatches.size >= MAX_MATCHES) {
            console.warn('RegisterToMatch: match limit reached');
            res.status(503).end();
            return;
        }
        req.body.matchId = uuid.v4();
        activeMatches.set(req.body.matchId, {
            MatchData: {
                contractId: contractId,
            },
            Players: [req.jwt.unique_name],
            lastActivity: Date.now(),
        });
    } else if (activeMatches.has(req.body.matchId)) { // join existing match
        let match = activeMatches.get(req.body.matchId);
        const rejoin = match.Players.includes(req.jwt.unique_name);
        // A matchmaking match belongs to the two players it was made for.
        if (match.Matchmade && !match.Matchmade.includes(req.jwt.unique_name)) {
            res.status(403).end();
            return;
        }
        if (!rejoin && match.Players.length >= MAX_MATCH_PLAYERS) {
            res.status(409).end(); // match is full
            return;
        }
        // The host's menu hides maps it does not own; a cross-store guest
        // reaches the match without that check, so apply it here.
        const missing = await clientEntitlements.missingForContract(req.gameVersion, req.jwt.unique_name, match.MatchData.contractId);
        if (!rejoin && missing.length) {
            console.info(`RegisterToMatch: ${req.jwt.unique_name} does not own ${missing.join(', ')} for contract ${match.MatchData.contractId}`);
            res.status(403).end();
            return;
        }
        match.Players.forEach(playerId => eventHandler.enqueuePushMessage(playerId, {
            MatchId: req.body.matchId,
            Type: 1,
            PlayerId: req.jwt.unique_name,
            MatchData: null
        }));
        // A re-register used to add a duplicate, so every later join notified it twice.
        if (!rejoin) match.Players.push(req.jwt.unique_name);
        match.lastActivity = Date.now();
    } else { // MatchId not found
        res.status(404).end();
        return;
    }

    eventHandler.enqueuePushMessage(req.jwt.unique_name, {
        MatchId: req.body.matchId,
        Type: 3,
        PlayerId: uuid.NIL,
        MatchData: activeMatches.get(req.body.matchId).MatchData,
    });

    res.json({
        MatchId: req.body.matchId,
        PreferedHostIndex: 0,
        Tickets: [],
        MatchMode: null,
        MatchData: null,
        MatchStats: {},
        MatchType: 0
    });
    console.log('RegisterToMatch response', JSON.stringify({ matchId: req.body.matchId, players: activeMatches.get(req.body.matchId)?.Players }));
});

app.post('/SetMatchData', express.json(), (req, res) => {
    console.log('SetMatchData request', JSON.stringify(req.body));
    let match = activeMatches.get(req.body.matchId)
    if (match && match.Players.includes(req.jwt.unique_name)) {
        const key = req.body.key;
        if (typeof key !== 'string' || !key || key.length > 256 || key === '__proto__') {
            res.status(400).end();
            return;
        }
        const hadKey = Object.hasOwn(match.MatchData, key);
        const previous = match.MatchData[key];
        match.MatchData[key] = req.body.value;
        if (JSON.stringify(match.MatchData).length > MAX_MATCH_DATA_BYTES) {
            if (hadKey) match.MatchData[key] = previous;
            else delete match.MatchData[key];
            res.status(413).end();
            return;
        }
        match.lastActivity = Date.now();
        res.json({
            MatchId: req.body.matchId,
            PreferedHostIndex: 0,
            Tickets: [],
            MatchMode: null,
            MatchData: match.MatchData,
            MatchStats: {},
            MatchType: 0
        });
    } else {
        res.status(404).end();
    }
});

// Matchmaking (matchmaker.js). The game sends presetId, its lobbyId,
// reportedNatType, previousFailedMatch and platformBlocklist; the reply is a
// ticket, and the match arrives later as a push message.
app.post('/RegisterToPreset', express.json(), async (req, res) => {
    const { presetId, lobbyId, previousFailedMatch } = req.body ?? {};
    const userId = req.jwt.unique_name;
    const presets = JSON.parse(await readFile(path.join('menudata', 'h3', 'menudata', 'multiplayerpresets.json')));
    const preset = typeof presetId === 'string' ? presets.find(candidate => candidate.Id === presetId) : null;
    const contracts = preset?.Data?.Contracts;
    if (!preset || preset.Data.Properties?.mode !== 'matchmaking' || !Array.isArray(contracts)) {
        console.info('RegisterToPreset: unknown or non-matchmaking preset requested');
        res.status(404).end();
        return;
    }
    const lobby = parseLobbyId(lobbyId);
    if (!lobby) {
        res.status(400).end();
        return;
    }
    // Only maps this player can play: a Steam CrossGhost reports its products in
    // the lobby id; otherwise the store report (or no check without one).
    const playable = [];
    for (const contractId of contracts) {
        const missing = lobby.packs
            ? await clientEntitlements.missingForPacks(lobby.packs, contractId)
            : await clientEntitlements.missingForContract(req.gameVersion, userId, contractId);
        if (!missing.length) playable.push(contractId);
    }
    try {
        const ticket = matchmaker.register({ userId, platform: req.jwt.platform, presetId, lobbyId, playable,
            previousFailedMatch: typeof previousFailedMatch === 'string' ? previousFailedMatch : '' });
        console.log(`RegisterToPreset: ${userId} queued for ${presetId} (${playable.length} maps)`);
        res.json({ TicketId: ticket.id });
    } catch (error) {
        if (!(error instanceof MatchmakingError)) throw error;
        console.info(`RegisterToPreset: ${userId}: ${error.message}`);
        res.status(error.status).end();
    }
});

// Creates the match both players then register to, and tells each player.
matchmaker.configure({
    onMatch({ matchId, contractId, host, guest }) {
        if (activeMatches.size >= MAX_MATCHES) cleanupMatches();
        activeMatches.set(matchId, {
            MatchData: { contractId },
            Players: [],
            Matchmade: [host.userId, guest.userId],
            lastActivity: Date.now(),
        });
        for (const player of [host, guest]) {
            eventHandler.enqueuePushMessage(player.userId, {
                MatchId: matchId,
                State: 0, // match found
                Lobby: player.lobby,
                TicketId: player.ticketId,
                MatchData: { contractId },
            }, eventHandler.PUSH_MATCHMAKING);
        }
        console.log(`Matchmaking: ${host.userId} hosts ${guest.userId} in ${matchId} (${contractId})`);
    },
});

app.cleanupMatches = cleanupMatches;

module.exports = app;
