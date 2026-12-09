import os
import re
from datetime import datetime
import requests
from bs4 import BeautifulSoup

LNI_URL = "https://www.lni.wa.gov/licensing-permits/other-licenses-permits/asbestos-certification"
SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
SUPABASE_KEY = os.environ["SUPABASE_KEY"]

HEADERS = {
    "apikey": SUPABASE_KEY,
    "Content-Type": "application/json",
    "Prefer": "return=representation",
}
if SUPABASE_KEY.startswith("eyJ"):
    HEADERS["Authorization"] = f"Bearer {SUPABASE_KEY}"


def fetch_asbestos_contractors():
    resp = requests.get(LNI_URL, timeout=30, headers={"User-Agent": "Mozilla/5.0"})
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")

    records = {}
    # Scan table rows or list items that contain both a 9-digit UBI and an ABCN cert number
    for block in soup.find_all(["tr", "li"]):
        text = " ".join(block.get_text(" ", strip=True).split())
        ubi_match = re.search(r"UBI:\s*(\d{9})", text, re.IGNORECASE)
        cert_match = re.search(r"\b(ABCN\d+)\b", text)
        if not ubi_match or not cert_match:
            continue

        ubi = ubi_match.group(1)
        cert_num = cert_match.group(1)

        # Expiration date (MM/DD/YYYY -> YYYY-MM-DD)
        exp_date = None
        date_match = re.search(r"\b(\d{2}/\d{2}/\d{4})\b", text)
        if date_match:
            try:
                exp_date = datetime.strptime(date_match.group(1), "%m/%d/%Y").strftime("%Y-%m-%d")
            except ValueError:
                pass

        # Email (strip occasional spaces L&I inserts after '@')
        cleaned = re.sub(r"@\s+", "@", text)
        email_match = re.search(r"[\w.+-]+@[\w-]+\.[\w.-]+", cleaned)
        email = email_match.group(0).lower() if email_match else None

        records[ubi] = {
            "is_asbestos_certified": True,
            "asbestos_cert_num": cert_num,
            "asbestos_exp_date": exp_date,
            "asbestos_contact_email": email,
        }

    return records


def sync_to_supabase(records):
    matched = 0
    for ubi, payload in records.items():
        url = f"{SUPABASE_URL}/rest/v1/wa_contractor_leads?ubi=eq.{ubi}"
        r = requests.patch(url, headers=HEADERS, json=payload, timeout=15)
        if r.status_code in (200, 204):
            if r.text and r.json():
                matched += len(r.json())
        else:
            print(f"[WARN] UBI {ubi} failed ({r.status_code}): {r.text[:150]}")
    print(f"Done. Parsed {len(records)} certified asbestos contractors; matched & enriched {matched} rows in wa_contractor_leads.")


if __name__ == "__main__":
    contractors = fetch_asbestos_contractors()
    print(f"Found {len(contractors)} certified asbestos contractors on L&I.")
    sync_to_supabase(contractors)
