#!/usr/bin/env node
// Files stored in pieces (tools/*.py --chunk-size) read as the whole file does, and only the pieces read are loaded.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MemoryFileStorage, ServerFileStorageWrapper } from "../../src/browser/filestorage.js";

const PIECE = 256 * 1024, content = new Uint8Array(crypto.randomBytes(PIECE * 5 + 1234)), loaded = [];
const storage = new ServerFileStorageWrapper(new MemoryFileStorage(), "x", () => { throw new Error("not compressed"); });
storage.load_from_server = async function(name, length)
{
    const index = +name.split(".").pop();
    loaded.push(index);
    await new Promise(resolve => setTimeout(resolve, 5 * Math.random()));
    const data = content.slice(index * PIECE, (index + 1) * PIECE);
    assert.equal(data.length, length);
    await this.cache(name, data);
    return data;
};
const name = "0123456789.256k.bin", read = (offset, count) => storage.read(name, offset, count, content.length);
const check = async (offset, count) => assert.deepEqual(Buffer.from(await read(offset, count)), Buffer.from(content.subarray(offset, offset + count)));

await check(PIECE + 100, 4096);
assert.deepEqual(loaded, [1]);
await Promise.all([check(PIECE * 3 - 10, 20), check(PIECE * 3 - 5, 8)]);   // over a boundary, twice at once
assert.deepEqual(loaded, [1, 2, 3]);
await check(content.length - 100, 4096);   // past the end
await check(content.length, 10);
await check(0, content.length);
assert.deepEqual(loaded.slice().sort(), [0, 1, 2, 3, 4, 5]);
console.log("file pieces passed");
