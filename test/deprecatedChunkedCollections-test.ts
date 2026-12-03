import { BigMap, BigRecord } from 'big-collections';
import { ChunkedMap, ChunkedRecord } from '../index';

describe('deprecated chunked collections', () => {
  it('ChunkedMap is a BigMap that takes the maximum chunk size', () => {
    const map = new ChunkedMap<string, number>(2);
    map.set('a', 1);
    expect(map).toBeInstanceOf(BigMap);
    expect((<any> map).maxChunkSize).toBe(2);
    expect(map.get('a')).toBe(1);
  });

  it('ChunkedRecord is a BigRecord that takes the maximum chunk size and adds keys', () => {
    const record = new ChunkedRecord<number>(2);
    record.add('a', 1);
    expect(record).toBeInstanceOf(BigRecord);
    expect((<any> record).maxChunkSize).toBe(2);
    expect(record.get('a')).toBe(1);
  });

  it('keep the default maximum chunk sizes of big-collections', () => {
    expect((<any> new ChunkedMap()).maxChunkSize).toBe((<any> new BigMap()).maxChunkSize);
    expect((<any> new ChunkedRecord()).maxChunkSize).toBe((<any> new BigRecord()).maxChunkSize);
  });
});
