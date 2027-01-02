# Changelog
All notable changes to this project will be documented in this file.

<a name="v2.11.2"></a>
## [v2.11.2](https://github.com/rubensworks/rdf-stores.js/compare/v2.11.1...v2.11.2) - 2027-01-02

### Changed
* [Allocate batch leaves in shared buffers (#70)](https://github.com/rubensworks/rdf-stores.js/commit/d75d0d052982fde5e7763f87c9cec96ea4e3abf2)
* [Release import buffer once stream is done (#69)](https://github.com/rubensworks/rdf-stores.js/commit/e15580b2d94285c64b13609038923a4576297bb1)

<a name="v2.11.1"></a>
## [v2.11.1](https://github.com/rubensworks/rdf-stores.js/compare/v2.11.0...v2.11.1) - 2026-12-30

### Fixed
* [Declare distinct object counts for ordered stores (#68)](https://github.com/rubensworks/rdf-stores.js/commit/839136ce65ffdcc678b2aa833bde23c192243246)

<a name="v2.11.0"></a>
## [v2.11.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.10.3...v2.11.0) - 2026-12-09

### Changed
* [Use big-collections instead of our own chunked collections (#67)](https://github.com/rubensworks/rdf-stores.js/commit/db37289aa621352d911e8d9429b39d3ab8634e27)

<a name="v2.10.3"></a>
## [v2.10.3](https://github.com/rubensworks/rdf-stores.js/compare/v2.10.2...v2.10.3) - 2026-11-16

### Fixed
* [Add EncodedTermSet to index very large numbers of nodes (#64)](https://github.com/rubensworks/rdf-stores.js/commit/f7feda38cfc0c6d500f9b2296521eb3081cc7a0d)

<a name="v2.10.2"></a>
## [v2.10.2](https://github.com/rubensworks/rdf-stores.js/compare/v2.9.1...v2.10.2) - 2026-11-16

### Fixed
* [Add chunked maps and records to enable large dictionaries (#65)](https://github.com/rubensworks/rdf-stores.js/commit/952360673cd729133a8e1e8859b3aac51b478dcc)

<a name="v2.10.1"></a>
## [v2.10.1](https://github.com/rubensworks/rdf-stores.js/compare/v2.10.0...v2.10.1) - 2026-11-15

### Added
* [Declare if distinct objects of predicates can be counted cheaply (#62)](https://github.com/rubensworks/rdf-stores.js/commit/e66f198aa2764f0d77e47c755b44c1ec56171995)

<a name="v2.10.0"></a>
## [v2.10.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.9.0...v2.10.0) - 2026-11-11

### Changed
* Improve performance of ordered store (loading is 10~25% faster, 33% less memory, and faster distinct terms)
  * [Optimize distinct terms by skipping irrelevant leaves (#61)](https://github.com/rubensworks/rdf-stores.js/commit/e653f1597ecff8debae205b9cee714ac9dcfedc6)
  * [Store deep copies of literals and blank nodes (#56)](https://github.com/rubensworks/rdf-stores.js/commit/07845ef5ca1f22f2617abfde57ad486ca2f481c2)
  * [Encode literals and blank nodes without stringifying them](https://github.com/rubensworks/rdf-stores.js/commit/4bc418c1368cc6db75d991f9fb59b4ca70732f85)
  * [Make bulk loads into sorted-blocks indexes cheaper (#53)](https://github.com/rubensworks/rdf-stores.js/commit/e45a5772228fda6d05700005c89d2b6e2428e856)
  * [Sort a batch once for all sorted-blocks indexes](https://github.com/rubensworks/rdf-stores.js/commit/402e7da3989b1668d23a8e04d6b0f8b9df06e550)
  * [Collect new terms with a bitmap, and sort them on their values](https://github.com/rubensworks/rdf-stores.js/commit/12516f0bed63b52be2a337ad72f78d84c11191a8)
  * [Fill an empty sorted-blocks index by copying whole leaves](https://github.com/rubensworks/rdf-stores.js/commit/5908dc08224340fee1a9ff3f357c6ad45a49186c)
  * [Sort quads ranks that fit in 64 bits natively with Uint8Array (#52)](https://github.com/rubensworks/rdf-stores.js/commit/8ab00d0773a94355285949e7315f8d6615549036)
  * [Share the level and variable index arrays of lookups (#51)](https://github.com/rubensworks/rdf-stores.js/commit/9b37289f38310de7bc52944b5d8f0e3fcbc1fa6f)

<a name="v2.9.1"></a>
## [v2.9.1](https://github.com/rubensworks/rdf-stores.js/compare/v2.8.0...v2.9.1) - 2026-11-07

### Changed
* [Share the level and variable index arrays of lookups (#51)](https://github.com/rubensworks/rdf-stores.js/commit/9b37289f38310de7bc52944b5d8f0e3fcbc1fa6f)

<a name="v2.9.0"></a>
## [v2.9.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.8.0...v2.9.0) - 2026-11-04

### Added
* [Add `hasBlankNodes` method on stores (#50)](https://github.com/rubensworks/rdf-stores.js/commit/dc4469164fa2e3cfc52ad04bf3b0cc42d26464b7)

### Changed
* [Optimize lower bounds of known terms (#49)](https://github.com/rubensworks/rdf-stores.js/commit/f4d3893b403ddaa9fed702ad29c20cdabe5929d6)
* [Start sorted block scanning at leading id's and optimize seekKey (#48)](https://github.com/rubensworks/rdf-stores.js/commit/375d1ae69dc11a6bc20637ce2390c59713185b1f)

<a name="v2.8.0"></a>
## [v2.8.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.7.0...v2.8.0) - 2026-10-21

### Changed
* [Use GSOP, GPSO, GOPS for createOrdered](https://github.com/rubensworks/rdf-stores.js/commit/adfd0f400844400bc8e6bb39c25a43be371b7071)
* [Speed up distinct terms when no index has the filtered components first](https://github.com/rubensworks/rdf-stores.js/commit/a98880dd84e5257bb7c811763d0421d23943ff63)

<a name="v2.7.0"></a>
## [v2.7.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.6.0...v2.7.0) - 2026-10-05

### Changed
* [Rename RdfStoreIndexBTree to RdfStoreIndexSortedBlocks (#45)](https://github.com/rubensworks/rdf-stores.js/commit/e40045662d8cb754ae0345ebd870b4d84c9d644a)

<a name="v2.6.0"></a>
## [v2.6.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.5.1...v2.6.0) - 2026-09-25

### Added
* [Add an ordered B+tree index, with batch insertion and seekable scans (#42)](https://github.com/rubensworks/rdf-stores.js/commit/4de5427ec997a11b518b92226fd0025f22ba5fb1)

<a name="v2.5.1"></a>
## [v2.5.1](https://github.com/rubensworks/rdf-stores.js/compare/v2.5.0...v2.5.1) - 2026-09-24

### Changed
* [Optimize countDistinctTerms when it has filters (#40)](https://github.com/rubensworks/rdf-stores.js/commit/9a3d17f779033d2c315a5ae9dbf514743d6ce0af)

<a name="v2.5.0"></a>
## [v2.5.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.4.0...v2.5.0) - 2026-09-01

### Changed
* Improve performance of bindings-related methods
  * [Build bindings entries with a literal per pattern arity](https://github.com/rubensworks/rdf-stores.js/commit/a90c155f9e9c783583c94b56be2fae47484e77d2)
  * [Traverse nested map indexes without a generator](https://github.com/rubensworks/rdf-stores.js/commit/c964f55b0a62b21da504cba38db77cff4594e98b)
  * [Read bindings without intermediate generator layers](https://github.com/rubensworks/rdf-stores.js/commit/f61ad2671aefd3474daf5ca4ef4d901316fe71a0)

<a name="v2.4.0"></a>
## [v2.4.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.3.0...v2.4.0) - 2026-08-27

### Changed
* Improve overall performance
  * [Keep the original nested map loops for patterns that produce many results](https://github.com/rubensworks/rdf-stores.js/commit/2dd27c5609006c7df1c3ac9072402a778becfb03)
  * [Apply the direct lookup and traversal fixes to the record-based indexes too](https://github.com/rubensworks/rdf-stores.js/commit/2b16075f863d5039db17910bbe76de5dca617175)
  * [Stop updating the remaining indexes when a quad is already present](https://github.com/rubensworks/rdf-stores.js/commit/f3898e5b74a9fb511bdcd5f33ad4b95117c868d0)
  * [Remove closure and array allocations from the shared lookup helpers](https://github.com/rubensworks/rdf-stores.js/commit/f8dbd481b267acbdf95ddd6a8b5c8d2001fa148c)
  * [Reduce per-call and per-result overhead of reading bindings](https://github.com/rubensworks/rdf-stores.js/commit/cc5c33c44e46a12a20f0969e19ef27f8abdb0bda)
  * [Stop allocating intermediate arrays and distinctness strings for distinct terms](https://github.com/rubensworks/rdf-stores.js/commit/fcd8bc1048b337da5a0c971029885f07d3c9c651)
  * [Resolve fully defined patterns by direct lookup in the nested map indexes](https://github.com/rubensworks/rdf-stores.js/commit/a339c570f70432abaf0dbe95e379cc974a2c329c)
  * [Build getQuads results directly instead of spreading a generator](https://github.com/rubensworks/rdf-stores.js/commit/7a7121c4cf3a190bf5d831bbf4e93529aab4d2eb)
  * [Precompute query planning metadata instead of recomputing it per operation](https://github.com/rubensworks/rdf-stores.js/commit/7d0664a836d3075b5436819a066ed99a1d7b5c77)

<a name="v2.3.0"></a>
## [v2.3.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.2.0...v2.3.0) - 2026-08-13

### Added
* [Add optional argument to distinctTerms methods to filter by terms](https://github.com/rubensworks/rdf-stores.js/commit/fe991b00c9bdba66426850a6e69c3018bb3b8a2c)

<a name="v2.2.0"></a>
## [v2.2.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.1.1...v2.2.0) - 2026-03-03

### Added
* [Add methods for looking up distinct terms](https://github.com/rubensworks/rdf-stores.js/commit/4ab384ca2c404aaa01d1594a6f8d8a8bb3d20ebb)
* [Add countDistinctTerms method](https://github.com/rubensworks/rdf-stores.js/commit/ee020448faaf92a828d6d68b33c71a3e192556b5)
* [Add methods for looking up nodes](https://github.com/rubensworks/rdf-stores.js/commit/12038af924a80abe48956b2338860c5ad9d85dfa)
* [Add countNodes method](https://github.com/rubensworks/rdf-stores.js/commit/4497d4a0ba7812adbfd56458d1dda2e9f1ac6b3c)

<a name="v2.1.1"></a>
## [v2.1.1](https://github.com/rubensworks/rdf-stores.js/compare/v2.1.0...v2.1.1) - 2025-02-13

### Fixed
* [Fix handling of reused variables across quoted patterns in matchBindings](https://github.com/rubensworks/rdf-stores.js/commit/405824aad64e4882409fd560f0acca4f6de911a2)

<a name="v2.1.0"></a>
## [v2.1.0](https://github.com/rubensworks/rdf-stores.js/compare/v2.0.0...v2.1.0) - 2025-02-13

### Added
* [Add methods for bindings-based reading](https://github.com/rubensworks/rdf-stores.js/commit/06f9dc0a9ecdf1eec082da2ccf09ad9b9a808771)

<a name="v2.0.0"></a>
## [v2.0.0](https://github.com/rubensworks/rdf-stores.js/compare/v1.0.0...v2.0.0) - 2025-01-08

### BREAKING CHANGES
* [Update to rdf-data-factory v2](https://github.com/rubensworks/rdf-stores.js/commit/83ca4776c2f1eb0ef0d6adee94bc2abb88dadb80)
    This includes a bump to @rdfjs/types@2.0.0, which requires TypeScript 5 and Node 14+.
    This allows literals with a different base direction to be properly stored and queried.

<a name="v1.0.0"></a>
## [v1.0.0](https://github.com/rubensworks/rdf-stores.js/compare/v1.0.0-beta.2...v1.0.0) - 2023-06-27

### Fixed
* [Fix countQuads not being selective enough for quoted triples](https://github.com/rubensworks/rdf-stores.js/commit/060f27b0c04990e5d78912a6bd2cccc27ccc8b43)

<a name="v1.0.0-beta.2"></a>
## [v1.0.0-beta.2](https://github.com/rubensworks/rdf-stores.js/compare/v1.0.0-beta.1...v1.0.0-beta.2) - 2023-06-15

### Added
* [Expose quotedTriples feature flag in RdfStore](https://github.com/rubensworks/rdf-stores.js/commit/72f0f1b3dd0d2f8b6a425af43792b96224630683)

### Changed
* [Optimize TermDictionaryQuotedIndexed for all quoted pattern combinations](https://github.com/rubensworks/rdf-stores.js/commit/583acdacadc14ed24c1c5e27acfaffb3733f1886)
* [Use more efficient RdfStoreIndexNestedMap in TermDictionaryQuotedIndexed](https://github.com/rubensworks/rdf-stores.js/commit/cfec33892e94ab88d6363c49d2aa77a76e4ff154)

<a name="v1.0.0-beta.1"></a>
## [v1.0.0-beta.1](https://github.com/rubensworks/rdf-stores.js/compare/v1.0.0-beta.0...v1.0.0-beta.1) - 2023-06-13

Rename package to `rdf-stores`.

<a name="v1.0.0-beta.0"></a>
## [v1.0.0-beta.0] - 2023-06-13

Initial beta release
