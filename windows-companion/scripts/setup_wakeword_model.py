from __future__ import annotations

import hashlib
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

RELEASE = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1"
MODELS = {
    "embedding_model.onnx": "70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f",
    "hey_jarvis_v0.1.onnx": "94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb",
    "melspectrogram.onnx": "ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f",
}


def install_model(folder: Path, name: str, expected: str) -> None:
    target = folder / name
    if target.is_file() and hashlib.sha256(target.read_bytes()).hexdigest() == expected:
        return

    for attempt in range(3):
        try:
            with urlopen(f"{RELEASE}/{name}", timeout=25) as response:
                data = response.read(2_000_001)
            if hashlib.sha256(data).hexdigest() != expected:
                raise RuntimeError(f"Unexpected SHA-256 for {name}.")
            temporary = target.with_suffix(".download")
            temporary.write_bytes(data)
            temporary.replace(target)
            return
        except (URLError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(attempt + 1)


def main() -> None:
    models = Path(__file__).resolve().parent.parent / "models"
    models.mkdir(exist_ok=True)
    for name, digest in MODELS.items():
        install_model(models, name, digest)
    print("[wakeword-setup] Verified all three local ONNX models.")


if __name__ == "__main__":
    main()
