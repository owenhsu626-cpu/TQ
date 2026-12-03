-- 效能：贈品已兌換數改走索引；後台以資料版本號判斷是否需要重新讀取完整名單
CREATE INDEX idx_stores_gift ON stores(gift_redeemed_at);
INSERT OR IGNORE INTO settings (key, value) VALUES ('data_rev', '1');
