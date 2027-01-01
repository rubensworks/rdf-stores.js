import { PassThrough, Readable } from 'node:stream';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string';
import type { QuadTermName } from 'rdf-terms';
import 'jest-rdf';
import type { ITermDictionary } from '../../lib/dictionary/ITermDictionary';
import { TermDictionaryNumberRecordFullTerms } from '../../lib/dictionary/TermDictionaryNumberRecordFullTerms';
import { TermDictionaryQuotedIndexed } from '../../lib/dictionary/TermDictionaryQuotedIndexed';
import { RdfStoreIndexNestedMap } from '../../lib/index/RdfStoreIndexNestedMap';
import { RdfStoreIndexNestedMapQuoted } from '../../lib/index/RdfStoreIndexNestedMapQuoted';
import { RdfStoreIndexSortedBlocks } from '../../lib/index/RdfStoreIndexSortedBlocks';
import type { EncodedQuadTerms, QuadPatternTerms } from '../../lib/PatternTerm';
import { RdfStore } from '../../lib/RdfStore';
import { defaultTermComparator, TermOrder } from '../../lib/TermOrder';

const DF = new DataFactory();
const BF = new BindingsFactory(DF);
const V = DF.variable.bind(DF);

/**
 * A small deterministic pseudo-random generator, so that failures reproduce.
 * @param seed The seed.
 */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7FFFFFFF;
    return state / 0x7FFFFFFF;
  };
}

