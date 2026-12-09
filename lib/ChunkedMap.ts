import { BigMap } from 'big-collections';

/**
 * @deprecated Use {@link BigMap} from big-collections instead.
 */
export class ChunkedMap<TK, TV> extends BigMap<TK, TV> {
  /**
   * @param maxChunkSize The number of entries after which a next Map is started.
   */
  public constructor(maxChunkSize?: number) {
    super(undefined, maxChunkSize);
  }
}
