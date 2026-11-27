// solve.js — a fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns, for one case's { old, new }, exactly the patch string
// makefun-diff 1.0.0 returns for it: a header line
//   makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I
// then one hunk per group of change runs, each hunk a "@ os ol ns nl" line
// and one line per line it covers ("=" kept, "-" deleted, "+" inserted;
// a line with no trailing newline is written with one, followed by "%").
// Identical texts are the header alone.
//
// The edit script is makefun-diff's own: the common prefix of lines is kept,
// then the common suffix of the lines left; between them Myers's greedy
// search, which on each diagonal keeps the path furthest into the old text
// and, when a deletion and an insertion reach the same point, takes the
// deletion, never steps past either text's end, prunes no edge diagonal,
// and follows every run of equal lines as far as it goes. The first path
// to reach both ends is the script.
//
// Speed comes from how the search is stored, not from a different script:
//   - Lines are cut once and interned to small integers, so every comparison
//     inside the search is one integer compare instead of a string compare.
//   - The search keeps no per-cell path objects. It keeps the furthest-x
//     value of every (depth, diagonal) cell in one flat Int32Array, indexed
//     by depth*(depth+1)/2 + (k+depth)/2, and rebuilds the single winning
//     path afterwards by walking the same choice rule backwards. The
//     backtrack reproduces the forward search's path exactly, because the
//     choice at each cell is a deterministic function of the previous
//     depth's values, and the backtrack applies that same function.
//   - The patch is assembled from runs of [kind, count] with plain loops
//     and one final join, no per-line object allocation.
//
// No dependencies, no I/O, no state kept between calls.

/** Run kinds in the edit script. */
const KEEP = 0;
const DEL = 1;
const INS = 2;

/** Kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/**
 * A text's lines: cut after every '\n' (the only separator; a '\r' is part
 * of its line), each line keeping its '\n'; a last line with no '\n' is a
 * line too. The empty text has no lines; "\n" has one, an empty line.
 */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(parts.length);
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

/**
 * Intern both texts' lines to ids with one shared table, so two lines get
 * the same id exactly when they are the same code units, newline included.
 * Returns the id arrays, in the texts' line order.
 */
function internIds(oldLines, newLines) {
  const table = new Map();
  const a = new Uint32Array(oldLines.length);
  const b = new Uint32Array(newLines.length);
  for (let i = 0; i < oldLines.length; i++) {
    const line = oldLines[i];
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i];
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    b[i] = id;
  }
  return [a, b];
}

/**
 * The edit script of id arrays A into B as runs of [kind, count], in order,
 * following makefun-diff's rule (see the header comment). A and B are the
 * middle slices only: prefix and suffix are handled by the caller.
 *
 * Positions are counts of lines consumed, not last-consumed indexes: on
 * diagonal k = x - y, V[d][k] is the old lines consumed by the furthest
 * path of d edits, after its snake. A cell with no path holds -1.
 */
function editRuns(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0) return m === 0 ? [] : [[INS, m]];
  if (m === 0) return [[DEL, n]];

  // One flat store for every depth's V array: depth d starts at
  // d*(d+1)/2 and holds d+1 cells, k = -d..d in steps of 2. Sized for the
  // depths this competition's cases reach, so it rarely has to grow.
  let V = new Int32Array(1 << 23);
  const off = (d) => (d * (d + 1)) >> 1;
  const grow = (need) => {
    if (need <= V.length) return;
    let cap = V.length;
    while (cap < need) cap *= 2;
    const next = new Int32Array(cap);
    next.set(V);
    V = next;
  };

  // Depth 0: the opening snake from (0, 0).
  let x = 0;
  let y = 0;
  const lim0 = n < m ? n : m;
  while (x < lim0 && A[x] === B[y]) {
    x++;
    y++;
  }
  V[0] = x;
  let D = -1;
  if (x === n && y === m) {
    D = 0;
  } else {
    outer: for (let d = 1; d <= n + m; d++) {
      grow(off(d) + d + 1);
      const base = off(d);
      const prev = off(d - 1);
      // Running indexes: wi writes V[d][k], di reads V[d-1][k-1],
      // ri reads V[d-1][k+1]; each moves one cell per k step of 2.
      let wi = base;
      let di = prev - 1;
      let ri = prev;
      for (let k = -d; k <= d; k += 2, wi++, di++, ri++) {
        // The deletion candidate only exists on k > -d, the insertion
        // candidate only on k < d; a move past either text's end is no
        // candidate either (the furthest point already consumed that text).
        const xDown = k > -d ? V[di] : -1;
        const xRight = k < d ? V[ri] : -1;
        const delOk = xDown >= 0 && xDown < n;
        const insOk = xRight >= 0 && xRight - (k + 1) < m;
        if (!delOk && !insOk) {
          V[wi] = -1;
          continue;
        }
        // Further into the old text wins; a tie goes to the deletion.
        if (delOk && (!insOk || xDown + 1 >= xRight)) x = xDown + 1;
        else x = xRight;
        // The snake: every run of lines equal in both, as far as it goes.
        // x stops at the old end or where the new end falls on this diagonal.
        const xLim = n < m + k ? n : m + k;
        y = x - k;
        while (x < xLim && A[x] === B[y]) {
          x++;
          y++;
        }
        V[wi] = x;
        if (x === n && y === m) {
          D = d;
          break outer;
        }
      }
    }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');

  // Backtrack from (D, n - m): at each depth the same choice rule that
  // built the cell picks its predecessor, and the snake is the gap between
  // the cell's x and the x the edit move landed on.
  const rev = [];
  let k = n - m;
  for (let d = D; d >= 1; d--) {
    const base = off(d);
    const prev = off(d - 1);
    const xEnd = V[base + ((k + d) >> 1)];
    const xDown = k > -d ? V[prev + ((k + d - 2) >> 1)] : -1;
    const xRight = k < d ? V[prev + ((k + d) >> 1)] : -1;
    const delOk = xDown >= 0 && xDown < n;
    const insOk = xRight >= 0 && xRight - (k + 1) < m;
    const isDel = delOk && (!insOk || xDown + 1 >= xRight);
    const xMove = isDel ? xDown + 1 : xRight;
    const snake = xEnd - xMove;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([isDel ? DEL : INS, 1]);
    k += isDel ? -1 : 1;
  }
  if (V[0] > 0) rev.push([KEEP, V[0]]);

  // Reverse, merging runs of one kind into single runs.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new. */
function diffPatch(oldText, newText) {
  const a = tokenize(oldText);
  const b = tokenize(newText);
  const n = a.length;
  const m = b.length;
  const [A, B] = internIds(a, b);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...editRuns(A.subarray(prefix, n - suffix), B.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // Emit one covered line: op and line as two array entries (one join at
  // the end does the concatenating), except a line with no trailing
  // newline, which is written with one and followed by "%".
  const emit = (op, line) => {
    if (line.endsWith('\n')) out.push(op, line);
    else out.push(op + line + '\n%\n');
  };
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) emit('=', a[at]);
      for (let i = 0; i < c.dels; i++) emit('-', a[c.o + i]);
      for (let i = 0; i < c.ins; i++) emit('+', b[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) emit('=', a[at]);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('solve.js: run expects { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
