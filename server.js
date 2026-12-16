const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const RoomManager = require('./src/room-manager');

const PUBLIC_DIR = path.join(__dirname, 'public');
const SHARED_GAME_ENGINE_PATH = path.join(__dirname, 'src', 'game-engine.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function scoreNetworkInterface(name, address) {
  const lower = String(name || '').toLowerCase();
  // Exclude link-local 169.254.x.x
  if (address.startsWith('169.254.')) return -100;

  // Virtual adapters commonly found on Windows dev machines
  const virtualKeywords = [
    'vethernet',
    'wsl',
    'virtualbox',
    'vmware',
    'docker',
    'hyper-v',
    'loopback',
    'tailscale',
    'zerotier',
    'vbox',
    'hamachi',
  ];
  if (virtualKeywords.some((kw) => lower.includes(kw)) || address.startsWith('192.168.56.')) {
    return -50;
  }

  let score = 10;
  // Windows Mobile Hotspot creates "Local Area Connection* ..." and 192.168.137.1
  if (address === '192.168.137.1' || lower.includes('local area connection*') || lower.includes('hotspot')) {
    score += 40;
  }
  if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan') || lower.includes('wireless')) {
    score += 35;
  }
  if (lower.includes('ethernet') || lower.includes('en0')) {
    score += 20;
  }
  if (address.startsWith('192.168.')) {
    score += 10;
  } else if (address.startsWith('10.')) {
    score += 8;
  }
  return score;
}

function getNetworkInfo(port, requestHost = null) {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, list] of Object.entries(interfaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const score = scoreNetworkInterface(name, info.address);
      if (score < -80) continue;
      candidates.push({
        label: `${name} (${info.address})`,
        interfaceName: name,
        ip: info.address,
        url: `http://${info.address}:${port}`,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const localhostUrl = `http://localhost:${port}`;
  let primaryUrl = candidates.length > 0 && candidates[0].score > 0 ? candidates[0].url : localhostUrl;

  // If accessed from an internet/custom domain (e.g. Render/cloud deploy), prefer that origin
  if (
    requestHost &&
    !requestHost.startsWith('localhost') &&
    !requestHost.startsWith('127.0.0.1')
  ) {
    const protocol = requestHost.includes(':') && !requestHost.endsWith(':443') ? 'http' : 'https';
    primaryUrl = `${protocol}://${requestHost}`;
  }

  return {
    port,
    localhostUrl,
    primaryUrl,
    urls: candidates.map((c, index) => ({
      label: c.label,
      ip: c.ip,
      url: c.url,
      recommended: index === 0 && c.score > 0,
    })),
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

function createBingoServer(options = {}) {
  const socketMeta = new Map(); // ws -> { roomCode, playerId }
  let wss = null;

  function broadcastRoom(room) {
    if (!wss) return;
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      const meta = socketMeta.get(client);
      if (!meta || meta.roomCode !== room.code) continue;
      const playerExists = room.players.some((p) => p.id === meta.playerId);
      if (!playerExists) {
        client.send(JSON.stringify({ type: 'kicked', message: 'You were removed from the room.' }));
        socketMeta.delete(client);
        continue;
      }
      const view = roomManager.getPlayerView(room, meta.playerId);
      client.send(JSON.stringify({ type: 'state', state: view }));
    }
  }

  const roomManager = new RoomManager({
    botDelayMs: options.botDelayMs,
    onRoomUpdated: (room) => broadcastRoom(room),
  });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    if (pathname === '/api/health') {
      sendJson(res, 200, { ok: true, rooms: roomManager.rooms.size });
      return;
    }

    if (pathname === '/api/network-info') {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 3000;
      sendJson(res, 200, getNetworkInfo(port, req.headers.host || null));
      return;
    }

    if (pathname === '/api/qr') {
      const text = reqUrl.searchParams.get('text');
      if (!text || text.length > 512) {
        sendJson(res, 400, { error: 'Invalid QR text parameter.' });
        return;
      }
      try {
        const svg = await QRCode.toString(text, {
          type: 'svg',
          margin: 2,
          width: 220,
          color: { dark: '#1e293b', light: '#ffffff' },
        });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(svg);
      } catch (err) {
        sendJson(res, 500, { error: 'Failed to generate QR code.' });
      }
      return;
    }

    if (pathname === '/shared/game-engine.js') {
      serveFile(res, SHARED_GAME_ENGINE_PATH);
      return;
    }

    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.normalize(path.join(PUBLIC_DIR, relativePath));
    if (!safePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    serveFile(res, safePath);
  });

  wss = new WebSocketServer({ server });

  function sendError(ws, message) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'error', message }));
    }
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        sendError(ws, 'Invalid message format.');
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        return;
      }

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }

      if (msg.type === 'create_room') {
        const prev = socketMeta.get(ws);
        if (prev) {
          roomManager.leaveRoom(prev.roomCode, prev.playerId);
        }
        const { room, playerId, playerToken } = roomManager.createRoom({
          hostName: msg.hostName,
          settings: msg.settings || {},
        });
        socketMeta.set(ws, { roomCode: room.code, playerId });
        ws.send(
          JSON.stringify({
            type: 'session',
            roomCode: room.code,
            playerId,
            playerToken,
            state: roomManager.getPlayerView(room, playerId),
          })
        );
        return;
      }

      if (msg.type === 'join_room' || msg.type === 'reconnect') {
        const result = roomManager.joinRoom({
          code: msg.code,
          playerName: msg.playerName,
          playerToken: msg.playerToken || null,
        });
        if (result.error) {
          sendError(ws, result.error);
          if (msg.type === 'reconnect') {
            ws.send(JSON.stringify({ type: 'session_expired' }));
          }
          return;
        }
        socketMeta.set(ws, { roomCode: result.room.code, playerId: result.playerId });
        ws.send(
          JSON.stringify({
            type: 'session',
            roomCode: result.room.code,
            playerId: result.playerId,
            playerToken: result.playerToken,
            reconnected: result.reconnected,
            state: roomManager.getPlayerView(result.room, result.playerId),
          })
        );
        return;
      }

      const meta = socketMeta.get(ws);
      if (!meta) {
        sendError(ws, 'Please join or create a room first.');
        return;
      }

      const { roomCode, playerId } = meta;
      let result = null;

      switch (msg.type) {
        case 'update_settings':
          result = roomManager.updateSettings(roomCode, playerId, msg.settings || {});
          break;
        case 'add_bot':
          result = roomManager.addBot(roomCode, playerId);
          break;
        case 'remove_player':
          result = roomManager.removePlayer(roomCode, playerId, msg.targetId);
          break;
        case 'shuffle_board':
          result = roomManager.shuffleBoard(roomCode, playerId);
          break;
        case 'update_board':
          result = roomManager.updateBoard(roomCode, playerId, msg.board);
          break;
        case 'set_ready':
          result = roomManager.setReady(roomCode, playerId, msg.ready);
          break;
        case 'start_game':
          result = roomManager.startGame(roomCode, playerId);
          break;
        case 'call_number':
          result = roomManager.callNumber(roomCode, playerId, msg.number);
          break;
        case 'skip_turn':
          result = roomManager.skipTurn(roomCode, playerId);
          break;
        case 'play_again':
          result = roomManager.playAgain(roomCode, playerId);
          break;
        case 'leave_room':
          roomManager.leaveRoom(roomCode, playerId);
          socketMeta.delete(ws);
          ws.send(JSON.stringify({ type: 'left_room' }));
          return;
        default:
          sendError(ws, `Unknown action: ${msg.type}`);
          return;
      }

      if (result && result.error) {
        sendError(ws, result.error);
      }
    });

    ws.on('close', () => {
      const meta = socketMeta.get(ws);
      if (!meta) return;
      socketMeta.delete(ws);
      // Only mark disconnected if no other active socket holds this same playerId
      const hasOtherSocket = Array.from(socketMeta.values()).some(
        (m) => m.roomCode === meta.roomCode && m.playerId === meta.playerId
      );
      if (!hasOtherSocket) {
        roomManager.setPlayerConnection(meta.roomCode, meta.playerId, false);
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
    roomManager.pruneExpiredRooms();
  }, 25000);

  server.on('close', () => {
    clearInterval(heartbeatInterval);
    for (const room of roomManager.rooms.values()) {
      roomManager._clearTimers(room);
    }
  });

  return { server, wss, roomManager };
}

