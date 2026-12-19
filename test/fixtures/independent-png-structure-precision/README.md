# Independent PNG stream and precision fixtures

The valid fixtures are test-owned PNGs built with Python stdlib `struct` (big-endian source samples), `zlib` and `binascii.crc32`. `source-samples.json` declares the complete literal RGBA samples. No production library decodes them to calculate expected values.

`rgba16-red256/257.png` differ in the 16-bit red sample only; `rgba16-alpha256/257.png` differ in the 16-bit alpha sample only. Both differences must remain observable even if 8-bit display conversion collapses them. Cross-depth mathematical equivalence is `sample16 = sample8 * 257`: opaque red, red 1 and mixed RGB 128/64/3 have explicit equivalent representations. Browser Image.decode confirms valid PNG structure; Canvas's reduced precision is not the high-precision oracle.

`duplicate-IHDR.png` is signature + independently CRC-encoded 1×1 IHDR + the original 2×1 IHDR/IDAT/IEND. It is byte-identical to the reviewer's 102-byte counterexample. Only one IHDR is permitted; an overridden header cannot be used for dimension/resource approval.

`after-IEND-data/chunk.png` append content or a CRC-valid chunk after the original IEND. `truncated-IEND-CRC.png` omits one CRC byte. `truncated-IDAT-payload.png` ends inside the IDAT payload. `separated-IDAT.png` splits valid compressed bytes into two IDAT chunks separated by an ancillary tEXt chunk, violating consecutive IDAT ordering; `consecutive-IDAT.png` is its legal positive control with no intervening chunk. These malformed streams must explicitly fail on either side of the comparison and cannot create or change baseline files.

Format oracle: [W3C PNG chunk ordering](https://www.w3.org/TR/png-3/#5ChunkOrdering), [datastream conformance](https://www.w3.org/TR/png-3/#15Conformance), [integer serialization](https://www.w3.org/TR/png-3/#7Integers-and-byte-order). Browser tolerance for trailing data does not override the strict stream rules. The valid fixtures intentionally have no color/gamma metadata or animation.
