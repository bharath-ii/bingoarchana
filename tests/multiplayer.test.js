const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { WebSocket } = require('ws');
const { createBingoServer } = require('../server');

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(String(data));
      if (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter(parsed);
      } else {
        queue.push(parsed);
      }
    });

    ws.nextMessage = (predicate = () => true, timeoutMs = 4000) => {
      return new Promise((res, rej) => {
        const idx = queue.findIndex(predicate);
        if (idx !== -1) {
          const [match] = queue.splice(idx, 1);
          res(match);
          return;
        }
        const timer = setTimeout(() => {
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);

        const check = (msg) => {
          if (predicate(msg)) {
            clearTimeout(timer);
            res(msg);
          } else {
            queue.push(msg);
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
    };

    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on('error', reject);
  });
}

test('HTTP endpoints and full 2-player multiplayer Bingo game work end-to-end', async () => {
  const { server } = createBingoServer({ botDelayMs: 50 });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;

  try {
    const health = await httpGet(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);

    const netInfo = await httpGet(`${baseUrl}/api/network-info`);
    assert.equal(netInfo.status, 200);
    const parsedNet = JSON.parse(netInfo.body);
    assert.ok(parsedNet.localhostUrl.includes(String(port)));

    for (const asset of ['/', '/styles.css', '/app.js', '/shared/game-engine.js']) {
      const res = await httpGet(`${baseUrl}${asset}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset}`);
      assert.ok(res.body.length > 100);
    }

    const qrRes = await httpGet(`${baseUrl}/api/qr?text=${encodeURIComponent(baseUrl)}`);
    assert.equal(qrRes.status, 200);
    assert.ok(qrRes.body.includes('<svg'));

    const c1 = await connectClient(wsUrl);
    const c2 = await connectClient(wsUrl);

    try {
      // Host creates room
      c1.send(JSON.stringify({ type: 'create_room', hostName: 'Aarav' }));
      const s1 = await c1.nextMessage((m) => m.type === 'session');
      const roomCode = s1.roomCode;
      assert.equal(roomCode.length, 4);
      assert.equal(s1.state.players.length, 1);

      // Friend joins room
      c2.send(JSON.stringify({ type: 'join_room', code: roomCode, playerName: 'Diya' }));
      const s2 = await c2.nextMessage((m) => m.type === 'session');
      assert.equal(s2.state.players.length, 2);

      // Privacy check: c2 must not receive c1's board during lobby
      const c1FromC2 = s2.state.players.find((p) => p.id === s1.playerId);
      assert.equal(c1FromC2.board, null);

      // Both players set deterministic boards 1..25 so we can verify turn enforcement and win
      const orderedBoard = Array.from({ length: 25 }, (_, i) => i + 1);
      const reversedBoard = Array.from({ length: 25 }, (_, i) => 25 - i);

      c1.send(JSON.stringify({ type: 'update_board', board: orderedBoard }));
      await c1.nextMessage((m) => m.type === 'state' && Array.isArray(m.state.players[0].board));

      c2.send(JSON.stringify({ type: 'update_board', board: reversedBoard }));
      await c2.nextMessage((m) => m.type === 'state' && m.state.players.length === 2);

      // Start game
      c1.send(JSON.stringify({ type: 'start_game' }));
      const g1 = await c1.nextMessage((m) => m.type === 'state' && m.state.phase === 'playing');
      await c2.nextMessage((m) => m.type === 'state' && m.state.phase === 'playing');

      assert.equal(g1.state.currentTurnPlayerId, s1.playerId);

      // Player 2 cannot call out of turn
      c2.send(JSON.stringify({ type: 'call_number', number: 1 }));
      const errMsg = await c2.nextMessage((m) => m.type === 'error');
      assert.ok(errMsg.message.toLowerCase().includes('not your turn'));

      // Play turns alternating until someone gets 5 lines (BINGO)
      const latestStates = { c1: g1.state, c2: null };
      let nextTurn = g1.state.currentTurnPlayerId;
      let callsMade = 0;

      // Strategy: call numbers to complete lines on orderedBoard quickly
      const scriptedCalls = [
        1, 2, 3, 4, 5, // Row 1
        6, 11, 16, 21, // Col 1
        7, 13, 19, 25, // Main diag
        9, 17, // Anti diag
        22, 23, 24, // Row 5 -> 5 lines!
      ];

      for (const num of scriptedCalls) {
        const activeClient = nextTurn === s1.playerId ? c1 : c2;
        activeClient.send(JSON.stringify({ type: 'call_number', number: num }));
        callsMade += 1;

        const m1 = await c1.nextMessage(
          (m) => m.type === 'state' && m.state.phase !== 'lobby' && m.state.calledNumbers.includes(num)
        );
        const m2 = await c2.nextMessage(
          (m) => m.type === 'state' && m.state.phase !== 'lobby' && m.state.calledNumbers.includes(num)
        );
        latestStates.c1 = m1.state;
        latestStates.c2 = m2.state;

        assert.ok(m1.state.calledNumbers.includes(num));
        assert.ok(m2.state.calledNumbers.includes(num));

        if (m1.state.phase === 'finished') {
          break;
        }
        nextTurn = m1.state.currentTurnPlayerId;
      }

      assert.equal(latestStates.c1.phase, 'finished');
      assert.equal(latestStates.c2.phase, 'finished');
      assert.ok(latestStates.c1.winners.length >= 1);
      assert.ok(callsMade <= 18);

      // Once finished, boards are revealed for comparison
      const c2Revealed = latestStates.c1.players.find((p) => p.id === s2.playerId);
      assert.ok(Array.isArray(c2Revealed.board));

      // Rematch works cleanly
      c1.send(JSON.stringify({ type: 'play_again' }));
      const rematchState = await c1.nextMessage(
        (m) => m.type === 'state' && m.state.phase === 'lobby' && m.state.roundNumber === 2
      );
      assert.equal(rematchState.state.roundNumber, 2);
      assert.deepEqual(rematchState.state.calledNumbers, []);
    } finally {
      c1.close();
      c2.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bot autoplay and token reconnection work cleanly', async () => {
  const { server } = createBingoServer({ botDelayMs: 20 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const wsUrl = `ws://127.0.0.1:${port}`;

  try {
    let c1 = await connectClient(wsUrl);
    try {
      c1.send(JSON.stringify({ type: 'create_room', hostName: 'Kiran' }));
      const s1 = await c1.nextMessage((m) => m.type === 'session');

      c1.send(JSON.stringify({ type: 'add_bot' }));
      const withBot = await c1.nextMessage(
        (m) => m.type === 'state' && m.state.players.length === 2
      );
      assert.equal(withBot.state.players[1].isBot, true);

      c1.send(JSON.stringify({ type: 'start_game' }));
      await c1.nextMessage((m) => m.type === 'state' && m.state.phase === 'playing');

      // Human calls 1 number -> bot automatically takes next turn within ~20ms
      c1.send(JSON.stringify({ type: 'call_number', number: 12 }));
      const afterBot = await c1.nextMessage(
        (m) => m.type === 'state' && m.state.calledNumbers.length === 2
      );
      assert.equal(afterBot.state.calledNumbers[0], 12);
      assert.equal(afterBot.state.currentTurnPlayerId, s1.playerId);

      // Simulate disconnect & token reconnect
      c1.close();
      c1 = await connectClient(wsUrl);
      c1.send(
        JSON.stringify({
          type: 'reconnect',
          code: s1.roomCode,
          playerId: s1.playerId,
          playerToken: s1.playerToken,
        })
      );
      const restored = await c1.nextMessage((m) => m.type === 'session');
      assert.equal(restored.reconnected, true);
      assert.equal(restored.state.calledNumbers.length, 2);
      assert.equal(restored.state.phase, 'playing');
    } finally {
      c1.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Every DOM id referenced in public/app.js exists in public/index.html', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  const idMatches = [...appJs.matchAll(/\$\('([a-zA-Z0-9_-]+)'\)/g)].map((m) => m[1]);
  const uniqueIds = Array.from(new Set(idMatches));
  assert.ok(uniqueIds.length > 20);

  for (const id of uniqueIds) {
    assert.ok(
      html.includes(`id="${id}"`),
      `Missing id="${id}" in public/index.html`
    );
  }
});
