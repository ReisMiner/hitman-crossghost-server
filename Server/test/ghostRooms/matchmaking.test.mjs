import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multiplayer from '../../components/h3/multiplayerHandler.js';
import eventHandler from '../../components/h3/eventHandler.js';
import matchmaking from '../../components/h3/matchmaker.js';

const { Matchmaker, MatchmakingError, matchmaker, parseLobbyId } = matchmaking;
const root = fileURLToPath(new URL('../../', import.meta.url));
const quickMatch = 'cd7f0552-8ba1-4e36-8a21-609ce513bcf0';
const featured = '7fddc897-c518-438e-8f3c-bd028c5eca5d';   // Colorado: HITMAN 1 Access Pass
const users = {
    epic: '11111111-1111-4111-8111-111111111111',
    steam: '22222222-2222-4222-8222-222222222222',
    other: '33333333-3333-4333-8333-333333333333',
};

test('lobby ids: CrossGhost rooms with optional ownership, storefront ids, rejects', () => {
    assert.deepEqual(parseLobbyId('cg:01234'), { room: '01234', packs: null });
    assert.deepEqual([...parseLobbyId('cg:01234:3').packs], ['H1', 'H2']);
    assert.deepEqual([...parseLobbyId('cg:01234:200').packs], ['SAPIENZA']);
    assert.equal(parseLobbyId('cg:01234:0').packs.size, 0);
    assert.deepEqual(parseLobbyId('109775241234567890'), { room: null, packs: null });
    for (const bad of ['', 'cg:1234', 'cg:123456', 'cg:12345:', 'cg:12345:xyz', 'cg:12345/x', 'a b', 7, null, 'x'.repeat(129)])
        assert.equal(parseLobbyId(bad), null, String(bad));
});

function fixture({ roomOpen = () => true } = {}) {
    let time = 1000;
    const matches = [];
    const mm = new Matchmaker({ now: () => time, roomOpen, onMatch: match => matches.push(match), random: () => 0 });
    mm.start = () => {};   // ticks are driven by the test
    const add = (userId, overrides = {}) => mm.register({ userId, platform: 'epic', presetId: quickMatch,
        lobbyId: `cg:${userId.slice(0, 5)}`, playable: ['a', 'b'], previousFailedMatch: '', ...overrides });
    return { mm, matches, add, advance: ms => { time += ms; } };
}

test('pairs the two oldest compatible players once their tickets are delivered', () => {
    const { mm, matches, add, advance } = fixture();
    const host = add('10000', { playable: ['a', 'b'] });
    advance(10);
    const guest = add('20000', { platform: 'steam', lobbyId: 'cg:20000:1', playable: ['b', 'c'] });
    mm.tick();
    assert.equal(matches.length, 0, 'the guest ticket is too new');
    assert.equal(mm.poll('10000'), 2);
    advance(1000);
    mm.tick();
    assert.equal(matches.length, 1);
    const [match] = matches;
    assert.equal(match.contractId, 'b');
    assert.deepEqual(match.host, { userId: '10000', ticketId: host.id, lobby: 'cg:10000' });
    assert.deepEqual(match.guest, { userId: '20000', ticketId: guest.id, lobby: `cg:10000/${match.matchId}` });
    assert.equal(mm.tickets.size, 0);
    assert.equal(mm.poll('20000'), 2, 'polls stay fast while the players connect');
    advance(31000);
    mm.tick();
    assert.equal(mm.poll('20000'), null);
});

test('keeps apart players who cannot play together', () => {
    const { mm, matches, add, advance } = fixture();
    add('10000', { presetId: featured });
    add('20000');
    add('30000', { lobbyId: '1234', playable: ['a'] });          // storefront lobby
    add('40000', { lobbyId: '5678', platform: 'steam' });        // other storefront
    add('50000', { playable: ['c'] });                           // no shared map
    assert.throws(() => add('60000', { playable: [] }), MatchmakingError);
    assert.throws(() => add('60000', { lobbyId: 'cg:1' }), MatchmakingError);
    advance(2000);
    mm.tick();
    assert.equal(matches.length, 0);
    add('70000', { lobbyId: '9999', playable: ['a'] });          // same storefront as 30000
    advance(2000);
    mm.tick();
    assert.equal(matches.length, 1);
    assert.equal(matches[0].host.userId, '30000');
    assert.equal(matches[0].guest.lobby, '1234', 'storefront lobbies are passed unchanged');
});

test('the players of a failed match meet again only after a minute', () => {
    const { mm, matches, add, advance } = fixture();
    add('10000');
    add('20000');
    advance(1000);
    mm.tick();
    const failed = matches[0].matchId;
    advance(30000);   // the game gives up on the match after 30 s
    add('10000', { previousFailedMatch: failed });
    add('20000', { previousFailedMatch: failed });
    advance(20000);
    mm.tick();
    assert.equal(matches.length, 1, 'not yet');
    mm.poll('10000');
    mm.poll('20000');
    advance(10000);
    mm.tick();
    assert.equal(matches.length, 2, 'nobody else is searching');
});

test('a failed match is not repeated, and a player re-registering replaces the ticket', () => {
    const { mm, matches, add, advance } = fixture();
    add('10000');
    add('20000');
    advance(1000);
    mm.tick();
    const failed = matches[0].matchId;
    add('10000', { previousFailedMatch: failed });
    add('20000', { previousFailedMatch: failed });
    advance(1000);
    mm.tick();
    assert.equal(matches.length, 1, 'the same two players are not paired again');
    const replaced = add('30000');
    const latest = add('30000', { playable: ['b'] });
    assert.notEqual(replaced.id, latest.id);
    assert.equal(mm.tickets.size, 3);
    advance(1000);
    mm.tick();
    assert.equal(matches.length, 2);
    assert.deepEqual([matches[1].host.userId, matches[1].guest.userId], ['10000', '30000']);
    assert.equal(matches[1].guest.ticketId, latest.id);
    assert.deepEqual([...mm.tickets.keys()], ['20000']);
});

