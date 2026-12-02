# Design notes

## Process map

```text
Browser upload or sample
        |
        v
HTTP server -> file validation -> text/image reader
                                      |
                                      v
                         deterministic invoice rules
                                      |
                                      v
                     decision + explanation + audit save
                                      |
                         Server-Sent Events to browser
```

The reader returns structured fields. The rules engine compares them with the vendor master, purchase orders, learned human rules, and prior invoices. The rules engine owns the decision; the AI explanation can only summarize the recorded checks.

## Decisions

The most serious check determines the result: rejected, needs review, needs information, then approved. Any active fraud signal forces at least `needs_review`, even if the remaining checks pass. A configured AI run that falls back to the simpler reader also requires human review. Deliberate offline mode is identified by the reader pill and can use parsed text PDFs; bundled sample scans are served with an explicit note that their values are recorded sample readings.

## Storage and live updates

Runs, extracted values, checks, decisions, trace events, uploaded source files, and reference data are stored in SQLite. Each job keeps its event history in memory and replays it when an EventSource reconnects. The tour creates a throwaway in-memory store so its setup runs do not consume real PO balances.

## Deployment boundary

The browser obtains the API base URL from `public/config.js`. Local mode leaves it empty and the backend serves the page. Split deployment points it at the Render service; CORS reflects only configured frontend origins. Uploaded evidence is served with cross-origin resource policy when CORS is configured so the Vercel page can display images and PDFs.
