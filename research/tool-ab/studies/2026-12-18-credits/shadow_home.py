"""Build a stand-in home folder for one arm, so a run can list ~/.claude/nebi and not see a file.

  python3 shadow_home.py <dest> [--hide <path relative to home>]...

Every entry of the real home becomes a symlink to the real one, except the folders on the way to a hidden
path, which are rebuilt one level at a time so the hidden entry can be left out. The other config folders
(~/.claude-*) are rebuilt one level too, because their `nebi` entry is a symlink to ~/.claude/nebi: it is
pointed at the stand-in. A run gets this folder as HOME (arm env), so `~` and `$HOME` land here; the real
paths still exist, so an agent that names /Users/<me>/.claude/nebi/... directly reaches the real file
(ab.py then reports a REMOVAL LEAK). Never deletes anything: a second call on an existing dest only adds
entries that appeared since, and stops if a hidden path is visible there.
"""
import os, sys
from pathlib import Path

REAL = Path(os.path.expanduser("~")).resolve()  # ab.py runs setup with the real HOME


def main():
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    dest = Path(os.path.expanduser(args[0])).resolve()
    hide = {args[i + 1] for i, a in enumerate(args) if a == "--hide"}
    jobs = (REAL / ".agents/nebi/jobs").resolve()
    if jobs not in dest.parents:
        sys.exit(f"shadow_home: {dest} must sit under {jobs}")
    # folders rebuilt instead of linked: the home itself, every ancestor of a hidden path, and the ~/.claude-* config
    # folders whose entries point into a rebuilt one
    shadow = {""}
    for h in hide:
        p = Path(h).parent
        while str(p) != ".":
            shadow.add(p.as_posix())
            p = p.parent
    for c in REAL.iterdir():
        if c.name.startswith(".claude-") and c.is_dir() and not c.is_symlink():
            shadow.add(c.name)

    def target(real_child):
        try:
            rel = real_child.resolve().relative_to(REAL).as_posix()
        except (ValueError, OSError):
            return real_child
        return dest / rel if rel in shadow else real_child

    def build(rel):
        src, dst = REAL / rel, dest / rel
        dst.mkdir(parents=True, exist_ok=True)
        for c in sorted(src.iterdir()):
            crel = (Path(rel) / c.name).as_posix() if rel else c.name
            if crel in hide:
                continue
            if crel in shadow and c.is_dir() and not c.is_symlink():
                build(crel)
            elif not (dst / c.name).is_symlink():
                os.symlink(target(c), dst / c.name)

    build("")
    missing = [h for h in hide if (dest / h).exists() or (dest / h).is_symlink()]
    if missing:
        sys.exit(f"shadow_home: still visible: {missing}")
    print(f"shadow_home: {dest}, hidden {sorted(hide)}")


if __name__ == "__main__":
    main()
