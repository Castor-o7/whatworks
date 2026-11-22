#!/usr/bin/env python3
"""Download Medicare's public price data for the procedures in data_sources/procedures.toml and write
data_sources/procedure-prices.json, which the Price Check page (/prices/) is built from.

Usage: .venv/bin/python scripts/fetch_procedure_prices.py   (stdlib only; needs the network; ~1 min)

Three public sources from the Centers for Medicare & Medicaid Services (CMS), all keyed by billing code:

  doctor    "Medicare Physician & Other Practitioners - by Geography and Service" (data.cms.gov).
            Per code, nationally and per state, split by place of service (office / facility): how many
            services, the average amount the practitioners billed ("submitted charge", the sticker
            price) and the average amount Medicare allowed (what was actually paid in total, Medicare's
            share plus the patient's).
  hospital  "Medicare Outpatient Hospitals - by Geography and Service" (data.cms.gov). The hospital
            outpatient department's own fee for the same code: average billed and average allowed.
            CMS publishes it per code only for procedures paid as one bundle, so many codes have none.
  center    ASC Addendum AA (cms.gov, quarterly): the national rate Medicare pays an ambulatory surgery
            center for the code. Only the code and the rate are kept; the file's descriptors are not.

Nothing is estimated here: the file holds the published numbers, and app/static/prices.js turns them
into estimates with the multipliers in MULTIPLIERS below (docs/PRICE_CHECK.md explains the method).

The JSON is committed so the site builds offline; re-run this only to add procedures or to pick up a
new year of data (update the dataset ids and the ASC file below; data.cms.gov lists them).
"""
import csv
import datetime
import io
import json
import re
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIST = ROOT / "data_sources" / "procedures.toml"
OUT = ROOT / "data_sources" / "procedure-prices.json"

API = "https://data.cms.gov/data-api/v1/dataset/{}/data"
DOCTOR = dict(
    id="6fea9d79-0129-4e4c-b1b8-23cd86a4f435", year=2024,
    title="Medicare Physician & Other Practitioners - by Geography and Service",
    url="https://data.cms.gov/provider-summary-by-type-of-service/medicare-physician-other-practitioners/"
        "medicare-physician-other-practitioners-by-geography-and-service")
HOSPITAL = dict(
    id="04baec39-4a54-400e-824d-8e75251ceda9", year=2024,
    title="Medicare Outpatient Hospitals - by Geography and Service",
    url="https://data.cms.gov/provider-summary-by-type-of-service/medicare-outpatient-hospitals/"
        "medicare-outpatient-hospitals-by-geography-and-service")
CENTER = dict(
    file="https://www.cms.gov/files/zip/october-2026-asc-approved-hcpcs-code-payment-rates.zip",
    member=re.compile(r"ASC-AA\.csv$", re.I), period="October 2026",
    title="Ambulatory Surgical Center Payment: Addendum AA, ASC Covered Surgical Procedures",
    url="https://www.cms.gov/medicare/payment/prospective-payment-systems/ambulatory-surgical-center-asc/"
        "asc-payment-rates-addenda")