describe('RdfStoreIndexSortedBlocks', () => {
  let dictionary: ITermDictionary<number>;
  let index: RdfStoreIndexSortedBlocks;
  let reference: RdfStoreIndexNestedMap<number, boolean>;
  let next: () => number;
  let terms: RDF.Term[];

  function options(): any {
    return { indexCombinations: [], indexConstructor: undefined, dictionary, dataFactory: DF };
  }

  function randomQuad(): EncodedQuadTerms<number> {
    return [
      dictionary.encode(terms[Math.floor(next() * 40)]),
      dictionary.encode(terms[Math.floor(next() * 8)]),
      dictionary.encode(terms[Math.floor(next() * terms.length)]),
      dictionary.encode(terms[Math.floor(next() * 3)]),
    ];
  }

  function compareQuads(left: number[], right: number[]): number {
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) {
        return defaultTermComparator(dictionary.decode(left[i]), dictionary.decode(right[i])) || left[i] - right[i];
      }
    }
    return 0;
  }

  function sorted(quads: number[][]): number[][] {
    return [ ...quads ].sort(compareQuads);
  }

  function unique(quads: number[][]): number[][] {
    return quads.filter((quad, i) => i === 0 || compareQuads(quad, quads[i - 1]) !== 0);
  }

  function randomPattern(): [ EncodedQuadTerms<number | undefined>, QuadPatternTerms ] {
    const pick = randomQuad();
    const ids = <EncodedQuadTerms<number | undefined>> pick.map(id => next() < 0.5 ? id : undefined);
    const patternTerms = <QuadPatternTerms> ids.map(id => id === undefined ? undefined : dictionary.decode(id));
    return [ ids, patternTerms ];
  }

  function checkAgainstReference(): void {
    expect(index.size).toBe(reference.count([ undefined, undefined, undefined, undefined ]));
    const all = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> [ undefined ]) ];
    expect(all).toEqual(sorted(all));
    for (let i = 0; i < 60; i++) {
      const [ ids, patternTerms ] = randomPattern();
      const actual = [ ...index.findEncoded(ids, patternTerms) ];
      expect(actual).toEqual(sorted([ ...reference.findEncoded(ids, patternTerms) ]));
      expect(index.count(patternTerms)).toBe(actual.length);
      expect([ ...index.find(patternTerms) ].map(quad => quad.map(term => dictionary.encode(term))))
        .toEqual(actual);
    }
    for (let i = 0; i < 40; i++) {
      const length = 1 + Math.floor(next() * 4);
      const matchTerms = Array.from({ length }, () => next() < 0.7);
      const [ filters ] = randomPattern();
      const filterTerms = next() < 0.5 ? filters : undefined;
      const actual = [ ...index.findTerms(matchTerms, filterTerms) ];
      const expected = [ ...reference.findTerms(matchTerms, filterTerms) ];
      if (matchTerms.includes(false)) {
        // Distinctness is only guaranteed when all terms are matched, and the store deduplicates otherwise.
        expect(unique(sorted(actual))).toEqual(unique(sorted(expected)));
      } else {
        expect(actual).toEqual(sorted(expected));
      }
      // The store only counts on the index when every unmatched level is pinned by a filter.
      if (matchTerms.every((matched, level) => matched || filterTerms?.[level] !== undefined)) {
        expect(index.countTerms(matchTerms, filterTerms)).toBe(reference.countTerms(matchTerms, filterTerms));
      }
    }
  }

  beforeEach(() => {
    dictionary = new TermDictionaryQuotedIndexed(new TermDictionaryNumberRecordFullTerms());
    index = new RdfStoreIndexSortedBlocks(options());
    reference = new RdfStoreIndexNestedMap(options());
    next = random(42);
    terms = [];
    for (let i = 0; i < 300; i++) {
      terms.push(i % 3 === 0 ? DF.literal(`${i}`) : DF.namedNode(`ex:${(i * 7919) % 1000}`));
    }
    const quoted = DF.quad(DF.namedNode('ex:s'), DF.namedNode('ex:p'), DF.literal('o'));
    terms.push(DF.defaultGraph(), DF.blankNode('b'), quoted);
  });

  it('matches a nested-map index under inserts and removals one by one', () => {
    const inserted: EncodedQuadTerms<number>[] = [];
    for (let i = 0; i < 6000; i++) {
      const quad = randomQuad();
      expect(index.set(quad, true)).toBe(reference.set(quad, true));
      inserted.push(quad);
    }
    expect(index.leaves.length).toBeGreaterThan(8);
    checkAgainstReference();
    for (let i = 0; i < 5000; i++) {
      const quad = inserted[Math.floor(next() * inserted.length)];
      expect(index.remove(quad)).toBe(reference.remove(quad));
      expect(index.getEncoded(quad)).toBe(reference.getEncoded(quad));
    }
    checkAgainstReference();
  });

  it('matches a nested-map index under batch inserts', () => {
    for (const batchSize of [ 5000, 3000, 10, 4000 ]) {
      const batch = new Int32Array(batchSize * 4);
      let expectedAdded = 0;
      for (let i = 0; i < batchSize; i++) {
        const quad = randomQuad();
        batch.set(quad, i * 4);
        if (reference.set(quad, true)) {
          expectedAdded++;
        }
      }
      expect(index.setAll(batch, batchSize)).toBe(expectedAdded);
    }
    checkAgainstReference();
  });

  it('keeps the leaves of a batch, which share buffers, apart under later changes', () => {
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4 });
    const batch = (size: number): Int32Array => {
      const quads = new Int32Array(size * 4);
      for (let i = 0; i < size; i++) {
        const quad = randomQuad();
        quads.set(quad, i * 4);
        reference.set(quad, true);
      }
      return quads;
    };
    index.setAll(batch(1000), 1000);
    expect(index.leaves.length).toBeGreaterThan(100);
    expect(index.leaves.every(leaf => leaf.buffer === index.leaves[0].buffer)).toBe(true);

    // Inserts shift quads within leaves and split full ones, and removals empty some leaves.
    const inserted: EncodedQuadTerms<number>[] = [];
    for (let i = 0; i < 600; i++) {
      const quad = randomQuad();
      expect(index.set(quad, true)).toBe(reference.set(quad, true));
      inserted.push(quad);
    }
    for (let i = 0; i < 1200; i++) {
      const quad = i % 2 === 0 ? inserted[Math.floor(next() * inserted.length)] : randomQuad();
      expect(index.remove(quad)).toBe(reference.remove(quad));
    }
    checkAgainstReference();

    // A large batch moves all quads into new leaves.
    index.setAll(batch(800), 800);
    expect(index.leaves.every(leaf => leaf.buffer === index.leaves[0].buffer)).toBe(true);
    checkAgainstReference();
  });

  it('does not keep the buffer of a batch once all its quads are removed', () => {
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4 });
    const quads = Array.from({ length: 500 }, () => randomQuad());
    index.setAll(Int32Array.from(quads.flat()), quads.length);
    expect(index.leaves[0].buffer.byteLength).toBeGreaterThan(64);
    for (const quad of quads) {
      index.remove(quad);
    }
    expect(index.size).toBe(0);
    expect(index.leaves).toHaveLength(1);
    expect(index.leaves[0].buffer.byteLength).toBe(64);
    expect(index.set(quads[0], true)).toBe(true);
    expect([ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ]).toEqual([ quads[0] ]);
  });

  it('allocates the leaves of a batch in buffers of a bounded size', () => {
    // Leaves of 64 bytes, of which 131072 fill a buffer of 8 MiB.
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4 });
    const leaves: Int32Array[] = (<any> index).allocateLeaves(131_075);
    expect(leaves).toHaveLength(131_075);
    expect(leaves.every(leaf => leaf.length === 16)).toBe(true);
    expect(leaves[0].buffer.byteLength).toBe(8 * 1024 * 1024);
    expect(leaves[131_071].buffer).toBe(leaves[0].buffer);
    expect(leaves[131_071].byteOffset).toBe((8 * 1024 * 1024) - 64);
    expect(leaves[131_072].buffer).not.toBe(leaves[0].buffer);
    expect(leaves[131_072].buffer.byteLength).toBe(3 * 64);

    // Leaves larger than a buffer each get one of their own.
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 1 << 20 });
    const large: Int32Array[] = (<any> index).allocateLeaves(2);
    expect(large.map(leaf => leaf.buffer.byteLength)).toEqual([ 16 << 20, 16 << 20 ]);
    expect(large[0].buffer).not.toBe(large[1].buffer);
  });

  it('seeks keys like a linear scan', () => {
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4 });
    for (let i = 0; i < 400; i++) {
      index.set(randomQuad(), true);
    }
    const all = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> [ undefined ]) ];
    const position = (cursor: { leaf: number; offset: number }): number => index.distance(index.start(), cursor);
    const keys = [ ...Array.from({ length: 60 }, () => randomQuad()), all[0], all.at(-1)!, [ -1, -1, -1, -1 ]];
    for (const key of keys) {
      for (let length = 1; length <= 4; length++) {
        for (const after of [ false, true ]) {
          const compare = (quad: number[]): number => index.compare(Int32Array.from(quad), 0, key, length);
          let expected = all.findIndex(quad => after ? compare(quad) > 0 : compare(quad) >= 0);
          if (expected < 0) {
            expected = all.length;
          }
          expect(position(index.seekKey(key, length, after))).toBe(expected);
        }
      }
    }
  });

  it('finds the distinct terms at one level like a scan, also of groups that span leaves', () => {
    // Tiny leaves make the groups of the few distinct terms at the first levels span several leaves.
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4 });
    for (let i = 0; i < 400; i++) {
      index.set(randomQuad(), true);
    }
    const all = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> [ undefined ]) ];
    for (const quad of [ all[0], all[123], all.at(-1)! ]) {
      for (let prefix = 0; prefix < 4; prefix++) {
        const filterTerms = prefix === 0 ? undefined : quad.map((id, level) => level < prefix ? id : undefined);
        for (let level = 0; level < 4; level++) {
          const matchTerms = [ 0, 1, 2, 3 ].map(other => other === level);
          const expected: number[] = [];
          for (const other of all) {
            if (other.slice(0, prefix).every((id, i) => id === quad[i]) && !expected.includes(other[level])) {
              expected.push(other[level]);
            }
          }
          expect([ ...index.findDistinctTerms(matchTerms, filterTerms) ].map(([ id ]) => id)).toEqual(expected);
        }
      }
    }
  });

  it('searches past the leaves that hold a single group when finding distinct terms', () => {
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4 });
    for (let i = 0; i < 400; i++) {
      index.set(randomQuad(), true);
    }
    const all = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> [ undefined ]) ];
    const advance = jest.spyOn(index, 'advance');
    expect([ ...index.findDistinctTerms([ true, false, false, false ]) ])
      .toHaveLength(new Set(all.map(([ id ]) => id)).size);
    expect(advance).toHaveBeenCalledWith(expect.anything(), expect.any(Function));
  });

  it('seeks to the end of an empty index', () => {
    expect(index.seekKey([ 1, 2, 3, 4 ], 2, false)).toEqual({ leaf: index.leaves.length, offset: 0 });
  });

  it('matches a nested-map index with other tuning options', () => {
    // Tiny leaves split and empty constantly, and without probes every group is skipped by searching.
    index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4, mergeThreshold: 2, linearProbes: 0 });
    const inserted: EncodedQuadTerms<number>[] = [];
    for (let i = 0; i < 1000; i++) {
      const quad = randomQuad();
      expect(index.set(quad, true)).toBe(reference.set(quad, true));
      inserted.push(quad);
    }
    for (const batchSize of [ 600, 100 ]) {
      const batch = new Int32Array(batchSize * 4);
      let expectedAdded = 0;
      for (let i = 0; i < batchSize; i++) {
        const quad = randomQuad();
        batch.set(quad, i * 4);
        if (reference.set(quad, true)) {
          expectedAdded++;
        }
      }
      expect(index.setAll(batch, batchSize)).toBe(expectedAdded);
    }
    expect(index.leaves.length).toBeGreaterThan(100);
    expect(Math.max(...index.sizes)).toBeLessThanOrEqual(4);
    for (let i = 0; i < 800; i++) {
      const quad = inserted[Math.floor(next() * inserted.length)];
      expect(index.remove(quad)).toBe(reference.remove(quad));
    }
    checkAgainstReference();
  });

  describe('compressed', () => {
    function fill(count: number): EncodedQuadTerms<number>[] {
      const quads = Array.from({ length: count }, () => randomQuad());
      for (const quad of quads) {
        index.set(quad, true);
        reference.set(quad, true);
      }
      return quads;
    }

    it('matches a nested-map index', () => {
      fill(3000);
      index.compress();
      expect(index.compressed).toBe(true);
      expect(index.sizes.every(size => size <= 128)).toBe(true);
      checkAgainstReference();
    });

    it('matches a nested-map index with leaves of other sizes', () => {
      for (const compressedLeafCapacity of [ 1, 3, 1024 ]) {
        index = new RdfStoreIndexSortedBlocks(options(), { compressedLeafCapacity });
        reference = new RdfStoreIndexNestedMap(options());
        fill(1500);
        index.compress();
        checkAgainstReference();
      }
    });

    it('evicts decoded leaves when its cache is full', () => {
      // A cache of a single leaf.
      index = new RdfStoreIndexSortedBlocks(options(), { leafCapacity: 4, compressedLeafCapacity: 1 << 16 });
      fill(500);
      index.compress();
      checkAgainstReference();
    });

    it('stays empty', () => {
      index.compress();
      expect(index.compressed).toBe(true);
      expect(index.size).toBe(0);
      expect([ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ]).toEqual([]);
      expect(index.set(randomQuad(), true)).toBe(true);
      expect(index.compressed).toBe(false);
      expect(index.size).toBe(1);
    });

    it('does nothing when compressed twice', () => {
      fill(300);
      index.compress();
      const version = index.version;
      index.compress();
      expect(index.version).toBe(version);
      checkAgainstReference();
    });

    it('decompresses when a quad is added or removed', () => {
      const quads = fill(1000);
      index.compress();
      // Quads that are already there, or not there, do not change the index.
      expect(index.set(quads[0], true)).toBe(false);
      expect(index.remove([ quads[0][0], quads[0][1], quads[0][2], dictionary.encode(DF.namedNode('ex:none')) ]))
        .toBe(false);
      const absent = quads
        .map((quad, i): EncodedQuadTerms<number> => [ quad[0], quad[1], quads[(i + 1) % quads.length][2], quad[3] ])
        .find(quad => !index.getEncoded(quad));
      expect(index.remove(absent!)).toBe(false);
      expect(index.compressed).toBe(true);

      const quad = randomQuad();
      expect(index.set(quad, true)).toBe(reference.set(quad, true));
      index.compress();
      expect(index.remove(quads[1])).toBe(reference.remove(quads[1]));
      expect(index.compressed).toBe(false);
      checkAgainstReference();

      index.compress();
      const batch = new Int32Array(200 * 4);
      for (let i = 0; i < 200; i++) {
        const added = randomQuad();
        batch.set(added, i * 4);
        reference.set(added, true);
      }
      index.setAll(batch, 200);
      expect(index.compressed).toBe(false);
      expect(Math.max(...index.sizes)).toBeLessThanOrEqual(512);
      checkAgainstReference();
    });

    it('lets an iterator continue where it was', () => {
      fill(2000);
      const expected = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ];
      const iterator = index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []);
      const actual = [];
      for (let i = 0; i < 700; i++) {
        actual.push(iterator.next().value);
      }
      index.compress();
      for (const quad of iterator) {
        actual.push(quad);
      }
      expect(actual).toEqual(expected);
    });

    it('encodes and decodes quads with large and negative encodings', () => {
      const quads = Int32Array.from([
        [ 0, 0, 0, 0 ],
        [ 0, 0, 0, 127 ],
        [ 0, 0, 128, 1 << 14 ],
        [ 0, 1 << 21, 1 << 28, 0x7FFFFFFF ],
        [ -1, -5, 0x7FFFFFFF, -0x80000000 ],
        [ -1, -5, 0x7FFFFFFF, -0x80000000 ],
      ].flat());
      const encoded = RdfStoreIndexSortedBlocks.encodeQuads(quads, 6);
      expect(RdfStoreIndexSortedBlocks.decodeQuads(encoded, 0, 6)).toEqual(quads);
      const prefixed = new Uint8Array(encoded.length + 3);
      prefixed.set(encoded, 3);
      expect(RdfStoreIndexSortedBlocks.decodeQuads(prefixed, 3, 6)).toEqual(quads);
    });
  });

  it('removes down to empty and inserts again', () => {
    const quads = Array.from({ length: 2000 }, () => randomQuad());
    for (const quad of quads) {
      index.set(quad, true);
    }
    for (const quad of quads) {
      index.remove(quad);
    }
    expect(index.size).toBe(0);
    expect([ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ]).toEqual([]);
    expect(index.remove(quads[0])).toBe(false);
    expect(index.set(quads[0], true)).toBe(true);
    expect(index.size).toBe(1);
  });

  it('skips ahead within the varying component on seek', () => {
    for (let i = 0; i < 6000; i++) {
      index.set(randomQuad(), true);
    }
    for (let i = 0; i < 200; i++) {
      // Bind a prefix of the components, and seek within the first one that varies.
      const bound = Math.floor(next() * 3);
      const pick = randomQuad();
      const ids = <EncodedQuadTerms<number | undefined>> pick.map((id, level) => level < bound ? id : undefined);
      const expected = [ ...index.findEncoded(ids, <any> []) ];
      const iterator = <any> index.findEncoded(ids, <any> []);
      const skipped = Math.floor(next() * Math.min(expected.length, 50));
      const actual = [];
      for (let j = 0; j < skipped; j++) {
        actual.push(iterator.next().value);
      }
      const target = terms[Math.floor(next() * terms.length)];
      const targetLabel = index.termOrder.lowerBound(target);
      iterator.seek(bound, (key: number) => index.termOrder.label(key) < targetLabel);
      actual.push(...iterator);
      expect(actual).toEqual([
        ...expected.slice(0, skipped),
        ...expected.slice(skipped)
          .filter(quad => defaultTermComparator(dictionary.decode(quad[bound]), target) >= 0),
      ]);
    }
  });

  it('keeps iterating correctly while quads are removed', () => {
    for (let i = 0; i < 3000; i++) {
      index.set(randomQuad(), true);
    }
    const expected = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ];
    const actual = [];
    for (const quad of index.findEncoded([ undefined, undefined, undefined, undefined ], <any> [])) {
      actual.push(quad);
      index.remove(quad);
    }
    expect(actual).toEqual(expected);
    expect(index.size).toBe(0);
  });

  it('keeps finding terms correctly while quads are added', () => {
    for (let i = 0; i < 1000; i++) {
      index.set(randomQuad(), true);
    }
    const expected = [ ...index.findTerms([ true ]) ];
    const actual = [];
    for (const term of index.findTerms([ true ])) {
      actual.push(term);
      index.set([ term[0], dictionary.encode(DF.namedNode('ex:new')), term[0], term[0] ], true);
    }
    expect(actual).toEqual(expected);
  });

  it('adds nothing for an empty batch', () => {
    expect(index.setAll(new Int32Array(0), 0)).toBe(0);
    expect([ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ]).toHaveLength(0);
  });

  it('sorts a batch over more terms than one radix digit covers', () => {
    const count = 70000;
    const batch = new Int32Array(count * 4);
    const predicate = dictionary.encode(DF.namedNode('ex:p'));
    const graph = dictionary.encode(DF.defaultGraph());
    for (let i = 0; i < count; i++) {
      // Subjects and objects in an order unrelated to their term order.
      const value = (i * 7919) % count;
      batch.set([
        dictionary.encode(DF.namedNode(`ex:s${value % 1000}`)),
        predicate,
        dictionary.encode(DF.literal(`${value}`)),
        graph,
      ], i * 4);
    }
    // Each quad twice
    const doubled = new Int32Array(count * 8);
    doubled.set(batch);
    doubled.set(batch, count * 4);
    expect(index.setAll(doubled, count * 2)).toBe(count);
    const all = [ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ];
    expect(all).toHaveLength(count);
    for (let i = 1; i < all.length; i++) {
      expect(compareQuads(all[i - 1], all[i])).toBeLessThan(0);
    }
  });

  it('stays empty and usable after adding an empty batch to an empty index', () => {
    expect(index.setAll(new Int32Array(0), 0)).toBe(0);
    expect(index.size).toBe(0);
    expect([ ...index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []) ]).toHaveLength(0);
    const key = [
      dictionary.encode(DF.namedNode('ex:s')),
      dictionary.encode(DF.namedNode('ex:p')),
      dictionary.encode(DF.namedNode('ex:o')),
      dictionary.encode(DF.defaultGraph()),
    ];
    expect(index.set(<any> key, true)).toBe(true);
    expect(index.size).toBe(1);
  });

  it('starts from the beginning when the index changes before the first result is read', () => {
    for (let i = 0; i < 100; i++) {
      index.set(randomQuad(), true);
    }
    const iterator = index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []);
    const first = randomQuad();
    index.set(first, true);
    expect([ ...iterator ]).toHaveLength(index.size);
  });

  it('counts a prefix that spans many leaves', () => {
    const subject = dictionary.encode(DF.namedNode('ex:shared'));
    for (let i = 0; i < 3000; i++) {
      index.set([ subject, dictionary.encode(DF.namedNode(`ex:p${i}`)), subject, subject ], true);
    }
    expect(index.count([ DF.namedNode('ex:shared'), undefined, undefined, undefined ])).toBe(3000);
  });

  it('ends a scan for good, whether it ran out, was sought past, or was returned', () => {
    for (let i = 0; i < 100; i++) {
      index.set(randomQuad(), true);
    }
    const all: any = index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []);
    const count = [ ...all ].length;
    expect(count).toBe(index.size);
    expect(all.next().done).toBe(true);
    expect(() => all.seek(0, () => true)).not.toThrow();

    const sought: any = index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []);
    sought.seek(0, () => true);
    expect(sought.next().done).toBe(true);
    // Nothing is left to match, so a further seek has nothing to skip within.
    expect(() => sought.seek(0, () => true)).not.toThrow();

    const drained: any = index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []);
    for (let i = 0; i < count; i++) {
      drained.next();
    }
    // The last result was read, but the end not yet noticed: a seek finds nothing left to skip within.
    expect(() => drained.seek(0, () => true)).not.toThrow();
    expect(drained.next().done).toBe(true);

    const returned: any = index.findEncoded([ undefined, undefined, undefined, undefined ], <any> []);
    expect(returned.next().done).toBe(false);
    expect(returned.return().done).toBe(true);
    expect(returned.next().done).toBe(true);
  });

  it('only finds nothing for unknown terms', () => {
    index.set(randomQuad(), true);
    const unknown = dictionary.encode(DF.namedNode('ex:unknown'));
    expect([ ...index.findEncoded([ unknown, undefined, undefined, undefined ], <any> []) ]).toEqual([]);
    expect(index.count([ DF.namedNode('ex:unknown'), undefined, undefined, undefined ])).toBe(0);
    expect(index.count([ DF.namedNode('ex:never'), undefined, undefined, undefined ])).toBe(0);
    expect([ ...index.findTerms([ true ], [ unknown ]) ]).toEqual([]);
    expect(index.countTerms([ true ], [ unknown ])).toBe(0);
    expect(index.remove([ unknown, unknown, unknown, unknown ])).toBe(false);
    expect(index.getEncoded([ unknown, unknown, unknown, unknown ])).toBeUndefined();
    const never = DF.namedNode('ex:never');
    expect(index.get([ never, never, never, never ])).toBeUndefined();
  });
});

