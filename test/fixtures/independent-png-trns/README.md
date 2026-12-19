# Independent tRNS / full RGBA fixtures

All ten are valid 1×1, non-interlaced PNGs, independently generated with Python standard-library struct/zlib/binascii, using filter 0 and CRC-protected chunks. `source-samples.json` records literal source samples, bit depth, color type, transparent key and expected complete RGBA samples. It is the precision oracle; no production/pngjs decoder computes it.

The fixed contract compares non-premultiplied complete RGBA source samples and cross-depth equality by multiplying 8-bit samples by 257. Matching tRNS adds alpha zero to the original RGB/gray values. It does not discard original colors. Thus `rgba8-transparent-red.png` equals `rgb8-trns-red.png`, but explicit red/blue at alpha zero remain different. Gray127 and 16-bit red257 provide equivalent-representation controls. RGB16 pixel257 against tRNS key256 remains opaque; matching must precede depth reduction. Native Chrome only validates encoding, because Canvas display output loses transparent source color information.

Primary oracle: [PNG alpha representation §6.2](https://www.w3.org/TR/png-3/#6AlphaRepresentation), [tRNS §11.3.1.1](https://www.w3.org/TR/png-3/#11tRNS). Complete-source equality at alpha zero is the parent's explicit product contract, not a claim that different invisible colors must look different on screen.
