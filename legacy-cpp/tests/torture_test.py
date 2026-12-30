import concurrent.futures
import hashlib
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
SERVER_EXE = ROOT / "huffstream_server.exe"
WEB_DIR = ROOT / "web"
PORT = 18089
BASE_URL = f"http://127.0.0.1:{PORT}"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def wait_for_health(timeout_s: float = 10.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            r = requests.get(f"{BASE_URL}/api/health", timeout=1.0)
            if r.status_code == 200 and r.json().get("status") == "ok":
                return
        except requests.RequestException:
            pass
        time.sleep(0.15)
    raise RuntimeError("Server did not become healthy in time")


def compress_and_verify(name: str, payload: bytes, expected_mode_code: str, max_expected_out: int | None = None) -> dict:
    files = {"file": (name, payload, "application/octet-stream")}
    r_comp = requests.post(f"{BASE_URL}/api/compress", files=files, timeout=60)
    assert r_comp.status_code == 200, f"[{name}] compress HTTP {r_comp.status_code}: {r_comp.text}"

    mode_code = r_comp.headers.get("X-Huff-Mode-Code")
    mode_str = r_comp.headers.get("X-Huff-Mode")
    orig_size = int(r_comp.headers.get("X-Original-Size", "-1"))
    out_size = int(r_comp.headers.get("X-Output-Size", "-1"))
    crc_comp = r_comp.headers.get("X-CRC32")

    assert mode_code == expected_mode_code, (
        f"[{name}] expected mode {expected_mode_code}, got {mode_code} ({mode_str})"
    )
    assert orig_size == len(payload), f"[{name}] orig_size mismatch: {orig_size} vs {len(payload)}"
    assert out_size == len(r_comp.content), f"[{name}] out_size mismatch: {out_size} vs {len(r_comp.content)}"
    if max_expected_out is not None:
        assert out_size <= max_expected_out, f"[{name}] compressed size {out_size} > {max_expected_out}"

    dec_files = {"file": (f"{name}.huff", r_comp.content, "application/octet-stream")}
    r_dec = requests.post(f"{BASE_URL}/api/decompress", files=dec_files, timeout=60)
    assert r_dec.status_code == 200, f"[{name}] decompress HTTP {r_dec.status_code}: {r_dec.text}"

    assert r_dec.headers.get("X-Huff-Mode-Code") == expected_mode_code
    assert r_dec.headers.get("X-CRC32") == crc_comp
    assert len(r_dec.content) == len(payload), f"[{name}] roundtrip length mismatch"
    assert sha256_bytes(r_dec.content) == sha256_bytes(payload), f"[{name}] roundtrip SHA-256 mismatch"

    print(
        f"[PASS] {name:<26} | mode={mode_str:<24} | "
        f"orig={orig_size:>10} B -> comp={out_size:>10} B | crc={crc_comp}"
    )
    return {
        "name": name,
        "mode": mode_str,
        "orig": orig_size,
        "comp": out_size,
        "crc": crc_comp,
    }


def main() -> int:
    if not SERVER_EXE.exists():
        print(f"Missing server binary: {SERVER_EXE}", file=sys.stderr)
        return 1

    temp_dir = Path(tempfile.mkdtemp(prefix="huffstream_torture_"))
    proc = subprocess.Popen(
        [
            str(SERVER_EXE),
            "--host", "127.0.0.1",
            "--port", str(PORT),
            "--web-dir", str(WEB_DIR),
            "--temp-dir", str(temp_dir),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    try:
        wait_for_health()
        print("Server healthy. Starting torture test suite...")

        # Verify UI is served cleanly
        ui_resp = requests.get(f"{BASE_URL}/", timeout=5)
        assert ui_resp.status_code == 200 and "HuffStream" in ui_resp.text, "Web UI failed to load"
        print("[PASS] Web UI index.html served (HTTP 200)")

        # 1. 0-byte file
        compress_and_verify("zero_byte.bin", b"", expected_mode_code="0", max_expected_out=18)

        # 2. 1-byte file
        compress_and_verify("one_byte.bin", b"\x7f", expected_mode_code="0", max_expected_out=19)

        # 3. 10MB of 'A's -> Mode 0x02 RLE Fast-Path (only 19 bytes!)
        ten_mb_a = b"A" * (10 * 1024 * 1024)
        compress_and_verify("ten_mb_AAA.bin", ten_mb_a, expected_mode_code="2", max_expected_out=19)

        # 4. Random uncompressible binary (2MB) -> Mode 0x00 Raw Store
        random_2mb = os.urandom(2 * 1024 * 1024)
        compress_and_verify("random_2mb.bin", random_2mb, expected_mode_code="0")

        # 5. Skewed i.i.d. symbol stream (512KB) -> Mode 0x01 Canonical Huffman
        rng = random.Random(2026)
        iid_skewed = bytes(rng.choices(b"aaabbcde", k=512 * 1024))
        compress_and_verify(
            "iid_skewed_512k.bin",
            iid_skewed,
            expected_mode_code="1",
            max_expected_out=len(iid_skewed) - 1,
        )

        # 6. Compressible structured text (1MB) -> Mode 0x03 LZ77 + Canonical Huffman (much smaller than 0x01!)
        sample_line = b'{"event":"stream_chunk","status":"ok","node":"huff_arena","bytes":65536}\n'
        text_1mb = sample_line * (1024 * 1024 // len(sample_line))
        compress_and_verify(
            "structured_1mb.json",
            text_1mb,
            expected_mode_code="3",
            max_expected_out=len(text_1mb) // 4,
        )

        # 7. 10 concurrent server uploads (mixed modes 0x00, 0x01, 0x02, 0x03 & multi-MB payloads)
        print("Running 10 concurrent upload/decompress round-trips...")
        conc_iid = bytes(random.Random(99).choices(b"aaabbcd", k=256 * 1024))
        concurrent_jobs = [
            ("conc_0_zero.bin", b"", "0"),
            ("conc_1_one.bin", b"Z", "0"),
            ("conc_2_rle_5mb.bin", b"\x55" * (5 * 1024 * 1024), "2"),
            ("conc_3_rand_1mb.bin", os.urandom(1024 * 1024), "0"),
            ("conc_4_text_512k.txt", (b"Canonical Huffman Streaming Engine\n" * 15000), "3"),
            ("conc_5_rle_2mb.bin", b"X" * (2 * 1024 * 1024), "2"),
            ("conc_6_iid_256k.bin", conc_iid, "1"),
            ("conc_7_text_1mb.log", (b"[INFO] O(1) RAM ContentReceiver chunked upload ok\n" * 20000), "3"),
            ("conc_8_rle_10mb.bin", b"A" * (10 * 1024 * 1024), "2"),
            ("conc_9_text_256k.csv", (b"id,val,mode\n1,100,huff\n2,200,rle\n3,300,raw\n" * 6000), "3"),
        ]

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            futures = [
                pool.submit(compress_and_verify, name, data, mode)
                for name, data, mode in concurrent_jobs
            ]
            for fut in concurrent.futures.as_completed(futures):
                fut.result()

        # 7. Corrupt container rejection test
        bad_resp = requests.post(
            f"{BASE_URL}/api/decompress",
            files={"file": ("corrupt.huff", b"NOTHUFF_CORRUPT_DATA", "application/octet-stream")},
            timeout=10,
        )
        assert bad_resp.status_code == 400, f"Expected 400 for corrupt file, got {bad_resp.status_code}"
        print(f"[PASS] Corrupt container rejected cleanly (HTTP 400): {bad_resp.json()}")

        # Give RAII resource_releaser a brief moment to finish closing/removing last response file
        time.sleep(0.2)
        leaked = list(temp_dir.iterdir())
        assert len(leaked) == 0, f"Leaked temp files found in {temp_dir}: {leaked}"
        print(f"[PASS] Zero leaked temp files verified in {temp_dir}")

        print("\nALL TORTURE TESTS PASSED SUCCESSFULLY!")
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
