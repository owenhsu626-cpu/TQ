"""把主辦方總表（xlsx）的房號合併進匯入用名單 CSV。

用法：python3 -I scripts/merge-rooms.py <總表.xlsx> <名單.csv> <輸出.csv>

來源分頁：
- 「經銷商房間統計」（第 13 列為表頭）：每店一列，依「店家」對應名單店名，同店所有人同一房號
  - 「住宿」= X 或備註「不住」→ 房號填「不住宿」
  - 備註含「房號NNNN」→ 加訂的房間，與原房號並列（例如「1521、2115」）
  - 房號表多出的同店出席人員 → 新增到名單（交通方式比照同店）
- 「房間統計(BS)」（第 13 列為表頭）：公司人員依姓名對應
  - 「未找到」者依「房間分配號」找同房的人推算房號
  - 名單沒有的人 → 以公司人員新增，店名填部門
找不到房號的人保留空白並列出。
"""
import csv
import re
import sys
from collections import defaultdict

import openpyxl

HEADER = ['姓名', '店名', '房號', '交通方式', 'Buffet資格', '備註', '身分']


def clean(v):
    if v is None:
        return ''
    s = str(v).replace('\xa0', ' ').replace('　', ' ').replace('_x000D_', '')
    s = re.sub(r'\s+', ' ', s).strip()
    return re.sub(r'\s+(?=【)', '', s)


def room_str(v):
    s = clean(v)
    return s[:-2] if re.fullmatch(r'\d+\.0', s) else s


def header_index(ws, row):
    hdr = [clean(c) for c in next(ws.iter_rows(min_row=row, max_row=row, values_only=True))]
    return {h: i for i, h in enumerate(hdr) if h}


def split_names(*cells):
    out = []
    for c in cells:
        for n in re.split(r'[、,，/]', clean(c)):
            n = n.strip()
            if n and n not in out:
                out.append(n)
    return out


def main(xlsx, src, dst):
    wb = openpyxl.load_workbook(xlsx, data_only=True)
    rows = [dict(r) for r in csv.DictReader(open(src, encoding='utf-8-sig'))]
    for r in rows:
        r.setdefault('身分', '')
    report = defaultdict(list)

    # ---------- 店家 ----------
    ws = wb['經銷商房間統計']
    ix = header_index(ws, 13)
    dealer_rooms = {}
    for r in ws.iter_rows(min_row=14, values_only=True):
        store = clean(r[ix['店家']])
        if not store:
            continue
        note = clean(r[ix.get('備註', -1)]) if '備註' in ix else ''
        stay = clean(r[ix['住宿']]) if '住宿' in ix else 'O'
        room = room_str(r[ix['房號']])
        if stay.upper() == 'X' or '不住' in note:
            room = '不住宿'
        else:
            extra = re.findall(r'房號\s*(\d{3,5})', note)
            rooms = [x for x in [room] + extra if x]
            room = '、'.join(dict.fromkeys(rooms))
        names = split_names(r[ix['出席人員姓名(第一位)']], r[ix['出席人員姓名(第二位)']])
        dealer_rooms[store] = (room, names)

    by_store = defaultdict(list)
    for r in rows:
        if not r['身分']:
            by_store[r['店名']].append(r)
    for store, people in by_store.items():
        if store not in dealer_rooms:
            report['店家不在房號表'].append(store)
            continue
        room, names = dealer_rooms[store]
        for p in people:
            p['房號'] = room
            if not room:
                report['找不到房號'].append(f"{p['姓名']}（{store}）")
        known = {p['姓名'] for p in people}
        for n in names:
            if n not in known:
                new = dict(people[0], 姓名=n, 備註='')
                rows.append(new)
                report['新增（店家）'].append(f'{n}（{store}，房號 {room}）')
    for store in dealer_rooms:
        if store not in by_store:
            report['房號表有、名單沒有的店家'].append(store)

    # ---------- 公司人員 ----------
    ws = wb['房間統計(BS)']
    ix = header_index(ws, 13)
    staff = []
    for r in ws.iter_rows(min_row=14, values_only=True):
        name = clean(r[ix['姓名']])
        if name:
            staff.append(dict(name=name, dept=clean(r[ix['部門']]), title=clean(r[ix['職稱']]),
                              grp=clean(r[ix['房間分配號']]), room=room_str(r[ix['房號']])))
    grp_room = {}
    for s in staff:
        if s['grp'] and re.fullmatch(r'\d{3,5}', s['room']):
            grp_room.setdefault(s['grp'], s['room'])
    staff_rows = {r['姓名']: r for r in rows if r['身分']}
    for s in staff:
        room = s['room'] if re.fullmatch(r'\d{3,5}', s['room']) else grp_room.get(s['grp'], '')
        if s['name'] in staff_rows:
            staff_rows[s['name']]['房號'] = room
        else:
            dept = s['dept'] or 'BS'
            rows.append({'姓名': s['name'], '店名': dept, '房號': room, '交通方式': '',
                         'Buffet資格': '', '備註': '｜'.join(x for x in [dept, s['title']] if x), '身分': '公司人員'})
            report['新增（公司人員）'].append(f"{s['name']}（{dept}，房號 {room or '—'}）")
        if not room:
            report['找不到房號'].append(f"{s['name']}（公司人員）")
    for name in staff_rows:
        if name not in {s['name'] for s in staff}:
            report['公司人員不在房號表'].append(name)

    with open(dst, 'w', encoding='utf-8-sig', newline='') as f:
        w = csv.DictWriter(f, fieldnames=HEADER, lineterminator='\r\n', extrasaction='ignore')
        w.writeheader()
        w.writerows(rows)

    filled = sum(1 for r in rows if r['房號'])
    print(f'輸出 {len(rows)} 人，有房號 {filled} 人（含「不住宿」）')
    for k, v in report.items():
        print(f'■ {k}（{len(v)}）')
        for x in v:
            print('   ', x)


if __name__ == '__main__':
    main(*sys.argv[1:4])
