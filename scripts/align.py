#!/usr/bin/env python3
"""Vérifie l'alignement 16 ko des bibliothèques natives (.so) d'un APK, AAB ou AAR.

Usage :  python scripts/align.py chemin/vers/app.apk [autres fichiers ou motifs glob]

Pour chaque .so, affiche l'alignement minimal de ses segments LOAD :
  OK 0x4000  -> aligné sur 16 ko (ou plus)
  KO 0x1000  -> aligné sur 4 ko seulement
Google Play n'exige 16 ko que pour les architectures 64 bits (arm64-v8a, x86_64) ;
un KO sur armeabi-v7a ou x86 (32 bits) est sans conséquence.
"""
import glob
import os
import struct
import sys
import zipfile


def check(name, data):
    if data[:4] != b'\x7fELF': return
    is64 = data[4] == 2
    if is64:
        phoff = struct.unpack_from('<Q', data, 0x20)[0]; phentsize, phnum = struct.unpack_from('<HH', data, 0x36)
    else:
        phoff = struct.unpack_from('<I', data, 0x1C)[0]; phentsize, phnum = struct.unpack_from('<HH', data, 0x2A)
    aligns = []
    for i in range(phnum):
        off = phoff + i * phentsize
        if struct.unpack_from('<I', data, off)[0] != 1: continue
        aligns.append(struct.unpack_from('<Q', data, off + 0x30)[0] if is64 else struct.unpack_from('<I', data, off + 0x1C)[0])
    ok = all(a >= 0x4000 for a in aligns)
    print(('OK ' if ok else 'KO ') + f'{min(aligns):#x}  {name}')
def scan(path):
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            for n in z.namelist():
                if n.endswith('.so'): check(f'{os.path.basename(path)}!{n}', z.read(n))
    elif path.endswith('.so'):
        check(path, open(path, 'rb').read())
for p in sys.argv[1:]:
    for f in glob.glob(p, recursive=True): scan(f)
