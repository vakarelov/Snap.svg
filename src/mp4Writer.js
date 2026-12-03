// Minimal MP4 (ISO BMFF) writer for one H.264 video track, built for WebCodecs VideoEncoder output
// (configured with `avc: {format: "avc"}`: length-prefixed access units, avcC decoder config).
// Pure JS, no DOM. Node: `module.exports = createMp4Writer`. Browser: `Snap.mp4Writer` (loaded after Snap).
//
// Layout: ftyp, mdat (all samples), moov. All samples form a single chunk.

(function (glob, factory) {
    const createMp4Writer = factory();
    if (typeof module !== "undefined" && module.exports) {
        // Node.js or CommonJS
        module.exports = createMp4Writer;
    } else if (glob && glob.Snap) {
        // Browser globals (glob is window); the file is loaded after Snap
        glob.Snap.mp4Writer = createMp4Writer;
    }
}(typeof window !== "undefined" ? window : this, function () {
    "use strict";

    const TIMESCALE = 90000;
    const U32_MAX = 0xFFFFFFFF;

    function ascii(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
        return out;
    }

    /** Big-endian unsigned integer of `bytes` bytes (up to 8; value up to 2^53). */
    function uint(value, bytes) {
        const out = new Uint8Array(bytes);
        const view = new DataView(out.buffer);
        if (bytes === 1) out[0] = value;
        else if (bytes === 2) view.setUint16(0, value);
        else if (bytes === 4) view.setUint32(0, value);
        else if (bytes === 8) {
            view.setUint32(0, Math.floor(value / 4294967296));
            view.setUint32(4, value >>> 0);
        }
        return out;
    }

    function u32s(list) {
        const out = new Uint8Array(list.length * 4);
        const view = new DataView(out.buffer);
        for (let i = 0; i < list.length; i++) view.setUint32(i * 4, list[i]);
        return out;
    }

    function concat(parts) {
        let total = 0;
        for (const p of parts) total += p.length;
        const out = new Uint8Array(total);
        let at = 0;
        for (const p of parts) {
            out.set(p, at);
            at += p.length;
        }
        return out;
    }

    /** A box: 32-bit size, 4-char type, payloads. */
    function box(type, ...payloads) {
        const body = concat(payloads);
        return concat([uint(body.length + 8, 4), ascii(type), body]);
    }

    /** A full box: box with version byte and 24-bit flags. */
    function fullBox(type, version, flags, ...payloads) {
        return box(type, uint(((version << 24) | flags) >>> 0, 4), ...payloads);
    }

    function zeros(n) {
        return new Uint8Array(n);
    }

    const MATRIX = u32s([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]);

    /**
     * Create a writer for one H.264 video track.
     * @param {{width: number, height: number, fps: number}} opts Frame size in pixels and constant frame rate.
     * @returns {{setAvcConfig: function(Uint8Array): void, addSample: function(Uint8Array, boolean): void,
     *     finishBytes: function(): Uint8Array, finishParts: function(): Uint8Array[], finish: function(): Blob}}
     */
    function createMp4Writer(opts) {
        const width = opts.width, height = opts.height, fps = opts.fps;
        if (!(width > 0 && height > 0 && fps > 0)) throw new Error("mp4Writer: width, height and fps must be positive");
        let avcC = null;
        const samples = [];
        const keyframes = [];

        return {
            /**
             * Set the AVCDecoderConfigurationRecord (WebCodecs `metadata.decoderConfig.description`).
             * @param {Uint8Array} record The avcC record bytes.
             */
            setAvcConfig(record) {
                avcC = record;
            },

            /**
             * Append one AVC-format (length-prefixed) access unit, in decode order.
             * @param {Uint8Array} data The access unit.
             * @param {boolean} isKey True for a key (sync) frame.
             */
            addSample(data, isKey) {
                samples.push(data);
                if (isKey) keyframes.push(samples.length);
            },

            /**
             * Build the complete MP4 file as one buffer (Node tests; the browser uses `finish`).
             * @returns {Uint8Array} File bytes: ftyp, mdat, moov.
             */
            finishBytes() {
                return concat(this.finishParts());
            },

            /**
             * Build the MP4 file as its parts in file order, without copying the sample data.
             * @returns {Uint8Array[]} ftyp, mdat header, every sample, moov.
             */
            finishParts() {
                if (!avcC) throw new Error("mp4Writer: avcC decoder config missing, call setAvcConfig first");
                const count = samples.length;

                // Sample timing: sample i starts at round(i * 90000 / fps), so the total is exact for any fps.
                const runs = [];
                const start = (i) => Math.round(i * TIMESCALE / fps);
                for (let i = 0; i < count; i++) {
                    const delta = start(i + 1) - start(i);
                    const last = runs[runs.length - 1];
                    if (last && last[1] === delta) last[0]++;
                    else runs.push([1, delta]);
                }
                const duration = start(count);

                let mdatSize = 0;
                for (const s of samples) mdatSize += s.length;
                const bigMdat = mdatSize + 8 > U32_MAX;
                const mdatHeader = bigMdat ? concat([uint(1, 4), ascii("mdat"), uint(mdatSize + 16, 8)])
                    : concat([uint(mdatSize + 8, 4), ascii("mdat")]);

                const ftyp = box("ftyp", ascii("isom"), uint(512, 4),
                    ascii("isom"), ascii("iso2"), ascii("avc1"), ascii("mp41"));
                const dataOffset = ftyp.length + mdatHeader.length;
                const useCo64 = dataOffset + mdatSize > U32_MAX;

                const avc1 = box("avc1", zeros(6), uint(1, 2), zeros(16), uint(width, 2), uint(height, 2),
                    uint(0x00480000, 4), uint(0x00480000, 4), zeros(4), uint(1, 2), zeros(32), uint(0x18, 2),
                    uint(0xffff, 2), box("avcC", avcC));
                const stsd = fullBox("stsd", 0, 0, uint(1, 4), avc1);
                const stts = fullBox("stts", 0, 0, uint(runs.length, 4), u32s([].concat(...runs)));
                const stsc = fullBox("stsc", 0, 0, uint(count ? 1 : 0, 4), count ? u32s([1, count, 1]) : zeros(0));
                const stsz = fullBox("stsz", 0, 0, uint(0, 4), uint(count, 4), u32s(samples.map((s) => s.length)));
                const stco = useCo64
                    ? fullBox("co64", 0, 0, uint(1, 4), uint(dataOffset, 8))
                    : fullBox("stco", 0, 0, uint(1, 4), uint(dataOffset, 4));
                const stss = fullBox("stss", 0, 0, uint(keyframes.length, 4), u32s(keyframes));
                const stbl = box("stbl", stsd, stts, stsc, stsz, stco, stss);

                const dinf = box("dinf", fullBox("dref", 0, 0, uint(1, 4), fullBox("url ", 0, 1)));
                const minf = box("minf", fullBox("vmhd", 0, 1, zeros(8)), dinf, stbl);
                const mdhd = fullBox("mdhd", 0, 0, uint(0, 4), uint(0, 4), uint(TIMESCALE, 4), uint(duration, 4),
                    uint(0x55c4, 2), zeros(2));
                const hdlr = fullBox("hdlr", 0, 0, zeros(4), ascii("vide"), zeros(12), ascii("VideoHandler\0"));
                const mdia = box("mdia", mdhd, hdlr, minf);
                const tkhd = fullBox("tkhd", 0, 3, uint(0, 4), uint(0, 4), uint(1, 4), zeros(4), uint(duration, 4),
                    zeros(8), uint(0, 2), uint(0, 2), uint(0, 2), zeros(2), MATRIX,
                    uint(width * 65536, 4), uint(height * 65536, 4));
                const trak = box("trak", tkhd, mdia);
                const mvhd = fullBox("mvhd", 0, 0, uint(0, 4), uint(0, 4), uint(TIMESCALE, 4), uint(duration, 4),
                    uint(0x00010000, 4), uint(0x0100, 2), zeros(2), zeros(8), MATRIX, zeros(24), uint(2, 4));
                const moov = box("moov", mvhd, trak);

                return [ftyp, mdatHeader].concat(samples, [moov]);
            },

            /**
             * Build the file as a Blob (browser only), from the parts: the samples are not copied into one
             * buffer first.
             * @returns {Blob} An `video/mp4` Blob.
             */
            finish() {
                return new Blob(this.finishParts(), {type: "video/mp4"});
            }
        };
    }

    return createMp4Writer;
}));
