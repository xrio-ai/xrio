# How we measured

## Fetch

In December 2026, we tested [Xrio v0.4.0](https://github.com/xrio-ai/xrio/releases/tag/v0.4.0) against three AI tools. Each tool made three attempts per page across the same 52 public pages. The six categories were shopping, travel and real estate, social, news, jobs and reference.

We used Gemini's URL context tool and Claude's web fetch tool. For the ChatGPT row, we used web search in OpenAI's Responses API. [OpenAI describes API web search](https://openai.com/index/new-tools-for-building-agents/) as powered by the same model used for ChatGPT search.

Each attempt was judged automatically on whether it returned the real page. A block page didn't count as a success.

| Tool    | Attempts that returned the real page |
| ------- | -----------------------------------: |
| Xrio    |                                95.5% |
| Gemini  |                                47.4% |
| Claude  |                                41.0% |
| ChatGPT |                                14.7% |

We divided Xrio's success rate by each tool's success rate and rounded each ratio to one decimal place. Results can vary by site and connection.

## Search

In December 2026, we timed Xrio's search against the search tools of three AI models. Each tool searched the same 30 everyday queries three times, 90 searches per tool, all in one 15-minute window. The queries were navigational, news, factual, technical and product searches.

We measured a development build of Xrio from the `main` branch, made after [v0.4.0](https://github.com/xrio-ai/xrio/releases/tag/v0.4.0). Xrio v0.4.0, measured the same way the day before, had a typical time of 0.62 s, which rounds to the same 0.6 s. Xrio ran on a server with its Engine already started, on a connection without a proxy. Each run began with one warm-up search, which we left out of the results below, then searched the queries one at a time, three seconds apart.

We used Claude's web search tool and Gemini's grounding with Google Search. For the ChatGPT row, we used web search in OpenAI's Responses API. [OpenAI describes API web search](https://openai.com/index/new-tools-for-building-agents/) as powered by the same model used for ChatGPT search. Each AI tool's search runs on its provider's servers.

Xrio's time runs from the request to its whole answer, which arrives at once. Each AI tool's time runs from the request to its first result. Gemini returns its results only with a short answer, so its time includes that answer.

| Tool    | Searches with results | Median time |
| ------- | --------------------: | ----------: |
| Xrio    |              90 of 90 |      592 ms |
| Claude  |              90 of 90 |    1,697 ms |
| Gemini  |              90 of 90 |    3,254 ms |
| ChatGPT |              89 of 90 |    3,544 ms |

Each median is over the searches that returned results. The README's typical search time is the median rounded to a tenth of a second. We divided each tool's median by Xrio's median and rounded each ratio to one decimal place. Results can vary by query and connection.
