const crypto = require('crypto');
const BingoEngine = require('./game-engine');

const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BOT_NAMES = ['Chintu Bot', 'Golu Bot', 'Meera Bot', 'Raju Bot', 'Ananya Bot'];

class RoomManager {
  constructor(options = {}) {
    this.rooms = new Map();
    this.onRoomUpdated = options.onRoomUpdated || (() => {});
    this.botDelayMs = typeof options.botDelayMs === 'number' ? options.botDelayMs : 950;
  }

  _generateRoomCode() {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let code = '';
      for (let i = 0; i < 4; i += 1) {
        const idx = crypto.randomInt(0, ROOM_CODE_CHARS.length);
        code += ROOM_CODE_CHARS[idx];
      }
      if (!this.rooms.has(code)) {
        return code;
      }
    }
    throw new Error('Could not generate unique room code.');
  }

  _generateId(prefix) {
    return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
  }

  _sanitizeName(rawName, fallback = 'Player') {
    const cleaned = String(rawName || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20);
    return cleaned || fallback;
  }

  _uniqueName(room, desiredName) {
    const base = this._sanitizeName(desiredName);
    const existing = new Set(room.players.map((p) => p.name.toLowerCase()));
    if (!existing.has(base.toLowerCase())) {
      return base;
    }
    let suffix = 2;
    while (existing.has(`${base} ${suffix}`.toLowerCase())) {
      suffix += 1;
    }
    return `${base.slice(0, 17)} ${suffix}`;
  }

  _clearTimers(room) {
    if (room.turnTimer) {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
    }
    if (room.botTimer) {
      clearTimeout(room.botTimer);
      room.botTimer = null;
    }
    room.turnDeadline = null;
  }

  _scheduleNextTurnHooks(room) {
    this._clearTimers(room);
    if (room.phase !== 'playing') return;

    const currentPlayerId = room.turnOrder[room.currentTurnIndex];
    const currentPlayer = room.players.find((p) => p.id === currentPlayerId);
    if (!currentPlayer) return;

    if (currentPlayer.isBot) {
      room.botTimer = setTimeout(() => {
        room.botTimer = null;
        if (room.phase !== 'playing') return;
        const activeId = room.turnOrder[room.currentTurnIndex];
        if (activeId !== currentPlayer.id) return;
        const chosen = BingoEngine.chooseBotNumber(currentPlayer.board, room.calledNumbers);
        if (chosen !== null) {
          this.callNumber(room.code, currentPlayer.id, chosen);
        }
      }, this.botDelayMs);
      return;
    }

    if (room.settings.turnTimerSeconds > 0) {
      const durationMs = room.settings.turnTimerSeconds * 1000;
      room.turnDeadline = Date.now() + durationMs;
      room.turnTimer = setTimeout(() => {
        room.turnTimer = null;
        if (room.phase !== 'playing') return;
        const activeId = room.turnOrder[room.currentTurnIndex];
        if (activeId !== currentPlayer.id) return;
        const uncalled = [];
        for (let n = 1; n <= BingoEngine.TOTAL_CELLS; n += 1) {
          if (!room.calledSet.has(n)) uncalled.push(n);
        }
        if (uncalled.length > 0) {
          const autoNum = uncalled[Math.floor(Math.random() * uncalled.length)];
          this.callNumber(room.code, currentPlayer.id, autoNum, { timedOut: true });
        }
      }, durationMs);
    }
  }

  createRoom({ hostName, settings = {} }) {
    const code = this._generateRoomCode();
    const hostId = this._generateId('p');
    const hostToken = this._generateId('tok');

    const room = {
      code,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      hostId,
      phase: 'lobby', // 'lobby' | 'playing' | 'finished'
      roundNumber: 1,
      settings: {
        tieRule: settings.tieRule === 'caller' ? 'caller' : 'shared',
        showProgress: settings.showProgress !== false,
        turnTimerSeconds: [0, 15, 30, 45].includes(Number(settings.turnTimerSeconds))
          ? Number(settings.turnTimerSeconds)
          : 0,
      },
      players: [
        {
          id: hostId,
          token: hostToken,
          name: this._sanitizeName(hostName, 'Host'),
          board: BingoEngine.createRandomBoard(),
          ready: true,
          connected: true,
          isBot: false,
          wins: 0,
        },
      ],
      turnOrder: [],
      currentTurnIndex: 0,
      calledNumbers: [],
      calledSet: new Set(),
      lastCall: null,
      winners: [],
      turnTimer: null,
      botTimer: null,
      turnDeadline: null,
    };

    this.rooms.set(code, room);
    return { room, playerId: hostId, playerToken: hostToken };
  }

  joinRoom({ code, playerName, playerToken = null }) {
    const normalizedCode = String(code || '').trim().toUpperCase();
    const room = this.rooms.get(normalizedCode);
    if (!room) {
      return { error: `Room "${normalizedCode}" was not found. Check the 4-letter code and try again.` };
    }

    // Reconnect existing player if token matches
    if (playerToken) {
      const existing = room.players.find((p) => p.token === playerToken);
      if (existing) {
        existing.connected = true;
        room.updatedAt = Date.now();
        this.onRoomUpdated(room);
        return { room, playerId: existing.id, playerToken: existing.token, reconnected: true };
      }
    }

    if (room.phase !== 'lobby') {
      return { error: 'This game has already started. Wait for the host to start a new round.' };
    }

    if (room.players.length >= 10) {
      return { error: 'This room is full (maximum 10 players).' };
    }

    const playerId = this._generateId('p');
    const token = this._generateId('tok');
    const player = {
      id: playerId,
      token,
      name: this._uniqueName(room, playerName || `Player ${room.players.length + 1}`),
      board: BingoEngine.createRandomBoard(),
      ready: false,
      connected: true,
      isBot: false,
      wins: 0,
    };

    room.players.push(player);
    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { room, playerId, playerToken: token, reconnected: false };
  }

  getRoom(code) {
    return this.rooms.get(String(code || '').trim().toUpperCase()) || null;
  }

  setPlayerConnection(code, playerId, connected) {
    const room = this.getRoom(code);
    if (!room) return;
    const player = room.players.find((p) => p.id === playerId);
    if (!player) return;

    player.connected = connected;
    room.updatedAt = Date.now();

    // Transfer host if current host disconnects in lobby/game? Keep host if they refresh briefly,
    // only transfer if explicitly leaving; here we just notify connected status.
    this.onRoomUpdated(room);
  }

  leaveRoom(code, playerId) {
    const room = this.getRoom(code);
    if (!room) return;
    const idx = room.players.findIndex((p) => p.id === playerId);
    if (idx === -1) return;

    const wasHost = room.hostId === playerId;
    room.players.splice(idx, 1);

    const remainingHumans = room.players.filter((p) => !p.isBot);
    if (remainingHumans.length === 0) {
      this._clearTimers(room);
      this.rooms.delete(room.code);
      return;
    }

    if (wasHost) {
      room.hostId = remainingHumans[0].id;
    }

    if (room.phase === 'playing') {
      const turnIdx = room.turnOrder.indexOf(playerId);
      if (turnIdx !== -1) {
        room.turnOrder.splice(turnIdx, 1);
        if (room.turnOrder.length < 2) {
          this._clearTimers(room);
          room.phase = 'lobby';
          room.calledNumbers = [];
          room.calledSet = new Set();
          room.lastCall = null;
          room.winners = [];
        } else {
          if (turnIdx < room.currentTurnIndex) {
            room.currentTurnIndex -= 1;
          }
          if (room.currentTurnIndex >= room.turnOrder.length) {
            room.currentTurnIndex = 0;
          }
          this._scheduleNextTurnHooks(room);
        }
      }
    }

    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
  }

  updateSettings(code, playerId, settings) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.hostId !== playerId) return { error: 'Only the host can change room settings.' };
    if (room.phase !== 'lobby') return { error: 'Settings can only be changed in the lobby.' };

    if (settings.tieRule === 'shared' || settings.tieRule === 'caller') {
      room.settings.tieRule = settings.tieRule;
    }
    if (typeof settings.showProgress === 'boolean') {
      room.settings.showProgress = settings.showProgress;
    }
    if ([0, 15, 30, 45].includes(Number(settings.turnTimerSeconds))) {
      room.settings.turnTimerSeconds = Number(settings.turnTimerSeconds);
    }

    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true };
  }

  addBot(code, playerId) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.hostId !== playerId) return { error: 'Only the host can add bots.' };
    if (room.phase !== 'lobby') return { error: 'Bots can only be added in the lobby.' };
    if (room.players.length >= 10) return { error: 'Room is full (max 10 players).' };

    const usedNames = new Set(room.players.map((p) => p.name));
    const botLabel = BOT_NAMES.find((n) => !usedNames.has(n)) || `Bot ${room.players.length + 1}`;
    room.players.push({
      id: this._generateId('bot'),
      token: null,
      name: botLabel,
      board: BingoEngine.createRandomBoard(),
      ready: true,
      connected: true,
      isBot: true,
      wins: 0,
    });

    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true };
  }

  removePlayer(code, hostId, targetId) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.hostId !== hostId) return { error: 'Only the host can remove players.' };
    if (hostId === targetId) return { error: 'Host cannot remove themselves.' };

    const target = room.players.find((p) => p.id === targetId);
    if (!target) return { error: 'Player not found.' };

    this.leaveRoom(code, targetId);
    return { ok: true };
  }

  updateBoard(code, playerId, board) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.phase !== 'lobby') return { error: 'Cannot change board after game starts.' };

    const player = room.players.find((p) => p.id === playerId);
    if (!player) return { error: 'Player not found.' };

    if (!BingoEngine.isValidBoard(board)) {
      return { error: 'Board must contain every number from 1 to 25 exactly once.' };
    }

    player.board = board.slice();
    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true };
  }

  shuffleBoard(code, playerId) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.phase !== 'lobby') return { error: 'Cannot shuffle after game starts.' };

    const player = room.players.find((p) => p.id === playerId);
    if (!player) return { error: 'Player not found.' };

    player.board = BingoEngine.createRandomBoard();
    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true, board: player.board };
  }

  setReady(code, playerId, ready) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.phase !== 'lobby') return { error: 'Game already in progress.' };

    const player = room.players.find((p) => p.id === playerId);
    if (!player) return { error: 'Player not found.' };

    player.ready = Boolean(ready);
    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true };
  }

  startGame(code, hostId) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.hostId !== hostId) return { error: 'Only the host can start the game.' };
    if (room.phase !== 'lobby') return { error: 'Game is already running.' };
    if (room.players.length < 2) {
      return { error: 'Need at least 2 players (or add a Bot) to start!' };
    }

    // Rotate starting player across rounds so everyone gets fair first turns
    const count = room.players.length;
    const offset = (room.roundNumber - 1) % count;
    const ordered = [];
    for (let i = 0; i < count; i += 1) {
      ordered.push(room.players[(i + offset) % count].id);
    }

    room.phase = 'playing';
    room.turnOrder = ordered;
    room.currentTurnIndex = 0;
    room.calledNumbers = [];
    room.calledSet = new Set();
    room.lastCall = null;
    room.winners = [];
    room.updatedAt = Date.now();

    this._scheduleNextTurnHooks(room);
    this.onRoomUpdated(room);
    return { ok: true };
  }

  callNumber(code, playerId, number, meta = {}) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.phase !== 'playing') return { error: 'The game is not currently active.' };

    const expectedPlayerId = room.turnOrder[room.currentTurnIndex];
    if (expectedPlayerId !== playerId) {
      return { error: 'It is not your turn right now.' };
    }

    const num = Number(number);
    if (!BingoEngine.isValidNumber(num)) {
      return { error: 'Number must be between 1 and 25.' };
    }

    if (room.calledSet.has(num)) {
      return { error: `Number ${num} has already been called.` };
    }

    const caller = room.players.find((p) => p.id === playerId);
    room.calledNumbers.push(num);
    room.calledSet.add(num);
    room.lastCall = {
      number: num,
      playerId,
      playerName: caller ? caller.name : 'Player',
      timedOut: Boolean(meta.timedOut),
      at: Date.now(),
    };

    const winnerIds = BingoEngine.determineWinners(room.players, room.calledSet, {
      callerId: playerId,
      tieRule: room.settings.tieRule,
    });

    if (winnerIds.length > 0) {
      this._clearTimers(room);
      room.phase = 'finished';
      room.winners = winnerIds;
      for (const p of room.players) {
        if (winnerIds.includes(p.id)) {
          p.wins += 1;
        }
      }
    } else {
      room.currentTurnIndex = (room.currentTurnIndex + 1) % room.turnOrder.length;
      this._scheduleNextTurnHooks(room);
    }

    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true, winners: room.winners };
  }

  skipTurn(code, hostId) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.hostId !== hostId) return { error: 'Only the host can skip a turn.' };
    if (room.phase !== 'playing') return { error: 'Game is not running.' };

    room.currentTurnIndex = (room.currentTurnIndex + 1) % room.turnOrder.length;
    room.updatedAt = Date.now();
    this._scheduleNextTurnHooks(room);
    this.onRoomUpdated(room);
    return { ok: true };
  }

  playAgain(code, hostId) {
    const room = this.getRoom(code);
    if (!room) return { error: 'Room not found.' };
    if (room.hostId !== hostId) return { error: 'Only the host can start the next round.' };

    this._clearTimers(room);
    room.phase = 'lobby';
    room.roundNumber += 1;
    room.calledNumbers = [];
    room.calledSet = new Set();
    room.lastCall = null;
    room.winners = [];
    room.turnOrder = [];
    room.currentTurnIndex = 0;

    for (const p of room.players) {
      p.board = BingoEngine.createRandomBoard();
      p.ready = p.id === room.hostId || p.isBot;
    }

    room.updatedAt = Date.now();
    this.onRoomUpdated(room);
    return { ok: true };
  }

  getPlayerView(room, viewerId) {
    const viewer = room.players.find((p) => p.id === viewerId);
    const currentTurnPlayerId =
      room.phase === 'playing' ? room.turnOrder[room.currentTurnIndex] || null : null;

    const playersView = room.players.map((p) => {
      const evaluation = BingoEngine.evaluateBoard(p.board, room.calledSet);
      const isSelf = p.id === viewerId;
      const revealFullBoard = isSelf || room.phase === 'finished';
      const showProgress = isSelf || room.phase === 'finished' || room.settings.showProgress;

      return {
        id: p.id,
        name: p.name,
        isHost: p.id === room.hostId,
        isSelf,
        isBot: p.isBot,
        connected: p.connected,
        ready: p.ready,
        wins: p.wins,
        board: revealFullBoard ? p.board : null,
        markedMask: revealFullBoard ? evaluation.markedMask : null,
        completedLines: revealFullBoard ? evaluation.completedLines : null,
        lineCount: showProgress ? evaluation.lineCount : null,
        bingoCount: showProgress ? evaluation.bingoCount : null,
        lettersEarned: showProgress ? evaluation.lettersEarned : null,
        hasBingo: evaluation.hasBingo,
      };
    });

    return {
      code: room.code,
      phase: room.phase,
      roundNumber: room.roundNumber,
      hostId: room.hostId,
      viewerId: viewer ? viewer.id : null,
      settings: { ...room.settings },
      calledNumbers: room.calledNumbers.slice(),
      lastCall: room.lastCall,
      turnOrder: room.turnOrder.slice(),
      currentTurnPlayerId,
      turnDeadline: room.turnDeadline,
      winners: room.winners.slice(),
      players: playersView,
    };
  }

  pruneExpiredRooms(maxIdleMs = 4 * 60 * 60 * 1000) {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      if (now - room.updatedAt > maxIdleMs) {
        this._clearTimers(room);
        this.rooms.delete(code);
      }
    }
  }
}

module.exports = RoomManager;
