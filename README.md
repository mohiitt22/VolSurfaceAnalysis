# 60-DTE implied-volatility relative-value framework

Research engine for detecting cheap / expensive points and structures on a
single ~60-DTE implied-volatility slice.  The objective is **predictive
relative value**, not minimum surface RMSE.

## Holdout

| Window | Dates | Use |
|---|---|---|
| Research / train / tune | 2025-06-05 … 2026-09-08 | Fitting, z-thresholds, ML, feature decisions |
| Gap | 2026-09-09, 2026-09-10 | Not used for training or tuning |
| Frozen test | **2026-09-11** | Signal generation only, after freeze |
| After test | 2026-09-14 … | Outcome scoring of the frozen decision only |

## Dashboard

### ES Options Desk

The local desk discovers
timestamped snapshots in `<DTE>/<YYYY-MM-DD>/YY-MM-DD HH-MM.csv`. Capture
times follow the filenames. The futures last price supplies the reference for
log moneyness. Select a DTE and contract for history, or a second DTE for a
snapshot comparison. Fly history uses the package price at fixed strikes for
each capture. A missing two-sided quote on any required leg leaves the midpoint
unavailable for that capture.

On Windows, the local desk can read the current values of an open Microsoft
Excel workbook through `pywin32`. Start the server with a Python environment
that has `pywin32`, keep Excel and its CME Direct connection open, and click
**Start Live**. Set the open workbook title at startup with `--live-workbook "Workbook title"`.
Chain sheets such as **60D Chain** and sheets named with a DTE such as **60DTE**
are detected automatically. Use repeated `--live-sheet "60DTE=Sheet name"`
arguments to specify other sheet names. The bridge reads the workbook’s
shared-strike chain layout and also supports the archive-style chain layout.

Live mode reads Excel approximately every 15 seconds and holds the latest
snapshot in browser memory. Select a saved capture for comparison. The time
shown is the Excel read time in UTC. **Stop Live** returns to saved snapshots.
On the hosted GitHub Pages desk, **Start Live** connects to the same Windows
server at `127.0.0.1:8777`. Start the local server on that computer first and
allow loopback network access if the browser prompts. Use **Choose folder** on
the hosted desk to load saved captures for comparison.

Open **ES Options Desk** from the VolSurface navigation. To start a local copy
with an automatically refreshed capture folder, run this from the repository root:

```powershell
python tools/es_chain_desk.py "C:\path\to\ES Data" --port 8777
```

Open [the local desk](http://127.0.0.1:8777/es-chain/). Point the server at the
logger root to include its `hour` and `minute` archives, or at a folder of
CSV, TSV or tab-delimited text exports. **Refresh files** rescans that folder.
On GitHub Pages, **Choose folder** connects the browser to a folder. Browsers
that provide only a one-time folder picker ask you to reselect the folder on
refresh. **Open files** loads only the chosen exports and refresh opens the file
picker again. The local server binds to loopback and the desk reads capture data
locally.

The desk scans capture files directly in the selected folder and in its
`hour/` and `minute/` subfolders. The capture timestamps inside the files
determine which dates and times appear. Missing dates are skipped. When the
same series and timestamp exist in both archives, the hourly capture takes
precedence.

The desk compares captures within the same option series, futures contract and
expiry, when supplied. It defaults to the previous available date at the same
clock time, or that day's most recent capture when the time is missing.
Historical premiums can use exact strikes or nearest listed deltas within
observed coverage. Smile risk reversal is put IV minus call IV. The risk reversal
structure buys the put and sells the call. Smile curvature
is the mean of wing IVs minus ATM IV. Premium z-scores and percentiles use prior
observations from the chosen sample. Exact expiry and individual leg Greeks
can be blank in older files. Synthetic bid and ask are leg-based marks in index
points, with Greeks shown in source units.

### SPX relative-value dashboard

`dashboard/` is a static desk for any structure × date:

- **CHEAP / EXPENSIVE / CANNOT DECIDE** using residual + historical z
- Separate definition cards (structural, z20/z60/z120, own-history level)
- Path chart, regime, historical hit rate, same-day cross-section
- Frozen holdout jump: 11 Sep 2026

```text
# local
start dashboard/index.html
```

- Dashboard: https://snp-60dte-iv-desk.vercel.app
- Private repo: https://github.com/Ayushkumarsingh09/snp-60dte-iv-relative-value

Vercel serves the `dashboard/` folder. Raw option chains are not in the repo.

## Run

```text
python run.py --phase 1      # data dictionary
python -m pytest tests -q
python run.py --phase all    # full pipeline
```

Outputs land in `outputs/` (`reports/`, `surfaces/`, `residuals/`,
`structures/`, `models/`, `backtests/`, `final_test/`, `plots/`).

## What the data actually is

See `outputs/reports/A_data_quality_report.md` after Phase 1.  Highlights:

- Column is `contract`, not `contact`.
- `rate` is always 0; forward comes from put-call parity.
- `put_delta` changes sign on 2026-07-16; the code always uses `abs`.
- IV is decimal.  No bid/ask / volume / OI.
- One expiry per date: nearest to 60 DTE.  Last snapshot of the day.

## Philosophy

Cheap ≠ low IV.  Cheap ≠ below SVI.  A trade requires residual + history +
model agreement + liquidity + predicted convergence + cost-aware edge.
**NO TRADE** is a valid output.

---

## SPX Fixed-Strike Butterfly Volatility Lab (Level, Skew & Curvature Simulation)

An interactive Streamlit research environment for analyzing how independent and combined implied volatility smile perturbations (**Level, Skew, and Curvature**) propagate to fixed-strike OTM butterfly spreads at constant spot, strike, and maturity.

```bash
# Run Streamlit dashboard
streamlit run app.py --server.port 8501

# Run automated tests including factor invariants
pytest
```
See [`spx-fly-dashboard/README.md`](file:///c:/Users/mohit.singh/OneDrive%20-%20hertshtengroup.com/Desktop/VolSurfaceAnalysis/spx-fly-dashboard/README.md) for full mathematical documentation and invariant proofs.

