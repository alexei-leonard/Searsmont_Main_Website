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
    "Prefer": "return=minimal",
}
if SUPABASE_KEY.startswith("eyJ"):
    HEADERS["Authorization"] = f"Bearer {SUPABASE_KEY}"


def norm_name(name):
    if not name:
        return ""
    s = name.upper()
    s = re.sub(r"[^A-Z0-9\s]", " ", s)
    s = re.sub(r"\b(LLC|INC|INCORPORATED|CORP|CORPORATION|CO|LTD|LP|LLP|THE)\b", "", s)
    return " ".join(s.split())


def norm_phone(phone):
    if not phone:
        return ""
    digits = re.sub(r"\D", "", phone)
    return digits[-10:] if len(digits) >= 10 else ""


def load_supabase_lookup():
    by_name = {}
    by_phone = {}
    offset = 0
    page_size = 1000

    while True:
        url = (
            f"{SUPABASE_URL}/rest/v1/wa_contractor_leads"
            f"?select=contractor_license_number,business_name,phone_number"
            f"&limit={page_size}&offset={offset}"
        )
        r = requests.get(url, headers=HEADERS, timeout=30)
        r.raise_for_status()
        rows = r.json()
        if not rows:
            break

        for row in rows:
            lic = row["contractor_license_number"]
            n = norm_name(row.get("business_name"))
            p = norm_phone(row.get("phone_number"))
            if n:
                by_name.setdefault(n, []).append(lic)
            if p:
                by_phone.setdefault(p, []).append(lic)

        if len(rows) < page_size:
            break
        offset += page_size

    print(f"Loaded {offset + len(rows)} rows from wa_contractor_leads.")
    return by_name, by_phone


def fetch_asbestos_contractors():
    resp = requests.get(LNI_URL, timeout=30, headers={"User-Agent": "Mozilla/5.0"})
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")

    records = []
    seen_certs = set()

    for block in soup.find_all(["tr", "li"]):
        text = " ".join(block.get_text(" ", strip=True).split())
        cert_match = re.search(r"\b(ABCN\d+)\b", text)
        ubi_match = re.search(r"UBI:\s*(\d{9})", text, re.IGNORECASE)
        if not cert_match or not ubi_match:
            continue

        cert_num = cert_match.group(1)
        if cert_num in seen_certs:
            continue
        seen_certs.add(cert_num)

        # Business name sits right before "UBI:"
        raw_name = text[:ubi_match.start()].strip(" •-*|")

        # First 10-digit phone number (ignores fax if listed second)
        phone_match = re.search(r"\b(\d{3}[-.\s]\d{3}[-.\s]\d{4})\b", text)
        phone = norm_phone(phone_match.group(1)) if phone_match else ""

        # Expiration date (MM/DD/YYYY -> YYYY-MM-DD)
        exp_date = None
        date_match = re.search(r"\b(\d{2}/\d{2}/\d{4})\b", text)
        if date_match:
            try:
                exp_date = datetime.strptime(date_match.group(1), "%m/%d/%Y").strftime("%Y-%m-%d")
            except ValueError:
                pass

        # Email (strip stray spaces L&I puts after '@')
        cleaned = re.sub(r"@\s+", "@", text)
        email_match = re.search(r"[\w.+-]+@[\w-]+\.[\w.-]+", cleaned)
        email = email_match.group(0).lower() if email_match else None

        records.append({
            "raw_name": raw_name,
            "norm_name": norm_name(raw_name),
            "phone": phone,
            "payload": {
                "is_asbestos_certified": True,
                "asbestos_cert_num": cert_num,
                "asbestos_exp_date": exp_date,
                "asbestos_contact_email": email,
            },
        })

    return records


def sync_to_supabase(records, by_name, by_phone):
    matched_lics = set()

    for rec in records:
        lics = by_name.get(rec["norm_name"], [])
        if not lics and rec["phone"]:
            lics = by_phone.get(rec["phone"], [])

        for lic in lics:
            if lic in matched_lics:
                continue
            url = f"{SUPABASE_URL}/rest/v1/wa_contractor_leads?contractor_license_number=eq.{lic}"
            r = requests.patch(url, headers=HEADERS, json=rec["payload"], timeout=15)
            if r.status_code in (200, 204):
                matched_lics.add(lic)
            else:
                print(f"[WARN] {lic} failed ({r.status_code}): {r.text[:150]}")

    print(f"Done. Parsed {len(records)} L&I asbestos contractors; matched & enriched {len(matched_lics)} rows in wa_contractor_leads.")


if __name__ == "__main__":
    by_name, by_phone = load_supabase_lookup()
    contractors = fetch_asbestos_contractors()
    print(f"Found {len(contractors)} certified asbestos contractors on L&I.")
    sync_to_supabase(contractors, by_name, by_phone)
