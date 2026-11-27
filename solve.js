// diff-speed: a fast drop-in for makefun-diff 1.0.0, make.fun's own line diff.
// It returns the same patch, byte for byte, for every input { old, new }:
// the same line splitting (after every "\n" only), the same common-prefix-then-
// suffix trim, the same Myers greedy search (deletion wins a tie, no diagonal
// pruned, never past either text's end, every equal run followed to its end),
// and the same hunks (3 kept lines of context, runs at most 6 kept lines apart
// sharing a hunk, "%" after a line with no newline).
//
// Where it differs from makefun-diff is only how fast it gets there:
//   - lines are interned once per case to small ids, so the search compares
//     Int32Array entries instead of strings;
//   - the search keeps, per depth d, only the furthest old-line count reached
//     on each diagonal (one Int32Array per depth), instead of a linked path
//     object per step; the winning script is recovered by walking those
//     snapshots backwards, re-applying the same tie-break at each step;
//   - the patch is built from the recovered runs with plain string pushes.
//
// Written from the rule stated in the bounty (and in makefun-diff's header);
// no public diff library is used or vendored here.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, internal only (the patch writes '=', '-', '+'). */
const KEEP = 0;
const DEL = 1;
const INS = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(parts.length);
  let n = 0;
  for (let i = 0; i < last; i++) lines[n++] = parts[i] + '\n';
  if (parts[last] !== '') lines[n++] = parts[last];
  lines.length = n;
  return lines;
}

/**
 * Intern both texts' lines to small ids through one map, so equal lines share
 * one id and the search compares integers. A fresh map per case: nothing is
 * shared from one case to the next.
 */
function intern(aLines, bLines) {
  const map = new Map();
  const A = new Int32Array(aLines.length);
  const B = new Int32Array(bLines.length);
  let next = 0;
  for (let i = 0; i < aLines.length; i++) {
    const s = aLines[i];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
    }
    A[i] = id;
  }
  for (let i = 0; i < bLines.length; i++) {
    const s = bLines[i];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
    }
    B[i] = id;
  }
  return [A, B];
}

/**
 * The runs of the edit script of A into B: [[kind, count], ...] in order.
 * A and B are the middle slices (after the common prefix and suffix are cut),
 * N and M their lengths. Positions here are counts of lines consumed, so a
 * diagonal k means x - y = k with x old lines and y new lines consumed.
 */
function editRuns(A, B, N, M) {
  if (N === 0) return M === 0 ? [] : [[INS, M]];
  if (M === 0) return [[DEL, N]];

  const maxD = N + M;
  // trace[d] holds, at index k + d, the furthest old-line count reached on
  // diagonal k at depth d, or -1 when no path reached k at that depth.
  const trace = new Array(maxD + 1);

  // Depth 0: the run of equal lines from the first lines of both.
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
  }
  const t0 = new Int32Array(1);
  t0[0] = x;
  trace[0] = t0;
  let D = x >= N && y >= M ? 0 : -1;

  for (let d = 1; d <= maxD && D < 0; d++) {
    const prev = trace[d - 1];
    const cur = new Int32Array(2 * d + 1);
    // rm is prev's value on diagonal k - 1, carried from the previous
    // iteration's ad (this iteration's diagonal k + 1 is the next iteration's
    // diagonal k - 1); at k = -d there is no deletion candidate.
    let rm = -1;
    for (let k = -d; k <= d; k += 2) {
      const ad = k === d ? -1 : prev[k + d];
      // A deletion consumes old line rm (valid while rm < N); an insertion
      // consumes new line ad - k - 1 (valid while ad - k <= M). No candidate
      // may move past either text's end, and no edge diagonal is pruned: at
      // k = -d only the insertion exists, at k = d only the deletion.
      const canRm = rm >= 0 && rm < N;
      const canAd = ad >= 0 && ad - k <= M;
      let nx;
      let ny = 0;
      if (!canRm && !canAd) {
        nx = -1;
      } else {
        // Furthest into the old text wins; the deletion wins when both reach
        // the same point (rm + 1 >= ad).
        if (canRm && (!canAd || rm + 1 >= ad)) nx = rm + 1;
        else nx = ad;
        ny = nx - k;
        // Follow every run of equal lines as far as it goes.
        while (nx < N && ny < M && A[nx] === B[ny]) {
          nx++;
          ny++;
        }
      }
      cur[k + d] = nx;
      rm = ad;
      if (nx >= N && ny >= M) {
        D = d;
        break;
      }
    }
    trace[d] = cur;
  }
  if (D < 0) throw new Error('diff-speed: the search ended without reaching both ends');

  // Walk the winning path backwards from (N, M) at depth D. At each depth the
  // step before the equal run is re-decided from trace[d - 1] with the same
  // rule the forward pass used, so the recovered script is the forward pass's
  // own first path to both ends, tie-break included.
  const rev = [];
  let cx = N;
  let cy = M;
  for (let d = D; d >= 1; d--) {
    const k = cx - cy;
    const prev = trace[d - 1];
    const rm = prev[k - 1 + (d - 1)];
    const ad = prev[k + 1 + (d - 1)];
    const canRm = rm >= 0 && rm < N;
    const canAd = ad >= 0 && ad - k <= M;
    let px;
    let py;
    let kind;
    if (canRm && (!canAd || rm + 1 >= ad)) {
      kind = DEL;
      px = rm;
      py = rm - k + 1;
    } else {
      kind = INS;
      px = ad;
      py = ad - k - 1;
    }
    const x0 = kind === DEL ? px + 1 : px;
    const y0 = x0 - k;
    const s = cx - x0;
    if (s > 0) rev.push([KEEP, s]);
    rev.push([kind, 1]);
    cx = px;
    cy = py;
  }
  if (cx > 0) rev.push([KEEP, cx]);

  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  const [A, B] = intern(a, b);
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const mid = editRuns(A.subarray(prefix, n - suffix), B.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix);

  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, prefix);
  for (let i = 0; i < mid.length; i++) pushRun(mid[i][0], mid[i][1]);
  pushRun(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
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
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
