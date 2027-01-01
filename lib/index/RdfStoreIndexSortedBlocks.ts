import type * as RDF from '@rdfjs/types';
import type { ITermDictionary } from '../dictionary/ITermDictionary';
import type { IRdfStoreOptions } from '../IRdfStoreOptions';
import {
  COMPONENT_INDEXES_BY_MASK,
  computeEndDepth,
  countDistinctEncodedTerms,
  encodeOptionalTerms,
  filterDistinctEncodedTerms,
  isPatternQuoted,
} from '../OrderUtils';
import type { EncodedQuadTerms, QuadPatternTerms, QuadTerms } from '../PatternTerm';
import { TermOrder } from '../TermOrder';
import { EncodingSet } from './EncodingSet';
import type { IRdfStoreIndex } from './IRdfStoreIndex';
import { EMPTY_QUAD_ITERATOR, RdfStoreIndexSingleQuadIterator } from './RdfStoreIndexNestedMapIterator';
import { RdfStoreIndexSortedBlocksIterator } from './RdfStoreIndexSortedBlocksIterator';

// Packed integers are written as two 32-bit halves, whose positions depend on the platform's byte order.
const LOW = 1 - new Uint8Array(new Uint32Array([ 1 ]).buffer)[0];
const HIGH = 1 - LOW;

/**
 * The maximum size of the shared leaf batch buffers, to avoid too many GCs.
 */
const LEAF_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Tuning options for {@link RdfStoreIndexSortedBlocks}.
 * The defaults come from a parameter sweep over WatDiv (1.1M triples), and should rarely need changing.
 */
export interface IRdfStoreIndexSortedBlocksOptions {
  /**
   * The maximum number of quads per leaf.
   * Larger leaves make scans and memory use more compact, but make every single insert shift more quads.
   * On WatDiv, 128 and 256 were up to 1.5 times slower on exact lookups and single inserts,
   * and 512 to 2048 performed the same.
   * @default 512
   */
  leafCapacity?: number;
  /**
   * A batch is merged into the leaves when it holds at least one in this many of the quads in the index,
   * and is inserted one quad at a time otherwise, which is cheaper for small batches into large indexes.
   * On WatDiv, both took about as long for a batch of 7% of the index.
   * @default 32
   */
  mergeThreshold?: number;
  /**
   * The number of quads checked one by one when skipping a group of quads that share a prefix, before
   * searching for its end instead. Groups are often short, for example when counting distinct objects.
   * On WatDiv, 0 made counting distinct objects twice as slow, and 4 to 32 performed the same.
   * @default 8
   */
  linearProbes?: number;
  /**
   * The maximum number of quads per leaf after {@link RdfStoreIndexSortedBlocks#compress}.
   * Smaller leaves make a lookup decode fewer quads, but compress less well.
   * Over WatDiv, BSBM and LDBC SNB, queries were not faster with 64 or 512.
   * @default 128
   */
  compressedLeafCapacity?: number;
}

/**
 * A position within the leaves of an index.
 * A leaf index equal to the number of leaves means the end has been reached.
 */
export interface ISortedBlocksCursor {
  leaf: number;
  offset: number;
}

/**
 * The quoted triples that a quoted triple pattern at some level of an index can match.
 */
export interface ISortedBlocksCandidates {
  /**
   * The encodings of the matching quoted triples.
   */
  members: Set<number>;
  /**
   * The same encodings, in term order, to jump from one to the next.
   */
  sorted: number[];
}

/**
 * An RDF store index that keeps its quads in a sorted array split into fixed-capacity blocks (leaves),
 * each of which holds a sorted run of quads as a flat Int32Array.
 *
 * This is inspired by concepts of the B-tree, but there are some key differences.
 * Our block here directory is a single unbounded array, with no separator keys or
 * minimum occupancy. And our full leaf is split in two, and leaves are only removed when they become empty.
 *
 * Quads are ordered lexicographically on the order of their terms, which a shared {@link TermOrder}
 * defines. Scans therefore produce sorted results, can skip ahead to a term with a binary search,
 * and count a range without visiting it.
 *
 * Inserting one quad costs a binary search and a shift within one leaf. {@link RdfStoreIndexSortedBlocks#setAll}
 * inserts many quads at once by sorting them a single time and merging them into the leaves.
 *
 * Only dictionaries that encode to 32-bit integers are supported, and values are not stored:
 * every quad in the index maps to `true`.
 */
export class RdfStoreIndexSortedBlocks implements IRdfStoreIndex<number, boolean> {
  public readonly features: { quotedTripleFiltering: boolean; cachedCounts: boolean };

  public readonly termOrder: TermOrder;
  protected readonly dictionary: ITermDictionary<number>;
  private readonly leafCapacity: number;
  private readonly mergeThreshold: number;
  private readonly linearProbes: number;
  /**
   * The leaves, each holding `sizes[i]` quads of four encodings each. Only the first leaf may be empty,
   * and only when the whole index is. While the index is compressed, these arrays are empty, so leaves must be
   * read with {@link RdfStoreIndexSortedBlocks#leafAt}.
   */
  public leaves: Int32Array[];
  public sizes: number[] = [ 0 ];
  /**
   * When compressed, the leaves as one buffer of delta-encoded quads, with the offset of each leaf in it,
   * and the last quad of each leaf, so that leaves can be searched without decoding them.
   * The arrays in `leaves` are then empty, and `leafAt` decodes them on access.
   */
  private compressedBytes: Uint8Array | undefined;
  private compressedOffsets: Int32Array | undefined;
  private fences: Int32Array | undefined;
  private readonly compressedLeafCapacity: number;
  // Recently decoded leaves, so that scans over the same leaves do not decode them again.
  private readonly decodedLeaves = new Map<number, Int32Array>();
  private readonly decodedLeafCacheSize: number;
  private lastDecodedLeaf = -1;
  private lastDecodedData: Int32Array = new Int32Array(0);
  /**
   * Incremented on every change, so that iterators can notice that their position is stale.
   */
  public version = 0;
  private quadCount = 0;
  /**
   * Distinct term counts by their arguments, which are only valid for the version they were counted at.
   * Unlike nested maps, this index can not read such a count off a map size, and query engines tend to
   * ask for the same counts over and over.
   */
  private readonly termCounts = new Map<string, number>();
  private termCountsVersion = 0;

