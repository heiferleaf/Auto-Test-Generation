These PNG fixtures are independent assertion oracles. Every pixel is literal, opaque RGBA:

- `red-2x1-stored.png`: 2×1, both pixels `(255, 0, 0, 255)`, deflate level 0.
- `blue-2x1-stored.png`: 2×1, both pixels `(0, 0, 255, 255)`, deflate level 0; same byte length as red.
- `red-2x1-deflated.png`: same red pixels and dimensions, deflate level 9.
- `red-2x1-metadata.png`: same red pixels, deflate level 9 plus an ancillary tEXt chunk.
- `red-1x2-stored.png`: 1×2, both red pixels, deflate level 0; same pixel count as horizontal red.

The fixture generator is test-owned Python standard-library `struct`, `zlib`, `binascii`, not the implementation's decoder. PNG contains signature, CRC-protected IHDR/IDAT/IEND, 8-bit RGBA, non-interlaced rows with filter 0. Fixture browser validation is recorded separately in test/reports. The tests neither calculate expected results with the production decoder nor use arbitrary fake bytes as valid screenshots.

Additional independently generated boundary fixtures:

- `red-half-alpha-2x1.png`: both `(255, 0, 0, 128)`; opacity must be part of the decoded comparison.
- `red-rgb-2x1.png`: color type 2 (RGB), both `(255, 0, 0)`, decoded opaque alpha 255.
- `red-palette-2x1.png`: color type 3 (indexed), both index 0 of a red palette entry, opaque alpha 255.
- `oversized-header.png`: correctly CRC-protected 100000×100000 RGBA IHDR plus IEND and no pixel payload. Deliberately incomplete giant image used solely to demand a resource-budget error before decompression/allocation; never passed to a browser decoder.
