// deflate.mjs — a small, deterministic, Zopfli-style DEFLATE compressor in pure JS.
//
//   deflateOptimal(data) -> Uint8Array   raw DEFLATE stream (no zlib wrapper)
//   zlibWrap(raw, data)  -> Uint8Array   zlib stream (0x78 0x9C header + adler32)
//
// Method: LZ77 match finding with hash chains, then optimal parsing by shortest
// path (dynamic programming) over the block using the block's Huffman code
// lengths as the cost model, iterated a few times (re-derive lengths from the
// parse, re-parse). Blocks are emitted as dynamic Huffman when that is smaller
// than fixed Huffman. Everything is deterministic: no clock, no randomness.
//
// Length codes (symbol: base length, extra bits) and distance codes follow
// RFC 1951. Code lengths are built with a heap Huffman tree and limited to 15
// bits with the overflow redistribution used by zlib's gen_bitlen.

export const MAX_MATCH = 258;
export const MIN_MATCH = 3;

// Length symbol table: [baseLength, extraBits] for symbols 257..285.
export const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
  67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
export const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3,
  4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
// Distance symbol table: [baseDistance, extraBits] for symbols 0..29.
export const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
export const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

/** Length symbol for a match length 3..258. */
export function lengthSymbol(len) {
  // Binary search over LEN_BASE: largest base <= len (285 handles 258).
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return 257 + lo;
}

/** Distance symbol for a distance 1..32768. */
export function distanceSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Adler-32 of bytes (zlib's checksum). */
export function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Wrap a raw DEFLATE stream in a zlib stream. */
export function zlibWrap(deflate, raw) {
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflate, 2);
  const ad = adler32(raw);
  const at = 2 + deflate.length;
  out[at] = (ad >>> 24) & 0xff; out[at + 1] = (ad >>> 16) & 0xff;
  out[at + 2] = (ad >>> 8) & 0xff; out[at + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Huffman code lengths
// ---------------------------------------------------------------------------

/** Build Huffman code lengths (max `maxLen` bits) from symbol frequencies. */
export function buildLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  let last = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { used++; last = i; }
  if (used === 0) return lengths;
  if (used === 1) { lengths[last] = 1; return lengths; }

  // Heap of tree nodes: [weight, symbol|internal index]. Internal nodes get
  // indices >= n; their children are kept in `child`.
  const child = [];
  const heap = [];
  const heapPush = (w, s) => {
    heap.push([w, s]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const lastItem = heap.pop();
    if (heap.length > 0) {
      heap[0] = lastItem;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) heapPush(freq[i], i);
  // Tie-break determinism: heap order depends only on weights and insertion
  // order (stable for equal weights because we never reorder equal keys in a
  // way that depends on anything but weight — heapPush breaks ties by keeping
  // the earlier item above the later one only when weights are <=; equal
  // weights keep insertion order in the heap array, which is deterministic).
  let next = n;
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    child[next] = [a[1], b[1]];
    heapPush(a[0] + b[0], next);
    next++;
  }
  const root = heapPop()[1];
  // Depth of each leaf.
  const depth = new Uint8Array(next);
  const stack = [root];
  depth[root] = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (node < n) { lengths[node] = depth[node]; continue; }
    const [l, r] = child[node];
    depth[l] = depth[node] + 1;
    depth[r] = depth[node] + 1;
    stack.push(l, r);
  }

  // Limit lengths to maxLen (zlib gen_bitlen's overflow redistribution):
  // clamp the too-long lengths to maxLen, then free the excess slots (each
  // move below frees exactly one slot at depth maxLen) until the code is
  // complete again (Kraft sum exactly 1).
  let max = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
  if (max <= maxLen) return lengths;
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) { lengths[i] = 0; continue; }
    if (lengths[i] > maxLen) blCount[maxLen]++;
    else blCount[lengths[i]]++;
  }
  let slots = 0;
  for (let l = 1; l <= maxLen; l++) slots += blCount[l] * (1 << (maxLen - l));
  let excess = slots - (1 << maxLen);
  while (excess > 0) {
    let bits = maxLen - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // unreachable: all symbols at maxLen means slots <= n < 2^maxLen
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    excess--;
  }
  // Reassign lengths: shortest to the most frequent symbols.
  const order = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
  order.sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[order[at++]] = len;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths: {codes, lengths}. codes[sym] is the code value. */
