# 阿影 · 粵語訂票數字人

把 notebook《代理人驅動流程 (NVIDIA NIM + JSON DB)》搬上網頁：同一個代理人、同一組工具、
同一個 `movie_db.json`，但前面加咗一個講廣東話嘅數字人 —— Google STT 聽、Google TTS 講。

```
你（講嘢 / 打字）
   ↓  Google STT（zh-HK）
瀏覽器  ──HTTP──▶  FastAPI（server.py）
                     ↓ 工具呼叫
                  代理人（NVIDIA NIM · nemotron）
                     ↓ 讀寫
                  movie_db.json
   ↑
數字人阿影：Google TTS（yue-HK）+ 即時嘴型
```

代理人唔會直接掂資料庫，只會叫工具。`book_tickets` 會暫停，等你批准先真正寫入。

---

## 快速開始

```bash
pip install -r requirements.txt
export NVIDIA_API_KEY=nvapi-xxxxxxxx      # 或者喺網頁「設定」貼入去
python server.py                          # 預設 http://localhost:12000
```

開網頁 → 撳右上角「設定」→ 貼 NVIDIA NIM API Key → 儲存 → 撳個咪講嘢。

環境變數（全部可以留空，喺網頁設定都得）：

| 變數 | 用途 | 預設 |
|------|------|------|
| `NVIDIA_API_KEY` | 代理人 API Key | 無（必須） |
| `LLM_BASE_URL` | OpenAI 相容端點 | `https://integrate.api.nvidia.com/v1` |
| `LLM_MODEL` | 模型 | `nvidia/nemotron-3-ultra-550b-a55b` |
| `GOOGLE_API_KEY` | Google Cloud TTS / STT | 無（有後備） |
| `PORT` | 連接埠 | `12000` |

---

## 語音：預設用 Google

| 功能 | 預設 | 後備 |
|------|------|------|
| **STT（聽）** | 瀏覽器 Web Speech API，`lang=zh-HK`（Chrome 背後就係 Google 語音辨識） | `Google Cloud Speech-to-Text`（`yue-HK`，要 key） |
| **TTS（講）** | Google Cloud Text-to-Speech，`yue-HK-Standard-A/B/C/D` | Google 翻譯語音（`tl=yue`，免 key）→ 瀏覽器 `zh-HK` 語音 |

想最靚嘅粵語聲，去 Google Cloud Console 開 Text-to-Speech API，攞一條 API key，
貼落「設定 → Google API Key」（或者 `export GOOGLE_API_KEY=...`）。
冇 key 都用得：STT 照用瀏覽器 Google 辨識，TTS 自動退回 Google 翻譯語音。

> 語音辨識要用 Chrome / Edge。麥克風要 HTTPS 或 localhost，瀏覽器會問你一次權限。

---

## 數字人

- 純 SVG 畫嘅半身像（`web/index.html`），零外部素材。
- 嘴型由 `AnalyserNode` 讀真實音量驅動；攞唔到音頻（例如瀏覽器語音）就用合成包絡，
  所以一定會郁嘴。
- 狀態機會轉色：待機（灰）→ 聽緊（紫）→ 諗緊（橙）→ 講緊（綠）。
- 有字幕（caption）同步顯示佢講嘅嘢。

---

## 檔案

| 檔案 | 內容 |
|------|------|
| `server.py` | FastAPI：代理人循環、工具、審批、TTS/STT 代理、靜態檔案 |
| `web/index.html` | 版面 + 數字人 SVG |
| `web/style.css` | 視覺樣式 |
| `web/app.js` | 語音、嘴型、對話、審批、設定、資料庫面板 |
| `movie_db.json` | 資料庫（第一次啟動自動建立，同 notebook 一樣） |
| `代理人驅動流程_(NVIDIA_NIM_+_JSON_DB).ipynb` | 原本嘅 notebook，冇改動 |

## API

| 方法 | 路徑 | 用途 |
|------|------|------|
| `POST` | `/api/chat` | 送一句話，行代理人 + 工具 |
| `POST` | `/api/approve` | 批准 / 拒絕暫停緊嘅訂票 |
| `POST` | `/api/reset` | 開新對話（清空 session） |
| `GET` | `/api/db` | 讀資料庫（介面用） |
| `POST` | `/api/tts` | 文字 → MP3（Google） |
| `POST` | `/api/stt` | 錄音 → 文字（Google Cloud，後備） |
| `GET` | `/api/config` | 伺服器有冇 key（唔會回傳 key） |

## 同 notebook 嘅分別

1. `input()` 換成瀏覽器：STT 收音、TTS 出聲、審批用卡片或講「批准」。
2. 對話狀態由伺服器按 `session_id` 保存，所以工具呼叫、審批可以跨請求繼續。
3. API Key 留在伺服器 / 你部機嘅 localStorage，唔會寫入原始碼。
4. 代理人提示詞改成「講廣東話、短句、唔用 Markdown」，因為答案會直接被讀出嚟。
