// Minimal streaming ZIP writer. Every entry is STORED (method 0), so the
// archive needs no compression state and the caller can hand over one object
// at a time. Local headers carry the CRC and sizes directly (flag bit 3 is
// off), names are marked UTF-8 (flag bit 11), and a central directory plus an
// end-of-central-directory record close the archive. ZIP64 is not supported.
export type ZipEntry = { name: string; data: Uint8Array; modified?: Date };

const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const UTF8_FLAG = 0x0800;
const VERSION = 20;
const METHOD_STORE = 0;
const encoder = new TextEncoder();

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		table[index] = value >>> 0;
	}
	return table;
})();

function crc32(data: Uint8Array): number {
	let crc = 0xffffffff;
	for (let index = 0; index < data.byteLength; index++) {
		crc = CRC_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(modified: Date | undefined): { time: number; date: number } {
	const value = modified instanceof Date && !Number.isNaN(modified.getTime()) ? modified : new Date();
	let year = value.getFullYear();
	let month = value.getMonth() + 1;
	let day = value.getDate();
	let hours = value.getHours();
	let minutes = value.getMinutes();
	let seconds = value.getSeconds();

	if (year < 1980) {
		year = 1980;
		month = 1;
		day = 1;
		hours = 0;
		minutes = 0;
		seconds = 0;
	} else if (year > 2107) {
		year = 2107;
		month = 12;
		day = 31;
		hours = 23;
		minutes = 59;
		seconds = 58;
	}

	const time = (hours << 11) | (minutes << 5) | (seconds >> 1);
	const date = ((year - 1980) << 9) | (month << 5) | day;
	return { time, date };
}

function localHeader(
	name: Uint8Array,
	crc: number,
	size: number,
	dateTime: { time: number; date: number },
): Uint8Array {
	const header = new Uint8Array(LOCAL_HEADER_SIZE + name.byteLength);
	const view = new DataView(header.buffer);
	view.setUint32(0, 0x04034b50, true);
	view.setUint16(4, VERSION, true);
	view.setUint16(6, UTF8_FLAG, true);
	view.setUint16(8, METHOD_STORE, true);
	view.setUint16(10, dateTime.time, true);
	view.setUint16(12, dateTime.date, true);
	view.setUint32(14, crc, true);
	view.setUint32(18, size, true);
	view.setUint32(22, size, true);
	view.setUint16(26, name.byteLength, true);
	view.setUint16(28, 0, true);
	header.set(name, LOCAL_HEADER_SIZE);
	return header;
}

function centralHeader(
	name: Uint8Array,
	crc: number,
	size: number,
	dateTime: { time: number; date: number },
	offset: number,
): Uint8Array {
	const header = new Uint8Array(CENTRAL_HEADER_SIZE + name.byteLength);
	const view = new DataView(header.buffer);
	view.setUint32(0, 0x02014b50, true);
	view.setUint16(4, VERSION, true);
	view.setUint16(6, VERSION, true);
	view.setUint16(8, UTF8_FLAG, true);
	view.setUint16(10, METHOD_STORE, true);
	view.setUint16(12, dateTime.time, true);
	view.setUint16(14, dateTime.date, true);
	view.setUint32(16, crc, true);
	view.setUint32(20, size, true);
	view.setUint32(24, size, true);
	view.setUint16(28, name.byteLength, true);
	view.setUint16(30, 0, true);
	view.setUint16(32, 0, true);
	view.setUint16(34, 0, true);
	view.setUint16(36, 0, true);
	view.setUint32(38, 0, true);
	view.setUint32(42, offset, true);
	header.set(name, CENTRAL_HEADER_SIZE);
	return header;
}

function endOfCentralDirectory(count: number, centralSize: number, centralOffset: number): Uint8Array {
	const record = new Uint8Array(EOCD_SIZE);
	const view = new DataView(record.buffer);
	view.setUint32(0, 0x06054b50, true);
	view.setUint16(4, 0, true);
	view.setUint16(6, 0, true);
	view.setUint16(8, count, true);
	view.setUint16(10, count, true);
	view.setUint32(12, centralSize, true);
	view.setUint32(16, centralOffset, true);
	view.setUint16(20, 0, true);
	return record;
}

function zip64Error(reason: string): Error {
	return new Error(`ZIP64 is required (${reason}) but not supported`);
}

export function zipStream(entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>): ReadableStream<Uint8Array> {
	let iterator: AsyncIterator<ZipEntry> | Iterator<ZipEntry> | undefined;
	let offset = 0;
	let count = 0;
	let finished = false;
	const central: Uint8Array[] = [];

	function getIterator(): AsyncIterator<ZipEntry> | Iterator<ZipEntry> {
		if (!iterator) {
			const source = entries as AsyncIterable<ZipEntry>;
			if (typeof source[Symbol.asyncIterator] === 'function') {
				iterator = source[Symbol.asyncIterator]();
			} else {
				iterator = (entries as Iterable<ZipEntry>)[Symbol.iterator]();
			}
		}
		return iterator;
	}

	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					if (finished) return;
					const result = await getIterator().next();
					if (finished) return;

					if (result.done) {
						finished = true;
						let centralSize = 0;
						for (const record of central) centralSize += record.byteLength;
						if (centralSize > MAX_UINT32) throw zip64Error('central directory is too large');
						if (offset > MAX_UINT32) throw zip64Error('central directory offset is too large');
						for (const record of central) controller.enqueue(record);
						controller.enqueue(endOfCentralDirectory(count, centralSize, offset));
						controller.close();
						return;
					}

					if (count >= MAX_UINT16) throw zip64Error('too many entries');
					const entry = result.value;
					const name = encoder.encode(entry.name);
					if (name.byteLength > MAX_UINT16) throw zip64Error('entry name is too long');
					if (entry.data.byteLength > MAX_UINT32) throw zip64Error('entry is too large');

					const entryOffset = offset;
					const nextOffset = entryOffset + LOCAL_HEADER_SIZE + name.byteLength + entry.data.byteLength;
					if (nextOffset > MAX_UINT32) throw zip64Error('archive is too large');

					const crc = crc32(entry.data);
					const dateTime = dosDateTime(entry.modified);
					controller.enqueue(localHeader(name, crc, entry.data.byteLength, dateTime));
					if (entry.data.byteLength > 0) controller.enqueue(entry.data);
					central.push(centralHeader(name, crc, entry.data.byteLength, dateTime, entryOffset));
					offset = nextOffset;
					count += 1;
				} catch (error) {
					finished = true;
					controller.error(error);
				}
			},
			cancel() {
				finished = true;
				const current = iterator;
				iterator = undefined;
				if (current && typeof current.return === 'function') {
					return Promise.resolve(current.return()).then(() => undefined);
				}
			},
		},
		{ highWaterMark: 0 },
	);
}