export function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return { codes, lengths };
}

/** Bit cost of a symbol under canonical codes (0 when unused). */
export function bitCosts(lengths) {
  const out = new Uint8Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) out[i] = lengths[i];
  return out;
}

// ---------------------------------------------------------------------------
// Bit writer (DEFLATE writes bits least-significant-bit first)
// ---------------------------------------------------------------------------

export class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(extra) {
    if (this.pos + extra + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra + 8));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  writeBits(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  /** Write bits with the value's bits reversed (Huffman codes are written MSB-first). */
  writeCode(code, count) {
    let rev = 0;
    for (let i = 0; i < count; i++) { rev = (rev << 1) | ((code >> i) & 1); }
    this.writeBits(rev, count);
  }
  alignByte() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// LZ77 match finding (hash chains)
// ---------------------------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

/** Hash of data[i..i+2] (direct form, for the first position). */
function hash3(data, i) {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
}

// The boundary maxima of the DEFLATE length codes, descending: the largest
// length each length code covers (258, 257, 226, 194, ... 3).
const LEN_BOUNDS = new Uint16Array([
  258, 257, 226, 194, 162, 130, 114, 98, 82, 66, 58, 50, 42, 34, 30, 26, 22,
  18, 16, 14, 12, 10, 9, 8, 7, 6, 5, 4, 3,
]);

/**
 * Find match candidates at position i of data (length n). head/prev are the
 * hash chains for positions < i. Fills cand (Int32Array, pairs of dist,len)
 * with up to 4 candidates: the longest match, and the longest match with
 * distance <= 128, <= 1024 and <= 8192. Returns the candidate count.
 * `depth` bounds the chain walk.
 */
function findBest(data, i, head, prev, n, depth, cand, cut = true) {
  const maxLen = Math.min(MAX_MATCH, n - i);
  if (maxLen < MIN_MATCH) return 0;
  let h = hash3(data, i);
  let j = head[h];
  let bestLen = 2, bestDist = 0;
  let b128Len = 2, b128Dist = 0;
  let b1kLen = 2, b1kDist = 0;
  let b8kLen = 2, b8kDist = 0;
  let steps = depth;
  // The check byte: the smallest current best length; a candidate whose byte
  // there differs cannot beat any bucket.
  while (j >= 0 && steps-- > 0) {
    const dist = i - j;
    if (dist > 32768) break;
    const k = Math.min(bestLen, b128Len, b1kLen, b8kLen);
    if (k < maxLen && data[j + k] !== data[i + k]) { j = prev[j]; continue; }
    let len = 0;
    while (len < maxLen && data[j + len] === data[i + len]) len++;
    if (len > bestLen) {
      bestLen = len; bestDist = dist;
      if (len >= MAX_MATCH) break;
      // A good match is in hand: the remaining walk only needs to look for
      // a clearly better one, so cut it short (zlib's good-match rule).
      if (cut) {
        if (len >= 128) steps = Math.min(steps, 4);
        else if (len >= 32) steps = Math.min(steps, 16);
      }
    }
    if (dist <= 128 && len > b128Len) { b128Len = len; b128Dist = dist; }
    if (dist <= 1024 && len > b1kLen) { b1kLen = len; b1kDist = dist; }
    if (dist <= 8192 && len > b8kLen) { b8kLen = len; b8kDist = dist; }
    j = prev[j];
  }
  let count = 0;
  if (bestLen >= MIN_MATCH) { cand[count * 2] = bestDist; cand[count * 2 + 1] = bestLen; count++; }
  if (b128Len >= MIN_MATCH && b128Dist !== bestDist) { cand[count * 2] = b128Dist; cand[count * 2 + 1] = b128Len; count++; }
  if (b1kLen >= MIN_MATCH && b1kDist !== bestDist && b1kDist !== b128Dist) { cand[count * 2] = b1kDist; cand[count * 2 + 1] = b1kLen; count++; }
  if (b8kLen >= MIN_MATCH && b8kDist !== bestDist && b8kDist !== b128Dist && b8kDist !== b1kDist) { cand[count * 2] = b8kDist; cand[count * 2 + 1] = b8kLen; count++; }
  return count;
}

/**
 * Lengths worth offering for a candidate whose longest match is maxLen:
 * maxLen itself, maxLen-1, and the two largest length-code boundaries below.
 * Written into `out` (Uint16Array), returns the count (at most 4).
 */
function offerLengths(maxLen, out) {
  let n = 0;
  out[n++] = maxLen;
  if (maxLen - 1 >= MIN_MATCH) out[n++] = maxLen - 1;
  for (let b = 0; b < LEN_BOUNDS.length && n < 4; b++) {
    const v = LEN_BOUNDS[b];
    if (v < maxLen - 1) out[n++] = v;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Parsing: a token list is { isMatch: Uint8Array, len: Uint16Array,
// dist: Uint16Array, lit: Uint8Array } with `count` entries.
// ---------------------------------------------------------------------------

function newTokens(capacity) {
  return {
    isMatch: new Uint8Array(capacity),
    len: new Uint16Array(capacity),
    dist: new Uint16Array(capacity),
    lit: new Uint8Array(capacity),
    count: 0,
  };
}

function pushLiteral(tok, value) {
  const c = tok.count++;
  tok.isMatch[c] = 0;
  tok.lit[c] = value;
}

function pushMatch(tok, len, dist) {
  const c = tok.count++;
  tok.isMatch[c] = 1;
  tok.len[c] = len;
  tok.dist[c] = dist;
}

/**
 * Greedy parse with one-step lazy evaluation, used only for the initial
 * frequency counts. `block` is the block's data (positions 0..n); head/prev
 * are scratch arrays (head is reset here, prev is rewritten as we go).
 */
function lazyParse(block, chainDepth, tok, head, prev, cut = true) {
  const n = block.length;
  head.fill(-1);
  const cand = new Int32Array(8);
  let h = 0;
  if (n >= 3) h = hash3(block, 0);
  // Deferred match at position i (found last iteration).
  let prevLen = 0, prevDist = 0;
  if (n >= 3) {
    const c = findBest(block, 0, head, prev, n, chainDepth, cand, cut);
    if (c > 0) { prevLen = cand[1]; prevDist = cand[0]; }
  }
  let i = 0;
  while (i < n) {
    // Insert position i into the chains for future positions.
    if (i + 2 < n) {
      prev[i] = head[h];
      head[h] = i;
      if (i + 3 < n) h = ((h << 5) ^ block[i + 3]) & HASH_MASK;
    }
    // Lookahead match at i+1.
    let nextLen = 0, nextDist = 0;
    if (i + 3 < n) {
      const c = findBest(block, i + 1, head, prev, n, chainDepth, cand, cut);
      if (c > 0) { nextLen = cand[1]; nextDist = cand[0]; }
    }
    if (prevLen >= MIN_MATCH && nextLen <= prevLen) {
      pushMatch(tok, prevLen, prevDist);
      const jump = prevLen;
      // Insert the skipped positions into the chains (they can be sources).
      for (let k = 1; k < jump; k++) {
        const p = i + k;
        if (p + 2 < n) {
          prev[p] = head[h];
          head[h] = p;
          if (p + 3 < n) h = ((h << 5) ^ block[p + 3]) & HASH_MASK;
        }
      }
      i += jump;
      prevLen = 0; prevDist = 0;
      if (i + 2 < n) {
        h = hash3(block, i);
        const c = findBest(block, i, head, prev, n, chainDepth, cand, cut);
        if (c > 0) { prevLen = cand[1]; prevDist = cand[0]; }
      }
    } else {
      pushLiteral(tok, block[i]);
      prevLen = nextLen; prevDist = nextDist;
      i++;
    }
  }
  return tok;
}

/** Frequencies of literal/length and distance symbols in a token list. */
function tokenFrequencies(tok) {
  const llFreq = new Uint32Array(288);
  const dFreq = new Uint32Array(30);
  for (let t = 0; t < tok.count; t++) {
    if (tok.isMatch[t]) {
      llFreq[lengthSymbol(tok.len[t])]++;
      dFreq[distanceSymbol(tok.dist[t])]++;
    } else {
      llFreq[tok.lit[t]]++;
    }
  }
  llFreq[256]++; // end of block
  return { llFreq, dFreq };
}

// ---------------------------------------------------------------------------
// Optimal parsing (shortest path) over one block
// ---------------------------------------------------------------------------

/** Fixed Huffman code lengths (RFC 1951). */
const FIXED_LL_LENS = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return l;
})();
const FIXED_D_LENS = new Uint8Array(30).fill(5);

/**
 * Optimal parse of `block` under the given code lengths. Fills `tok` with the
 * token list (literals and matches) and returns the total data bits (excluding
 * any block header). When `searchAt` is given, matches are only searched at
 * positions it marks (other positions still take literals and can be reached
 * by a match); null searches everywhere.
 */
function dpParse(block, llLens, dLens, chainDepth, head, prev, tok, searchAt, cut = true) {
  const n = block.length;
  const lenCost = new Int32Array(259);
  for (let L = MIN_MATCH; L <= MAX_MATCH; L++) {
    const s = lengthSymbol(L);
    lenCost[L] = llLens[s] + LEN_EXTRA[s - 257];
  }
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distanceSymbol(d);
    distCost[d] = dLens[s] + DIST_EXTRA[s];
  }
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost.fill(INF);
  cost[0] = 0;
  head.fill(-1);
  const cand = new Int32Array(8);
  const offer = new Uint16Array(7);
  let h = n >= 3 ? hash3(block, 0) : 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c !== INF) {
      // Literal.
      const lc = c + llLens[block[i]];
      if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
      // Matches (chains hold positions < i), only at marked positions.
      if ((searchAt === null || searchAt[i] !== 0) && i + MIN_MATCH <= n) {
        const nc = findBest(block, i, head, prev, n, chainDepth, cand, cut);
        for (let k = 0; k < nc; k++) {
          const dist = cand[k * 2];
          const maxLen = cand[k * 2 + 1];
          const dc = distCost[dist];
          if (k === 0) {
            const no = offerLengths(maxLen, offer);
            for (let q = 0; q < no; q++) {
              const L = offer[q];
              const total = c + lenCost[L] + dc;
              if (total < cost[i + L]) { cost[i + L] = total; choiceLen[i + L] = L; choiceDist[i + L] = dist; }
            }
          } else {
            const total = c + lenCost[maxLen] + dc;
            if (total < cost[i + maxLen]) { cost[i + maxLen] = total; choiceLen[i + maxLen] = maxLen; choiceDist[i + maxLen] = dist; }
          }
        }
      }
    }
    // Insert position i into the chains for later positions.
    if (i + 2 < n) {
      prev[i] = head[h];
      head[h] = i;
      if (i + 3 < n) h = ((h << 5) ^ block[i + 3]) & HASH_MASK;
    }
  }
  // Reconstruct the token list by walking back from n.
  let w = n;
  let i = n;
  while (i > 0) {
    const L = choiceLen[i];
    if (L === 0) {
      w--;
      tok.isMatch[w] = 0;
      tok.lit[w] = block[i - 1];
      i--;
    } else {
      w--;
      tok.isMatch[w] = 1;
      tok.len[w] = L;
      tok.dist[w] = choiceDist[i];
      i -= L;
    }
  }
  tok.count = n - w;
  if (w > 0) {
    tok.isMatch.copyWithin(0, w, n);
    tok.len.copyWithin(0, w, n);
    tok.dist.copyWithin(0, w, n);
    tok.lit.copyWithin(0, w, n);
  }
  return cost[n];
}

