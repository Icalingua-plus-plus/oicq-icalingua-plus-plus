"use strict";

const assert = require("assert");
const { createHash } = require("crypto");
const { Readable } = require("stream");
const { hashNTMedia } = require("../lib/message/nt-media");
const { prepareFile } = require("../lib/message/qfile-upload");

const BLOCK_SIZE = 1024 * 1024;

function seededBytes(size) {
    const buffer = Buffer.allocUnsafe(size);
    let value = 0x12345678;
    for (let i = 0; i < size; ++i) {
        value ^= value << 13;
        value ^= value >>> 17;
        value ^= value << 5;
        buffer[i] = value;
    }
    return buffer;
}

function* chunks(buffer, sizes) {
    let offset = 0, index = 0;
    while (offset < buffer.length) {
        const end = Math.min(offset + sizes[index++ % sizes.length], buffer.length);
        yield buffer.subarray(offset, end);
        offset = end;
    }
}

// Captured from the implementation before the compression-loop optimization.
// These are cumulative, unpadded SHA-1 states serialized little-endian.
const fixtures = [
    {
        name: "seeded bytes",
        data: seededBytes(3 * BLOCK_SIZE + 129),
        states: [
            "d57213aa4128648e7f254852b0fac36d8c2f4342",
            "887c10fa76746ebe131ba37692b87b96acdeb0dd",
            "3f1d7795d193bfc511c0b6e059a3f3fc3f718fa6",
        ],
        sha1: "85d419c9ca1f64c92eedab1a7b5cc54c94c84ac0",
    },
    {
        name: "zero bytes",
        data: Buffer.alloc(3 * BLOCK_SIZE + 129),
        states: [
            "99c460eef9b1336489cc206bcde3f3a58b5a6466",
            "0e555f3d864fa4796ebc5c499da6fc8bcc0408bf",
            "8ae0f041d8d41c9d2b60eca04de46c41fb91f6dd",
        ],
        sha1: "c65cf765f6e5f5f3af6f8dfefbe6a040233d4240",
    },
    {
        name: "0xff bytes",
        data: Buffer.alloc(3 * BLOCK_SIZE + 129, 0xff),
        states: [
            "3359dc68f5dd332ab8c159fc6dfb9aed5ac56f41",
            "fbe6e53b78635596ee069f2a7aa410bd0b96e2a2",
            "5b4f60926c1ba8b10d3823d72a05f69eec5bdd9e",
        ],
        sha1: "1a570f181c6188ace36cc8b10512c22c327c6d91",
    },
];

function checkHash(actual, data, fixture, includeFinalBlockState = true) {
    const digest = createHash("sha1").update(data).digest();
    const stateCount = includeFinalBlockState ? Math.floor(data.length / BLOCK_SIZE) :
        Math.max(0, Math.ceil(data.length / BLOCK_SIZE) - 1);
    assert.deepStrictEqual(actual.sha1, digest);
    assert.strictEqual(actual.sha1Stream.length, stateCount + 1);
    assert.strictEqual(actual.sha1Stream[actual.sha1Stream.length - 1], actual.sha1);
    assert.deepStrictEqual(actual.sha1Stream.map(value => value.toString("hex")), [
        ...fixture.states.slice(0, stateCount),
        digest.toString("hex"),
    ]);
    if (data.length === fixture.data.length)
        assert.strictEqual(actual.sha1.toString("hex"), fixture.sha1);
}

describe("NT media hashing", () => {
    const sizes = [0, 1, 55, 56, 63, 64, 65, BLOCK_SIZE - 1, BLOCK_SIZE,
        BLOCK_SIZE + 1, 2 * BLOCK_SIZE - 1, 2 * BLOCK_SIZE, 2 * BLOCK_SIZE + 1,
        3 * BLOCK_SIZE, 3 * BLOCK_SIZE + 129];

    for (const fixture of fixtures) {
        for (const size of sizes) {
            it(`preserves every state for ${fixture.name}, ${size} bytes`, async () => {
                const data = fixture.data.subarray(0, size);
                // A single chunk can span several MiB; the other layouts split
                // SHA-1 blocks and MiB boundaries at different positions.
                for (const layout of [[data.length || 1], [65536], [1, 63, 64, 65, 65503, BLOCK_SIZE + 17]]) {
                    const result = await hashNTMedia(Readable.from(chunks(data, layout)), size);
                    checkHash(result, data, fixture);
                }
            });
        }
    }

    for (const size of [0, BLOCK_SIZE - 1, BLOCK_SIZE, BLOCK_SIZE + 1, 2 * BLOCK_SIZE - 1,
        2 * BLOCK_SIZE, 2 * BLOCK_SIZE + 1, 3 * BLOCK_SIZE, 3 * BLOCK_SIZE + 129]) {
        it(`preserves sliceupload states across stream chunk layouts for ${size} bytes`, async () => {
            const fixture = fixtures[0], data = fixture.data.subarray(0, size);
            for (const layout of [[data.length || 1], [65536], [1, 63, 64, 65, 65503, BLOCK_SIZE + 17]]) {
                const result = await hashNTMedia(Readable.from(chunks(data, layout)), size,
                    { includeFinalBlockState: false });
                checkHash(result, data, fixture, false);
            }
        });
    }

    it("keeps concurrent hash operations independent", async () => {
        const results = await Promise.all(fixtures.map(fixture =>
            hashNTMedia(Readable.from(chunks(fixture.data, [65503])), fixture.data.length)));
        results.forEach((result, index) => checkHash(result, fixtures[index].data, fixtures[index]));
    });

    it("propagates input stream errors", async () => {
        const error = new Error("synthetic read failure");
        async function* input() {
            yield fixtures[0].data.subarray(0, BLOCK_SIZE);
            throw error;
        }
        await assert.rejects(hashNTMedia(Readable.from(input()), 2 * BLOCK_SIZE), value => value === error);
    });

    for (const fixture of fixtures) {
        for (const size of [0, BLOCK_SIZE - 1, BLOCK_SIZE, BLOCK_SIZE + 1, 2 * BLOCK_SIZE - 1,
            2 * BLOCK_SIZE, 2 * BLOCK_SIZE + 1, 3 * BLOCK_SIZE]) {
            it(`preserves sliceupload hashes and state layout for ${fixture.name}, ${size} bytes`, async () => {
                const data = fixture.data.subarray(0, size);
                const source = await prepareFile(data);
                try {
                    const sha1 = createHash("sha1").update(data).digest();
                    assert.deepStrictEqual(source.sha1, sha1);
                    assert.deepStrictEqual(source.md5, createHash("md5").update(data).digest());
                    assert.deepStrictEqual(source.states.map(value => value.toString("hex")), size ? [
                        ...fixture.states.slice(0, Math.ceil(size / BLOCK_SIZE) - 1),
                        sha1.toString("hex"),
                    ] : []);
                    const expectedChunks = Array.from(chunks(data, [BLOCK_SIZE]), chunk =>
                        createHash("sha1").update(chunk).digest());
                    assert.deepStrictEqual(source.chunks, expectedChunks);
                } finally {
                    await source.close();
                }
            });
        }
    }
});
