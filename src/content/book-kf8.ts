import { requireBook } from './book-text.js';

type RecordAt = (index: number) => Buffer;
interface Row {
  name: string;
  offset: number;
  length: number;
  fragments: number;
}

function readRow(row: Buffer, tags: Buffer, controlBytes: number): Row {
  const start = 1 + row.readUInt8(0);
  let p = start + controlBytes;
  function integer(): number {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const digit = row.readUInt8(p++);
      value = value * 128 + (digit & 127);
      if (digit & 128) return value;
    }
    throw new Error('Invalid KF8 variable-length integer.');
  }

  // TAGX values follow the packed control bytes. A saturated multi-bit
  // control field gives the byte length of its data instead of a count.
  let control = start;
  const fields = [];
  for (let i = 0; i < tags.length; i += 4) {
    if (tags.readUInt8(i + 3) & 1) {
      control++;
      continue;
    }
    const mask = tags.readUInt8(i + 2);
    const bits = row.readUInt8(control) & mask;
    if (!bits) continue;
    const unit = mask & -mask;
    const variable = bits === mask && unit !== mask;
    fields.push({
      code: tags.readUInt8(i),
      count: variable ? 0 : (bits / unit) * tags.readUInt8(i + 1),
      bytes: variable ? integer() : 0,
    });
  }
  let offset = -1,
    length = -1,
    fragments = 0;
  for (const field of fields) {
    const limit = p + field.bytes;
    requireBook(limit <= row.length);
    for (let i = 0; i < field.count || p < limit; i++) {
      const value = integer();
      if (field.code === 1 && i === 0) fragments = value;
      if (field.code === 6 && i === 0) offset = value;
      if (field.code === 6 && i === 1) length = value;
    }
  }
  requireBook(offset >= 0 && length >= 0, 'Missing KF8 section coordinates.');
  return { name: row.toString('latin1', 1, start), offset, length, fragments };
}

function index(record: RecordAt, id: number): Row[] {
  const head = record(id);
  const tagAt = head.readUInt32BE(4);
  const end = tagAt + head.readUInt32BE(tagAt + 4);
  const controls = head.readUInt32BE(tagAt + 8);
  requireBook(
    head.toString('latin1', 0, 4) === 'INDX' &&
      head.toString('latin1', tagAt, tagAt + 4) === 'TAGX',
  );
  requireBook(end <= head.length && end - tagAt <= 1024 && controls <= 32);
  const tags = head.subarray(tagAt + 12, end);
  const rows: Row[] = [];
  for (let i = 1; i <= head.readUInt32BE(24); i++) {
    const block = record(id + i);
    const table = block.readUInt32BE(20);
    const size = block.readUInt32BE(24);
    requireBook(
      block.toString('latin1', 0, 4) === 'INDX' &&
        block.toString('latin1', table, table + 4) === 'IDXT',
    );
    requireBook(rows.length + size <= 262144 && table + 4 + size * 2 <= block.length);
    for (let j = 0; j < size; j++) {
      const start = block.readUInt16BE(table + 4 + 2 * j);
      const stop = j + 1 === size ? table : block.readUInt16BE(table + 6 + 2 * j);
      requireBook(start <= stop && stop <= table);
      rows.push(readRow(block.subarray(start, stop), tags, controls));
    }
  }
  return rows;
}

// Skeletons without fragments still occupy an ordinal in the native reader.
// Insertion offsets refer to the assembled chapter, fragment offsets to its heap.
export function* kf8Chapters(record: RecordAt, header: Buffer, raw: Buffer) {
  const skeletons = index(record, header.readUInt32BE(252));
  const fragments = index(record, header.readUInt32BE(248));
  let next = 0,
    remaining = raw.length;
  for (const [ordinal, skeleton] of skeletons.entries()) {
    const { offset, length, fragments: count } = skeleton;
    if (!count) continue;
    const heap = offset + length;
    requireBook(next + count <= fragments.length && heap <= raw.length);
    const parts: Buffer[] = [];
    let inserted = 0,
      cursor = 0;
    for (let n = 0; n < count; n++) {
      const fragment = fragments[next++];
      requireBook(fragment);
      const at = Number(fragment.name) - offset - inserted;
      const start = heap + fragment.offset;
      const end = start + fragment.length;
      requireBook(
        Number.isInteger(at) && at >= cursor && at <= length && end <= raw.length,
        'Invalid KF8 fragment.',
      );
      parts.push(raw.subarray(offset + cursor, offset + at), raw.subarray(start, end));
      cursor = at;
      inserted += fragment.length;
    }
    remaining -= length + inserted;
    requireBook(remaining >= 0, 'KF8 text expansion limit exceeded.');
    parts.push(raw.subarray(offset + cursor, heap));
    yield { source: 'skel:' + ordinal, bytes: Buffer.concat(parts) };
  }
}