/** Data bits of a token list under the given code lengths (excluding EOB). */
function tokenBits(tok, llLens, dLens) {
  let bits = 0;
  for (let t = 0; t < tok.count; t++) {
    if (tok.isMatch[t]) {
      const ls = lengthSymbol(tok.len[t]);
      const ds = distanceSymbol(tok.dist[t]);
      bits += llLens[ls] + LEN_EXTRA[ls - 257] + dLens[ds] + DIST_EXTRA[ds];
    } else {
      bits += llLens[tok.lit[t]];
    }
  }
  return bits;
}

// ---------------------------------------------------------------------------
// Dynamic block header (code-length code with RLE)
// ---------------------------------------------------------------------------

const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

/**
 * RLE-encode a code-length sequence into (symbol, extra, extraBits) triples.
 * Returns { syms: Uint8Array, extras: Uint8Array, ebits: Uint8Array }.
 */
function rleLengths(seq) {
  const syms = [];
  const extras = [];
  const ebits = [];
  let i = 0;
  const n = seq.length;
  while (i < n) {
    const v = seq[i];
    let run = 1;
    while (i + run < n && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        syms.push(18); extras.push(take - 11); ebits.push(7);
        left -= take;
      }
      if (left >= 3) {
        syms.push(17); extras.push(left - 3); ebits.push(3);
        left = 0;
      }
      while (left-- > 0) { syms.push(0); extras.push(0); ebits.push(0); }
    } else {
      syms.push(v); extras.push(0); ebits.push(0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        syms.push(16); extras.push(take - 3); ebits.push(2);
        left -= take;
      }
      while (left-- > 0) { syms.push(v); extras.push(0); ebits.push(0); }
    }
    i += run;
  }
  return {
    syms: Uint8Array.from(syms),
    extras: Uint8Array.from(extras),
    ebits: Uint8Array.from(ebits),
  };
}

