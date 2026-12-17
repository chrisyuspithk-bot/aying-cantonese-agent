# AGENTS.md

## 專案

粵語電影訂票數字人。由 notebook《代理人驅動流程 (NVIDIA NIM + JSON DB)》演變而成：
FastAPI 後端 + 純靜態前端（無 build step、無框架、無外部素材）。

## 結構

- `server.py` — 全部後端邏輯：代理人循環（`run_agent`）、審批續行（`resume_after_approval`）、
  工具（`list_movies` / `list_cinemas` / `get_timeslots` / `book_tickets`）、
  `/api/tts`、`/api/stt`、`/api/db`、`/api/config`，最後 mount `web/`。
- `web/index.html` / `web/style.css` / `web/app.js` — 前端。`app.js` 內分區：
  語音合成（`voice`）、嘴型（`mouthLoop`）、辨識、對話流程、資料庫面板、設定。
- `movie_db.json` — 執行時自動建立，**唔好 commit**（已列入 `.gitignore`）。

## 重要不變量

- 代理人唔可以自己寫資料庫；一定要經工具。`book_tickets` 一定要人手批准。
- 暫停等審批時，同一批 `tool_calls` 要全部有 `tool` 回應才可以再呼叫模型，
  所以未執行嘅訂票會排入 `session.pending`，逐張處理完才繼續循環。
- 前端所有語音操作都要有 timeout：`speechSynthesis` / `<audio>` 唔一定回調 `onend`，
  卡住會令 `state.busy` 永久為 true（曾經中過）。
- 數字人嘴型有兩條路：AnalyserNode 真實音量，或者合成包絡（無聲都要郁）。

## 指令

```bash
pip install -r requirements.txt
NVIDIA_API_KEY=nvapi-... python server.py      # http://localhost:12000
python -c "import json; json.load(open('movie_db.json'))"   # 驗證資料庫
node --check web/app.js                                     # 前端語法檢查
```

想換模型／端點：`LLM_BASE_URL`、`LLM_MODEL`，或者喺網頁「設定」改（存 localStorage）。

## 已知取捨

- 對話記憶只在記憶體，重啟就無。
- 冇 Google key 時 TTS 用 `translate.google.com/translate_tts?tl=yue`，質素一般。
- `google-translate` 每段最多 180 字，`server.py:split_for_tts` 會切句。