describe('RdfStoreIndexSortedBlocks with quoted triples', () => {
  let dictionary: ITermDictionary<number>;
  let index: RdfStoreIndexSortedBlocks;
  let reference: RdfStoreIndexNestedMapQuoted<number, boolean>;
  let next: () => number;
  let plain: RDF.NamedNode[];
  let quoted: RDF.Quad[];

  function options(): any {
    return { indexCombinations: [], indexConstructor: undefined, dictionary, dataFactory: DF };
  }

  function pick<T>(terms: T[]): T {
    return terms[Math.floor(next() * terms.length)];
  }

  function compareQuads(left: number[], right: number[]): number {
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) {
        return defaultTermComparator(dictionary.decode(left[i]), dictionary.decode(right[i])) || left[i] - right[i];
      }
    }
    return 0;
  }

  /**
   * A quoted triple pattern that keeps some components of a stored quoted triple, and turns the others
   * into variables, possibly nesting one level deeper.
   */
  function quotedPattern(): RDF.Quad {
    const base = pick(quoted);
    const object = base.object.termType === 'Quad' && next() < 0.5 ?
      DF.quad(base.object.subject, DF.variable('inner'), base.object.object) :
        (next() < 0.5 ? DF.variable('o') : base.object);
    return DF.quad(
      next() < 0.5 ? DF.variable('s') : base.subject,
      next() < 0.3 ? DF.variable('p') : base.predicate,
      object,
    );
  }

  beforeEach(() => {
    dictionary = new TermDictionaryQuotedIndexed(new TermDictionaryNumberRecordFullTerms());
    index = new RdfStoreIndexSortedBlocks(options());
    reference = new RdfStoreIndexNestedMapQuoted(options());
    next = random(3);
    plain = Array.from({ length: 30 }, (_, i) => DF.namedNode(`ex:t${(i * 37) % 30}`));
    quoted = [];
    for (let i = 0; i < 40; i++) {
      const object = i % 4 === 0 && quoted.length > 0 ? pick(quoted) : pick(plain);
      quoted.push(DF.quad(pick(plain), pick(plain.slice(0, 4)), object));
    }
    for (let i = 0; i < 3000; i++) {
      const quad: EncodedQuadTerms<number> = [
        dictionary.encode(next() < 0.4 ? pick(quoted) : pick(plain)),
        dictionary.encode(pick(plain.slice(0, 5))),
        dictionary.encode(next() < 0.4 ? pick(quoted) : pick(plain)),
        dictionary.encode(pick(plain.slice(0, 2))),
      ];
      index.set(quad, true);
      reference.set(quad, true);
    }
  });

  it('supports quoted triple filtering with a quoted dictionary', () => {
    expect(index.features.quotedTripleFiltering).toBe(true);
    expect(new RdfStoreIndexSortedBlocks(<any> {
      dictionary: new TermDictionaryNumberRecordFullTerms(),
    }).features.quotedTripleFiltering).toBe(false);
  });

  it('caches its counts', () => {
    expect(index.features.cachedCounts).toBe(true);
  });

  it('matches a nested-map index on quoted triple patterns', () => {
    let withResults = 0;
    for (let i = 0; i < 300; i++) {
      const terms = <QuadPatternTerms> [
        next() < 0.5 ? quotedPattern() : (next() < 0.5 ? pick(plain) : undefined),
        next() < 0.5 ? pick(plain.slice(0, 5)) : undefined,
        next() < 0.6 ? quotedPattern() : (next() < 0.3 ? pick(quoted) : undefined),
        next() < 0.5 ? pick(plain.slice(0, 2)) : undefined,
      ];
      const ids = <EncodedQuadTerms<number | undefined>> terms
        .map(term => term === undefined || (term.termType === 'Quad' && isQuotedPattern(term)) ?
          undefined :
          dictionary.encodeOptional(term));
      if (terms.some((term, level) => term !== undefined && !isQuotedPattern(term) && ids[level] === undefined)) {
        continue;
      }
      const actual = [ ...index.findEncoded(ids, terms) ];
      const expected = [ ...reference.findEncoded(ids, terms) ];
      withResults += expected.length > 0 ? 1 : 0;
      expect(actual).toEqual([ ...expected ].sort(compareQuads));
      expect(index.count(terms)).toBe(expected.length);
      expect(index.count(terms)).toBe(reference.count(terms));
      expect([ ...index.find(terms) ].map(quad => quad.map(term => dictionary.encode(term)))).toEqual(actual);
    }
    // Enough patterns match something for this to say anything.
    expect(withResults).toBeGreaterThan(50);
  });

  it('skips ahead in a scan with a quoted triple pattern', () => {
    let skipped = 0;
    for (let i = 0; i < 100; i++) {
      const terms = <QuadPatternTerms> [ undefined, pick(plain.slice(0, 5)), quotedPattern(), undefined ];
      const ids = <EncodedQuadTerms<number | undefined>>
        [ undefined, dictionary.encode(terms[1]!), undefined, undefined ];
      const expected = [ ...index.findEncoded(ids, terms) ];
      const iterator = <any> index.findEncoded(ids, terms);
      const target = pick(plain);
      const targetLabel = index.termOrder.lowerBound(target);
      iterator.seek(0, (key: number) => index.termOrder.label(key) < targetLabel);
      const remaining = expected.filter(quad => defaultTermComparator(dictionary.decode(quad[0]), target) >= 0);
      skipped += expected.length - remaining.length;
      expect([ ...iterator ]).toEqual(remaining);
    }
    expect(skipped).toBeGreaterThan(0);
  });

  it('finds nothing for a quoted triple pattern without matches', () => {
    const none = DF.quad(DF.variable('s'), DF.namedNode('ex:none'), DF.variable('o'));
    const terms = <QuadPatternTerms> [ none, undefined, undefined, undefined ];
    expect([ ...index.findEncoded([ undefined, undefined, undefined, undefined ], terms) ]).toEqual([]);
    expect(index.count(terms)).toBe(0);
  });
});

