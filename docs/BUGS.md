# Bug log

| Date | What went wrong | Cause | What stops it now |
|---|---|---|---|
| 2026-12-26 | Chat showed only "fetch failed" | The model service was off and the raw network error was shown | Opening the chat starts the model, sending waits until it is ready, and the error names the address. Test in `local-chat.test.ts` |
| 2026-12-26 | Flicky said it cannot search the web | Web access was never built | `container/` and `web-search.ts` |
| 2026-12-26 | A web page title could reach the clipboard through a `[TYPE:]` tag | Page titles were added before the tags were read | Local answers never run the tags, notes are added afterwards, and such pages are blocked. Test in `web-search.test.ts` |
| 2026-12-26 | A page could claim another site's address | The address came from a script run inside the page | `web.py` uses the address from its own request |
| 2026-12-26 | The web container crashed (signal 11 in lxml) | Pages were parsed in several threads | Downloads run in parallel, parsing runs one at a time |
| 2026-12-26 | Unrelated pages counted as sources | Every opened page was counted | The model drops unrelated pages before code counts the rest |