/**
 * Bits of a dynamic block's header (excluding the 3-bit BFINAL/BTYPE), given
 * the literal/length and distance code lengths. Returns -1 when the header
 * cannot be built (degenerate code-length code).
 */
function dynamicHeaderBits(llLens, dLens) {
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (llLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (dLens[i] > 0) { hdist = i + 1; break; }
  const seq = new Uint8Array(hlit + hdist);
  seq.set(llLens.subarray(0, hlit), 0);
  seq.set(dLens.subarray(0, hdist), hlit);
  const rle = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (let t = 0; t < rle.syms.length; t++) clFreq[rle.syms[t]]++;
  let used = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) used++;
  if (used === 0) return -1;
  const clLens = buildLengths(clFreq, 7);
  // The code-length code must use every symbol the RLE emits.
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0 && clLens[s] === 0) return -1;
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLens[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  let bits = 5 + 5 + 4 + hclen * 3;
  for (let t = 0; t < rle.syms.length; t++) bits += clLens[rle.syms[t]] + rle.ebits[t];
  return bits;
}

/** Write a dynamic block's header (after BFINAL/BTYPE) with the given lengths. */
function writeDynamicHeader(w, llLens, dLens) {
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (llLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (dLens[i] > 0) { hdist = i + 1; break; }
  const seq = new Uint8Array(hlit + hdist);
  seq.set(llLens.subarray(0, hlit), 0);
  seq.set(dLens.subarray(0, hdist), hlit);
  const rle = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (let t = 0; t < rle.syms.length; t++) clFreq[rle.syms[t]]++;
  const clLens = buildLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLens);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLens[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLens[CL_ORDER[k]], 3);
  for (let t = 0; t < rle.syms.length; t++) {
    w.writeCode(clCodes[rle.syms[t]], clLens[rle.syms[t]]);
    if (rle.ebits[t] > 0) w.writeBits(rle.extras[t], rle.ebits[t]);
  }
}