function isQuotedPattern(term: RDF.Term): boolean {
  return term.termType === 'Quad' && [ term.subject, term.predicate, term.object, term.graph ]
    .some(component => component.termType === 'Variable' || isQuotedPattern(component));
}

describe('TermOrder', () => {
  let dictionary: ITermDictionary<number>;
  let order: TermOrder;

  beforeEach(() => {
    dictionary = new TermDictionaryQuotedIndexed(new TermDictionaryNumberRecordFullTerms());
    order = new TermOrder(dictionary);
  });

  function checkOrder(): void {
    const encodings = [ ...dictionary.encodings() ].filter(encoding => order.label(encoding) !== 0);
    const byLabel = [ ...encodings ].sort((left, right) => order.label(left) - order.label(right));
    const byTerm = [ ...encodings ].sort((left, right) => order.compareEncodings(left, right));
    expect(byLabel).toEqual(byTerm);
  }

  describe('adding many terms at once', () => {
    const terms: RDF.Term[] = [
      DF.defaultGraph(),
      DF.blankNode('b'),
      DF.blankNode('a'),
      DF.namedNode('http://example.org/b'),
      DF.namedNode('http://example.org/a'),
      DF.namedNode('http://example.org/'),
      DF.namedNode('http://example.org/\u{1F600}'),
      DF.namedNode('http://example.org/\uFFFF'),
      DF.literal(''),
      DF.literal('a'),
      DF.literal('a', 'en'),
      DF.literal('a', 'nl'),
      DF.literal('a', { language: 'en', direction: 'rtl' }),
      DF.literal('a', { language: 'en', direction: 'ltr' }),
      DF.literal('a', DF.namedNode('http://example.org/datatype')),
      DF.literal('b'),
      DF.quad(DF.namedNode('ex:s'), DF.namedNode('ex:p'), DF.namedNode('ex:o')),
      DF.quad(DF.namedNode('ex:s'), DF.namedNode('ex:p'), DF.literal('o')),
      DF.variable('v'),
    ];

    it('orders terms of all types like the comparator', () => {
      const encodings = terms.map(term => dictionary.encode(term));
      order.addAll(encodings, encodings.length);
      checkOrder();
      expect(order.size).toBe(terms.length);
    });

    it('skips duplicates and terms that are already known', () => {
      order.add(dictionary.encode(DF.namedNode('http://example.org/a')));
      order.add(dictionary.encode(DF.quad(DF.namedNode('ex:s'), DF.namedNode('ex:p'), DF.namedNode('ex:o'))));
      const encodings = [ ...terms, ...terms ].map(term => dictionary.encode(term));
      order.addAll(encodings, encodings.length);
      checkOrder();
      expect(order.size).toBe(terms.length);
      order.addAll(encodings, encodings.length);
      expect(order.size).toBe(terms.length);
    });

    it('orders terms with a custom comparator', () => {
      order = new TermOrder(dictionary, (left, right) => -defaultTermComparator(left, right));
      const encodings = terms.map(term => dictionary.encode(term));
      order.addAll(encodings, encodings.length);
      checkOrder();
    });
  });

  it('keeps labels ordered under inserts at the same spot', () => {
    order.add(dictionary.encode(DF.namedNode('ex:a')));
    order.add(dictionary.encode(DF.namedNode('ex:z')));
    // Each insert lands just before the previous one, halving the same gap until it runs out.
    for (let i = 0; i < 200; i++) {
      order.add(dictionary.encode(DF.namedNode(`ex:b${String(1000 - i).padStart(4, '0')}`)));
    }
    // And at the very start.
    for (let i = 0; i < 100; i++) {
      order.add(dictionary.encode(DF.blankNode(`b${String(1000 - i).padStart(4, '0')}`)));
    }
    checkOrder();
    order.makeUniform();
    const encodings = [ ...dictionary.encodings() ].sort((left, right) => order.label(left) - order.label(right));
    expect(encodings.map(encoding => order.rank(encoding))).toEqual(encodings.map((_, rank) => rank));
  });

  it('orders terms that the comparator considers equal on their encoding', () => {
    order = new TermOrder(dictionary, () => 0);
    const encodings = [ 'c', 'a', 'b' ].map(value => dictionary.encode(DF.namedNode(value)));
    for (const encoding of [ ...encodings ].reverse()) {
      order.add(encoding);
    }
    expect([ ...encodings ].sort((left, right) => order.label(left) - order.label(right)))
      .toEqual([ ...encodings ].sort((left, right) => left - right));
  });

  it('grows its labels to encodings far beyond the current capacity', () => {
    let last = 0;
    for (let i = 0; i < 5000; i++) {
      last = dictionary.encode(DF.namedNode(`ex:${i}`));
    }
    order.add(last);
    expect(order.label(last)).toBeGreaterThan(0);
    expect(order.label(last + 100000)).toBe(0);
  });

  it('keeps labels ordered over many chunks', () => {
    const next = random(7);
    for (let i = 0; i < 5000; i++) {
      order.add(dictionary.encode(DF.literal(`${Math.floor(next() * 100000)}`)));
    }
    checkOrder();
    const batch = Array.from({ length: 3000 }, () => dictionary.encode(DF.literal(`${Math.floor(next() * 100000)}`)));
    order.addAll(batch, batch.length);
    checkOrder();
    expect(order.lowerBound(DF.literal('50000'))).toBe(order.label([ ...dictionary.encodings() ]
      .filter(encoding => (<RDF.Literal> dictionary.decode(encoding)).value >= '50000')
      .sort((left, right) => order.label(left) - order.label(right))[0]));
    expect(order.lowerBound(DF.literal('~'))).toBe(Number.POSITIVE_INFINITY);
  });

  it('finds the lower bound of known and unknown terms like a linear scan', () => {
    const next = random(11);
    const terms = Array.from({ length: 3000 }, () => DF.literal(`${Math.floor(next() * 100000)}`));
    for (const term of terms) {
      order.add(dictionary.encode(term));
    }
    // Known to the dictionary, but not to the order
    const unordered = DF.literal('50000y');
    dictionary.encode(unordered);
    const sorted = [ ...dictionary.encodings() ]
      .filter(encoding => order.label(encoding) !== 0)
      .sort((left, right) => order.label(left) - order.label(right));
    function expected(term: RDF.Term): number {
      const first = sorted.find(encoding => defaultTermComparator(dictionary.decode(encoding), term) >= 0);
      return first === undefined ? Number.POSITIVE_INFINITY : order.label(first);
    }
    for (const term of [ ...terms.slice(0, 300), unordered, DF.literal('0'), DF.literal('50000x'), DF.literal('~') ]) {
      expect(order.lowerBound(term)).toBe(expected(term));
    }
    // In a total order, every known term is its own lower bound, also at the edges of chunks
    for (const encoding of sorted) {
      expect(order.lowerBound(dictionary.decode(encoding))).toBe(order.label(encoding));
    }
  });

  it('finds the first of equal terms as lower bound of a known term', () => {
    order = new TermOrder(dictionary, (left, right) => {
      const leftValue = left.value.toLowerCase();
      const rightValue = right.value.toLowerCase();
      return leftValue < rightValue ? -1 : (leftValue > rightValue ? 1 : 0);
    });
    const [ upper, lower, a, c ] = [ 'ex:B', 'ex:b', 'ex:a', 'ex:c' ]
      .map(value => dictionary.encode(DF.namedNode(value)));
    for (const encoding of [ lower, c, upper, a ]) {
      order.add(encoding);
    }
    // Equal terms are ordered on their encoding, so ex:B comes before ex:b.
    expect(order.lowerBound(DF.namedNode('ex:b'))).toBe(order.label(upper));
    expect(order.lowerBound(DF.namedNode('ex:B'))).toBe(order.label(upper));
    expect(order.lowerBound(DF.namedNode('ex:a'))).toBe(order.label(a));
    expect(order.lowerBound(DF.namedNode('ex:c'))).toBe(order.label(c));
  });

  it('orders terms of different types and quoted triples', () => {
    const all = [
      DF.defaultGraph(),
      DF.blankNode('a'),
      DF.namedNode('ex:a'),
      DF.namedNode('ex:b'),
      DF.literal('a'),
      DF.literal('a', 'en'),
      DF.literal('a', 'nl'),
      DF.literal('a', DF.namedNode('ex:dt')),
      DF.quad(DF.namedNode('ex:a'), DF.namedNode('ex:p'), DF.literal('a')),
      DF.quad(DF.namedNode('ex:a'), DF.namedNode('ex:p'), DF.literal('b')),
      DF.variable('a'),
    ];
    for (const term of [ ...all ].reverse()) {
      order.add(dictionary.encode(term));
    }
    const encodings = all.map(term => dictionary.encode(term));
    expect([ ...encodings ].sort((left, right) => order.label(left) - order.label(right))).toEqual([
      encodings[0],
      encodings[1],
      encodings[2],
      encodings[3],
      // Literals with equal values are ordered on their datatype IRI.
      encodings[7],
      encodings[5],
      encodings[6],
      encodings[4],
      encodings[8],
      encodings[9],
      encodings[10],
    ]);
    expect(defaultTermComparator(DF.literal('a'), DF.literal('a'))).toBe(0);
  });

  it('compares quoted triples component by component, and literals on datatype and language', () => {
    const [ a, b ] = [ DF.namedNode('ex:a'), DF.namedNode('ex:b') ];
    const cases: [ RDF.Term, RDF.Term ][] = [
      [ DF.quad(a, a, a, a), DF.quad(b, a, a, a) ],
      [ DF.quad(a, a, a, a), DF.quad(a, b, a, a) ],
      [ DF.quad(a, a, a, a), DF.quad(a, a, b, a) ],
      [ DF.quad(a, a, a, a), DF.quad(a, a, a, b) ],
      [ DF.literal('x', a), DF.literal('x', b) ],
      [ DF.literal('x', 'en'), DF.literal('x', 'nl') ],
      [ DF.literal('x', { language: 'en', direction: 'ltr' }), DF.literal('x', { language: 'en', direction: 'rtl' }) ],
      // A directional literal has rdf:dirLangString as datatype, which comes before rdf:langString.
      [ DF.literal('x', { language: 'en', direction: 'ltr' }), DF.literal('x', 'en') ],
    ];
    for (const [ smaller, larger ] of cases) {
      expect(defaultTermComparator(smaller, larger)).toBeLessThan(0);
      expect(defaultTermComparator(larger, smaller)).toBeGreaterThan(0);
    }
    expect(defaultTermComparator(DF.quad(a, a, a, a), DF.quad(a, a, a, a))).toBe(0);
    // Literals from factories that predate base directions have none at all.
    const withoutDirection = <RDF.Literal> <unknown> { ...DF.literal('x', 'en'), direction: undefined };
    expect(defaultTermComparator(withoutDirection, DF.literal('x', 'en'))).toBe(0);
    expect(defaultTermComparator(DF.literal('x', 'en'), withoutDirection)).toBe(0);
  });
});

