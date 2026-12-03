// Buffet 統一入口：大家掃同一個 QR Code。
// 已報到、有資格者一打開即記錄兌換並顯示全螢幕綠色「兌換成功」畫面（第幾次打開都一樣），出示給工作人員即可。
// 同一支手機報到過 → 直接帶出身分；否則輸入姓名（同名選店）。
(function () {
  const { api, esc, hm, mdhm, tokenStore } = window.BS;
  const $ = (id) => document.getElementById(id);
  const steps = ['loading', 'stepSearch', 'stepChoose', 'stepMsg'];

  let token = tokenStore.get();
  let name = '';
  let clockTimer = null;

  function view(which) {
    // which: 'ok' | 'no' | 一般步驟 id
    $('viewOk').hidden = which !== 'ok';
    $('viewNo').hidden = which !== 'no';
    $('ask').hidden = which === 'ok' || which === 'no';
    steps.forEach((s) => ($(s).hidden = s !== which));
    const color = which === 'ok' ? '#0a9a4c' : which === 'no' ? '#5b6770' : '#ffffff';
    $('themeColor').setAttribute('content', color);
    clearInterval(clockTimer);
    if (which === 'ok') {
      const tick = () => {
        const d = new Date(Date.now() + 8 * 3600e3);
        const p = (n) => String(n).padStart(2, '0');
        $('okClock').textContent = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
      };
      tick();
      clockTimer = setInterval(tick, 1000);
    }
    window.scrollTo(0, 0);
  }

  function message(title, text, goCheckin) {
    $('msgTitle').textContent = title;
    $('msgText').textContent = text;
    $('msgGo').hidden = !goCheckin;
    view('stepMsg');
  }

  async function openBuffet() {
    if (!token) return view('stepSearch');
    try {
      const r = await api('/api/buffet/redeem', { body: { t: token } });
      if (r.status === 'success') {
        $('okName').textContent = r.name;
        $('okStore').textContent = r.store;
        $('okTime').textContent = r.at ? `兌換時間 ${mdhm(r.at)}` : '';
        view('ok');
      } else if (r.status === 'not_eligible') {
        $('noName').textContent = r.name || '';
        $('noStore').textContent = r.store || '';
        view('no');
      } else {
        message('無法兌換', '請洽工作人員協助。', false);
      }
    } catch (e) {
      if (e.status === 404) {
        // 連結失效（例如尚未報到或已被取消報到）
        tokenStore.clear();
        token = null;
        view('stepSearch');
      } else {
        message('連線不穩', e.message + '，請稍後再試。', false);
      }
    }
  }

  async function identify(id) {
    $('searchBtn').disabled = true;
    try {
      const r = await api('/api/identify', { body: { name, id } });
      if (r.status === 'not_found') {
        message('查無資料', `查無「${name}」的資料，請確認姓名或洽工作人員。`, false);
      } else if (r.status === 'choose') {
        $('chooseName').textContent = name;
        $('chooseList').innerHTML = r.options
          .map((o) => `<button class="choice" type="button" data-id="${o.id}">${esc(o.store)}</button>`)
          .join('');
        view('stepChoose');
      } else if (r.status === 'checked_in') {
        token = r.token;
        tokenStore.set(token);
        view('loading');
        await openBuffet();
      } else {
        // confirm / closed：尚未報到
        message('尚未完成報到', '請先完成報到，即可兌換 Buffet。', true);
      }
    } catch (e) {
      $('searchErr').textContent = e.message;
      $('searchErr').hidden = false;
      view('stepSearch');
    } finally {
      $('searchBtn').disabled = false;
    }
  }

  $('searchForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    name = $('nameInput').value.trim();
    $('searchErr').hidden = true;
    if (!name) {
      $('searchErr').textContent = '請輸入姓名';
      $('searchErr').hidden = false;
      return;
    }
    $('nameInput').blur();
    identify(undefined);
  });

  $('chooseList').addEventListener('click', (ev) => {
    const b = ev.target.closest('.choice');
    if (b) identify(Number(b.dataset.id));
  });

  document.querySelectorAll('[data-back]').forEach((b) =>
    b.addEventListener('click', () => {
      view('stepSearch');
      $('nameInput').focus();
    })
  );

  document.querySelectorAll('[data-notme]').forEach((b) =>
    b.addEventListener('click', () => {
      tokenStore.clear();
      token = null;
      $('nameInput').value = '';
      view('stepSearch');
      $('nameInput').focus();
    })
  );

  openBuffet();
})();
