const test = require('node:test');
const assert = require('node:assert/strict');
const BingoEngine = require('../src/game-engine');

test('createRandomBoard produces a valid permutation of 1..25', () => {
  const board = BingoEngine.createRandomBoard();
  assert.equal(board.length, 25);
  assert.equal(BingoEngine.isValidBoard(board), true);
  const sorted = [...board].sort((a, b) => a - b);
  assert.deepEqual(
    sorted,
    Array.from({ length: 25 }, (_, i) => i + 1)
  );
});

test('isValidBoard rejects invalid boards', () => {
  assert.equal(BingoEngine.isValidBoard(null), false);
  assert.equal(BingoEngine.isValidBoard([1, 2, 3]), false);

  const duplicate = Array.from({ length: 25 }, (_, i) => i + 1);
  duplicate[24] = 1;
  assert.equal(BingoEngine.isValidBoard(duplicate), false);

  const outOfRange = Array.from({ length: 25 }, (_, i) => i + 1);
  outOfRange[0] = 26;
  assert.equal(BingoEngine.isValidBoard(outOfRange), false);
});

test('evaluateBoard counts rows, columns, and both diagonals accurately', () => {
  // Ordered board 1..25 for clear coordinate testing
  const board = Array.from({ length: 25 }, (_, i) => i + 1);

  // Row 1 (1..5), Col 1 (1,6,11,16,21), Main Diag (1,7,13,19,25), Anti-Diag (5,9,13,17,21)
  // Let's test 1 horizontal row: [1,2,3,4,5]
  let res = BingoEngine.evaluateBoard(board, [1, 2, 3, 4, 5]);
  assert.equal(res.lineCount, 1);
  assert.deepEqual(res.lettersEarned, ['B']);
  assert.equal(res.hasBingo, false);

  // Add 1 vertical col: [6,11,16,21] (1 already called) -> now Row 1 + Col 1 = 2 lines
  res = BingoEngine.evaluateBoard(board, [1, 2, 3, 4, 5, 6, 11, 16, 21]);
  assert.equal(res.lineCount, 2);
  assert.deepEqual(res.lettersEarned, ['B', 'I']);
  assert.equal(res.hasBingo, false);

  // Add main diagonal: [7,13,19,25] -> 3 lines
  res = BingoEngine.evaluateBoard(board, [1, 2, 3, 4, 5, 6, 11, 16, 21, 7, 13, 19, 25]);
  assert.equal(res.lineCount, 3);
  assert.deepEqual(res.lettersEarned, ['B', 'I', 'N']);
  assert.equal(res.hasBingo, false);

  // Add anti-diagonal: [9,17] (5,13,21 already called) -> 4 lines
  res = BingoEngine.evaluateBoard(board, [1, 2, 3, 4, 5, 6, 11, 16, 21, 7, 13, 19, 25, 9, 17]);
  assert.equal(res.lineCount, 4);
  assert.deepEqual(res.lettersEarned, ['B', 'I', 'N', 'G']);
  assert.equal(res.hasBingo, false);

  // Add Row 5: [22,23,24] (21 and 25 already called) -> 5 lines = BINGO!
  res = BingoEngine.evaluateBoard(
    board,
    [1, 2, 3, 4, 5, 6, 11, 16, 21, 7, 13, 19, 25, 9, 17, 22, 23, 24]
  );
  assert.equal(res.lineCount, 5);
  assert.equal(res.bingoCount, 5);
  assert.deepEqual(res.lettersEarned, ['B', 'I', 'N', 'G', 'O']);
  assert.equal(res.hasBingo, true);
});

test('determineWinners respects shared vs caller tie rules', () => {
  const boardA = Array.from({ length: 25 }, (_, i) => i + 1);
  const boardB = Array.from({ length: 25 }, (_, i) => i + 1);
  const winningCalls = [1, 2, 3, 4, 5, 6, 11, 16, 21, 7, 13, 19, 25, 9, 17, 22, 23, 24];

  const players = [
    { id: 'p1', board: boardA },
    { id: 'p2', board: boardB },
  ];

  const shared = BingoEngine.determineWinners(players, winningCalls, {
    callerId: 'p2',
    tieRule: 'shared',
  });
  assert.deepEqual(shared, ['p1', 'p2']);

  const callerWins = BingoEngine.determineWinners(players, winningCalls, {
    callerId: 'p2',
    tieRule: 'caller',
  });
  assert.deepEqual(callerWins, ['p2']);
});

test('chooseBotNumber finishes an immediate 1-away line when available', () => {
  const board = Array.from({ length: 25 }, (_, i) => i + 1);
  // Row 1 missing only 5; everything else untouched
  const choice = BingoEngine.chooseBotNumber(board, [1, 2, 3, 4]);
  assert.equal(choice, 5);
});
