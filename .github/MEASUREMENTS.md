# How we measured

## Fetch

In December 2026, we tested [Xrio v0.4.0](https://github.com/xrio-ai/xrio/releases/tag/v0.4.0) and the web fetch tools built into Gemini, Claude and ChatGPT. Each tool made three attempts per page across the same 52 public pages. The six categories were shopping, travel and real estate, social, news, jobs and reference.

Each attempt was judged automatically on whether it returned the real page. A block page didn't count as a success.

| Tool    | Attempts that returned the real page |
| ------- | -----------------------------------: |
| Xrio    |                                95.5% |
| Gemini  |                                47.4% |
| Claude  |                                41.0% |
| ChatGPT |                                14.7% |

The 2x comparison divides Xrio's success rate by the highest rate among the AI models' tools, Gemini's, and rounds the result. It describes these pages and test conditions. Results can vary by site and connection.
