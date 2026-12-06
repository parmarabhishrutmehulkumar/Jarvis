from __future__ import annotations

import importlib.util
import sys
from pathlib import Path


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    models_dir = root / "models"
    models_dir.mkdir(parents=True, exist_ok=True)

    if importlib.util.find_spec("openwakeword") is None:
        print(
            "[wakeword-setup] openwakeword is not installed in this Python environment. "
            "Run setup.ps1 or `pip install -r requirements.txt` first.",
            file=sys.stderr,
        )
        return 1

    import openwakeword.utils  # type: ignore

    print("[wakeword-setup] Downloading/verifying openWakeWord feature & 'hey_jarvis' models...")
    try:
        openwakeword.utils.download_models(
            model_names=["hey_jarvis"],
            target_directory=str(models_dir),
        )
    except TypeError:
        # Older openwakeword versions download into package resources without target_directory kwarg
        openwakeword.utils.download_models(model_names=["hey_jarvis"])

    onnx_files = list(models_dir.glob("*.onnx"))
    print(f"[wakeword-setup] Model preparation complete. Local .onnx files in {models_dir}: {len(onnx_files)}")
    for f in onnx_files:
        print(f"  - {f.name} ({f.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
