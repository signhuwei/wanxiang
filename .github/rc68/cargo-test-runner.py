import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


def main() -> int:
    executable = Path(sys.argv[1]).absolute()
    arguments = sys.argv[2:]
    if not re.fullmatch(r"onexd-[0-9a-f]+\.exe", executable.name, flags=re.IGNORECASE):
        return subprocess.run([executable, *arguments], check=False).returncode

    user_temp = Path(os.environ["LOCALAPPDATA"]) / "Temp"
    with tempfile.TemporaryDirectory(prefix="onexd-cargo-test-", dir=user_temp) as temp:
        copy = Path(temp) / executable.name
        shutil.copyfile(executable, copy)
        return subprocess.run([copy, *arguments], check=False).returncode


if __name__ == "__main__":
    sys.exit(main())
