# Fixed-size Adam7 inflation boundary fixtures

`adam7-1x1-valid.png` declares a 1×1, 8-bit RGBA Adam7 image with opaque red `(255,0,0,255)`. Adam7 has one occupied pass for 1×1, so exactly five filtered bytes are required: filter byte 0 plus four samples.

`adam7-1x1-extra-8MiB.png` has the same legal IHDR and CRC-protected chunks but appends exactly 8×1024×1024 zero bytes to the decompressed scan stream. The encoded PNG is 8223 bytes; actual compressed payload expands to 8388613 bytes. It is malformed regardless of whether a viewer renders its first pixel. This finite specimen tests rejecting excess decompressed scan data with an output bound, rather than expanding the whole payload and checking scanline size afterward. It is deliberately small enough to reproduce without an OOM probe.

Both files are independently constructed with Python stdlib struct/zlib/binascii. The excessive file has the same declared size and literal scan data as the independent reviewer's fixed 8MiB probe; this independent compression produces one extra encoded byte. Resource tests preserve original inflateSync arguments and results and only record the exercised output/options; the instrumentation does not add a cap, fabricate rejection or alter decoding. Valid interlace acceptance is a positive control. Production-wide 64Mi encoded/pixel limits remain separate unchanged constraints.
