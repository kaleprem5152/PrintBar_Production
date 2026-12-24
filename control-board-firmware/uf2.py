#!/usr/bin/env python3
"""ELF -> UF2 for the RP2040, so the build needs no extra tool.  uf2.py in.elf out.uf2"""
import struct
import sys

elf = open(sys.argv[1], "rb").read()
assert elf[:6] == b"\x7fELF\x01\x01", "not a 32-bit little-endian ELF"
phoff, = struct.unpack_from("<I", elf, 28)
phsize, phnum = struct.unpack_from("<HH", elf, 42)
pages = {}
for i in range(phnum):
    kind, off, _virt, phys, filesz = struct.unpack_from("<5I", elf, phoff + i * phsize)
    if kind != 1 or not filesz:
        continue
    assert 0x10000000 <= phys and phys + filesz <= 0x10200000, f"segment outside flash: {phys:#x}"
    for j in range(filesz):
        a = phys + j
        pages.setdefault(a & ~0xFF, bytearray(256))[a & 0xFF] = elf[off + j]
# The bootrom erases 4 KB at a time: fill the gaps so that no old code is left in an erased-by-halves sector.
for a in range(min(pages), max(pages) + 256, 256):
    pages.setdefault(a, bytearray(256))
with open(sys.argv[2], "wb") as out:
    for n, a in enumerate(sorted(pages)):
        head = struct.pack("<8I", 0x0A324655, 0x9E5D5157, 0x2000, a, 256, n, len(pages), 0xE48BFF56)
        out.write(head + bytes(pages[a]) + bytes(476 - 256) + struct.pack("<I", 0x0AB16F30))
print(f"{sys.argv[2]}: {len(pages) * 256} bytes of flash")
