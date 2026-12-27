import { dbg_assert } from "../log.js";
import { load_file } from "../lib.js";

/** @interface */
export function FileStorageInterface() {}

/**
 * Read a portion of a file.
 * @param {string} sha256sum
 * @param {number} offset
 * @param {number} count
 * @param {number} file_size
 * @return {!Promise<Uint8Array>} null if file does not exist.
 */
FileStorageInterface.prototype.read = function(sha256sum, offset, count, file_size) {};

/**
 * Add a read-only file to the filestorage.
 * @param {string} sha256sum
 * @param {!Uint8Array} data
 * @return {!Promise}
 */
FileStorageInterface.prototype.cache = function(sha256sum, data) {};

/**
 * Call this when the file won't be used soon, e.g. when a file closes or when this immutable
 * version is already out of date. It is used to help prevent accumulation of unused files in
 * memory in the long run for some FileStorage mediums.
 */
FileStorageInterface.prototype.uncache = function(sha256sum) {};

/**
 * @constructor
 * @implements {FileStorageInterface}
 */
export function MemoryFileStorage()
{
    /**
     * From sha256sum to file data.
     * @type {Map<string,Uint8Array>}
     */
    this.filedata = new Map();
}

/**
 * @param {string} sha256sum
 * @param {number} offset
 * @param {number} count
 * @return {!Promise<Uint8Array>} null if file does not exist.
 */
MemoryFileStorage.prototype.read = async function(sha256sum, offset, count)
{
    dbg_assert(sha256sum, "MemoryFileStorage read: sha256sum should be a non-empty string");
    const data = this.filedata.get(sha256sum);

    if(!data)
    {
        return null;
    }

    return data.subarray(offset, offset + count);
};

/**
 * @param {string} sha256sum
 * @param {!Uint8Array} data
 */
MemoryFileStorage.prototype.cache = async function(sha256sum, data)
{
    dbg_assert(sha256sum, "MemoryFileStorage cache: sha256sum should be a non-empty string");
    this.filedata.set(sha256sum, data);
};

/**
 * @param {string} sha256sum
 */
MemoryFileStorage.prototype.uncache = function(sha256sum)
{
    this.filedata.delete(sha256sum);
};

/**
 * @constructor
 * @implements {FileStorageInterface}
 * @param {FileStorageInterface} file_storage
 * @param {string} baseurl
 * @param {function(number,Uint8Array):ArrayBuffer} zstd_decompress
 */
export function ServerFileStorageWrapper(file_storage, baseurl, zstd_decompress)
{
    dbg_assert(baseurl, "ServerMemoryFileStorage: baseurl should not be empty");

    if(!baseurl.endsWith("/"))
    {
        baseurl += "/";
    }

    this.storage = file_storage;
    this.baseurl = baseurl;
    this.zstd_decompress = zstd_decompress;
    /**
     * The pieces being loaded, by their name
     * @type {Map<string, !Promise<Uint8Array>>}
     */
    this.loading = new Map();
}

/**
 * Large files can be stored in pieces (--chunk-size of tools/fs2json.py and
 * tools/copy-to-sha256.py): "<hash>.256k.bin.zst" stands for the files
 * "<hash>.256k.bin.zst.0", ".1", ... of 256 KiB each before compression. A
 * program of hundreds of megabytes is then not loaded, unpacked and kept
 * whole when the guest reads a page of it.
 * @param {string} sha256sum
 * @return {number} the bytes of a piece; 0: stored whole
 */
function piece_size(sha256sum)
{
    const match = /\.(\d+)k\.bin/.exec(sha256sum);
    return match ? +match[1] * 1024 : 0;
}
const PARALLEL_PIECES = 16;

/**
 * @param {string} sha256sum
 * @param {number} index
 * @param {number} length
 * @return {!Promise<Uint8Array>}
 */
ServerFileStorageWrapper.prototype.read_piece = async function(sha256sum, index, length)
{
    const name = sha256sum + "." + index;
    const data = await this.storage.read(name, 0, length, length);
    if(data) return data;
    let loading = this.loading.get(name);
    if(!loading)
    {
        loading = this.load_from_server(name, length, sha256sum.endsWith(".zst")).finally(() => this.loading.delete(name));
        this.loading.set(name, loading);
    }
    return await loading;
};

/**
 * @param {string} sha256sum
 * @param {number} offset
 * @param {number} count
 * @param {number} file_size
 * @param {number} size
 * @return {!Promise<Uint8Array>}
 */
ServerFileStorageWrapper.prototype.read_pieces = async function(sha256sum, offset, count, file_size, size)
{
    const end = Math.min(offset + count, file_size);
    if(offset >= end) return new Uint8Array(0);
    const first = Math.floor(offset / size), last = Math.floor((end - 1) / size);
    const length = index => Math.min(size, file_size - index * size);
    if(first === last)
    {
        const piece = await this.read_piece(sha256sum, first, length(first));
        return piece.subarray(offset - first * size, end - first * size);
    }
    const result = new Uint8Array(end - offset);
    let next = first;
    const work = async () =>
    {
        while(next <= last)
        {
            const index = next++, start = index * size;
            const piece = await this.read_piece(sha256sum, index, length(index));
            const from = Math.max(offset, start), to = Math.min(end, start + size);
            result.set(piece.subarray(from - start, to - start), from - offset);
        }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_PIECES, last - first + 1) }, work));
    return result;
};

/**
 * @param {string} sha256sum
 * @param {number} file_size
 * @param {boolean=} compressed
 * @return {!Promise<Uint8Array>}
 */
ServerFileStorageWrapper.prototype.load_from_server = function(sha256sum, file_size, compressed = sha256sum.endsWith(".zst"))
{
    return new Promise((resolve, reject) =>
    {
        load_file(this.baseurl + sha256sum, { done: async buffer =>
        {
            let data = new Uint8Array(buffer);
            if(compressed)
            {
                data = new Uint8Array(
                    this.zstd_decompress(file_size, data)
                );
            }
            await this.cache(sha256sum, data);
            resolve(data);
        }});
    });
};

/**
 * @param {string} sha256sum
 * @param {number} offset
 * @param {number} count
 * @param {number} file_size
 * @return {!Promise<Uint8Array>}
 */
ServerFileStorageWrapper.prototype.read = async function(sha256sum, offset, count, file_size)
{
    const size = piece_size(sha256sum);
    if(size) return await this.read_pieces(sha256sum, offset, count, file_size, size);
    const data = await this.storage.read(sha256sum, offset, count, file_size);
    if(!data)
    {
        const full_file = await this.load_from_server(sha256sum, file_size);
        return full_file.subarray(offset, offset + count);
    }
    return data;
};

/**
 * @param {string} sha256sum
 * @param {!Uint8Array} data
 */
ServerFileStorageWrapper.prototype.cache = async function(sha256sum, data)
{
    return await this.storage.cache(sha256sum, data);
};

/**
 * @param {string} sha256sum
 */
ServerFileStorageWrapper.prototype.uncache = function(sha256sum)
{
    // (the pieces of a file stay: another file may have the same content)
    this.storage.uncache(sha256sum);
};