/** Write the tokens of a block with the given canonical codes, then EOB. */
function writeTokens(w, tok, llCodes, llLens, dCodes, dLens) {
  for (let t = 0; t < tok.count; t++) {
    if (tok.isMatch[t]) {
      const ls = lengthSymbol(tok.len[t]);
      w.writeCode(llCodes[ls], llLens[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le > 0) w.writeBits(tok.len[t] - LEN_BASE[ls - 257], le);
      const ds = distanceSymbol(tok.dist[t]);
      w.writeCode(dCodes[ds], dLens[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.writeBits(tok.dist[t] - DIST_BASE[ds], de);
    } else {
      const s = tok.lit[t];
      w.writeCode(llCodes[s], llLens[s]);
    }
  }
  w.writeCode(llCodes[256], llLens[256]);
}

/** Bits of the smallest encoding of a block (dynamic, fixed or stored). */
function blockBits(block, tok, llLens, dLens) {
  const dynDataBits = tokenBits(tok, llLens, dLens) + llLens[256];
  const dynHeader = dynamicHeaderBits(llLens, dLens);
  const dynBits = dynHeader < 0 ? Infinity : 3 + dynHeader + dynDataBits;
  const fixBits = 3 + tokenBits(tok, FIXED_LL_LENS, FIXED_D_LENS) + FIXED_LL_LENS[256];
  const storedBits = 3 + 32 + 8 * block.length + 40 * Math.ceil(block.length / 65535);
  return Math.min(dynBits, fixBits, storedBits);
}

/**
 * Emit one block. `tok`/`llLens`/`dLens` describe the dynamic parse; the
 * fixed-Huffman cost of the same tokens is compared, as is a stored block.
 * `last` sets BFINAL.
 */
function emitBlock(w, block, tok, llLens, dLens, last) {
  const dynDataBits = tokenBits(tok, llLens, dLens) + llLens[256];
  const dynHeader = dynamicHeaderBits(llLens, dLens);
  const dynBits = dynHeader < 0 ? Infinity : 3 + dynHeader + dynDataBits;
  const fixBits = 3 + tokenBits(tok, FIXED_LL_LENS, FIXED_D_LENS) + FIXED_LL_LENS[256];
  const storedBits = 3 + 32 + 8 * block.length + 40 * Math.ceil(block.length / 65535);
  const best = blockBits(block, tok, llLens, dLens);
  if (dynBits === best) {
    w.writeBits(last ? 1 : 0, 1);
    w.writeBits(2, 2); // dynamic Huffman
    writeDynamicHeader(w, llLens, dLens);
    const { codes: llCodes } = canonicalCodes(llLens);
    const { codes: dCodes } = canonicalCodes(dLens);
    writeTokens(w, tok, llCodes, llLens, dCodes, dLens);
  } else if (fixBits === best) {
    w.writeBits(last ? 1 : 0, 1);
    w.writeBits(1, 2); // fixed Huffman
    const { codes: llCodes } = canonicalCodes(FIXED_LL_LENS);
    const { codes: dCodes } = canonicalCodes(FIXED_D_LENS);
    writeTokens(w, tok, llCodes, FIXED_LL_LENS, dCodes, FIXED_D_LENS);
  } else {
    // Stored block(s), at most 65535 bytes each. The 3-bit header is written
    // at the current bit position; only after it do we align to a byte.
    let at = 0;
    while (at < block.length || (block.length === 0 && at === 0)) {
      const len = Math.min(65535, block.length - at);
      const finalBlock = last && at + len >= block.length;
      w.writeBits(finalBlock ? 1 : 0, 1);
      w.writeBits(0, 2);
      w.alignByte();
      w.ensure(4 + len);
      w.buf[w.pos++] = len & 0xff;
      w.buf[w.pos++] = (len >>> 8) & 0xff;
      w.buf[w.pos++] = (~len) & 0xff;
      w.buf[w.pos++] = ((~len) >>> 8) & 0xff;
      w.buf.set(block.subarray(at, at + len), w.pos);
      w.pos += len;
      at += len;
      if (block.length === 0) break;
    }
  }
}

// ---------------------------------------------------------------------------
// Top level
// ---------------------------------------------------------------------------

/**
 * Compress `data` (Uint8Array) into a raw DEFLATE stream.
 * opts: { blockSize (default 262144), chainDepth (default 64),
 *         iterations (default 2: DP passes after the lazy parse) }.
 */
/** Copy a token list into another (same capacity). */
function copyTokens(dst, src) {
  dst.count = src.count;
  dst.isMatch.set(src.isMatch.subarray(0, src.count));
  dst.len.set(src.len.subarray(0, src.count));
  dst.dist.set(src.dist.subarray(0, src.count));
  dst.lit.set(src.lit.subarray(0, src.count));
}

/** Mark a token list's match-start positions (and two neighbours) in `at`,
 * plus every 32nd byte inside a match, so the optimal parse can end a long
 * match early and start a different one. */
function markSearchPositions(tok, n, at) {
  at.fill(0);
  let pos = 0;
  for (let t = 0; t < tok.count; t++) {
    if (tok.isMatch[t]) {
      const len = tok.len[t];
      for (let d = -2; d <= 2; d++) {
        const p = pos + d;
        if (p >= 0 && p < n) at[p] = 1;
      }
      for (let p = pos + 32; p < pos + len; p += 32) at[p] = 1;
      pos += len;
    } else {
      pos += 1;
    }
  }
}

export function deflateOptimal(data, opts = {}) {
  const blockSize = opts.blockSize ?? 1048576;
  const chainDepth = opts.chainDepth ?? 256;
  // Two DP passes for small inputs, one for large ones: the second pass gains
  // well under a percent on large inputs and costs a full pass over the data.
  const iterations = opts.iterations ?? (data.length <= 1048576 ? 2 : 1);
  const cut = opts.cut ?? true;
  const w = new BitWriter(Math.max(1024, data.length));
  const head = new Int32Array(HASH_SIZE);
  const prev = new Int32Array(blockSize);
  const tok = newTokens(blockSize + 1);
  const bestTok = newTokens(blockSize + 1);
  if (data.length === 0) {
    w.writeBits(1, 1);
    w.writeBits(1, 2);
    const { codes: llCodes } = canonicalCodes(FIXED_LL_LENS);
    w.writeCode(llCodes[256], FIXED_LL_LENS[256]);
    w.alignByte();
    return w.bytes();
  }
  let offset = 0;
  while (offset < data.length) {
    const end = Math.min(data.length, offset + blockSize);
    const block = data.subarray(offset, end);
    const last = end === data.length;
    // Lazy parse -> initial lengths; keep the best (tokens, lengths) seen.
    tok.count = 0;
    lazyParse(block, chainDepth, tok, head, prev, cut);
    let { llFreq, dFreq } = tokenFrequencies(tok);
    let llLens = buildLengths(llFreq, 15);
    let dLens = buildLengths(dFreq, 15);
    let bestBits = blockBits(block, tok, llLens, dLens);
    copyTokens(bestTok, tok);
    let bestLlLens = llLens;
    let bestDLens = dLens;
    const searchAt = null; // full search: matches may start at any position
    for (let it = 0; it < iterations; it++) {
      tok.count = 0;
      dpParse(block, llLens, dLens, chainDepth, head, prev, tok, searchAt, cut);
      ({ llFreq, dFreq } = tokenFrequencies(tok));
      llLens = buildLengths(llFreq, 15);
      dLens = buildLengths(dFreq, 15);
      const bits = blockBits(block, tok, llLens, dLens);
      if (bits < bestBits) {
        bestBits = bits;
        copyTokens(bestTok, tok);
        bestLlLens = llLens;
        bestDLens = dLens;
      }
    }
    emitBlock(w, block, bestTok, bestLlLens, bestDLens, last);
    offset = end;
  }
  w.alignByte();
  return w.bytes();
}

/** Compress `data` into a full zlib stream using the optimal DEFLATE. */
export function zlibOptimal(data, opts) {
  return zlibWrap(deflateOptimal(data, opts), data);
}