test('drops players whose room closed, who stopped polling or who waited too long', () => {
    const open = new Set(['10000', '20000', '30000']);
    const { mm, matches, add, advance } = fixture({ roomOpen: code => open.has(code) });
    add('10000');
    open.delete('10000');
    advance(1000);
    mm.tick();
    assert.equal(mm.tickets.size, 0, 'closed room');
    add('20000');
    advance(46000);
    mm.tick();
    assert.equal(mm.tickets.size, 0, 'stopped polling');
    add('30000');
    for (let i = 0; i < 21; ++i) { advance(45000); mm.poll('30000'); }
    mm.tick();
    assert.equal(mm.tickets.size, 0, 'waited 15 minutes');
    assert.equal(matches.length, 0);
});

test('HTTP: RegisterToPreset queues, the match is pushed, RegisterToMatch admits only its players', async t => {
    const previous = process.cwd();
    process.chdir(root);
    t.after(() => process.chdir(previous));
    const now = matchmaker.now;
    t.after(() => { matchmaker.now = now; matchmaker.stop(); matchmaker.tickets.clear(); });

    const app = express();
    app.use((req, res, next) => {
        const store = req.get('x-store');
        req.gameVersion = 'h3';
        req.jwt = { unique_name: users[store], platform: store === 'other' ? 'epic' : store };
        next();
    });
    app.use('/MultiplayerService', multiplayer);
    app.use('/EventsService', eventHandler.router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = (store, route, body) => fetch(origin + route, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-store': store }, body: JSON.stringify(body),
    });
    const poll = async store => (await post(store, '/EventsService/SaveAndSynchronizeEvents4',
        { userId: users[store], values: [], lastEventTicks: 0, lastPushDt: 0 })).json();
    const register = (store, body) => post(store, '/MultiplayerService/RegisterToPreset',
        { presetId: quickMatch, reportedNatType: 1, previousFailedMatch: '', platformBlocklist: [], ...body });

    assert.equal((await register('steam', { presetId: 'd72d7cc9-ee26-4c7d-857a-75abdc9ccb61', lobbyId: 'cg:22222' })).status, 404,
        'invite presets are not matchmaking');
    assert.equal((await register('steam', { lobbyId: '' })).status, 400);
    assert.equal((await register('steam', { presetId: featured, lobbyId: 'cg:22222:0' })).status, 403,
        'a Steam player without the HITMAN 1 Access Pass cannot play Featured Match');

    const epic = await register('epic', { lobbyId: 'cg:11111' });
    assert.equal(epic.status, 200);
    const { TicketId: epicTicket } = await epic.json();
    const steam = await register('steam', { lobbyId: 'cg:22222:0' });   // free maps only
    const { TicketId: steamTicket } = await steam.json();
    assert.equal((await poll('epic')).NextPoll, 2);

    matchmaker.now = () => Date.now() + 5000;
    matchmaker.tick();
    // Reads the envelope the way the game does: a size-prefixed FlatBuffer whose
    // root holds the message table, whose first field is the handler category.
    const category = bytes => {
        const table = (at, field) => {
            const vtable = at - bytes.readInt32LE(at);
            return bytes.readUInt16LE(vtable + 4 + 2 * field);
        };
        const root = 4 + bytes.readUInt32LE(4);
        const fieldAt = root + table(root, 1);
        const body = fieldAt + bytes.readUInt32LE(fieldAt);
        return bytes.readUInt16LE(body + table(body, 0));
    };
    const message = async store => {
        const reply = await poll(store);
        assert.equal(reply.PushMessages.length, 1);
        const bytes = Buffer.from(reply.PushMessages[0], 'base64');
        assert.equal(category(bytes), 2, 'the game handles matchmaking pushes in category 2 only');
        const text = bytes.toString('utf8');
        return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    };
    const hostPush = await message('epic');
    const guestPush = await message('steam');
    assert.equal(hostPush.State, 0);
    assert.equal(hostPush.TicketId, epicTicket);
    assert.equal(hostPush.Lobby, 'cg:11111');
    assert.equal(guestPush.TicketId, steamTicket);
    assert.equal(guestPush.Lobby, `cg:11111/${hostPush.MatchId}`);
    assert.equal(guestPush.MatchId, hostPush.MatchId);
    assert.deepEqual(guestPush.MatchData, hostPush.MatchData);
    const free = new Set(['457f18d3-0075-4a3c-aab0-bded15748138', '8fcf8f5d-0fe9-47d7-bff3-d747d0cd1e89',
        'c854d9c7-8991-42db-a2e4-3cf93e645e81', 'd5ad70f4-7dbb-4b2b-b183-061778a51468', '566ec2b6-27d4-4ade-b38e-7a63877724aa']);
    assert.ok(free.has(hostPush.MatchData.contractId), `a map the Steam player owns: ${hostPush.MatchData.contractId}`);

    const join = store => post(store, '/MultiplayerService/RegisterToMatch', { matchId: hostPush.MatchId, presetId: quickMatch });
    assert.equal((await join('epic')).status, 200);
    assert.equal((await join('steam')).status, 200);
    assert.equal((await join('other')).status, 403, 'a matchmaking match is only for its two players');
});