describe('RdfStore with sorted-blocks indexes adding batches', () => {
  function quads(count: number, offset = 0): RDF.Quad[] {
    return Array.from({ length: count }, (value, i) => DF.quad(
      DF.namedNode(`ex:s${(i + offset) % 37}`),
      DF.namedNode(`ex:p${(i + offset) % 5}`),
      DF.literal(`${i + offset}`),
      (i + offset) % 3 === 0 ? DF.namedNode('ex:g') : DF.defaultGraph(),
    ));
  }

  function store(
    indexCombinations: QuadTermName[][],
    indexConstructor: (options: any) => RdfStoreIndexSortedBlocks = options => new RdfStoreIndexSortedBlocks(options),
  ): RdfStore<number> {
    return new RdfStore<number>({
      indexCombinations,
      indexConstructor,
      dictionary: new TermDictionaryQuotedIndexed(new TermDictionaryNumberRecordFullTerms()),
      dataFactory: DF,
    });
  }

  function expectQuads(rdfStore: RdfStore<number>, expected: RDF.Quad[]): void {
    expect(rdfStore.size).toBe(expected.length);
    for (const componentOrder of rdfStore.indexesWrapped.map(wrapped => wrapped.componentOrder)) {
      const pattern: Record<string, RDF.Term | undefined> = {};
      // Bind the first component, so that the index with that order is used.
      const first = expected[0][componentOrder[0]];
      pattern[componentOrder[0]] = first;
      expect(rdfStore.getQuads(pattern.subject, pattern.predicate, pattern.object, pattern.graph))
        .toBeRdfIsomorphic(expected.filter(quad => quad[componentOrder[0]].equals(first)));
    }
    expect(rdfStore.getQuads()).toBeRdfIsomorphic(expected);
  }

  it('sorts a batch once for indexes whose orders can be derived', () => {
    const rdfStore = store(RdfStore.ORDERED_INDEX_COMBINATIONS);
    const batch = quads(300);
    expect(rdfStore.addQuads([ ...batch, ...batch ])).toBe(300);
    expectQuads(rdfStore, batch);
    expect(rdfStore.addQuads(quads(300, 200))).toBe(200);
    expectQuads(rdfStore, quads(500));
  });

  it('sorts a batch for each index whose order can not be derived', () => {
    const rdfStore = store([
      [ 'graph', 'subject', 'predicate', 'object' ],
      [ 'graph', 'predicate', 'object', 'subject' ],
    ]);
    expect(rdfStore.addQuads(quads(300))).toBe(300);
    expectQuads(rdfStore, quads(300));
  });

  it('adds a small batch to a large store quad by quad', () => {
    const rdfStore = store(RdfStore.ORDERED_INDEX_COMBINATIONS);
    rdfStore.addQuads(quads(300));
    expect(rdfStore.addQuads(quads(2, 300))).toBe(2);
    expectQuads(rdfStore, quads(302));
  });

  it('sorts a batch for each index if they do not share a term order', () => {
    const rdfStore = store(
      RdfStore.ORDERED_INDEX_COMBINATIONS,
      options => new RdfStoreIndexSortedBlocks({ ...options, termOrder: new TermOrder(options.dictionary) }),
    );
    expect(rdfStore.addQuads(quads(300))).toBe(300);
    expectQuads(rdfStore, quads(300));
  });
});

