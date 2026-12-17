// Native matchmaking: the Quick Match and Featured Match tiles
// (MultiplayerService/RegisterToPreset).
//
// The game registers its lobby id for a preset and gets a ticket. It then polls
// for a type 2 push message (State 0) that names a match and a lobby. The
// player whose own lobby id that is hosts; the other one joins that lobby.
//
// A CrossGhost player's lobby is a CrossGhost room, so its lobby id is
// "cg:<room code>", optionally followed by ":<hex>", the store products the
// player owns (OWNED_PACKS; the Steam build sends it because Steam never reports
// ownership to the server). The guest gets "<host lobby id>/<match id>": the
// room code tells its CrossGhost which room to join, and the match id stands in
// for the lobby data a matchmaking host never writes. Players without
// CrossGhost register a storefront lobby id; they are only paired with players
// of the same storefront, whose games join the host's lobby themselves.

const uuid = require('uuid');

// Bit order of the ownership mask, shared with CrossGhost (common/matchmaking.h).
const OWNED_PACKS = ['H1', 'H2', 'H2_EXPANSION', 'DUBAI', 'DARTMOOR', 'BERLIN', 'CHONGQING', 'MENDOZA',
    'CARPATHIAN', 'SAPIENZA'];
const ROOM_LOBBY = /^cg:(\d{5})(?::([0-9a-f]{1,8}))?$/;

const MAX_WAIT_MS = 15 * 60 * 1000;     // a search left open this long is dropped
const POLL_TIMEOUT_MS = 45 * 1000;      // queued players poll every POLL_SECONDS
const POLL_SECONDS = 2;
// The game ignores a match that arrives before its ticket: pair a ticket only
// once its RegisterToPreset response has had time to arrive.
const MIN_TICKET_AGE_MS = 1000;
const FAST_POLL_MS = 30 * 1000;         // keep polling fast this long after a match
const RECENT_MATCH_MS = 10 * 60 * 1000; // previousFailedMatch is looked up here
// The players of a failed match avoid each other this long, then may meet
// again: with few players searching, nobody else may come.
const AVOID_MS = 60 * 1000;
const MAX_TICKETS = 2000;
const MAX_RECENT = 2000;

class MatchmakingError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// { room: '12345', packs: Set | null } for a CrossGhost lobby id, { room: null }
// for any other non-empty id, null for an unusable one.
function parseLobbyId(lobbyId) {
    if (typeof lobbyId !== 'string' || !lobbyId || lobbyId.length > 128) return null;
    if (!lobbyId.startsWith('cg:')) return /^[\x21-\x7e]+$/.test(lobbyId) ? { room: null, packs: null } : null;
    const match = ROOM_LOBBY.exec(lobbyId);
    if (!match) return null;
    let packs = null;
    if (match[2] !== undefined) {
        const mask = parseInt(match[2], 16);
        packs = new Set(OWNED_PACKS.filter((_, bit) => mask & (1 << bit)));
    }
    return { room: match[1], packs };
}

class Matchmaker {
    // roomOpen(code): whether a CrossGhost room still waits for a guest.
    // onMatch({ matchId, contractId, host, guest }): deliver a pairing.
    constructor({ now = Date.now, roomOpen = () => true, onMatch = () => {}, random = Math.random } = {}) {
        this.now = now;
        this.roomOpen = roomOpen;
        this.onMatch = onMatch;
        this.random = random;
        this.tickets = new Map();  // userId -> ticket, oldest first
        this.recent = new Map();   // matchId -> { players, time }
        this.matched = new Map();  // userId -> time of the last match
        this.timer = null;
    }

    configure(options) {
        for (const key of ['roomOpen', 'onMatch']) if (options[key]) this[key] = options[key];
    }

