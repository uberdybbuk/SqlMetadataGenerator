import argparse
import json
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path


DEFAULT_TARGET = "tuncay.baskan"
DEFAULT_LIMIT = 100
DEFAULT_INTERVAL_SECONDS = 300
PS_TIMEOUT_SECONDS = 120
SCRIPTS_DIR = Path(__file__).resolve().parent / "scripts"
SCAN_INBOX_PS1 = SCRIPTS_DIR / "outlook_scan_inbox.ps1"


def _run_ps_json(script_path: Path, payload: dict) -> dict:
    if not script_path.is_file():
        raise RuntimeError(f"PowerShell scripti bulunamadi: {script_path}")
    result = subprocess.run(
        [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(script_path),
        ],
        input=json.dumps(payload, ensure_ascii=True),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=PS_TIMEOUT_SECONDS,
    )
    if result.returncode != 0:
        err = (result.stderr or result.stdout or "").strip()
        if "NO_OUTLOOK_COM" in err:
            raise RuntimeError("Classic Outlook COM (Outlook.Application) bulunamadi.")
        raise RuntimeError(f"Outlook COM hatasi: {err or 'bilinmeyen hata'}")
    out = (result.stdout or "").strip()
    return json.loads(out) if out else {}


def scan_inbox(target: str = DEFAULT_TARGET, limit: int = DEFAULT_LIMIT) -> dict:
    data = _run_ps_json(SCAN_INBOX_PS1, {"target": target, "limit": limit})
    raw_matches = data.get("matches")
    if raw_matches is None:
        matches = []
    elif isinstance(raw_matches, dict):
        matches = [raw_matches]
    else:
        matches = list(raw_matches)
    return {
        "folder": data.get("folder") or "Inbox",
        "total_in_folder": int(data.get("totalInFolder") or 0),
        "scanned": int(data.get("scanned") or 0),
        "matches": matches,
    }


def print_report(report: dict, target: str) -> None:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    matches = report["matches"]
    print(f"\n[{now}] Klasor: {report['folder']}")
    print(
        f"Incelenen: {report['scanned']} / {report['total_in_folder']} | "
        f"Aranan (To/CC): '{target}' | Eslesen: {len(matches)}"
    )
    print("-" * 80)
    if not matches:
        print("Eslesen e-posta bulunamadi.")
        return

    for idx, mail in enumerate(matches, start=1):
        received = mail.get("received") or "-"
        matched_in = mail.get("matchedIn") or "-"
        sender = mail.get("sender") or "-"
        subject = mail.get("subject") or "(Konu yok)"
        to_val = mail.get("to") or "-"
        cc_val = mail.get("cc") or "-"

        print(f"{idx:>3}. [{received}] ({matched_in}) {subject}")
        print(f"     From: {sender}")
        print(f"     To:   {to_val}")
        if cc_val and cc_val != "-":
            print(f"     CC:   {cc_val}")


def sleep_interruptible(seconds: int) -> None:
    deadline = time.monotonic() + seconds
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(1.0, remaining))


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Local Outlook mailbox'taki son e-postalari COM uzerinden periyodik tarar."
    )
    parser.add_argument(
        "--target",
        default=DEFAULT_TARGET,
        help=f"To/CC icinde aranacak ifade (varsayilan: {DEFAULT_TARGET})",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=DEFAULT_LIMIT,
        help=f"Incelenecek en yeni e-posta sayisi (varsayilan: {DEFAULT_LIMIT})",
    )
    parser.add_argument(
        "--interval",
        type=int,
        default=DEFAULT_INTERVAL_SECONDS,
        help=f"Tarama araligi, saniye (varsayilan: {DEFAULT_INTERVAL_SECONDS})",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Sadece bir kez tarayip cik.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.limit <= 0:
        print("--limit pozitif bir sayi olmali.", file=sys.stderr)
        return 2
    if args.interval <= 0:
        print("--interval pozitif bir sayi olmali.", file=sys.stderr)
        return 2

    while True:
        try:
            report = scan_inbox(target=args.target, limit=args.limit)
            print_report(report, args.target)
        except Exception as exc:
            now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            print(f"\n[{now}] Hata: {exc}", file=sys.stderr)
            if args.once:
                return 1

        if args.once:
            return 0

        print(f"\nSonraki tarama {args.interval} saniye sonra... (cikis icin Ctrl+C)", flush=True)
        sleep_interruptible(args.interval)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nDurduruldu.")
        sys.exit(130)
