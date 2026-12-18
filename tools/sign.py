"""Sign a reviewed ZIP, never the mutable working tree. Does not upload."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
from zipfile import ZipFile

SIGNATURE = "release.sig"


def sign(data, expected, key):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Not the reviewed ZIP")
    stream = io.BytesIO(data)
    with ZipFile(stream, "a") as archive:
        names = archive.namelist()
        if ("index.html" not in names or SIGNATURE in names or len(names) >= 200
                or len(set(names)) != len(names)
                or sum(f.file_size for f in archive.infolist()) > 80 * 1024**2):
            raise ValueError("Expected an unsigned game ZIP with room for a signature")
        inventory = {name: hashlib.sha256(archive.read(name)).hexdigest() for name in names}
        message = json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode("ascii")
        signature = subprocess.run(
            ["ssh-keygen", "-Y", "sign", "-n", "undersilicon-game-v1", "-f", str(key)],
            input=message, stdout=subprocess.PIPE, check=True, timeout=30).stdout
        archive.writestr(SIGNATURE, signature)
    if len(stream.getvalue()) > 20 * 1024**2:
        raise ValueError("Signed ZIP too large")
    return stream.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip", type=Path)
    parser.add_argument("--sha256", required=True)
    args = parser.parse_args()
    private_key = Path.home() / ".config/undersilicon-game-signing/release"
    result = sign(args.zip.read_bytes(), args.sha256, private_key)
    output = args.zip.with_suffix(".signed.zip")
    with output.open("xb") as f:
        f.write(result)
    print(hashlib.sha256(result).hexdigest(), output)
