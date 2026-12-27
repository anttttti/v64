#!/usr/bin/env python3

import os
import logging
import stat
import argparse
import hashlib
import shutil
import tarfile
import sys
import io
import importlib

# keep in sync with HASH_LENGTH in fs2json.py
HASH_LENGTH = 10

# keep in sync with stored_name in fs2json.py
def stored_name(file_hash: str, size: int, use_compression: bool, chunk_size: int) -> str:
    chunked = f".{chunk_size}k" if chunk_size and size > 4 * chunk_size * 1024 else ""
    return file_hash[0:HASH_LENGTH] + chunked + (".bin.zst" if use_compression else ".bin")

def store_chunks(f, to_abs: str, chunk_size: int, zstd_module):
    for index, data in enumerate(iter(lambda: f.read(chunk_size * 1024), b"")):
        if zstd_module:
            zstd_module.compress(io.BytesIO(data), f"{to_abs}.{index}")
        else:
            with open(f"{to_abs}.{index}", "wb") as piece:
                piece.write(data)

def hash_file(filename) -> str:
    with open(filename, "rb", buffering=0) as f:
        return hash_fileobj(f)

def hash_fileobj(f) -> str:
    h = hashlib.sha256()
    for b in iter(lambda: f.read(128*1024), b""):
        h.update(b)
    return h.hexdigest()

class ZstdCompress():
    def __init__(self):
        self.zstd_lib = None
        self.zstd_builtin = False

        if sys.version_info >= (3, 14):
            self.zstd_lib = importlib.import_module("compression").zstd
            self.zstd_builtin = True
        else:
            try:
                self.zstd_lib = importlib.import_module("zstandard")
                self.zstd_builtin = False
            except ImportError:
                print("Error: zstandard module required when using --zstd flag")
                print("Install with: pip install zstandard")
                sys.exit(1)

    def compress(self, src, dst_path):
        if self.zstd_builtin:
            with src as src_file, self.zstd_lib.open(dst_path, 'wb', level=19) as dst_file:
                shutil.copyfileobj(src_file, dst_file)
        else:
            with src as src_file, open(dst_path, 'wb') as dst_file:
                self.zstd_lib.ZstdCompressor(level=19).copy_stream(src_file, dst_file)

def main():
    logging.basicConfig(format="%(message)s")
    logger = logging.getLogger("copy")
    logger.setLevel(logging.DEBUG)

    args = argparse.ArgumentParser(description="...",
                                   formatter_class=argparse.RawTextHelpFormatter)
    args.add_argument("from_path", metavar="from", help="from")
    args.add_argument("to_path", metavar="to", help="to")
    args.add_argument("--zstd", action="store_true", help="Use Zstandard compression")

    args.add_argument("--chunk-size", type=int, default=0, metavar="KiB",
                      help="Store files larger than four times this in pieces of this size, which are loaded one by one")

    args = args.parse_args()

    from_path = os.path.normpath(args.from_path)
    to_path = os.path.normpath(args.to_path)

    # Import zstd only if compression is requested
    if args.zstd:
        zstd_module = ZstdCompress()
    else:
        zstd_module = None

    if os.path.isfile(from_path):
        tar = tarfile.open(from_path, "r")
    else:
        tar = None

    if tar:
        handle_tar(logger, tar, to_path, args.zstd, zstd_module, args.chunk_size)
    else:
        handle_dir(logger, from_path, to_path, args.zstd, zstd_module, args.chunk_size)

def handle_dir(logger, from_path: str, to_path: str, use_compression: bool, zstd_module, chunk_size: int):
    def onerror(oserror):
        logger.warning(oserror)

    files = os.walk(from_path, onerror=onerror)

    for f in files:
        dirpath, dirnames, filenames = f

        for filename in filenames:
            absname = os.path.join(dirpath, filename)
            st = os.lstat(absname)
            mode = st.st_mode

            assert not stat.S_ISDIR(mode)
            if stat.S_ISLNK(mode) or stat.S_ISCHR(mode) or stat.S_ISBLK(mode) or stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode):
                continue

            file_hash = hash_file(absname)
            filename = stored_name(file_hash, st.st_size, use_compression, chunk_size)
            to_abs = os.path.join(to_path, filename)

            if os.path.exists(to_abs) or os.path.exists(to_abs + ".0"):
                logger.info("Exists, skipped {} ({})".format(to_abs, absname))
            elif "k.bin" in filename:
                logger.info("Pieces of {} {}".format(absname, to_abs))
                with open(absname, "rb") as src:
                    store_chunks(src, to_abs, chunk_size, zstd_module)
            else:
                if use_compression:
                    logger.info("Compressing {} {}".format(absname, to_abs))
                    zstd_module.compress(open(absname, 'rb'), to_abs)
                else:
                    logger.info("cp {} {}".format(absname, to_abs))
                    shutil.copyfile(absname, to_abs)

def handle_tar(logger, tar, to_path: str, use_compression: bool, zstd_module, chunk_size: int):
    for member in tar.getmembers():
        if member.isfile() or member.islnk():
            f = tar.extractfile(member)
            file_hash = hash_fileobj(f)
            size = f.seek(0, io.SEEK_END)
            filename = stored_name(file_hash, size, use_compression, chunk_size)
            to_abs = os.path.join(to_path, filename)

            if os.path.exists(to_abs) or os.path.exists(to_abs + ".0"):
                logger.info("Exists, skipped {} ({})".format(to_abs, member.name))
            elif "k.bin" in filename:
                logger.info("Extracted pieces of {} ({})".format(to_abs, member.name))
                f.seek(0)
                store_chunks(f, to_abs, chunk_size, zstd_module)
            else:
                if use_compression:
                    logger.info("Extracted and compressing {} ({})".format(to_abs, member.name))
                    f.seek(0)
                    zstd_module.compress(f, to_abs)
                else:
                    logger.info("Extracted {} ({})".format(to_abs, member.name))
                    to_file = open(to_abs, "wb")
                    f.seek(0)
                    shutil.copyfileobj(f, to_file)


if __name__ == "__main__":
    main()
