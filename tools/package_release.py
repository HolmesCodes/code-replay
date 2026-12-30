#!/usr/bin/env python3
"""Inspect and package a tested local build for GitHub and Marketplace. Never uploads."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile

from check_upgrade import verify_upgrade


ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "dist"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def check_sources(paths):
    private_dirs = {".idea", ".code-recordings", "node_modules", ".gradle", ".local-releases", "build", "dist",
                    ".git", ".."}
    private_suffixes = (".key", ".pem", ".p12", ".p8", ".pfx", ".ppk", ".jsonl", ".jsonl.gz", ".replay.html",
                        ".jks", ".keystore", ".mp4", ".webm", ".log", ".zip")
    for path in paths:
        name = path.lower()
        parts = PurePosixPath(name).parts
        private = any(part in private_dirs or part.startswith((".env", ".replay-restore-")) for part in parts)
        require(parts and not private and not name.startswith("/") and "\\" not in name
                and not name.endswith(private_suffixes) and ".recording.jsonl" not in name
                and not parts[-1].startswith(("code-replay-backup-", "code-replay-player-")),
                "Remove private or generated files from version control before packaging")
        require(not (ROOT / path).is_symlink(), "Unexpected symbolic link in the release tree")


def check_bundle():
    files = {path.relative_to(ROOT).as_posix() for path in (ROOT / "player").iterdir()
             if path.suffix in {".mjs", ".css", ".html"}}
    files.update({"LICENSE", "package-lock.json", "src/main/resources/META-INF/pluginIcon_dark.svg",
                  "player.html", "THIRD_PARTY_NOTICES.md"})
    actual = [f"{hashlib.sha256((ROOT / name).read_bytes()).hexdigest()}  {name}" for name in sorted(files)]
    expected = (ROOT / "player/manifest.sha256").read_text(encoding="utf-8").splitlines()
    require(actual == expected, "Player sources have changed. Rebuild and test the offline player.")


def check_distribution(version):
    archive = ROOT / "build" / "distributions" / f"code-recorder-{version}.zip"
    require(archive.is_file(), "Build the plugin ZIP before packaging.")
    return archive, read_descriptor(archive, version)


def read_descriptor(archive, version):
    with zipfile.ZipFile(archive) as distribution:
        jars = [name for name in distribution.namelist() if not name.endswith("/")]
        require(jars == [f"code-recorder/lib/code-recorder-{version}.jar"], "Unexpected plugin ZIP layout")
        jar_bytes = distribution.read(jars[0])
    with zipfile.ZipFile(io.BytesIO(jar_bytes)) as jar:
        xml = ET.fromstring(jar.read("META-INF/plugin.xml"))
        require(xml.findtext("id") == "dev.codereplay.recorder", "Stable plugin ID changed")
        require(xml.findtext("version") == version, "Stale plugin archive")
        require(xml.findtext("name") == "Code Replay", "Unexpected plugin name")
        require(xml.find("idea-version").attrib == {"since-build": "251"}, "Check IDE range")
        require([node.text for node in xml.findall("depends")] == ["com.intellij.modules.platform"],
                "Check for new plugin dependencies")
        extra_runtime = (".jar", ".exe", ".node", ".py", ".pyc", ".so", ".dylib", ".dll", ".sh", ".bat", ".ps1")
        require(not any(n.lower().endswith(extra_runtime) for n in jar.namelist()),
                "Found an additional runtime, script or native component in the plugin")
        vendor = xml.find("vendor")
        require(vendor.text == "HolmesCodes" and vendor.get("url") == "https://github.com/HolmesCodes"
                and vendor.get("email") == "codedetective221b@gmail.com", "Check public vendor information")
        for icon in ("pluginIcon.svg", "pluginIcon_dark.svg"):
            svg = ET.fromstring(jar.read("META-INF/" + icon))
            require(svg.get("width") == svg.get("height") == "40", "Expected 40 px logo")
        for name in ("LICENSE", "THIRD_PARTY_NOTICES.md", "PRIVACY.md"):
            require(jar.read("META-INF/" + name) == (ROOT / name).read_bytes(), f"Stale {name}")
        player = jar.read("player.html")
        require(player == (ROOT / "player.html").read_bytes(), "Embedded player differs from standalone player")
        require(player.count(b"<!--RECORDINGS-->") == 1, "Missing or ambiguous replay payload marker")
        require(b"connect-src 'none'" in player and b'<script src=' not in player, "Unexpected remote player resources")
        require(len(set(jar.namelist())) == len(jar.namelist()), "Duplicate JAR entries")
        require(not any("Guard.class" in n or ".recording.jsonl" in n or n.endswith("Test.class")
                        for n in jar.namelist()), "Unexpected data, tests or policy code in plugin")
        for action in xml.findall(".//action"):
            entry = action.attrib["class"].replace(".", "/") + ".class"
            require(entry in jar.namelist(), "Missing action " + entry)
    return xml


def listing_files(xml, out):
    listing = out / "marketplace"
    listing.mkdir(parents=True, exist_ok=True)
    for tag in ("description", "change-notes"):
        body = xml.findtext(tag).strip()
        require(body.startswith("<") and "TODO" not in body, f"Check {tag}")
        (listing / (tag + ".html.txt")).write_text(body + "\n", encoding="utf-8")
    media = ROOT / "docs" / "marketplace"
    shutil.copyfile(media / "getting-started.html", listing / "getting-started.html.txt")
    screenshots = sorted(media.glob("*.png"))
    require([p.stem for p in screenshots] == ["01-replay", "02-keyboard", "03-export", "04-data", "05-trim"],
            "Check listing screenshots")
    for image in screenshots:
        require(struct.unpack(">II", image.read_bytes()[16:24]) == (1280, 800), "Check listing screenshot size")
        shutil.copyfile(image, listing / image.name)
    for name in ("PRIVACY.md", "LICENSE"):
        shutil.copyfile(ROOT / name, listing / name)


def assemble(out, archive, version, revision, members):
    source = out / f"code-recorder-{version}-source.zip"
    prefix = f"code-recorder-{version}/"
    git("archive", "--format=zip", f"--prefix={prefix}", f"--output={source}", revision)
    with zipfile.ZipFile(source) as bundle:
        actual = {name for name in bundle.namelist() if not name.endswith("/")}
        require(actual == {prefix + name for name in members}, "Exported source tree differs from the index")
        require(bundle.testzip() is None, "Damaged source archive")
        require(bundle.getinfo(prefix + "gradlew").external_attr >> 16 & 0o111, "Wrapper is not executable")
    files = [source]
    for path in (archive, ROOT / "player.html", ROOT / "build/preview/demo.mp4", ROOT / "build/preview/demo.webm"):
        require(path.is_file() and path.stat().st_size, f"Missing {path.name}. Run the browser tests and Gradle build.")
        files.append(out / path.name)
        shutil.copyfile(path, files[-1])
    sums = "".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in sorted(files))
    (out / "SHA256SUMS").write_text(sums, encoding="utf-8")
    return sums


def install_release(stage, target):
    """Keep earlier local builds available for comparison and rollback."""
    previous = None
    if target.exists() or target.is_symlink():
        require(target.is_dir() and not target.is_symlink(), "Unexpected release destination")
        history = target.parent / ".local-releases"
        require(not history.is_symlink(), "Unexpected link at the previous release destination")
        history.mkdir(exist_ok=True)
        previous = Path(tempfile.mkdtemp(prefix="previous-", dir=history)) / "dist"
        target.rename(previous)
    try:
        stage.rename(target)
    except OSError:
        if previous is not None and not target.exists():
            previous.rename(target)
        raise
    if previous:
        print(f"Previous build kept in {previous.relative_to(target.parent)}")


def main():
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    version = package["version"]
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version), "Expected a numeric release version")
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    require(lock["version"] == lock["packages"][""]["version"] == version, "Refresh package-lock.json")
    require(lock["packages"][""]["devDependencies"] == package["devDependencies"],
            "Dependency list and package-lock.json differ")
    for path, needle in (
        ("build.gradle.kts", f'version = "{version}"'),
        ("src/main/kotlin/recorder/RecorderMetadata.kt", f'VERSION = "{version}"'),
        ("player/demo.mjs", f"recorderVersion: '{version}'"),
        ("CHANGELOG.md", f"## {version}"),
        ("README.md", f"code-recorder-{version}.zip"),
        ("docs/RU.md", f"code-recorder-{version}.zip"),
        ("docs/RELEASE.md", f"code-recorder-{version}.zip"),
        ("PRIVACY.md", f"Version {version}"),
    ):
        require(needle in (ROOT / path).read_text(encoding="utf-8"), f"Version mismatch in {path}")
    require(not git("status", "--porcelain").strip(), "Review and commit local changes before packaging HEAD")
    revision = git("rev-parse", "HEAD").decode().strip()
    members = git("ls-files", "-z").decode().rstrip("\0").split("\0")
    check_sources(members)
    check_bundle()
    archive, xml = check_distribution(version)
    verify_upgrade()
    with tempfile.TemporaryDirectory(prefix=".release-stage-", dir=ROOT) as temp:
        stage = Path(temp) / "dist"
        listing_files(xml, stage)
        sums = assemble(stage, archive, version, revision, members)
        require(revision == git("rev-parse", "HEAD").decode().strip() and not git("status", "--porcelain").strip(),
                "The source tree changed during packaging")
        install_release(stage, OUT)
    print(f"Checked Code Replay {version} at {revision[:12]}")
    print(sums, end="")


if __name__ == "__main__":
    main()
