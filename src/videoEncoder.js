// WebCodecs H.264 encoder that writes an MP4 file through Snap.mp4Writer, plus a blob-saving helper.
// Part of the in-browser PresPlay video recorder library (not packaged with normal PresPlay).
// Load after Snap and mp4Writer.js.

Snap.plugin(function (Snap, Element, Paper, glob) {
    "use strict";

    const CODECS = ["avc1.640033", "avc1.640028", "avc1.42E033"];
    const MAX_QUEUE = 4;

    /**
     * Create an H.264 encoder that collects frames into an MP4 file.
     * Odd sizes are rounded down to even (reported in `warnings`). No B-frames are produced, so decode order
     * equals presentation order, as the MP4 writer requires.
     * @param {{width: number, height: number, fps: number, bitrate: number, keyframeInterval: number}} opts
     *     `fps` defaults to 30, `keyframeInterval` (seconds) to 2, `bitrate` (bits/s) to round(0.32 * width * height * fps), about 19.9 Mbit/s at 1080x1920 and 30 fps.
     * `addFrame` calls are serialized internally. If `addFrame` fails (bad source, encoder error) the encoder is
     * closed and later calls reject; `finish` always closes the encoder, whether it resolves or rejects.
     * @returns {Promise<{width: number, height: number, fps: number, bitrate: number, warnings: string[],
     *     addFrame: function(CanvasImageSource): Promise<void>, finish: function(): Promise<Blob>,
     *     close: function(): void}>}
     */
    Snap.videoEncoder = async function (opts) {
        opts = opts || {};
        const fps = opts.fps || 30;
        const keyframeInterval = opts.keyframeInterval || 2;
        const warnings = [];
        let width = Math.floor(opts.width), height = Math.floor(opts.height);
        if (!(width > 1 && height > 1)) throw new Error("videoEncoder: width and height must be at least 2");
        if (width % 2 || height % 2) {
            const w = width - width % 2, h = height - height % 2;
            warnings.push("Size " + opts.width + "x" + opts.height + " is odd, using " + w + "x" + h);
            console.warn(warnings[warnings.length - 1]);
            width = w;
            height = h;
        }
        const bitrate = opts.bitrate || Math.round(0.32 * width * height * fps);

        if (typeof VideoEncoder === "undefined") throw new Error("H.264 encoding is not available in this browser");
        let config = null;
        for (const codec of CODECS) {
            const candidate = {codec, width, height, bitrate, framerate: fps, avc: {format: "avc"}};
            let support = null;
            try {
                support = await VideoEncoder.isConfigSupported(candidate);
            } catch (e) {
                support = null;
            }
            if (support && support.supported) {
                config = candidate;
                break;
            }
        }
        if (!config) throw new Error("H.264 encoding is not available in this browser");

        const writer = Snap.mp4Writer({width, height, fps});
        let error = null;
        let gotConfig = false;
        let lastTimestamp = -1;
        let frameIndex = 0;
        let closed = false;
        let chain = Promise.resolve();
        const waiters = new Set();

        // Wake every pending backpressure wait (on dequeue, error or close).
        const release = () => {
            for (const w of Array.from(waiters)) w();
        };
        const fail = (e) => {
            if (!error) error = e;
            release();
        };
        const closeEncoder = () => {
            closed = true;
            if (encoder.state !== "closed") encoder.close();
            release();
        };

        const encoder = new VideoEncoder({
            output(chunk, metadata) {
                if (error) return;
                if (chunk.timestamp <= lastTimestamp) {
                    fail(new Error("videoEncoder: chunk timestamps out of order (" + chunk.timestamp +
                        " after " + lastTimestamp + "), B-frames are not supported"));
                    return;
                }
                lastTimestamp = chunk.timestamp;
                if (!gotConfig) {
                    const desc = metadata && metadata.decoderConfig && metadata.decoderConfig.description;
                    if (!desc) {
                        fail(new Error("videoEncoder: first chunk has no avcC decoder config"));
                        return;
                    }
                    writer.setAvcConfig(ArrayBuffer.isView(desc) ? new Uint8Array(desc.buffer, desc.byteOffset,
                        desc.byteLength) : new Uint8Array(desc));
                    gotConfig = true;
                }
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                writer.addSample(data, chunk.type === "key");
            },
            error: fail
        });
        encoder.configure(config);

        const keyEvery = Math.max(1, Math.round(keyframeInterval * fps));
        const throwIfFailed = () => {
            if (error) throw error;
        };
        const closedError = () => new Error("videoEncoder: encoder is closed");
        // Wait for the encoder to drain via its "dequeue" event; release() also ends the wait.
        const waitDequeue = () => new Promise((res) => {
            const done = () => {
                encoder.removeEventListener("dequeue", done);
                waiters.delete(done);
                res();
            };
            waiters.add(done);
            // Native listener on the WebCodecs object: it has no Snap/GUI event path.
            encoder.addEventListener("dequeue", done);
        });

        async function encodeFrame(source) {
            if (closed) throw closedError();
            throwIfFailed();
            try {
                const frame = new VideoFrame(source, {timestamp: Math.round(frameIndex * 1e6 / fps),
                    duration: Math.round(1e6 / fps)});
                try {
                    encoder.encode(frame, {keyFrame: frameIndex % keyEvery === 0});
                } finally {
                    frame.close();
                }
            } catch (e) {
                closeEncoder();
                throw e;
            }
            frameIndex++;
            while (encoder.encodeQueueSize > MAX_QUEUE && !error && !closed) await waitDequeue();
            throwIfFailed();
            if (closed) throw closedError();
        }

        return {
            width, height, fps, bitrate, warnings,

            /**
             * Encode one frame. Resolves once the encoder queue has room again. Calls are serialized.
             * @param {CanvasImageSource} source Canvas, image, video or ImageBitmap.
             */
            addFrame(source) {
                const p = chain.then(() => encodeFrame(source));
                chain = p.catch(() => {});
                return p;
            },

            /**
             * Flush the encoder and build the MP4. The encoder is closed on every exit path.
             * @returns {Promise<Blob>} A `video/mp4` Blob.
             */
            async finish() {
                try {
                    await chain;
                    if (closed) throw closedError();
                    try {
                        await encoder.flush();
                    } catch (e) {
                        throw error || e;
                    }
                    throwIfFailed();
                    if (!gotConfig) throw new Error("videoEncoder: no frames were encoded");
                    return writer.finish();
                } finally {
                    closeEncoder();
                }
            },

            /** Release the encoder without producing output. Pending `addFrame` calls reject. */
            close() {
                closeEncoder();
            }
        };
    };

    /**
     * Save a Blob as a file download (temporary `<a download>` click).
     * @param {Blob} blob The data.
     * @param {string} filename Suggested file name.
     */
    Snap.saveBlob = function (blob, filename) {
        const doc = Snap.document();
        const url = URL.createObjectURL(blob);
        const a = doc.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        doc.body.appendChild(a);
        a.click();
        doc.body.removeChild(a);
        // Give the browser a moment to start the download before releasing the URL.
        Snap.window().setTimeout(() => URL.revokeObjectURL(url), 10000);
    };
});