  /**
   * @param options The store options.
   * @param indexOptions Tuning options for this index.
   */
  public constructor(options: IRdfStoreOptions<number>, indexOptions: IRdfStoreIndexSortedBlocksOptions = {}) {
    this.leafCapacity = indexOptions.leafCapacity ?? 512;
    this.mergeThreshold = indexOptions.mergeThreshold ?? 32;
    this.linearProbes = indexOptions.linearProbes ?? 8;
    this.compressedLeafCapacity = indexOptions.compressedLeafCapacity ?? 128;
    // Enough decoded leaves for 64Ki quads.
    this.decodedLeafCacheSize = Math.ceil((1 << 16) / this.compressedLeafCapacity);
    this.leaves = [ new Int32Array(this.leafCapacity * 4) ];
    this.dictionary = options.dictionary;
    // Quoted triple patterns are matched against the quoted triples that the dictionary finds for them.
    this.features = { quotedTripleFiltering: Boolean(options.dictionary.features.quotedTriples), cachedCounts: true };
    this.termOrder = options.termOrder ?? new TermOrder(options.dictionary, options.termComparator);
  }

  /**
   * The number of quads in this index.
   */
  public get size(): number {
    return this.quadCount;
  }

  /**
   * If the leaves are compressed, see {@link RdfStoreIndexSortedBlocks#compress}.
   */
  public get compressed(): boolean {
    return this.compressedBytes !== undefined;
  }

  /**
   * The quads of a leaf, decoding them if the leaves are compressed.
   * The returned array must not be modified.
   * @param leaf A leaf index.
   */
  public leafAt(leaf: number): Int32Array {
    if (this.compressedBytes === undefined) {
      return this.leaves[leaf];
    }
    if (leaf === this.lastDecodedLeaf) {
      return this.lastDecodedData;
    }
    let data = this.decodedLeaves.get(leaf);
    if (data === undefined) {
      data = RdfStoreIndexSortedBlocks
        .decodeQuads(this.compressedBytes, this.compressedOffsets![leaf], this.sizes[leaf]);
      if (this.decodedLeaves.size >= this.decodedLeafCacheSize) {
        // Evict the leaf that was decoded first.
        this.decodedLeaves.delete(this.decodedLeaves.keys().next().value!);
      }
      this.decodedLeaves.set(leaf, data);
    }
    this.lastDecodedLeaf = leaf;
    this.lastDecodedData = data;
    return data;
  }

  /**
   * Store the quads in less memory, for an index that is no longer changed.
   *
   * Quads are stored in smaller leaves, as the components that differ from the previous quad, in variable-length
   * integers. Reading a leaf decodes it, which makes lookups and scans slower, and changing the index decompresses
   * all leaves again, after which this can be called again.
   */
  public compress(): void {
    if (this.compressedBytes !== undefined) {
      return;
    }
    // Smaller leaves, so that a lookup decodes fewer quads.
    const capacity = this.compressedLeafCapacity;
    const sizes: number[] = [];
    const encoded: Uint8Array[] = [];
    const fences = new Int32Array(this.sizes.reduce((sum, size) => sum + Math.ceil(size / capacity), 0) * 4);
    let byteLength = 0;
    for (const [ leaf, data ] of this.leaves.entries()) {
      for (let start = 0; start < this.sizes[leaf]; start += capacity) {
        const size = Math.min(capacity, this.sizes[leaf] - start);
        const quads = data.subarray(start * 4, (start + size) * 4);
        const leafBytes = RdfStoreIndexSortedBlocks.encodeQuads(quads, size);
        fences.set(quads.subarray((size - 1) * 4), encoded.length * 4);
        encoded.push(leafBytes);
        byteLength += leafBytes.length;
        sizes.push(size);
      }
    }
    const bytes = new Uint8Array(byteLength);
    const offsets = new Int32Array(encoded.length);
    let offset = 0;
    for (const [ leaf, leafBytes ] of encoded.entries()) {
      offsets[leaf] = offset;
      bytes.set(leafBytes, offset);
      offset += leafBytes.length;
    }
    if (sizes.length === 0) {
      // An empty index keeps its single empty leaf.
      sizes.push(0);
    }
    const empty = new Int32Array(0);
    this.leaves = sizes.map(() => empty);
    this.sizes = sizes;
    this.compressedBytes = bytes;
    this.compressedOffsets = offsets;
    this.fences = fences;
    this.clearDecodedLeaves();
    // Leaves moved, so iterators must find their position again.
    this.version++;
  }

  /**
   * Decode all compressed leaves into regular leaves, so that the index can be changed.
   */
  private decompress(): void {
    if (this.compressedBytes === undefined) {
      return;
    }
    const sorted = new Int32Array(this.quadCount * 4);
    let offset = 0;
    for (const [ leaf, size ] of this.sizes.entries()) {
      if (size > 0) {
        const quads = RdfStoreIndexSortedBlocks.decodeQuads(this.compressedBytes, this.compressedOffsets![leaf], size);
        sorted.set(quads, offset);
        offset += size * 4;
      }
    }
    this.compressedBytes = undefined;
    this.compressedOffsets = undefined;
    this.fences = undefined;
    this.clearDecodedLeaves();
    this.setSorted(sorted, this.quadCount);
  }

  private clearDecodedLeaves(): void {
    this.decodedLeaves.clear();
    this.lastDecodedLeaf = -1;
    this.lastDecodedData = new Int32Array(0);
  }

  /**
   * Encode sorted quads as, per quad, the number of leading components it shares with the previous quad,
   * followed by its other components as unsigned variable-length integers of 7 bits per byte.
   * @param data Sorted encoded quads.
   * @param size The number of quads.
   */
  public static encodeQuads(data: Int32Array, size: number): Uint8Array {
    // At most a header byte and four integers of five bytes each per quad.
    const out = new Uint8Array(size * 21);
    let position = 0;
    for (let i = 0; i < size; i++) {
      const offset = i * 4;
      let same = 0;
      if (i > 0) {
        while (same < 3 && data[offset + same] === data[offset - 4 + same]) {
          same++;
        }
      }
      out[position++] = same;
      for (let c = same; c < 4; c++) {
        let value = data[offset + c] >>> 0;
        while (value >= 0x80) {
          out[position++] = (value & 0x7F) | 0x80;
          value >>>= 7;
        }
        out[position++] = value;
      }
    }
    return out.slice(0, position);
  }

  /**
   * Decode quads that {@link RdfStoreIndexSortedBlocks#encodeQuads} encoded.
   * @param encoded Encoded quads.
   * @param start The offset of the first quad in `encoded`.
   * @param size The number of quads.
   */
  public static decodeQuads(encoded: Uint8Array, start: number, size: number): Int32Array {
    const data = new Int32Array(size * 4);
    let position = start;
    for (let i = 0; i < size; i++) {
      const offset = i * 4;
      const same = encoded[position++];
      for (let c = 0; c < same; c++) {
        data[offset + c] = data[offset - 4 + c];
      }
      for (let c = same; c < 4; c++) {
        let value = 0;
        let shift = 0;
        let byte: number;
        do {
          byte = encoded[position++];
          value |= (byte & 0x7F) << shift;
          shift += 7;
        } while (byte >= 0x80);
        data[offset + c] = value;
      }
    }
    return data;
  }

