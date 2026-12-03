const assert = require("assert");
const createMp4Writer = require("./mp4Writer");

const CONTAINERS = ["moov", "trak", "mdia", "minf", "stbl"];

function parse(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = {top: []};
    const type = (p) => String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);

    function walk(start, end, depth) {
        let p = start;
        while (p < end) {
            let size = view.getUint32(p);
            const t = type(p + 4);
            let header = 8;
            if (size === 1) {
                size = view.getUint32(p + 8) * 4294967296 + view.getUint32(p + 12);
                header = 16;
            }
            assert.ok(size >= header && p + size <= end, "box " + t + " size fits its parent");
            const body = p + header;
            if (depth === 0) out.top.push(t);
            if (t === "mdat") out.mdatDataOffset = body;
            if (CONTAINERS.indexOf(t) >= 0) walk(body, p + size, depth + 1);
            else if (t === "mvhd") {
                out.mvhd = {timescale: view.getUint32(body + 12), duration: view.getUint32(body + 16)};
            } else if (t === "tkhd") {
                out.tkhd = {width: view.getUint32(body + 76), height: view.getUint32(body + 80),
                    flags: view.getUint32(body) & 0xffffff};
            } else if (t === "stsz") {
                out.stsz = {count: view.getUint32(body + 8), sizes: []};
                for (let i = 0; i < out.stsz.count; i++) out.stsz.sizes.push(view.getUint32(body + 12 + i * 4));
            } else if (t === "stss") {
                out.stss = {entries: []};
                const n = view.getUint32(body + 4);
                for (let i = 0; i < n; i++) out.stss.entries.push(view.getUint32(body + 8 + i * 4));
            } else if (t === "stts") {
                out.stts = {total: 0};
                const n = view.getUint32(body + 4);
                for (let i = 0; i < n; i++) {
                    out.stts.total += view.getUint32(body + 8 + i * 8) * view.getUint32(body + 12 + i * 8);
                }
            } else if (t === "stco") {
                out.stco = {entries: []};
                const n = view.getUint32(body + 4);
                for (let i = 0; i < n; i++) out.stco.entries.push(view.getUint32(body + 8 + i * 4));
            } else if (t === "co64") {
                out.co64 = true;
            } else if (t === "stsd") {
                // full box header + entry count, then the avc1 entry: 8 box header + 78 fixed bytes, then children
                const entry = body + 8;
                assert.strictEqual(type(entry + 4), "avc1");
                const entryEnd = entry + view.getUint32(entry);
                out.avc1 = {width: view.getUint16(entry + 8 + 24), height: view.getUint16(entry + 8 + 26)};
                const child = entry + 8 + 78;
                assert.strictEqual(type(child + 4), "avcC");
                assert.strictEqual(child + view.getUint32(child), entryEnd, "avcC is the last child of avc1");
                out.avcC = bytes.subarray(child + 8, child + view.getUint32(child));
            } else if (t === "ftyp") {
                out.ftyp = {brand: type(body), compat: []};
                for (let q = body + 8; q < p + size; q += 4) out.ftyp.compat.push(type(q));
            }
            p += size;
        }
        assert.strictEqual(p, end, "boxes tile their parent exactly");
    }

    walk(0, bytes.length, 0);
    return out;
}

const AVCC = Uint8Array.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80]);

const w = createMp4Writer({width: 1080, height: 1920, fps: 30});
w.setAvcConfig(AVCC);
for (let i = 0; i < 90; i++) w.addSample(new Uint8Array([0, 0, 0, 2, 0x65, i]), i % 60 === 0);
const bytes = w.finishBytes();
const boxes = parse(bytes);
assert.deepStrictEqual(boxes.top, ["ftyp", "mdat", "moov"]);
assert.strictEqual(boxes.ftyp.brand, "isom");
assert.deepStrictEqual(boxes.ftyp.compat, ["isom", "iso2", "avc1", "mp41"]);
assert.strictEqual(boxes.mvhd.duration / boxes.mvhd.timescale, 3, "3 s");
assert.strictEqual(boxes.tkhd.width, 1080 * 65536);
assert.strictEqual(boxes.tkhd.height, 1920 * 65536);
assert.strictEqual(boxes.tkhd.flags, 3, "track enabled and in movie");
assert.deepStrictEqual([boxes.avc1.width, boxes.avc1.height], [1080, 1920]);
assert.strictEqual(boxes.stsz.count, 90);
assert.ok(boxes.stsz.sizes.every((s) => s === 6), "sample sizes");
assert.deepStrictEqual(boxes.stss.entries, [1, 61], "key frames, 1-based");
assert.strictEqual(boxes.stts.total, 90 * 3000);
assert.strictEqual(boxes.avcC.length, 19);
assert.deepStrictEqual(Array.from(boxes.avcC), Array.from(AVCC));
assert.strictEqual(boxes.stco.entries[0], boxes.mdatDataOffset, "chunk offset points into mdat");
assert.ok(!boxes.co64, "small files use stco");
assert.deepStrictEqual(Array.from(bytes.subarray(boxes.mdatDataOffset, boxes.mdatDataOffset + 6)), [0, 0, 0, 2, 0x65, 0],
    "first sample bytes sit at the chunk offset");
assert.throws(() => createMp4Writer({width: 1080, height: 1920, fps: 30}).finishBytes(), /avcC/);

// finishParts (what finish() wraps in a Blob): ftyp, mdat header, the sample arrays themselves (not copied), moov;
// joined they are exactly finishBytes.
const parts = w.finishParts();
assert.strictEqual(parts.length, 90 + 3, "ftyp, mdat header, 90 samples, moov");
assert.ok(parts.every((p) => p instanceof Uint8Array), "parts are byte arrays");
const joined = Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
assert.ok(joined.equals(Buffer.from(bytes)), "parts joined equal finishBytes");

// fps that does not divide 90000: total duration is still exact
const w2 = createMp4Writer({width: 640, height: 360, fps: 24000 / 1001});
w2.setAvcConfig(AVCC);
for (let i = 0; i < 24; i++) w2.addSample(new Uint8Array([0, 0, 0, 1, 0x41]), i === 0);
const b2 = parse(w2.finishBytes());
assert.strictEqual(b2.stts.total, Math.round(24 * 90000 / (24000 / 1001)), "rounded per sample, exact total");
assert.strictEqual(b2.mvhd.duration, b2.stts.total);

console.log("mp4Writer.test.js passed");