describe('RdfStore with ordered indexes', () => {
  it('imports a stream as one batch per index', async() => {
    const store = RdfStore.createOrdered({ nodes: true });
    const quads = Array.from({ length: 3000 }, (_, i) => DF.quad(
      DF.namedNode(`ex:s${i % 97}`),
      DF.namedNode(`ex:p${i % 5}`),
      DF.literal(`${i % 211}`),
    ));
    await new Promise(resolve => store.import(Readable.from(quads)).on('end', resolve));
    const reference = RdfStore.createDefault();
    for (const quad of quads) {
      reference.addQuad(quad);
    }
    expect(store.size).toBe(reference.size);
    const p1 = DF.namedNode('ex:p1');
    expect(store.countQuads(undefined, p1)).toBe(reference.countQuads(undefined, p1));
    expect(store.getQuads()).toHaveLength(reference.size);
    expect(store.countNodes(DF.defaultGraph())).toBe(97 + 211);
    expect(store.addQuads(quads.slice(0, 10))).toBe(0);
    expect(store.addQuads(new Set(quads.slice(0, 10)))).toBe(0);
    expect(store.addQuads([ DF.quad(DF.namedNode('ex:new'), DF.namedNode('ex:p'), DF.namedNode('ex:o')) ])).toBe(1);
    expect(store.size).toBe(reference.size + 1);
    expect(store.indexOrders).toEqual(RdfStore.ORDERED_INDEX_COMBINATIONS);
  });

  describe('importing a stream', () => {
    const quads = Array.from({ length: 2000 }, (_, i) => DF.quad(
      DF.namedNode(`ex:s${i}`),
      DF.namedNode('ex:p'),
      DF.namedNode(`ex:o${i}`),
    ));
    let store: RdfStore<number>;
    let buffer: WeakRef<Int32Array> | undefined;

    beforeEach(() => {
      store = RdfStore.createOrdered({ nodes: true });
      buffer = undefined;
      // Not a jest mock, as that would keep the buffer in its recorded calls.
      const encodeInto = (<any> store).encodeInto.bind(store);
      (<any> store).encodeInto = (quad: RDF.Quad, encoded: Int32Array, offset: number): void => {
        buffer = new WeakRef(encoded);
        encodeInto(quad, encoded, offset);
      };
    });

    function listenerCounts(stream: Readable): number[] {
      return [ 'data', 'end', 'close' ].map(event => stream.listenerCount(event));
    }

    async function isCollected(ref: WeakRef<object>): Promise<boolean> {
      setFlagsFromString('--expose-gc');
      const gc = <() => void> runInNewContext('gc');
      // A weak reference keeps its target during the job that created it.
      await new Promise(resolve => setImmediate(resolve));
      gc();
      return ref.deref() === undefined;
    }

    it('does not keep the buffer with a stream that has ended', async() => {
      const stream = Readable.from(quads);
      store.import(stream);
      await new Promise(resolve => stream.once('close', resolve));
      expect(store.size).toBe(2000);
      expect(listenerCounts(stream)).toEqual([ 0, 0, 0 ]);
      await expect(isCollected(buffer!)).resolves.toBe(true);
      expect(stream.readableEnded).toBe(true);
    });

    it('does not keep the buffer with a stream that is destroyed by an error', async() => {
      const stream = new PassThrough({ objectMode: true });
      const error = new Promise(resolve => stream.once('error', resolve));
      const close = new Promise(resolve => stream.once('close', resolve));
      store.import(stream);
      for (const quad of quads) {
        stream.write(quad);
      }
      await new Promise(resolve => setImmediate(resolve));
      stream.destroy(new Error('failure'));
      await expect(error).resolves.toEqual(new Error('failure'));
      await close;
      expect(store.size).toBe(0);
      expect(listenerCounts(stream)).toEqual([ 0, 0, 0 ]);
      await expect(isCollected(buffer!)).resolves.toBe(true);
      expect(stream.destroyed).toBe(true);
    });

    it('still adds the quads of a stream that emits an error and then ends', async() => {
      const stream = new PassThrough({ objectMode: true });
      stream.on('error', () => {
        // Ignored, like a lenient parser would.
      });
      store.import(stream);
      stream.write(quads[0]);
      stream.emit('error', new Error('failure'));
      stream.end(quads[1]);
      await new Promise(resolve => stream.once('close', resolve));
      expect(store.size).toBe(2);
      expect(listenerCounts(stream)).toEqual([ 0, 0, 0 ]);
    });
  });

  it('adds quads one by one when an index can not take batches', async() => {
    const store = RdfStore.createDefault();
    const quads = [ DF.quad(DF.namedNode('ex:s'), DF.namedNode('ex:p'), DF.namedNode('ex:o')) ];
    expect(store.addQuads(quads)).toBe(1);
    expect(store.addQuads(new Set(quads))).toBe(0);
    const other = RdfStore.createDefault();
    await new Promise(resolve => other.import(Readable.from(quads)).on('end', resolve));
    expect(other.size).toBe(1);
  });

  it('matches and counts quoted triple patterns like a nested-map store', async() => {
    const q = (subject: string, predicate: string, object: string): RDF.Quad =>
      DF.quad(DF.namedNode(subject), DF.namedNode(predicate), DF.namedNode(object));
    const quads = [
      DF.quad(DF.namedNode('Alice'), DF.namedNode('says'), q('Violets', 'haveColor', 'Blue')),
      DF.quad(DF.namedNode('Bob'), DF.namedNode('says'), q('Violets', 'haveColor', 'Red')),
      DF.quad(DF.namedNode('Bob'), DF.namedNode('says'), q('Roses', 'haveColor', 'Red')),
      DF.quad(
        DF.namedNode('Bob'),
        DF.namedNode('says'),
        DF.quad(DF.namedNode('Carol'), DF.namedNode('says'), q('Roses', 'haveColor', 'Red')),
      ),
      DF.quad(DF.namedNode('Bob'), DF.namedNode('says'), DF.namedNode('Hi')),
    ];
    const ordered = RdfStore.createOrdered();
    const reference = RdfStore.createDefault();
    ordered.addQuads(quads);
    reference.addQuads(quads);
    const patterns: RDF.Term[][] = [
      [ DF.variable('s'), DF.namedNode('says'), DF.quad(DF.namedNode('Violets'), DF.namedNode('haveColor'), V('c')) ],
      [ DF.namedNode('Bob'), DF.variable('p'), DF.quad(V('x'), DF.namedNode('haveColor'), DF.namedNode('Red')) ],
      [ V('s'), V('p'), DF.quad(V('x'), DF.namedNode('says'), DF.quad(V('y'), V('z'), DF.namedNode('Red'))) ],
      [ DF.variable('s'), DF.variable('p'), DF.quad(DF.variable('x'), DF.namedNode('none'), DF.variable('y')) ],
    ];
    for (const [ subject, predicate, object ] of patterns) {
      expect(ordered.countQuads(subject, predicate, object)).toBe(reference.countQuads(subject, predicate, object));
      expect(ordered.getQuads(subject, predicate, object))
        .toBeRdfIsomorphic(reference.getQuads(subject, predicate, object));
      const toStrings = (bindings: RDF.Bindings[]): string[] => bindings
        .map(binding => [ ...binding ].map(([ key, value ]) => `${key.value}=${termToString(value)}`).sort().join(' '))
        .sort();
      expect(toStrings(ordered.getBindings(BF, subject, predicate, object, DF.defaultGraph())))
        .toEqual(toStrings(reference.getBindings(BF, subject, predicate, object, DF.defaultGraph())));
    }
    expect(ordered.countQuads(DF.variable('s'), DF.namedNode('says'), patterns[0][2])).toBe(2);
  });

  describe('distinct terms without an index that has the filtered components first', () => {
    // GPSO is the only index that starts with the predicate, so objects of a predicate repeat across subjects.
    const indexCombinations: QuadTermName[][] = [
      [ 'graph', 'subject', 'object', 'predicate' ],
      [ 'graph', 'predicate', 'subject', 'object' ],
      [ 'graph', 'object', 'predicate', 'subject' ],
    ];
    let store: RdfStore<number>;
    let reference: RdfStore<number>;
    const p1 = DF.namedNode('ex:p1');
    const filters = [ undefined, p1, undefined, DF.defaultGraph() ];
    const values = (terms: RDF.Term[][]): string[] => terms.map(([ term ]) => term.value).sort();

    beforeEach(() => {
      store = RdfStore.createOrdered({ indexCombinations });
      reference = RdfStore.createDefault();
      for (let i = 0; i < 600; i++) {
        const quad = DF.quad(DF.namedNode(`ex:s${i % 37}`), DF.namedNode(`ex:p${i % 3}`), DF.literal(`${i % 53}`));
        store.addQuad(quad);
        reference.addQuad(quad);
      }
    });

    it('counts them like a store that has such an index', () => {
      expect(store.countDistinctTerms([ 'object' ], filters)).toBe(reference.countDistinctTerms([ 'object' ], filters));
      expect(store.countDistinctTerms([ 'object' ], filters)).toBe(53);
      expect(store.countDistinctTerms([ 'graph', 'predicate', 'object' ], filters)).toBe(53);
    });

    it('counts them from the index that has the filtered components first', () => {
      const index = <RdfStoreIndexSortedBlocks> store.indexesWrapped[1].index;
      const countDistinctTerms = jest.spyOn(index, 'countDistinctTerms');
      expect(store.countDistinctTerms([ 'object' ], filters)).toBe(53);
      expect(countDistinctTerms).toHaveBeenCalledTimes(1);
    });

    it('caches counts until the store changes', () => {
      const index = <RdfStoreIndexSortedBlocks> store.indexesWrapped[1].index;
      const seekKey = jest.spyOn(index, 'seekKey');
      expect(store.countDistinctTerms([ 'object' ], filters)).toBe(53);
      const seeks = seekKey.mock.calls.length;
      expect(store.countDistinctTerms([ 'object' ], filters)).toBe(53);
      expect(seekKey).toHaveBeenCalledTimes(seeks);
      store.addQuad(DF.quad(DF.namedNode('ex:s0'), p1, DF.literal('new')));
      expect(store.countDistinctTerms([ 'object' ], filters)).toBe(54);
      expect(seekKey.mock.calls.length).toBeGreaterThan(seeks + 1);
    });

    it('does not share cached counts with non-distinct counts of the same arguments', () => {
      const index = <RdfStoreIndexSortedBlocks> store.indexesWrapped[1].index;
      const filterTerms = [ store.dictionary.encode(DF.defaultGraph()), store.dictionary.encode(p1) ];
      expect(index.countTerms([ false, false, false, true ], filterTerms)).toBe(200);
      expect(index.countDistinctTerms([ false, false, false, true ], filterTerms)).toBe(53);
    });

    it('reads them from the index that has the filtered components first', () => {
      const index = <RdfStoreIndexSortedBlocks> store.indexesWrapped[1].index;
      const findDistinctTerms = jest.spyOn(index, 'findDistinctTerms');
      expect(values(store.getDistinctTerms([ 'object' ], filters)))
        .toEqual(values(reference.getDistinctTerms([ 'object' ], filters)));
      expect(findDistinctTerms).toHaveBeenCalledTimes(1);
    });

    it('reads and counts them when the filters do not bind a prefix of the index', () => {
      // Without a graph, the predicate is not at the start of GPSO.
      const unboundGraph = [ undefined, p1, undefined, undefined ];
      expect(values(store.getDistinctTerms([ 'object' ], unboundGraph)))
        .toEqual(values(reference.getDistinctTerms([ 'object' ], unboundGraph)));
      expect(store.countDistinctTerms([ 'object' ], unboundGraph)).toBe(53);
    });

    it('reads and counts several distinct terms per result', () => {
      const pairs = (terms: RDF.Term[][]): string[] => terms.map(([ left, right ]) => `${left.value} ${right.value}`).sort();
      const unboundGraph = [ undefined, p1, undefined, undefined ];
      expect(pairs(store.getDistinctTerms([ 'subject', 'object' ], unboundGraph)))
        .toEqual(pairs(reference.getDistinctTerms([ 'subject', 'object' ], unboundGraph)));
      expect(store.countDistinctTerms([ 'subject', 'object' ], unboundGraph)).toBe(200);
    });

    it('reads and counts the terms at one level of the whole index', () => {
      const index = <RdfStoreIndexSortedBlocks> store.indexesWrapped[1].index;
      expect([ ...index.findDistinctTerms([ false, false, false, true ]) ]).toHaveLength(53);
      expect(index.countDistinctTerms([ false, false, false, true ])).toBe(53);
    });

    it('finds nothing for a filter term that is not in the index', () => {
      const index = <RdfStoreIndexSortedBlocks> store.indexesWrapped[1].index;
      const none = store.dictionary.encode(DF.namedNode('ex:none'));
      const filterTerms = [ store.dictionary.encode(DF.defaultGraph()), none ];
      expect([ ...index.findDistinctTerms([ false, false, false, true ], filterTerms) ]).toEqual([]);
      expect(index.countDistinctTerms([ false, false, false, true ], filterTerms)).toBe(0);
    });

    it('finds nothing in an empty index', () => {
      const index = <RdfStoreIndexSortedBlocks> RdfStore.createOrdered({ indexCombinations }).indexesWrapped[1].index;
      expect([ ...index.findDistinctTerms([ false, false, false, true ]) ]).toEqual([]);
    });
  });

  it('reports order and seeks within a scan', async() => {
    const store = RdfStore.createOrdered();
    for (let i = 0; i < 1000; i++) {
      store.addQuad(DF.quad(DF.namedNode(`ex:s${String(i).padStart(4, '0')}`), DF.namedNode('ex:p'), DF.literal(`${i}`)));
    }
    const iterator = <any> store
      .matchBindings(BF, DF.variable('s'), DF.namedNode('ex:p'), DF.variable('o'), DF.defaultGraph());
    expect(iterator.resultOrder).toEqual([ 'subject', 'object' ]);
    expect(iterator.read().get('s').value).toBe('ex:s0000');
    iterator.seekTo('subject', DF.namedNode('ex:s0500'));
    expect(iterator.read().get('s').value).toBe('ex:s0500');
    iterator.seekTo('subject', DF.namedNode('ex:s9999'));
    expect(iterator.read()).toBeNull();
  });
});
