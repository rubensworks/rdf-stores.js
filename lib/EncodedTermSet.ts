import { BigSet } from 'big-collections';

/**
 * The number of indexes a set must hold before they move to a bitset.
 */
const MIN_BITSET_INDEXES = 4096;
/**
 * The largest number of bits that a bitset may take per index it holds, which is 8 bytes.
 * A Set takes about 21 bytes per entry.
 */
const MAX_BITS_PER_INDEX = 64;
/**
 * The bound on the indexes that a bitset holds, so that bitwise operations on them stay within 32 bits.
 */
const MAX_INDEX = 2 ** 31;

/**
 * If the given encoded term is an integer that a bitset can hold.
 * @param term An encoded term.
 */
function isIndex(term: unknown): term is number {
  return typeof term === 'number' && Number.isInteger(term) && term >= 0 && term < MAX_INDEX;
}

/**
 * A bitset of indexes, kept in an object of its own so that iterators keep reading it when it grows.
 */
interface IBitset {
  words: Uint32Array;
  size: number;
}

/**
 * A set of encoded terms that can go beyond the limit of 2^24 entries of a JavaScript Set.
 *
 * Non-negative integer encodings, such as those of numeric term dictionaries,
 * move to a bitset once there are enough of them close together, as that takes far less memory than a Set.
 * Other encodings are kept in a {@link BigSet}.
 *
 * Without a bitset, terms are produced in insertion order.
 * With a bitset, the terms in the bitset are produced first, in ascending order.
 */
export class EncodedTermSet<TE> implements Iterable<TE> {
  private readonly termsOutsideBitset: BigSet<TE>;
  private bitset: IBitset | undefined;
  // While there is no bitset: the number of indexes, and the largest one.
  private indexCount = 0;
  private largestIndex = -1;

  /**
   * @param maxChunkSize The number of terms outside the bitset after which a next Set is started.
   */
  public constructor(maxChunkSize?: number) {
    this.termsOutsideBitset = new BigSet(undefined, maxChunkSize);
  }

  /**
   * The number of terms in this set.
   */
  public get size(): number {
    return (this.bitset?.size ?? 0) + this.termsOutsideBitset.size;
  }

  /**
   * Add a term to this set.
   * @param term An encoded term.
   */
  public add(term: TE): void {
    const bitset = this.bitset;
    if (bitset && isIndex(term) && (term < bitset.words.length * 32 || this.grow(bitset, term))) {
      const word = term >>> 5;
      const mask = 1 << (term & 31);
      const value = bitset.words[word];
      if ((value & mask) === 0) {
        bitset.words[word] = value | mask;
        bitset.size++;
      }
      return;
    }
    // Checked apart from adding, as reading the size of a BigSet twice is slower than looking the term up again.
    if (this.termsOutsideBitset.has(term)) {
      return;
    }
    this.termsOutsideBitset.add(term);
    if (!bitset && isIndex(term)) {
      this.indexCount++;
      this.largestIndex = Math.max(this.largestIndex, term);
      if (this.indexCount >= MIN_BITSET_INDEXES && this.largestIndex < this.indexCount * MAX_BITS_PER_INDEX) {
        this.bitset = { words: new Uint32Array(Math.ceil((this.largestIndex + 1) / 32)), size: 0 };
        this.moveIndexesToBitset(this.bitset);
      }
    }
  }

  /**
   * Remove a term from this set.
   * @param term An encoded term.
   * @return boolean If the term was present.
   */
  public delete(term: TE): boolean {
    const bitset = this.bitset;
    if (bitset && isIndex(term) && term < bitset.words.length * 32) {
      const word = term >>> 5;
      const mask = 1 << (term & 31);
      const value = bitset.words[word];
      if ((value & mask) === 0) {
        return false;
      }
      bitset.words[word] = value & ~mask;
      bitset.size--;
      return true;
    }
    const deleted = this.termsOutsideBitset.delete(term);
    if (deleted && !bitset && isIndex(term)) {
      this.indexCount--;
    }
    return deleted;
  }

  /**
   * Iterate over the terms, those in the bitset first.
   * @return Iterator An iterator that ends the iteration of the {@link BigSet} when it is closed.
   */
  public [Symbol.iterator](): Iterator<TE> {
    const termIterator = this.termsOutsideBitset.values();
    return this.bitset ? new EncodedTermSetIterator(this.bitset, termIterator) : termIterator;
  }

  /**
   * Grow the bitset so that it can hold the given index, unless that would take too many bits per index.
   * @param bitset The bitset.
   * @param index An index beyond the bitset.
   * @return boolean If the bitset was grown.
   */
  private grow(bitset: IBitset, index: number): boolean {
    if (index >= (bitset.size + 1) * MAX_BITS_PER_INDEX) {
      return false;
    }
    const words = new Uint32Array(Math.max(Math.ceil((index + 1) / 32), Math.ceil(bitset.words.length * 1.5)));
    words.set(bitset.words);
    bitset.words = words;
    this.moveIndexesToBitset(bitset);
    return true;
  }

  /**
   * Move the indexes outside the bitset that it can hold to the bitset.
   * @param bitset The bitset.
   */
  private moveIndexesToBitset(bitset: IBitset): void {
    // eslint-disable-next-line unicorn/no-array-for-each -- A BigSet is not an array.
    this.termsOutsideBitset.forEach((term) => {
      if (isIndex(term) && term < bitset.words.length * 32) {
        this.termsOutsideBitset.delete(term);
        bitset.words[term >>> 5] |= 1 << (term & 31);
        bitset.size++;
      }
    });
  }
}

/**
 * Produces the terms of a bitset and then those outside of it.
 */
class EncodedTermSetIterator<TE> implements Iterator<TE> {
  private bitset: IBitset | undefined;
  private readonly termIteratorOutsideBitset: Generator<TE, void, unknown>;
  private word = -1;
  private value = 0;

  /**
   * @param bitset The bitset to produce the terms of first.
   * @param termIteratorOutsideBitset The iterator of the terms outside the bitset, to produce next.
   */
  public constructor(bitset: IBitset, termIteratorOutsideBitset: Generator<TE, void, unknown>) {
    this.bitset = bitset;
    this.termIteratorOutsideBitset = termIteratorOutsideBitset;
  }

  public next(): IteratorResult<TE> {
    // The words are read again on every call, so that indexes added while iterating are also produced.
    if (this.bitset) {
      const words = this.bitset.words;
      while (this.value === 0 && this.word < words.length - 1) {
        this.value = words[++this.word];
      }
      if (this.value !== 0) {
        const lowest = this.value & -this.value;
        this.value ^= lowest;
        return { value: <TE> <unknown> (this.word * 32 + 31 - Math.clz32(lowest)), done: false };
      }
    }
    return this.termIteratorOutsideBitset.next();
  }

  /**
   * End this iteration, which releases the chunk of the {@link BigSet} that it is within.
   * @return IteratorResult A result that is done.
   */
  public return(): IteratorResult<TE> {
    this.bitset = undefined;
    return this.termIteratorOutsideBitset.return();
  }
}