if (require.main === module) {
  const { exec } = require('child_process');
  const initialPort = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const shouldOpenBrowser = process.argv.includes('--open');
  const { server } = createBingoServer();

  let currentPort = initialPort;

  function openBrowser(url) {
    const cmd =
      process.platform === 'win32'
        ? `start "" "${url}"`
        : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE' && !process.env.PORT && currentPort < initialPort + 10) {
      currentPort += 1;
      server.listen(currentPort, HOST);
      return;
    }
    console.error('Could not start Notebook Bingo server:', err.message);
    process.exit(1);
  });

  server.listen(currentPort, HOST, () => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : currentPort;
    const net = getNetworkInfo(boundPort);
    console.log('');
    console.log('====================================================');
    console.log('         NOTEBOOK BINGO SERVER IS RUNNING!');
    console.log('====================================================');
    console.log(`  Open on THIS PC : ${net.localhostUrl}`);
    if (net.primaryUrl !== net.localhostUrl) {
      console.log(`  Friends Wi-Fi   : ${net.primaryUrl}`);
    }
    console.log('');
    console.log('  Tip: Keep this window open while you play.');
    console.log('  Friends on the same Wi-Fi/Hotspot can scan the QR');
    console.log('  code shown in the browser to join instantly!');
    console.log('====================================================');
    console.log('');

    if (shouldOpenBrowser) {
      openBrowser(net.localhostUrl);
    }
  });
}

module.exports = { createBingoServer, getNetworkInfo };
