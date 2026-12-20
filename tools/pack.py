"""Build independent review ZIPs. No credentials, publication or client checkout."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
GAMES = ROOT / "games"
MIB = 1024 * 1024
MANIFEST = re.compile(r"""<script[^>]*\bid=["']game-manifest["'][^>]*>(.*?)</script>""", re.S | re.I)
RESOURCE = re.compile(r"""\b(?:src|href)\s*=\s*["']([^"']+)["']""", re.I)


_NUM = r"(?:0|[1-9]\d*)"
_PRE = r"(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)"
# 与客户端 semver.valid() 一致的 SemVer（不含 +build）
CLIENT_VERSION = re.compile(rf"{_NUM}\.{_NUM}\.{_NUM}(?:-{_PRE}(?:\.{_PRE})*)?")


def check_client_versions(gid, meta):
    """minClientVersion 给旧客户端；minClientVersions 按端（desktop/mobile）给新客户端，缺键不限。"""
    legacy = meta.get("minClientVersion")
    if legacy is not None and not (isinstance(legacy, str) and CLIENT_VERSION.fullmatch(legacy)):
        raise ValueError(f"{gid}: invalid minClientVersion")
    split = meta.get("minClientVersions")
    if split is None:
        return
    if not isinstance(split, dict) or not split or set(split) - {"desktop", "mobile"}:
        raise ValueError(f"{gid}: minClientVersions must only use desktop/mobile keys")
    for value in split.values():
        if not (isinstance(value, str) and CLIENT_VERSION.fullmatch(value)):
            raise ValueError(f"{gid}: invalid minClientVersions value {value!r}")


def build(gid):
    folder = GAMES / gid
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", gid) or folder.resolve() != folder:
        raise ValueError("invalid game folder")
    files = {}
    for path in folder.rglob("*"):
        if path.resolve() != path:
            raise ValueError(f"linked path: {path}")
        if path.is_dir() or path.name in ("TESTING.md", "README.md"):
            continue
        rel = path.relative_to(folder)
        if any(p.startswith(".") or p == "node_modules" for p in rel.parts):
            raise ValueError(f"unexpected file: {rel}")
        files[rel.as_posix()] = path.read_bytes()
    html = files["index.html"].decode()
    matches = MANIFEST.findall(html)
    if len(matches) != 1:
        raise ValueError(f"{gid}: expected exactly one manifest")
    meta = json.loads(matches[0])
    version = meta["version"]
    if meta["id"] != gid or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError(f"{gid}: invalid identity")
    check_client_versions(gid, meta)
    for resource in RESOURCE.findall(html):
        name = re.split("[?#]", resource)[0].removeprefix("./")
        if name and not name.startswith(("/bridge-api/", "data:")) and name not in files:
            raise ValueError(f"{gid}: missing or external resource {resource}")
    if meta.get("runtime") == "host":
        if meta.get("core", "game-core.js") != "game-core.js" or "/bridge-api/game-runtime-bridge.js" not in html:
            raise ValueError(f"{gid}: invalid host entry")
        files["game-core.js"] = subprocess.check_output(
            ["node", ROOT / "tools/compile.cjs", folder, version], timeout=20)
        files.pop(f"{gid}-manifest.js", None)
    elif "game-core.js" in files:
        raise ValueError(f"{gid}: undeclared hosted core")
    if len(files) > 200 or sum(map(len, files.values())) > 80 * MIB:
        raise ValueError(f"{gid}: exceeds review limits")
    if len({name.casefold() for name in files}) != len(files):
        raise ValueError(f"{gid}: duplicate paths on Windows")
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        for name, body in sorted(files.items()):
            info = ZipInfo(name, (2000, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, body, compress_type=ZIP_DEFLATED)
    data = stream.getvalue()
    if len(data) > 20 * MIB:
        raise ValueError(f"{gid}: exceeds ZIP size limit")
    return version, data


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("game", nargs="?", help="game ID (default: all)")
    parser.add_argument("--out", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    ids = [args.game] if args.game else sorted(p.name for p in GAMES.iterdir() if p.is_dir())
    for gid in ids:
        version, data = build(gid)
        args.out.mkdir(parents=True, exist_ok=True)
        name = f"{gid}-{version}.zip"
        checksum = f"{hashlib.sha256(data).hexdigest()}  {name}"
        (args.out / name).write_bytes(data)
        (args.out / (name + ".sha256")).write_text(checksum + "\n", encoding="ascii")
        print(checksum)


if __name__ == "__main__":
    main()
