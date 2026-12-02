-- 晚宴座位圖（取代個人桌次欄位）：後台上傳一張圖片，完成頁顯示
CREATE TABLE files (
  key         TEXT PRIMARY KEY,   -- 'seating_chart'
  mime        TEXT NOT NULL,
  data        BLOB NOT NULL,
  updated_at  TEXT NOT NULL
);