# What private insurers pay relative to Medicare, from published research: [low, typical, high].
# prices.js multiplies Medicare's amounts by these; the page cites each one.
MULTIPLIERS = {
    "doctor": dict(
        low=1.18, mid=1.43, high=1.79,
        source="KFF, How Much More Than Medicare Do Private Insurers Pay? A Review of the Literature (2020)",
        quote="For physician services, private insurance paid 143% of Medicare rates, on average, "
              "ranging from 118% to 179% of Medicare rates across studies.",
        url="https://www.kff.org/medicare/issue-brief/how-much-more-than-medicare-do-private-insurers-pay-"
            "a-review-of-the-literature/"),
    "center": dict(
        low=1.0, mid=1.70, high=2.89,
        source="RAND, Prices Paid to Hospitals by Private Health Plans: Findings from Round 5.1 of an "
               "Employer-Led Transparency Initiative (2024; 2022 prices)",
        quote="Prices for common outpatient services performed in ambulatory surgical centers averaged "
              "170 percent of Medicare prices.",
        url="https://www.rand.org/pubs/research_reports/RRA1144-2-v2.html"),
    "hospital": dict(
        low=1.50, mid=2.89, high=3.58,
        source="RAND round 5.1 (outpatient facility services at 289% of Medicare, 2022); range from KFF's "
               "2020 review of outpatient hospital studies (150% to 358%)",
        quote="Outpatient facility services: 289 percent of Medicare.",
        url="https://www.rand.org/pubs/research_reports/RRA1144-2-v2.html"),
    "anesthesia": dict(
        low=3.14, mid=3.14, high=3.97,
        source="American Journal of Managed Care, Commercial and Medicare Advantage Payment for Anesthesiology "
               "Services (in-network commercial payment at 314% of Medicare); upper figure from the American "
               "Society of Anesthesiologists' 2025 commercial conversion factor survey (Medicare's rate was "
               "25.2% of the average commercial rate)",
        quote="Mean in-network commercial allowed amounts were 314% of the traditional Medicare rate.",
        url="https://www.ajmc.com/view/commercial-and-medicare-advantage-payment-for-anesthesiology-services"),
}
MIN_SERVICES = 50  # a state's figure is kept only when it rests on at least this many services
MIN_NATIONAL = 1000  # a procedure Medicare paid for fewer times than this in the year is left out
NOT_STATES = {"Unknown", "Foreign Country", "Armed Forces Europe", "Armed Forces Pacific",
              "Armed Forces Central/South America"}
AGENT = {"User-Agent": "whatworks-fetch-prices/1.0"}


def get(url, params=None, tries=4):
    if params:
        url += "?" + urllib.parse.urlencode(params)
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=AGENT), timeout=90) as resp:
                return resp.read()
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if attempt == tries - 1:
                raise SystemExit(f"Could not download {url}: {e}\nAre you offline? "
                                 f"{OUT.relative_to(ROOT)} was left unchanged.")
            time.sleep(2 * (attempt + 1))


def rows(dataset, **filters):
    params = {f"filter[{k}]": v for k, v in filters.items()}
    params["size"] = 1000
    return json.loads(get(API.format(dataset["id"]), params))


def money(text):
    return round(float(text), 2)


def doctor_rows(code):
    """-> (description, {"National"|state: {"office"|"facility": [services, allowed, billed]}})."""
    out, desc = {}, ""
    for r in rows(DOCTOR, HCPCS_Cd=code):
        desc = r["HCPCS_Desc"]
        place = {"O": "office", "F": "facility"}[r["Place_Of_Srvc"]]
        geo = "National" if r["Rndrng_Prvdr_Geo_Lvl"] == "National" else r["Rndrng_Prvdr_Geo_Desc"]
        out.setdefault(geo, {})[place] = [round(float(r["Tot_Srvcs"])), money(r["Avg_Mdcr_Alowd_Amt"]),
                                          money(r["Avg_Sbmtd_Chrg"])]
    return desc, out


def hospital_row(code):
    """The hospital outpatient department's fee for a code, nationally: [services, allowed, billed]."""
    found = [r for r in rows(HOSPITAL, HCPCS_Cd=code, Rndrng_Prvdr_Geo_Lvl="National")]
    if not found:
        return None
    r = max(found, key=lambda r: float(r["CAPC_Srvcs"]))
    return [round(float(r["CAPC_Srvcs"])), money(r["Avg_Mdcr_Alowd_Amt"]), money(r["Avg_Tot_Sbmtd_Chrgs"])]


def center_rates():
    """{code: rate} from ASC Addendum AA: codes with a payment rate of their own (packaged ones have none)."""
    archive = zipfile.ZipFile(io.BytesIO(get(CENTER["file"])))
    name = next((n for n in archive.namelist() if CENTER["member"].search(n)), None)
    if not name:
        raise SystemExit(f"No Addendum AA csv inside {CENTER['file']}: {archive.namelist()}")
    rates = {}
    for line in csv.reader(io.StringIO(archive.read(name).decode("latin-1"))):
        if len(line) < 7 or not re.fullmatch(r"[0-9A-Z]{5}", line[0].strip()):
            continue
        rate = re.sub(r"[$,\s]", "", line[-1])
        if re.fullmatch(r"[0-9]+(\.[0-9]+)?", rate) and float(rate) > 0:
            rates[line[0].strip()] = float(rate)
    if len(rates) < 1000:
        raise SystemExit(f"Only {len(rates)} rates read from {name}; the file's layout may have changed")
    return rates


