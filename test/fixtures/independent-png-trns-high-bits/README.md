# PNG tRNS high-bit-mask literal fixtures

Independent Python stdlib CRC/deflate construction, 1×1 filter-0 PNGs. In gray8, source gray1 has encoded tRNS key 0x0101; its effective 8-bit key is 1, so full RGBA is `[1,1,1,0]`. In RGB8, source `[1,0,0]` has encoded uint16 keys `[0x0101,0x0100,0x0100]`; effective keys `[1,0,0]` yield full RGBA `[1,0,0,0]`. Explicit RGBA counterparts store those literal values. Both directions must match with one capture and unchanged baseline bytes.

[PNG tRNS §11.3.1.1](https://www.w3.org/TR/png-3/#11tRNS) requires decoders to mask unused key bits for depths below 16. These high bits do not make the PNG invalid. For 16-bit images all bits remain significant; original precision tests are unchanged. This is a key-interpretation correction under the existing full non-premultiplied RGBA contract, not permission to ignore transparent RGB.
