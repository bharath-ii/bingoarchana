(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BingoEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const GRID_SIZE = 5;
  const TOTAL_CELLS = GRID_SIZE * GRID_SIZE;
  const BINGO_LETTERS = ['B', 'I', 'N', 'G', 'O'];
  const WIN_LINE_COUNT = 5;

  /**
   * All 12 possible 5-cell lines on a 5x5 Bingo grid:
   * 5 horizontal rows, 5 vertical columns, and 2 main diagonals.
   */
  const WINNING_LINES = (() => {
    const lines = [];

    for (let r = 0; r < GRID_SIZE; r += 1) {
      const indices = [];
      for (let c = 0; c < GRID_SIZE; c += 1) {
        indices.push(r * GRID_SIZE + c);
      }
      lines.push({
        id: `row-${r}`,
        type: 'row',
        index: r,
        label: `Row ${r + 1}`,
        indices,
      });
    }

    for (let c = 0; c < GRID_SIZE; c += 1) {
      const indices = [];
      for (let r = 0; r < GRID_SIZE; r += 1) {
        indices.push(r * GRID_SIZE + c);
      }
      lines.push({
        id: `col-${c}`,
        type: 'col',
        index: c,
        label: `Column ${c + 1}`,
        indices,
      });
    }

    lines.push({
      id: 'diag-main',
      type: 'diag',
      index: 0,
      label: 'Diagonal (Top-Left to Bottom-Right)',
      indices: [0, 6, 12, 18, 24],
    });

    lines.push({
      id: 'diag-anti',
      type: 'diag',
      index: 1,
      label: 'Diagonal (Top-Right to Bottom-Left)',
      indices: [4, 8, 12, 16, 20],
    });

    return Object.freeze(lines);
  })();

  /**
   * Generate a randomly shuffled 5x5 board with numbers 1 through 25.
   * @returns {number[]}
   */
  function createRandomBoard() {
    const nums = Array.from({ length: TOTAL_CELLS }, (_, i) => i + 1);
    for (let i = nums.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = nums[i];
      nums[i] = nums[j];
      nums[j] = tmp;
    }
    return nums;
  }

  /**
   * Validate a 1-25 Bingo number.
   * @param {unknown} num
   * @returns {boolean}
   */
  function isValidNumber(num) {
    return Number.isInteger(num) && num >= 1 && num <= TOTAL_CELLS;
  }

  /**
   * Validate that a board is an array of length 25 containing each integer 1..25 once.
   * @param {unknown} board
   * @returns {boolean}
   */
  function isValidBoard(board) {
    if (!Array.isArray(board) || board.length !== TOTAL_CELLS) {
      return false;
    }
    const seen = new Set();
    for (const val of board) {
      if (!isValidNumber(val) || seen.has(val)) {
        return false;
      }
      seen.add(val);
    }
    return seen.size === TOTAL_CELLS;
  }

  /**
   * Evaluate a player's board against the set/array of called numbers.
   * @param {number[]} board
   * @param {Set<number>|number[]} calledNumbers
   */
  function evaluateBoard(board, calledNumbers) {
    if (!isValidBoard(board)) {
      throw new Error('Invalid Bingo board: must contain numbers 1..25 once each.');
    }

    const calledSet = calledNumbers instanceof Set ? calledNumbers : new Set(calledNumbers || []);
    const markedMask = board.map((num) => calledSet.has(num));

    const completedLines = [];
    for (const line of WINNING_LINES) {
      if (line.indices.every((idx) => markedMask[idx])) {
        completedLines.push(line);
      }
    }

    const lineCount = completedLines.length;
    const bingoCount = Math.min(lineCount, WIN_LINE_COUNT);
    const lettersEarned = BINGO_LETTERS.slice(0, bingoCount);

    return {
      markedMask,
      completedLines,
      lineCount,
      bingoCount,
      lettersEarned,
      hasBingo: lineCount >= WIN_LINE_COUNT,
    };
  }

  /**
   * Determine winner IDs from evaluated players given a tie-breaking rule.
   * @param {Array<{id: string, board: number[]}>} players
   * @param {Set<number>|number[]} calledNumbers
   * @param {{callerId?: string|null, tieRule?: 'shared'|'caller'}} [options]
   * @returns {string[]}
   */
  function determineWinners(players, calledNumbers, options) {
    const callerId = options && options.callerId ? options.callerId : null;
    const tieRule = options && options.tieRule === 'caller' ? 'caller' : 'shared';

    const winnerIds = [];
    for (const player of players) {
      if (!player || !isValidBoard(player.board)) continue;
      const evalResult = evaluateBoard(player.board, calledNumbers);
      if (evalResult.hasBingo) {
        winnerIds.push(player.id);
      }
    }

    if (winnerIds.length <= 1) {
      return winnerIds;
    }

    if (tieRule === 'caller' && callerId && winnerIds.includes(callerId)) {
      return [callerId];
    }

    return winnerIds;
  }

  /**
   * Choose a smart next number for an AI bot player.
   * Prioritizes numbers that complete lines immediately or maximize line intersections.
   * @param {number[]} board
   * @param {Set<number>|number[]} calledNumbers
   * @returns {number|null}
   */
  function chooseBotNumber(board, calledNumbers) {
    if (!isValidBoard(board)) {
      throw new Error('Invalid bot board.');
    }
    const calledSet = calledNumbers instanceof Set ? calledNumbers : new Set(calledNumbers || []);
    const currentEval = evaluateBoard(board, calledSet);
    const uncalled = [];

    for (let idx = 0; idx < TOTAL_CELLS; idx += 1) {
      const num = board[idx];
      if (!calledSet.has(num)) {
        uncalled.push({ num, idx });
      }
    }

    if (uncalled.length === 0) {
      return null;
    }

    let bestScore = -Infinity;
    let bestNum = uncalled[0].num;

    for (const candidate of uncalled) {
      let score = Math.random() * 0.25;
      let linesCompletedByMove = 0;

      for (const line of WINNING_LINES) {
        if (!line.indices.includes(candidate.idx)) continue;

        let markedInLine = 0;
        for (const cellIdx of line.indices) {
          if (currentEval.markedMask[cellIdx]) {
            markedInLine += 1;
          }
        }

        if (markedInLine === GRID_SIZE - 1) {
          linesCompletedByMove += 1;
          score += 500;
        } else {
          score += Math.pow(4, markedInLine);
        }
      }

      // Immediate winning move gets top priority
      if (currentEval.lineCount + linesCompletedByMove >= WIN_LINE_COUNT) {
        score += 10000;
      }

      if (score > bestScore) {
        bestScore = score;
        bestNum = candidate.num;
      }
    }

    return bestNum;
  }

  return {
    GRID_SIZE,
    TOTAL_CELLS,
    BINGO_LETTERS,
    WIN_LINE_COUNT,
    WINNING_LINES,
    createRandomBoard,
    isValidNumber,
    isValidBoard,
    evaluateBoard,
    determineWinners,
    chooseBotNumber,
  };
});
