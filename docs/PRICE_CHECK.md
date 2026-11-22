# Price Check (`/prices/`)

Search a medical procedure, see a best guess of its total price. Static like the rest of the site: one
JSON file of published Medicare figures, and the estimate is computed in the reader's browser.

```
data_sources/procedures.toml  --scripts/fetch_procedure_prices.py-->  data_sources/procedure-prices.json  (committed)
data_sources/procedure-prices.json  --scripts/build_site.py-->  _site/prices/index.html + _site/prices/data.json
app/static/prices.js   search, the estimate (WWPrices.estimate), the page
```

## Adding or changing a procedure

Edit `data_sources/procedures.toml` (the fields are explained at its top), then run
`.venv/bin/python scripts/fetch_procedure_prices.py` and rebuild the site. The script prints Medicare's own
description of every code: read it, because a wrong code produces a confident wrong price. A procedure
Medicare paid for fewer than 1,000 times in the year is left out (that is why vasectomy and IUD insertion
are missing: almost nobody on Medicare has them).

Notes in the list must not state dollar figures unless they come with a source (`cosmetic` is the field
for a sourced outside figure).

## The data file

`procedure-prices.json` holds only what CMS published; nothing in it is estimated.

| Field | Contents |
|---|---|
| `sources`, `retrieved` | Which CMS files, which year, when fetched |
| `multipliers.{doctor,center,hospital,anesthesia}` | `low`, `mid`, `high`: what private insurers pay as a multiple of Medicare, with `source`, `quote`, `url` |
| `states` | The states and territories with at least one figure |
| `procedures[]` | `id, name, aka, specialty, code, about, note?, cosmetic?, medicare_description` plus the figures below |
| `doctor.office`, `doctor.facility` | `[services, average Medicare allowed amount, average billed amount]`, national |
| `states.<State>.office` / `.facility` | The same triple for a state, kept only when it rests on 50 or more services |
| `center` | The national rate Medicare pays a surgery center (ASC Addendum AA), or null |
| `hospital` | `[services, allowed, billed]` for a hospital outpatient department, or null (CMS reports it per code only for procedures paid as one bundle) |
| `anesthesia` | `{code, medicare_description, fee: [services, allowed, billed]}` when the list names an anesthesia code |

"Allowed amount" is what was actually paid in total: Medicare's share plus the patient's.

## The estimate (`WWPrices.estimate` in `prices.js`)

1. **Settings.** Office is offered when at least 10% of Medicare's cases happen there and the office fee is
   at least 60% of the facility fee (a far lower office average comes from partial bills, not from doing
   the procedure in an office). Surgery center and hospital are offered when at least 10% of cases happen
   in facilities and a facility fee is known. The default is where most cases happen.
2. **Parts.** Office: the doctor's office fee. Surgery center: the doctor's facility fee + the center rate.
   Hospital: the doctor's facility fee + the hospital figure. Anesthesia is added in facilities when the
   procedure has an anesthesia code and the reader leaves the box ticked.
3. **A missing hospital figure** is estimated as the center rate × the median hospital-to-center ratio among
   the procedures that have both (about 1.85), and labelled "estimated".
4. **Medicare → private.** Each part × its multiplier: `mid` gives the best guess, `low` and `high` the
   likely range. Totals are sums of the parts.
5. **State.** The doctor's fee is the state's own when published, else national (the page says which).
   Facility and anesthesia fees are national.
6. **Rounding.** To $5 under $100, $10 under $1,000, $50 under $10,000, else $100.

## Known limits

- The multipliers are national research averages applied to every procedure. Real ratios differ by
  service (scans run higher), market and insurer.
- Medicare patients are mostly over 65, so procedures common in younger people rest on less data.
- Surgery center rates are 2026; the physician and hospital figures are 2024.
- CMS's hospital outpatient rate table (OPPS Addendum B) sits behind a license click-through, so it isn't
  fetched; hence step 3.
- Billing codes are CPT codes (American Medical Association). The page shows the code numbers and CMS's
  consumer descriptions from its public data files; names and explanations are our own.

## URLs and DOM

`/prices/?p=<id>&state=<State>&where=office|center|hospital&anesthesia=no`. The list (`nav.pc-list`) is
rendered at build time as links; `prices.js` fills prices in, filters it from `#pc-q`, and renders the
estimate into `#pc-detail`.