def main():
    wanted = tomllib.loads(LIST.read_text(encoding="utf-8"))["procedure"]
    ids = [p["id"] for p in wanted]
    if dupes := {i for i in ids if ids.count(i) > 1}:
        raise SystemExit(f"{LIST.relative_to(ROOT)}: id used twice: {', '.join(sorted(dupes))}")
    print(f"Reading surgery center rates ({CENTER['period']})...")
    centers = center_rates()
    procedures, states, problems = [], set(), []
    for p in wanted:
        desc, geo = doctor_rows(p["code"])
        national = geo.pop("National", None)
        if not national:
            problems.append(f"{p['id']}: code {p['code']} isn't in Medicare's {DOCTOR['year']} data; left out")
            continue
        if sum(v[0] for v in national.values()) < MIN_NATIONAL:
            problems.append(f"{p['id']}: code {p['code']} has under {MIN_NATIONAL} services nationally, too few "
                            "to estimate from; left out")
            continue
        entry = {k: p[k] for k in ("id", "name", "aka", "specialty", "code", "about", "note", "cosmetic") if k in p}
        entry["medicare_description"] = desc
        entry["doctor"] = national
        entry["center"] = centers.get(p["code"])
        entry["hospital"] = hospital_row(p["code"])
        if p.get("anesthesia"):
            a_desc, a_geo = doctor_rows(p["anesthesia"])
            a = (a_geo.get("National") or {}).get("facility")
            if a:
                entry["anesthesia"] = dict(code=p["anesthesia"], medicare_description=a_desc, fee=a)
            else:
                problems.append(f"{p['id']}: anesthesia code {p['anesthesia']} has no facility data; left out")
        entry["states"] = {}
        for state, places in sorted(geo.items()):
            kept = {place: v for place, v in places.items() if v[0] >= MIN_SERVICES}
            if kept and state not in NOT_STATES:
                entry["states"][state] = kept
                states.add(state)
        procedures.append(entry)
        n = national
        print(f"  {p['code']}  {p['name'][:44]:44}  {desc[:60]}")
        print(f"         office {n.get('office', ['-'] * 3)[1]:>9}  facility {n.get('facility', ['-'] * 3)[1]:>9}"
              f"  center {entry['center'] or '-':>9}  hospital {(entry['hospital'] or ['-'] * 2)[1]:>9}"
              + (f"  anesthesia {entry['anesthesia']['fee'][1]} ({entry['anesthesia']['medicare_description'][:50]})"
                 if "anesthesia" in entry else ""))
    if len(procedures) < len(wanted) * 0.8:
        raise SystemExit(f"Only {len(procedures)} of {len(wanted)} procedures found; refusing to overwrite {OUT}")
    out = {
        "retrieved": datetime.date.today().isoformat(),
        "method": "Published Medicare figures only; nothing in this file is estimated. Each fee is "
                  "[services, average Medicare allowed amount, average billed amount] in dollars. A state's "
                  f"figure is kept when it rests on at least {MIN_SERVICES} services.",
        "sources": {"doctor": {k: v for k, v in DOCTOR.items() if k != "id"} | {"dataset": DOCTOR["id"]},
                    "hospital": {k: v for k, v in HOSPITAL.items() if k != "id"} | {"dataset": HOSPITAL["id"]},
                    "center": {k: v for k, v in CENTER.items() if k != "member"}},
        "multipliers": MULTIPLIERS,
        "states": sorted(states),
        "procedures": procedures,
    }
    head = {k: v for k, v in out.items() if k != "procedures"}
    text = json.dumps(head, indent=1, ensure_ascii=False)[:-2] + ',\n "procedures": [\n' + ",\n".join(
        "  " + json.dumps(p, ensure_ascii=False, separators=(",", ":")) for p in procedures) + "\n ]\n}\n"
    json.loads(text)
    tmp = OUT.with_suffix(".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(OUT)
    print(f"Wrote {OUT.relative_to(ROOT)}: {len(procedures)} procedures, {len(states)} states and territories")
    for line in problems:
        print(f"  warning: {line}")


if __name__ == "__main__":
    sys.exit(main())