    // Replaces the player's earlier ticket. `playable` lists the preset's
    // contracts this player can play; it must not be empty.
    register({ userId, platform, presetId, lobbyId, playable, previousFailedMatch }) {
        const lobby = parseLobbyId(lobbyId);
        if (!lobby) throw new MatchmakingError(400, 'unusable lobby id');
        if (!playable.length) throw new MatchmakingError(403, 'no playable contract in this preset');
        this.tickets.delete(userId);
        if (this.tickets.size >= MAX_TICKETS) throw new MatchmakingError(503, 'matchmaking queue is full');
        const failed = this.recent.get(previousFailedMatch);
        const avoid = new Set(failed?.players ?? []);
        avoid.delete(userId);
        const time = this.now();
        const ticket = {
            id: uuid.v4(), userId, platform, presetId, lobbyId, room: lobby.room,
            playable: new Set(playable), avoid, avoidUntil: failed ? failed.time + AVOID_MS : 0,
            created: time, polled: time,
        };
        this.tickets.set(userId, ticket);
        this.start();
        return ticket;
    }

    // The poll interval for this player's SaveAndSynchronizeEvents, or null for
    // the default. Polling keeps a ticket alive.
    poll(userId) {
        const ticket = this.tickets.get(userId);
        if (ticket) ticket.polled = this.now();
        const matched = this.matched.get(userId);
        return ticket || (matched !== undefined && this.now() - matched < FAST_POLL_MS) ? POLL_SECONDS : null;
    }

    expire() {
        const time = this.now();
        for (const [userId, ticket] of this.tickets) {
            if (time - ticket.created > MAX_WAIT_MS || time - ticket.polled > POLL_TIMEOUT_MS ||
                (ticket.room !== null && !this.roomOpen(ticket.room)))
                this.tickets.delete(userId);
        }
        for (const [matchId, match] of this.recent) if (time - match.time > RECENT_MATCH_MS) this.recent.delete(matchId);
        for (const [userId, matched] of this.matched) if (time - matched > FAST_POLL_MS) this.matched.delete(userId);
    }

    compatible(a, b, time = this.now()) {
        const avoids = (x, y) => x.avoid.has(y.userId) && time < x.avoidUntil;
        return a.userId !== b.userId && a.presetId === b.presetId && !avoids(a, b) && !avoids(b, a) &&
            // Rooms only reach rooms; storefront lobbies only the same storefront.
            (a.room !== null) === (b.room !== null) &&
            (a.room !== null ? a.room !== b.room : a.platform === b.platform);
    }

    // Pairs waiting players, oldest first. The older ticket hosts.
    tick() {
        this.expire();
        const time = this.now();
        const waiting = [...this.tickets.values()].filter(ticket => time - ticket.created >= MIN_TICKET_AGE_MS);
        const taken = new Set();
        for (const host of waiting) {
            if (taken.has(host)) continue;
            for (const guest of waiting) {
                if (guest === host || taken.has(guest) || !this.compatible(host, guest)) continue;
                const contracts = [...host.playable].filter(id => guest.playable.has(id));
                if (!contracts.length) continue;
                taken.add(host).add(guest);
                this.pair(host, guest, contracts[Math.floor(this.random() * contracts.length)]);
                break;
            }
        }
        if (!this.tickets.size) this.stop();
    }

    pair(host, guest, contractId) {
        const matchId = uuid.v4();
        const time = this.now();
        this.tickets.delete(host.userId);
        this.tickets.delete(guest.userId);
        if (this.recent.size >= MAX_RECENT) this.recent.delete(this.recent.keys().next().value);
        this.recent.set(matchId, { players: [host.userId, guest.userId], time });
        this.matched.set(host.userId, time);
        this.matched.set(guest.userId, time);
        const lobby = host.lobbyId;
        this.onMatch({
            matchId, contractId,
            host: { userId: host.userId, ticketId: host.id, lobby },
            guest: { userId: guest.userId, ticketId: guest.id, lobby: host.room !== null ? `${lobby}/${matchId}` : lobby },
        });
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => {
            try { this.tick(); } catch (error) { console.error('Matchmaking tick failed:', error); }
        }, 1000);
        this.timer.unref();
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
    }
}

// The server's matchmaker. multiplayerHandler.js delivers its matches and
// serb.js tells it which rooms are open.
const matchmaker = new Matchmaker();

module.exports = { Matchmaker, MatchmakingError, matchmaker, parseLobbyId, OWNED_PACKS };
