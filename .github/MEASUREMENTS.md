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