  /**
   * Compare the first `length` components of the quad at `offset` in `data` with those of `key`.
   * @param data A leaf.
   * @param offset The offset of a quad within the leaf.
   * @param key An encoded quad or prefix of one.
   * @param length The number of components to compare.
   */
  public compare(data: Int32Array, offset: number, key: ArrayLike<number>, length: number): number {
    for (let i = 0; i < length; i++) {
      const left = data[offset + i];
      const right = key[i];
      if (left !== right) {
        return this.termOrder.label(left) < this.termOrder.label(right) ? -1 : 1;
      }
    }
    return 0;
  }

  /**
   * Compare the quad at `offset` in `data` with the quad at `otherOffset` in `other`.
   * @param data A leaf.
   * @param offset The offset of a quad within the leaf.
   * @param other Encoded quads.
   * @param otherOffset The offset of a quad within `other`.
   */
  private compareQuads(data: Int32Array, offset: number, other: Int32Array, otherOffset: number): number {
    for (let i = 0; i < 4; i++) {
      const left = data[offset + i];
      const right = other[otherOffset + i];
      if (left !== right) {
        return this.termOrder.label(left) < this.termOrder.label(right) ? -1 : 1;
      }
    }
    return 0;
  }

  /**
   * Fill this empty index with sorted unique quads, by copying them into leaves a leaf at a time.
   * @param sorted Sorted unique encoded quads.
   * @param count The number of quads in `sorted`.
   * @return The number of quads added.
   */
  private setSorted(sorted: Int32Array, count: number): number {
    const capacity = this.leafCapacity;
    const leaves = this.allocateLeaves(Math.max(1, Math.ceil(count / capacity)));
    const sizes: number[] = [ 0 ];
    for (let start = 0, leaf = 0; start < count; start += capacity, leaf++) {
      const size = Math.min(capacity, count - start);
      leaves[leaf].set(sorted.subarray(start * 4, (start + size) * 4));
      sizes[leaf] = size;
    }
    this.leaves = leaves;
    this.sizes = sizes;
    this.quadCount = count;
    this.version++;
    return count;
  }

  /**
   * Allocate empty leaves, which share buffers of at most {@link LEAF_BUFFER_BYTES} that are allocated together.
   * @param count The number of leaves.
   */
  private allocateLeaves(count: number): Int32Array[] {
    const length = this.leafCapacity * 4;
    const leafBytes = length * Int32Array.BYTES_PER_ELEMENT;
    const leavesPerBuffer = Math.max(1, Math.floor(LEAF_BUFFER_BYTES / leafBytes));
    const leaves: Int32Array[] = [];
    for (let start = 0; start < count; start += leavesPerBuffer) {
      const buffer = new ArrayBuffer(Math.min(leavesPerBuffer, count - start) * leafBytes);
      for (let offset = 0; offset < buffer.byteLength; offset += leafBytes) {
        leaves.push(new Int32Array(buffer, offset, length));
      }
    }
    return leaves;
  }

  /**
   * Move a cursor forward to the first quad for which `skip` is false.
   * `skip` must hold for a (possibly empty) run of quads starting at the cursor, and for none after it.
   * This gallops over the leaves and then searches within one, so it costs logarithmic time in the
   * distance moved.
   * @param cursor The cursor to move.
   * @param skip Whether the quad at an offset within a leaf must be skipped.
   */
  public advance(cursor: ISortedBlocksCursor, skip: (data: Int32Array, offset: number) => boolean): void {
    const sizes = this.sizes;
    const leafCount = sizes.length;
    let leaf = cursor.leaf;
    if (leaf >= leafCount || !skip(this.leafAt(leaf), cursor.offset * 4)) {
      return;
    }

    // The target lies in the current leaf if its last quad is not skipped.
    if (this.skipsLastOf(leaf, skip)) {
      // Gallop over the leaves on their last quad, then narrow down with a binary search.
      let low = leaf;
      let step = 1;
      let high = leaf + 1;
      while (high < leafCount && this.skipsLastOf(high, skip)) {
        low = high;
        step *= 2;
        high = low + step;
      }
      if (high > leafCount) {
        high = leafCount;
      }
      let start = low + 1;
      while (start < high) {
        const middle = (start + high) >>> 1;
        if (this.skipsLastOf(middle, skip)) {
          start = middle + 1;
        } else {
          high = middle;
        }
      }
      leaf = start;
      if (leaf === leafCount) {
        cursor.leaf = leafCount;
        cursor.offset = 0;
        return;
      }
      cursor.offset = 0;
    }

    const data = this.leafAt(leaf);
    let low = cursor.offset;
    let high = sizes[leaf] - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (skip(data, middle * 4)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    cursor.leaf = leaf;
    cursor.offset = low;
  }

  /**
   * Whether `skip` holds for the last quad of a leaf, which is read without decoding the leaf.
   * @param leaf A leaf index.
   * @param skip Whether the quad at an offset within a leaf must be skipped.
   */
  private skipsLastOf(leaf: number, skip: (data: Int32Array, offset: number) => boolean): boolean {
    return this.fences === undefined ?
      skip(this.leaves[leaf], (this.sizes[leaf] - 1) * 4) :
      skip(this.fences, leaf * 4);
  }

  /**
   * A cursor at the first quad whose first `length` components are not before those of `key`.
   * @param key An encoded quad or prefix of one.
   * @param length The number of components to compare.
   * @param after If the cursor must instead be placed after all quads with those components.
   */
  public seekKey(key: ArrayLike<number>, length: number, after: boolean): ISortedBlocksCursor {
    // Quads are skipped in binary search while they compare below this threshold to the key.
    const threshold = after ? 1 : 0;
    const leaves = this.leaves;
    const sizes = this.sizes;
    if (sizes[0] === 0) {
      return { leaf: leaves.length, offset: 0 };
    }
    // The last quad of each leaf, which is kept apart when the leaves are compressed.
    const fences = this.fences;
    // The first leaf of which the last quad is not skipped
    let low = 0;
    let high = leaves.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const comparison = fences === undefined ?
        this.compare(leaves[middle], (sizes[middle] - 1) * 4, key, length) :
        this.compare(fences, middle * 4, key, length);
      if (comparison < threshold) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    if (low === leaves.length) {
      return { leaf: low, offset: 0 };
    }
    // The first quad in that leaf that is not skipped
    const leaf = low;
    const data = this.leafAt(leaf);
    low = 0;
    high = sizes[leaf] - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compare(data, middle * 4, key, length) < threshold) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return { leaf, offset: low };
  }

