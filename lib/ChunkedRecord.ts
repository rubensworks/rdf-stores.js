import { BigRecord } from 'big-collections';

/**
 * @deprecated Use {@link BigRecord} from big-collections instead.
 */
export class ChunkedRecord<TV> extends BigRecord<TV> {
  /**
   * @param maxChunkSize The number of keys after which a next object is started.
   */
  public constructor(maxChunkSize?: number) {
    super(undefined, maxChunkSize);
  }

  /**
   * Add a key that is not present yet.
   * @param key A key.
   * @param value A value, which may not be undefined.
   */
  public add(key: string, value: TV): void {
    this.set(key, value);
  }
}
