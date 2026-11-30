const TOKEN = document.querySelector('meta[name="share-token"]')?.content || '';
const $ = (s) => document.querySelector(s);

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtBytes(n) {
  if (!n && n !== 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${u[i]}`;
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2400);
}

function copyTextFallback(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast('已复制'),
      () => legacyCopy(text),
    );
  } else {
    legacyCopy(text);
  }
}

function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.setAttribute('readonly', '');
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) {}
  document.body.removeChild(ta);
  toast(ok ? '已复制' : '请长按文字手动复制');
}

function setOnline(online, reason = '') {
  const pill = $('#conn-pill');
  const errBox = $('#conn-err');
  if (online) {
    pill.className = 'status-pill';
    pill.textContent = '🟢 已连接电脑';
    if (errBox) {
      errBox.style.display = 'none';
      errBox.textContent = '';
    }
  } else {
    pill.className = 'status-pill offline';
    pill.textContent = '🔴 通道已关闭或断开';
    if (errBox) {
      errBox.style.display = 'block';
      errBox.textContent = reason || '连接已断开：可能是电脑端关闭了快传、超过 15 分钟无操作自动关闭，或手机切换了 Wi-Fi/流量。请在电脑重新开启后重新扫码。';
    }
  }
}

function renderShared(items) {
  const box = $('#shared-list');
  if (!items || !items.length) {
    box.innerHTML = '<div class="empty">电脑端暂无分享文件（在电脑拖入文件即可下载）</div>';
    return;
  }
  box.innerHTML = items.map((it) => {
    const dlUrl = `/dl/${encodeURIComponent(it.id)}?k=${encodeURIComponent(TOKEN)}`;
    const thumbHtml = it.is_image ? `<img class="thumb" src="${dlUrl}&inline=1" alt="">` : '';
    return `
      <div class="item">
        ${thumbHtml}
        <div class="item-main">
          <div class="item-name">${escHtml(it.name)}</div>
          <div class="item-meta">${fmtBytes(it.size)}</div>
        </div>
        <a class="btn btn-primary" href="${dlUrl}" download="${escHtml(it.name)}">⬇️ 下载</a>
      </div>`;
  }).join('');
}

function renderReceived(items) {
  const box = $('#rx-list');
  if (!items || !items.length) {
    box.innerHTML = '<div class="empty">本次尚未发送文件</div>';
    return;
  }
  box.innerHTML = items.map((it) => `
    <div class="item">
      <div class="item-main">
        <div class="item-name">${escHtml(it.name)}</div>
        <div class="item-meta">${fmtBytes(it.size)} · ${escHtml(it.time_str || '')}</div>
      </div>
      <span style="font-size:12px;color:var(--ok);font-weight:600;">已存电脑</span>
    </div>`).join('');
}

let lastMsgSig = '';
function renderMessages(items) {
  const sig = JSON.stringify(items || []);
  if (sig === lastMsgSig) return;
  lastMsgSig = sig;
  const box = $('#msg-list');
  if (!items || !items.length) {
    box.innerHTML = '<div class="empty">暂无文字消息</div>';
    return;
  }
  box.innerHTML = '';
  items.forEach((m) => {
    const div = document.createElement('div');
    div.className = 'msg-item';
    const who = m.sender === 'pc' ? '💻 电脑发来' : '📱 手机发出';
    div.innerHTML = `
      <div class="msg-head">
        <span>${who} · ${escHtml(m.time_str)}</span>
        <button class="btn" type="button" style="padding:3px 9px;font-size:12px;">复制</button>
      </div>
      <div class="msg-text">${escHtml(m.text)}</div>`;
    div.querySelector('button').onclick = () => copyTextFallback(m.text);
    box.appendChild(div);
  });
}

let lastSharedSig = '';
let lastRxSig = '';
async function refreshState() {
  try {
    const res = await fetch(`/api/state?k=${encodeURIComponent(TOKEN)}`, {
      headers: { 'X-Share-Token': TOKEN },
      cache: 'no-store',
    });
    if (res.status === 403) {
      setOnline(false, '访问口令已过期或电脑端重启了快传通道，请在电脑端重新扫码打开。');
      return;
    }
    if (!res.ok) throw new Error('offline');
    const data = await res.json();
    setOnline(true);
    const sSig = JSON.stringify(data.shared_files || []);
    if (sSig !== lastSharedSig) {
      lastSharedSig = sSig;
      renderShared(data.shared_files);
    }
    const rSig = JSON.stringify(data.received_files || []);
    if (rSig !== lastRxSig) {
      lastRxSig = rSig;
      renderReceived(data.received_files);
    }
    renderMessages(data.messages);
  } catch (_) {
    setOnline(false);
  }
}

function uploadOne(file, idx, total) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?k=${encodeURIComponent(TOKEN)}&name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('X-Share-Token', TOKEN);
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
      $('#prog-label').textContent = `正在发送 (${idx + 1}/${total})：${file.name} · ${pct}%`;
      $('#prog-bar').style.width = `${pct}%`;
    };
    xhr.onload = () => {
      try {
        const d = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && d.ok) resolve(d);
        else if (xhr.status === 403) reject(new Error('口令已失效或电脑关闭了快传，请重新扫码'));
        else if (xhr.status === 413) reject(new Error('文件超过 4 GB 单文件上限'));
        else reject(new Error(d.error || `发送失败 (${xhr.status})`));
      } catch (_) {
        reject(new Error(`电脑响应异常 (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('网络连接中断，请确认手机与电脑处于同一 Wi-Fi/热点且保持屏幕常亮'));
    xhr.ontimeout = () => reject(new Error('传输超时，请确认 Wi-Fi 信号稳定后重试'));
    Promise.resolve(file.slice(0, 1).arrayBuffer()).then(
      () => xhr.send(file),
      () => reject(new Error('无法读取所选内容（不能直接选择文件夹或未下载到本地的云盘文件，请先压缩成 ZIP 或多选具体文件）')),
    );
  });
}

$('#btn-pick').onclick = () => $('#file-input').click();
$('#file-input').onchange = async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  const progBox = $('#prog-box');
  progBox.style.display = 'block';
  $('#btn-pick').disabled = true;
  let okCount = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      $('#prog-label').textContent = `正在发送 (${i + 1}/${files.length})：${files[i].name}…`;
      $('#prog-bar').style.width = '2%';
      await uploadOne(files[i], i, files.length);
      okCount++;
    }
    $('#prog-bar').style.width = '100%';
    $('#prog-label').textContent = `✅ 已成功发送 ${okCount} 个文件到电脑`;
    toast(`已发送 ${okCount} 个文件`);
    await refreshState();
  } catch (err) {
    $('#prog-label').textContent = `❌ ${err.message}`;
    toast(err.message);
  } finally {
    $('#btn-pick').disabled = false;
    e.target.value = '';
  }
};

$('#btn-msg-clear').onclick = () => { $('#msg-input').value = ''; };
$('#btn-msg-send').onclick = async () => {
  const text = $('#msg-input').value.trim();
  if (!text) return toast('请先输入或粘贴文字');
  const btn = $('#btn-msg-send');
  btn.disabled = true;
  try {
    const res = await fetch(`/api/text?k=${encodeURIComponent(TOKEN)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Share-Token': TOKEN },
      body: JSON.stringify({ text }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '发送失败');
    $('#msg-input').value = '';
    toast('已发送到电脑');
    await refreshState();
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
};

refreshState();
setInterval(() => {
  if (!document.hidden) refreshState();
}, 1800);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshState();
});