  /**
   * A cursor at the first quad, or at the end if the index is empty.
   */
  public start(): ISortedBlocksCursor {
    return { leaf: this.sizes[0] === 0 ? this.leaves.length : 0, offset: 0 };
  }

  /**
   * A cursor at the first quad that can match a pattern, which is the start of the range of its leading levels.
   * @param ids The encoded terms of the pattern.
   * @param leading The number of levels that are bound to a single term from the first one onwards without a gap.
   */
  public startMatch(ids: ArrayLike<number | undefined>, leading: number): ISortedBlocksCursor {
    return leading > 0 ? this.seekKey(<ArrayLike<number>> ids, leading, false) : this.start();
  }

  /**
   * Move the cursor to the next quad.
   * @param cursor A cursor that is not at the end.
   */
  public step(cursor: ISortedBlocksCursor): void {
    if (++cursor.offset >= this.sizes[cursor.leaf]) {
      cursor.leaf++;
      cursor.offset = 0;
    }
  }

  /**
   * The number of quads from one cursor up to another.
   * @param from The first cursor.
   * @param to A cursor at or after the first one.
   */
  public distance(from: ISortedBlocksCursor, to: ISortedBlocksCursor): number {
    if (from.leaf === to.leaf) {
      return to.offset - from.offset;
    }
    let distance = this.sizes[from.leaf] - from.offset;
    for (let leaf = from.leaf + 1; leaf < to.leaf; leaf++) {
      distance += this.sizes[leaf];
    }
    return distance + to.offset;
  }

  /**
   * Move the cursor past all quads that share their first `length` components with the quad at the cursor.
   *
   * Groups are often only a few quads long, for example when counting distinct objects, so a few quads
   * are checked one by one before falling back to a binary search.
   * @param cursor A cursor that is not at the end.
   * @param length The number of components that define the group.
   */
  public skipGroup(cursor: ISortedBlocksCursor, length: number): void {
    const start = this.leafAt(cursor.leaf);
    const startOffset = cursor.offset * 4;
    for (let probe = 0; probe < this.linearProbes; probe++) {
      this.step(cursor);
      if (cursor.leaf >= this.leaves.length) {
        return;
      }
      const data = this.leafAt(cursor.leaf);
      const offset = cursor.offset * 4;
      for (let i = 0; i < length; i++) {
        if (data[offset + i] !== start[startOffset + i]) {
          return;
        }
      }
    }
    const key = start.slice(startOffset, startOffset + length);
    this.advance(cursor, (leaf, leafOffset) => this.compare(leaf, leafOffset, key, length) <= 0);
  }

  /**
   * Move the cursor to the first quad, from the cursor onwards, whose components at the given levels
   * equal those of `ids`, or are among the candidates for that level, skipping over the quads that
   * can not match with a binary search.
   * @param cursor The cursor to move.
   * @param ids The encoded terms to match, of which only the entries at `levels` are considered.
   * @param levels The levels that must match, in ascending order.
   * @param leading The number of levels that are bound to a single term from the first one onwards without a gap.
   * @param candidates For levels with a quoted triple pattern, the quoted triples it matches.
   * @return boolean If a matching quad was found, rather than the end.
   */
  public nextMatch(
    cursor: ISortedBlocksCursor,
    ids: ArrayLike<number | undefined>,
    levels: readonly number[],
    leading: number,
    candidates?: (ISortedBlocksCandidates | undefined)[],
  ): boolean {
    const leafCount = this.leaves.length;
    for (;;) {
      if (cursor.leaf >= leafCount) {
        return false;
      }
      const data = this.leafAt(cursor.leaf);
      const offset = cursor.offset * 4;
      let mismatch = -1;
      for (const level of levels) {
        const value = data[offset + level];
        if (value !== ids[level] && (candidates?.[level] === undefined || !candidates[level].members.has(value))) {
          mismatch = level;
          break;
        }
      }
      if (mismatch < 0) {
        return true;
      }

      // The next term at this level that could match: the bound one if it comes later,
      // or the first candidate after the current one.
      const label = this.termOrder.label(data[offset + mismatch]);
      const levelCandidates = candidates?.[mismatch];
      let target: number | undefined;
      if (levelCandidates === undefined) {
        if (label < this.termOrder.label(<number> ids[mismatch])) {
          target = <number> ids[mismatch];
        }
      } else {
        target = this.nextCandidate(levelCandidates.sorted, label);
      }

      if (target !== undefined) {
        // Jump to where that term would start under the current prefix.
        const key: number[] = [];
        for (let i = 0; i < mismatch; i++) {
          key.push(data[offset + i]);
        }
        key.push(target);
        const length = mismatch + 1;
        this.advance(cursor, (leaf, leafOffset) => this.compare(leaf, leafOffset, key, length) < 0);
      } else if (mismatch < leading) {
        // Everything after this is past a prefix that the pattern fixes.
        cursor.leaf = leafCount;
        cursor.offset = 0;
        return false;
      } else {
        // The sought term is not under the current prefix, so move on to the next prefix.
        this.skipGroup(cursor, mismatch);
      }
    }
  }

  /**
   * The first of the given encodings, in term order, whose label is above the given one.
   * @param sorted Encodings in term order.
   * @param label A label.
   */
  private nextCandidate(sorted: number[], label: number): number | undefined {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.termOrder.label(sorted[middle]) <= label) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low < sorted.length ? sorted[low] : undefined;
  }

  /**
   * For each level that holds a quoted triple pattern, the quoted triples in this index that it matches.
   * @param terms Pattern terms, in the component order of this index.
   * @return The candidates per level, undefined if no level holds a quoted triple pattern,
   *         or null if some quoted triple pattern matches nothing.
   */
  protected quotedCandidates(terms: QuadPatternTerms): (ISortedBlocksCandidates | undefined)[] | undefined | null {
    if (!this.features.quotedTripleFiltering) {
      return undefined;
    }
    let candidates: (ISortedBlocksCandidates | undefined)[] | undefined;
    for (let level = 0; level < 4; level++) {
      const term = terms[level];
      if (isPatternQuoted(term)) {
        const sorted: number[] = [];
        for (const encoding of this.dictionary.findQuotedTriplesEncoded(<RDF.Quad> term)) {
          if (this.termOrder.label(encoding) !== 0) {
            sorted.push(encoding);
          }
        }
        if (sorted.length === 0) {
          return null;
        }
        sorted.sort((left, right) => this.termOrder.label(left) - this.termOrder.label(right));
        candidates ??= [];
        candidates[level] = { members: new Set(sorted), sorted };
      }
    }
    return candidates;
  }

  public set(key: EncodedQuadTerms<number>, value: boolean): boolean {
    // Only membership is stored, so the value is always true.
    void value;
    if (this.compressedBytes !== undefined) {
      // Only decompress for a quad that is new.
      if (this.getEncoded(key)) {
        return false;
      }
      this.decompress();
    }
    const termOrder = this.termOrder;
    termOrder.add(key[0]);
    termOrder.add(key[1]);
    termOrder.add(key[2]);
    termOrder.add(key[3]);

    const cursor = this.seekKey(key, 4, false);
    let leaf = cursor.leaf;
    let offset = cursor.offset;
    if (leaf < this.leaves.length && this.compare(this.leaves[leaf], offset * 4, key, 4) === 0) {
      return false;
    }
    if (leaf === this.leaves.length) {
      // After all quads, so at the end of the last leaf.
      leaf = this.leaves.length - 1;
      offset = this.sizes[leaf];
    }
    this.insertAt(leaf, offset, key);
    this.quadCount++;
    this.version++;
    return true;
  }

  private insertAt(leaf: number, offset: number, key: ArrayLike<number>): void {
    let data = this.leaves[leaf];
    let size = this.sizes[leaf];
    const capacity = this.leafCapacity;
    if (size === capacity) {
      // Split the leaf in two halves.
      const half = capacity >>> 1;
      const right = new Int32Array(capacity * 4);
      right.set(data.subarray(half * 4, size * 4));
      this.leaves.splice(leaf + 1, 0, right);
      this.sizes.splice(leaf + 1, 0, size - half);
      this.sizes[leaf] = half;
      if (offset > half) {
        leaf++;
        offset -= half;
        data = right;
      }
      size = this.sizes[leaf];
    }
    data.copyWithin((offset + 1) * 4, offset * 4, size * 4);
    data[offset * 4] = key[0];
    data[(offset * 4) + 1] = key[1];
    data[(offset * 4) + 2] = key[2];
    data[(offset * 4) + 3] = key[3];
    this.sizes[leaf] = size + 1;
  }

  public remove(key: EncodedQuadTerms<number>): boolean {
    if (this.termOrder.label(key[0]) === 0 || this.termOrder.label(key[1]) === 0 ||
      this.termOrder.label(key[2]) === 0 || this.termOrder.label(key[3]) === 0) {
      return false;
    }
    if (this.compressedBytes !== undefined) {
      // Only decompress for a quad that is present.
      if (!this.getEncoded(key)) {
        return false;
      }
      this.decompress();
    }
    const cursor = this.seekKey(key, 4, false);
    const leaf = cursor.leaf;
    if (leaf === this.leaves.length || this.compare(this.leaves[leaf], cursor.offset * 4, key, 4) !== 0) {
      return false;
    }
    const size = this.sizes[leaf];
    this.leaves[leaf].copyWithin(cursor.offset * 4, (cursor.offset + 1) * 4, size * 4);
    this.sizes[leaf] = size - 1;
    if (size === 1 && this.leaves.length > 1) {
      this.leaves.splice(leaf, 1);
      this.sizes.splice(leaf, 1);
    } else if (size === 1) {
      // The last leaf may share its buffer with leaves that were removed, which an empty index must not keep.
      this.leaves[0] = new Int32Array(this.leafCapacity * 4);
    }
    this.quadCount--;
    this.version++;
    return true;
  }

  /**
   * Add many quads at once, to the quads that are already present.
   * Nothing is removed, and quads that are already present, or occur more than once in `keys`, are only kept once.
   *
   * The quads are sorted a single time and then merged into the leaves, instead of being inserted one
   * by one, and every new term is added to the term order in a single pass as well.
   * A batch that is small compared to this index is inserted one quad at a time instead,
   * as merging would rewrite every leaf.
   * @param keys Encoded quads in the component order of this index, four entries per quad.
   * @param count The number of quads in `keys`.
   * @return number The number of quads that were not yet present.
   */
  public setAll(keys: Int32Array, count: number): number {
    this.decompress();
    const termOrder = this.termOrder;
    termOrder.addAll(keys, count * 4);
    if (count * this.mergeThreshold < this.quadCount) {
      let added = 0;
      for (let i = 0; i < count; i++) {
        const offset = i * 4;
        if (this.set(<EncodedQuadTerms<number>> <unknown> keys.subarray(offset, offset + 4), true)) {
          added++;
        }
      }
      return added;
    }

    const [ sorted, sortedCount ] = this.sortUnique(keys, count);
    return this.mergeSorted(sorted, sortedCount);
  }

  /**
   * If a batch of the given size is merged with the quads in this index, rather than inserted one by one.
   * @param count The number of quads in the batch.
   */
  public mergesBatch(count: number): boolean {
    return count * this.mergeThreshold >= this.quadCount;
  }

  /**
   * Sort a batch of quads in the order of this index, and drop duplicates, after adding their terms to the term order.
   * @param keys Encoded quads in the component order of this index, four entries per quad.
   * @param count The number of quads.
   * @return A new array with the sorted unique quads, and the number of quads in it.
   */
  public sortBatch(keys: Int32Array, count: number): [ Int32Array, number ] {
    this.termOrder.addAll(keys, count * 4);
    return this.sortUnique(keys, count);
  }

  /**
   * Add a batch of quads that is already sorted in the order of this index, without duplicates,
   * and whose terms are all in the term order.
   * @param sorted Encoded quads in the component order of this index, four entries per quad.
   * @param count The number of quads.
   * @return The number of quads that were not yet present.
   */
  public setAllSorted(sorted: Int32Array, count: number): number {
    this.decompress();
    return this.mergeSorted(sorted, count);
  }

  private mergeSorted(sorted: Int32Array, sortedCount: number): number {
    if (this.quadCount === 0) {
      return this.setSorted(sorted, sortedCount);
    }
    const merged: Int32Array[] = [];
    const mergedSizes: number[] = [];
    const capacity = this.leafCapacity;
    // Enough leaves for the case that no quad is in both.
    const spare = this.allocateLeaves(Math.ceil((this.quadCount + sortedCount) / capacity));
    let leaf = spare[0];
    let leafSize = 0;
    const push = (data: Int32Array, offset: number): void => {
      if (leafSize === capacity) {
        merged.push(leaf);
        mergedSizes.push(leafSize);
        leaf = spare[merged.length];
        leafSize = 0;
      }
      const target = leafSize * 4;
      leaf[target] = data[offset];
      leaf[target + 1] = data[offset + 1];
      leaf[target + 2] = data[offset + 2];
      leaf[target + 3] = data[offset + 3];
      leafSize++;
    };

    // Merge the sorted batch with the quads already present, skipping those that are in both.
    const cursor = this.start();
    let added = 0;
    for (let i = 0; i < sortedCount; i++) {
      const offset = i * 4;
      let comparison = 1;
      while (cursor.leaf < this.leaves.length) {
        comparison = this.compareQuads(this.leaves[cursor.leaf], cursor.offset * 4, sorted, offset);
        if (comparison >= 0) {
          break;
        }
        push(this.leaves[cursor.leaf], cursor.offset * 4);
        this.step(cursor);
      }
      if (cursor.leaf < this.leaves.length && comparison === 0) {
        continue;
      }
      push(sorted, offset);
      added++;
    }
    while (cursor.leaf < this.leaves.length) {
      push(this.leaves[cursor.leaf], cursor.offset * 4);
      this.step(cursor);
    }
    merged.push(leaf);
    mergedSizes.push(leafSize);

    this.leaves = merged;
    this.sizes = mergedSizes;
    this.quadCount += added;
    this.version++;
    return added;
  }

  /**
   * Sort encoded quads on the term order, and drop duplicates.
   *
   * If the term ranks of a quad fit in 64 bits, possibly leaving out a first component that all quads share,
   * the quads are packed into 64-bit integers that are sorted natively.
   * Otherwise, this is a least-significant-digit radix sort on term ranks, sixteen bits per pass,
   * which skips the passes in which all quads share the same digit.
   * @param keys Encoded quads, four entries per quad.
   * @param count The number of quads.
   * @return A new array with the sorted unique quads, and the number of quads in it.
   */
  protected sortUnique(keys: Int32Array, count: number): [ Int32Array, number ] {
    const termOrder = this.termOrder;
    const bits = 32 - Math.clz32(Math.max(termOrder.size - 1, 1));
    if (count > 0) {
      let sharedFirst = true;
      const first = keys[0];
      for (let offset = 4; offset < count * 4; offset += 4) {
        if (keys[offset] !== first) {
          sharedFirst = false;
          break;
        }
      }
      const skip = sharedFirst ? 1 : 0;
      if ((4 - skip) * bits <= 64) {
        return this.sortUniquePacked(keys, count, skip, bits);
      }
    }

    termOrder.makeUniform();
    const ranks = new Int32Array(count * 4);
    for (let i = 0; i < count * 4; i++) {
      ranks[i] = termOrder.rank(keys[i]);
    }
    // Ranks have more than sixteen bits here, as they would fit in packed integers otherwise.
    const digitsPerComponent = 2;

    let permutation = new Uint32Array(count);
    let buffer = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      permutation[i] = i;
    }
    const histogram = new Uint32Array(0x10000);
    for (let component = 3; component >= 0; component--) {
      for (let digit = 0; digit < digitsPerComponent; digit++) {
        const shift = digit * 16;
        histogram.fill(0);
        for (let i = 0; i < count; i++) {
          histogram[(ranks[(permutation[i] * 4) + component] >>> shift) & 0xFFFF]++;
        }
        if (count === 0 || histogram[(ranks[(permutation[0] * 4) + component] >>> shift) & 0xFFFF] === count) {
          continue;
        }
        let total = 0;
        for (let bucket = 0; bucket < 0x10000; bucket++) {
          const bucketCount = histogram[bucket];
          histogram[bucket] = total;
          total += bucketCount;
        }
        for (let i = 0; i < count; i++) {
          const index = permutation[i];
          buffer[histogram[(ranks[(index * 4) + component] >>> shift) & 0xFFFF]++] = index;
        }
        const swap = permutation;
        permutation = buffer;
        buffer = swap;
      }
    }

    const sorted = new Int32Array(count * 4);
    let sortedCount = 0;
    for (let i = 0; i < count; i++) {
      const offset = permutation[i] * 4;
      if (sortedCount > 0) {
        const last = (sortedCount - 1) * 4;
        if (sorted[last] === keys[offset] && sorted[last + 1] === keys[offset + 1] &&
          sorted[last + 2] === keys[offset + 2] && sorted[last + 3] === keys[offset + 3]) {
          continue;
        }
      }
      const target = sortedCount * 4;
      sorted[target] = keys[offset];
      sorted[target + 1] = keys[offset + 1];
      sorted[target + 2] = keys[offset + 2];
      sorted[target + 3] = keys[offset + 3];
      sortedCount++;
    }
    return [ sorted, sortedCount ];
  }

  /**
   * Sort encoded quads by packing the ranks of their components into 64-bit integers.
   * @param keys Encoded quads, four entries per quad.
   * @param count The number of quads.
   * @param skip The number of leading components that all quads share, and that are left out of the packed integers.
   * @param bits The number of bits of a rank.
   */
  protected sortUniquePacked(keys: Int32Array, count: number, skip: number, bits: number): [ Int32Array, number ] {
    const { plainRanks, quotedRanks, encodings } = this.termOrder.rankTables();
    const packed = new BigUint64Array(count);
    // The 32-bit halves of the packed integers
    const halves = new Uint32Array(packed.buffer);
    const carry = 32 - bits;
    for (let i = 0; i < count; i++) {
      let high = 0;
      let low = 0;
      for (let offset = (i * 4) + skip; offset < (i * 4) + 4; offset++) {
        const encoding = keys[offset];
        high = (high << bits) | (low >>> carry);
        low = (low << bits) | (encoding >= 0 ? plainRanks[encoding] : quotedRanks[encoding & 0x7FFFFFFF]);
      }
      halves[(i * 2) + LOW] = low;
      halves[(i * 2) + HIGH] = high;
    }
    packed.sort();

    const sorted = new Int32Array(count * 4);
    let sortedCount = 0;
    const mask = (1 << bits) - 1;
    for (let i = 0; i < count; i++) {
      let low = halves[(i * 2) + LOW];
      let high = halves[(i * 2) + HIGH];
      if (i > 0 && low === halves[(i * 2) - 2 + LOW] && high === halves[(i * 2) - 2 + HIGH]) {
        continue;
      }
      const target = sortedCount * 4;
      for (let component = 3; component >= skip; component--) {
        sorted[target + component] = encodings[low & mask];
        low = (low >>> bits) | (high << carry);
        high >>>= bits;
      }
      if (skip === 1) {
        sorted[target] = keys[0];
      }
      sortedCount++;
    }
    return [ sorted, sortedCount ];
  }

  public get(key: QuadTerms): boolean | undefined {
    const encoded = encodeOptionalTerms(<QuadPatternTerms> key, this.dictionary);
    if (!encoded || encoded.includes(undefined)) {
      return undefined;
    }
    return this.getEncoded(<EncodedQuadTerms<number>> encoded);
  }

  public getEncoded(key: EncodedQuadTerms<number>): boolean | undefined {
    if (this.termOrder.label(key[0]) === 0 || this.termOrder.label(key[1]) === 0 ||
      this.termOrder.label(key[2]) === 0 || this.termOrder.label(key[3]) === 0) {
      return undefined;
    }
    const cursor = this.seekKey(key, 4, false);
    return cursor.leaf < this.leaves.length && this.compare(this.leafAt(cursor.leaf), cursor.offset * 4, key, 4) === 0 ?
      true :
      undefined;
  }

  public* find(terms: QuadPatternTerms): IterableIterator<QuadTerms> {
    const ids = encodeOptionalTerms(terms, this.dictionary);
    if (!ids) {
      return;
    }
    const dictionary = this.dictionary;
    // Quoted triple patterns are not the terms that are found, so those are decoded like variables.
    const [ term0, term1, term2, term3 ] = terms.map((term, level) => ids[level] === undefined ? undefined : term);
    for (const quad of this.findEncoded(<EncodedQuadTerms<number | undefined>> ids, terms)) {
      yield [
        term0 ?? dictionary.decode(quad[0]),
        term1 ?? dictionary.decode(quad[1]),
        term2 ?? dictionary.decode(quad[2]),
        term3 ?? dictionary.decode(quad[3]),
      ];
    }
  }

  public findEncoded(
    ids: EncodedQuadTerms<number | undefined>,
    terms: QuadPatternTerms,
  ): IterableIterator<EncodedQuadTerms<number>> {
    const candidates = this.quotedCandidates(terms);
    if (candidates === null) {
      return <IterableIterator<EncodedQuadTerms<number>>> EMPTY_QUAD_ITERATOR;
    }
    if (candidates !== undefined) {
      // A quoted triple pattern is matched on its candidates, whatever encoding it was given.
      ids = <EncodedQuadTerms<number | undefined>> ids
        .map((id, level) => candidates[level] === undefined ? id : undefined);
    }
    if (ids[0] !== undefined && ids[1] !== undefined && ids[2] !== undefined && ids[3] !== undefined) {
      return this.getEncoded(<EncodedQuadTerms<number>> ids) ?
        new RdfStoreIndexSingleQuadIterator<number>(<EncodedQuadTerms<number>> ids) :
        <IterableIterator<EncodedQuadTerms<number>>> EMPTY_QUAD_ITERATOR;
    }
    for (let i = 0; i < 4; i++) {
      if (ids[i] !== undefined && this.termOrder.label(ids[i]!) === 0) {
        return <IterableIterator<EncodedQuadTerms<number>>> EMPTY_QUAD_ITERATOR;
      }
    }
    let levelMask = 0;
    for (let i = 0; i < 4; i++) {
      if (ids[i] !== undefined || candidates?.[i] !== undefined) {
        levelMask |= 1 << i;
      }
    }
    const levels = COMPONENT_INDEXES_BY_MASK[levelMask];
    const leading = RdfStoreIndexSortedBlocks.leadingLevels(levels, candidates);
    return new RdfStoreIndexSortedBlocksIterator(this, ids, levels, leading, candidates);
  }

  public count(terms: QuadPatternTerms): number {
    const ids = encodeOptionalTerms(terms, this.dictionary);
    if (!ids) {
      return 0;
    }
    const candidates = this.quotedCandidates(terms);
    if (candidates === null) {
      return 0;
    }
    const levels: number[] = [];
    for (let i = 0; i < 4; i++) {
      if (ids[i] !== undefined) {
        if (this.termOrder.label(ids[i]!) === 0) {
          return 0;
        }
        levels.push(i);
      } else if (candidates?.[i] !== undefined) {
        levels.push(i);
      }
    }
    if (levels.length === 0) {
      return this.quadCount;
    }
    return this.countGroups(ids, levels, levels.at(-1)! + 1, candidates);
  }

  /**
   * Count the quads matching `ids` at `levels`, by jumping over each run of matches that share the
   * first `groupLength` components rather than visiting them.
   * @param ids The encoded terms to match.
   * @param levels The levels that must match, in ascending order.
   * @param groupLength A prefix length at which all quads of a group either match or do not.
   * @param candidates For levels with a quoted triple pattern, the quoted triples it matches.
   */
  private countGroups(
    ids: ArrayLike<number | undefined>,
    levels: readonly number[],
    groupLength: number,
    candidates?: (ISortedBlocksCandidates | undefined)[],
  ): number {
    const leading = RdfStoreIndexSortedBlocks.leadingLevels(levels, candidates);
    const cursor = this.startMatch(ids, leading);
    let count = 0;
    while (this.nextMatch(cursor, ids, levels, leading, candidates)) {
      const from = { leaf: cursor.leaf, offset: cursor.offset };
      this.skipGroup(cursor, groupLength);
      count += this.distance(from, cursor);
    }
    return count;
  }

  /**
   * The number of levels that are bound to a single term from the first one onwards without a gap.
   * @param levels Bound levels in ascending order.
   * @param candidates For levels with a quoted triple pattern, the quoted triples it matches.
   */
  public static leadingLevels(levels: readonly number[], candidates?: (ISortedBlocksCandidates | undefined)[]): number {
    let leading = 0;
    while (leading < levels.length && levels[leading] === leading && candidates?.[leading] === undefined) {
      leading++;
    }
    return leading;
  }

  private static filterLevels(endDepth: number, filterTerms?: (number | undefined)[]): number[] {
    const levels: number[] = [];
    if (filterTerms) {
      for (let i = 0; i < endDepth; i++) {
        if (filterTerms[i] !== undefined) {
          levels.push(i);
        }
      }
    }
    return levels;
  }

  public* findTerms(matchTerms: boolean[], filterTerms?: (number | undefined)[]): IterableIterator<number[]> {
    const endDepth = computeEndDepth(matchTerms, filterTerms);
    const levels = RdfStoreIndexSortedBlocks.filterLevels(endDepth, filterTerms);
    for (const level of levels) {
      if (this.termOrder.label(filterTerms![level]!) === 0) {
        return;
      }
    }
    const leading = RdfStoreIndexSortedBlocks.leadingLevels(levels);
    const length = matchTerms.length;
    const ids = filterTerms ?? [];
    let cursor = this.startMatch(ids, leading);
    while (this.nextMatch(cursor, ids, levels, leading)) {
      const data = this.leafAt(cursor.leaf);
      const offset = cursor.offset * 4;
      const result: number[] = [];
      for (let i = 0; i < length; i++) {
        if (matchTerms[i]) {
          result.push(data[offset + i]);
        }
      }
      const key = data.slice(offset, offset + length);
      const version = this.version;
      yield result;
      if (this.version === version) {
        this.skipGroup(cursor, length);
      } else {
        cursor = this.seekKey(key, length, true);
      }
    }
  }

  public countTerms(matchTerms: boolean[], filterTerms?: (number | undefined)[]): number {
    return this.countTermsCached(false, matchTerms, filterTerms);
  }

  public countDistinctTerms(matchTerms: boolean[], filterTerms?: (number | undefined)[]): number {
    return this.countTermsCached(true, matchTerms, filterTerms);
  }

  public* findDistinctTerms(matchTerms: boolean[], filterTerms?: (number | undefined)[]): IterableIterator<number[]> {
    const level = RdfStoreIndexSortedBlocks.singleMatchedLevel(matchTerms);
    if (level === undefined) {
      yield* filterDistinctEncodedTerms(this.findTerms(matchTerms, filterTerms));
      return;
    }
    for (const encoding of this.findDistinctEncodings(level, matchTerms, filterTerms)) {
      yield [ encoding ];
    }
  }

  /**
   * If two quads have the same first `length` components.
   * @param data The leaf of the first quad.
   * @param offset The offset of the first quad.
   * @param other The leaf or key of the second quad.
   * @param otherOffset The offset of the second quad.
   * @param length The number of components to compare.
   */
  private static equalPrefix(
    data: ArrayLike<number>,
    offset: number,
    other: ArrayLike<number>,
    otherOffset: number,
    length: number,
  ): boolean {
    for (let i = 0; i < length; i++) {
      if (data[offset + i] !== other[otherOffset + i]) {
        return false;
      }
    }
    return true;
  }

  /**
   * The only level that the given match terms match, if they match exactly one.
   * @param matchTerms An array of booleans indicating which terms to match.
   */
  private static singleMatchedLevel(matchTerms: boolean[]): number | undefined {
    const level = matchTerms.indexOf(true);
    return level >= 0 && !matchTerms.includes(true, level + 1) ? level : undefined;
  }

  /**
   * The distinct encodings at one level of the quads that match the filters, in order of first occurrence.
   * @param level The level to read.
   * @param matchTerms An array of booleans indicating which terms to match, of which only `level` is true.
   * @param filterTerms Encoded terms to filter by, ordered in the component order of this index.
   */
  private findDistinctEncodings(level: number, matchTerms: boolean[], filterTerms?: (number | undefined)[]): number[] {
    const endDepth = computeEndDepth(matchTerms, filterTerms);
    const levels = RdfStoreIndexSortedBlocks.filterLevels(endDepth, filterTerms);
    for (const filterLevel of levels) {
      if (this.termOrder.label(filterTerms![filterLevel]!) === 0) {
        return [];
      }
    }
    const leading = RdfStoreIndexSortedBlocks.leadingLevels(levels);
    const ids = filterTerms ?? [];
    const seen = new EncodingSet();
    const encodings: number[] = [];
    if (leading === levels.length) {
      // The filters bind a prefix, so the matching quads form one range.
      // The first `leading` filter terms are all defined.
      const prefix = <number[]> ids;
      const cursor = this.seekKey(prefix, leading, false);
      const end = this.seekKey(prefix, leading, true);
      const groupLength = level + 1;
      let previous: number | undefined;
      while (cursor.leaf < end.leaf || (cursor.leaf === end.leaf && cursor.offset < end.offset)) {
        const data = this.leafAt(cursor.leaf);
        const from = cursor.offset * 4;
        const to = (cursor.leaf === end.leaf ? end.offset : this.sizes[cursor.leaf]) * 4;
        if (RdfStoreIndexSortedBlocks.equalPrefix(data, from, data, to - 4, groupLength)) {
          // The rest of the leaf is one group of quads that share their components up to the level.
          // Such a group can span many leaves, so it is searched past instead of read.
          const encoding = data[from + level];
          if (encoding !== previous) {
            previous = encoding;
            if (seen.add(encoding)) {
              encodings.push(encoding);
            }
          }
          this.advance(
            cursor,
            (leaf, offset) => RdfStoreIndexSortedBlocks.equalPrefix(leaf, offset, data, from, groupLength),
          );
          continue;
        }
        for (let offset = from + level; offset < to; offset += 4) {
          const encoding = data[offset];
          // Neighbouring quads often share the encoding, which is cheaper to check than the set.
          if (encoding !== previous) {
            previous = encoding;
            if (seen.add(encoding)) {
              encodings.push(encoding);
            }
          }
        }
        cursor.leaf++;
        cursor.offset = 0;
      }
    } else {
      const cursor = this.startMatch(ids, leading);
      while (this.nextMatch(cursor, ids, levels, leading)) {
        const encoding = this.leafAt(cursor.leaf)[cursor.offset * 4 + level];
        if (seen.add(encoding)) {
          encodings.push(encoding);
        }
        this.skipGroup(cursor, level + 1);
      }
    }
    return encodings;
  }

  private countTermsCached(distinct: boolean, matchTerms: boolean[], filterTerms?: (number | undefined)[]): number {
    if (this.termCountsVersion !== this.version) {
      this.termCounts.clear();
      this.termCountsVersion = this.version;
    }
    const cacheKey = `${distinct}|${matchTerms.join(',')}|${filterTerms?.join(',') ?? ''}`;
    let count = this.termCounts.get(cacheKey);
    if (count === undefined) {
      count = distinct ?
        this.countDistinctTermsUncached(matchTerms, filterTerms) :
        this.countTermsUncached(matchTerms, filterTerms);
      this.termCounts.set(cacheKey, count);
    }
    return count;
  }

  private countDistinctTermsUncached(matchTerms: boolean[], filterTerms?: (number | undefined)[]): number {
    const level = RdfStoreIndexSortedBlocks.singleMatchedLevel(matchTerms);
    return level === undefined ?
      countDistinctEncodedTerms(this.findTerms(matchTerms, filterTerms)) :
      this.findDistinctEncodings(level, matchTerms, filterTerms).length;
  }

  private countTermsUncached(matchTerms: boolean[], filterTerms?: (number | undefined)[]): number {
    const endDepth = computeEndDepth(matchTerms, filterTerms);
    const levels = RdfStoreIndexSortedBlocks.filterLevels(endDepth, filterTerms);
    for (const level of levels) {
      if (this.termOrder.label(filterTerms![level]!) === 0) {
        return 0;
      }
    }
    const leading = RdfStoreIndexSortedBlocks.leadingLevels(levels);
    const length = matchTerms.length;
    const ids = filterTerms ?? [];
    const cursor = this.startMatch(ids, leading);
    let count = 0;
    while (this.nextMatch(cursor, ids, levels, leading)) {
      count++;
      this.skipGroup(cursor, length);
    }
    return count;
  }
}
