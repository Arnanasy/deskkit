const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const PAGE_META = {
  video: ['视频工坊', '编码诊断、转 Win 通用 MP4、压缩、裁剪、旋转、多视频合并、批量截图与字幕互转'],
  image: ['图片工坊', '批量压缩、HEIC/AVIF 格式互转、拼长图与宫格、批量旋转、长图分割与去 EXIF'],
  pdf: ['PDF 工坊', '纯本地 PDF↔Word、合并、拆分、删页、旋转、转图、压缩与 AES-256 加密解锁'],
  text: ['文本与杂项', '文本统计、JSON、离线二维码、强密码、双向时间戳、批量重命名、压缩包解压/乱码修复与文件哈希'],
  calc: ['计算与换算', '无广告房贷提前还款（等额本息/本金双方案对比）、复利定投、日期推算与色值换算'],
  share: ['手机快传', '手机免装 App，微信/相机扫一扫局域网直传原图、大视频与文字（不走云端）'],
};

const state = {
  outputDir: '',
  videoPath: '',
  videoDuration: 0,
  videoTasks: [],
  videoQueuePoll: null,
  videoMergeFiles: [],
  videoSubPath: '',
  imageFiles: [],
  pdfMergeFiles: [],
  pdfEditPath: '',
  pdfImgPath: '',
  pdfFromImgFiles: [],
  pdfCompPath: '',
  pdfProtPath: '',
  p2wPath: '',
  w2pPath: '',
  renamePreview: null,
  extractPath: '',
  zipFixPath: '',
  txtFixPath: '',
  hashData: null,
  tsLastSec: '',
  tsLastMs: '',
};

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2600);
}

function copyText(text, okMsg = '已复制到剪贴板') {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast(okMsg),
      () => toast('剪贴板写入被浏览器阻止，请手动选中复制'),
    );
  } else {
    toast('当前浏览器不支持自动复制，请手动选中复制');
  }
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function fmtDuration(sec) {
  if (!sec || sec <= 0) return '—';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

const API_TOKEN = document.querySelector('meta[name="toolbox-token"]')?.content || '';

async function api(url, body) {
  const opt = body === undefined
    ? { method: 'GET', headers: { 'X-Toolbox-Token': API_TOKEN } }
    : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Toolbox-Token': API_TOKEN },
        body: JSON.stringify(body),
      };
  const res = await fetch(url, opt);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function uploadFile(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('X-Toolbox-Token', API_TOKEN);
    const isLarge = file.size >= 25 * 1024 * 1024;
    const isHuge = file.size >= 300 * 1024 * 1024;
    let lastBucket = -1;
    if (isLarge && xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        const bucket = Math.floor(pct / 5);
        if (bucket !== lastBucket) {
          lastBucket = bucket;
          toast(isHuge
            ? `正在导入大文件 ${pct}%（提示：点“📁 选本机文件”可零拷贝秒读）`
            : `正在导入文件 ${pct}%…`);
        }
      };
    }
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && !data.error) {
          resolve(data);
        } else {
          reject(new Error(data.error || `上传失败 (${xhr.status})`));
        }
      } catch (_) {
        reject(new Error(`上传响应解析失败 (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('上传网络异常'));
    Promise.resolve(file.slice(0, 1).arrayBuffer()).then(
      () => xhr.send(file),
      () => reject(new Error('无法读取该文件（可能拖入了文件夹或未下载到本地的云盘文件），请先压缩成 ZIP 后再试')),
    );
  });
}

function openPath(p) {
  api('/api/open-path', { path: p || state.outputDir }).catch((e) => toast(e.message));
}

function releaseTempUploads(paths) {
  const valid = (paths || []).filter(Boolean);
  if (valid.length) {
    api('/api/cleanup-uploads', { paths: valid }).catch(() => {});
  }
}

function bindAsyncBtn(selector, handler) {
  const btn = typeof selector === 'string' ? $(selector) : selector;
  if (!btn) return;
  btn.onclick = async (ev) => {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await handler(ev);
    } finally {
      btn.disabled = false;
    }
  };
}

function downloadUrl(p) {
  return `/api/download?path=${encodeURIComponent(p)}&token=${encodeURIComponent(API_TOKEN)}`;
}

function previewUrl(p) {
  return `/api/preview?path=${encodeURIComponent(p)}&token=${encodeURIComponent(API_TOKEN)}&t=${Date.now()}`;
}

function buildPreviewHtml(filePath) {
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  const url = previewUrl(filePath);
  if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) {
    return `<div class="preview-box"><video controls preload="metadata" src="${url}"></video></div>`;
  }
  if (['mp3', 'm4a', 'wav', 'ogg'].includes(ext)) {
    return `<div class="preview-box"><audio controls src="${url}"></audio></div>`;
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'ico'].includes(ext)) {
    return `<div class="preview-box"><a href="${url}" target="_blank" title="点击新标签页查看原图"><img src="${url}" alt="预览图"></a></div>`;
  }
  if (ext === 'pdf') {
    return `<div class="preview-box"><iframe src="${url}" title="PDF 预览"></iframe></div>`;
  }
  return '';
}

function renderResultCard(container, title, filePath, fileName, extraText = '', previewPath = '') {
  const targetPreview = previewPath || filePath;
  const ext = (targetPreview.split('.').pop() || '').toLowerCase();
  const canInline = ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'ico', 'pdf', 'mp4', 'mp3', 'm4a', 'wav'].includes(ext);
  const autoShow = ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'ico'].includes(ext);

  container.innerHTML = `
    <div class="alert alert-ok" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-top:14px;">
      <div>
        <strong>✅ ${escHtml(title)}</strong>
        <div style="font-size:12px;margin-top:2px;">${escHtml(fileName)}${extraText ? ' · ' + escHtml(extraText) : ''}</div>
      </div>
      <div class="row">
        ${canInline ? '<button class="btn btn-sm js-toggle-preview">👁️ ' + (autoShow ? '收起预览' : '预览') + '</button>' : ''}
        <button class="btn btn-sm js-open-path">📂 打开所在文件夹</button>
        <a class="btn btn-sm btn-primary" href="${downloadUrl(filePath)}">⬇️ 浏览器下载</a>
      </div>
    </div>
    <div class="js-preview-slot"></div>`;
  container.querySelector('.js-open-path').onclick = () => openPath(filePath);
  if (canInline) {
    const slot = container.querySelector('.js-preview-slot');
    const toggleBtn = container.querySelector('.js-toggle-preview');
    let shown = autoShow;
    if (shown) slot.innerHTML = buildPreviewHtml(targetPreview);
    toggleBtn.onclick = () => {
      shown = !shown;
      slot.innerHTML = shown ? buildPreviewHtml(targetPreview) : '';
      toggleBtn.textContent = shown ? '👁️ 收起预览' : '👁️ 预览';
    };
  }
}

function renderFolderResultCard(container, title, dirPath, dirName, extraText = '', previewItems = []) {
  if (!container) return;
  container.innerHTML = `
    <div class="alert alert-ok" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-top:14px;">
      <div style="min-width:0;flex:1;">
        <strong>✅ ${escHtml(title)}</strong>
        <div style="font-size:12px;margin-top:2px;word-break:break-all;">${escHtml(dirName)}${extraText ? ' · ' + escHtml(extraText) : ''}</div>
      </div>
      <div class="row">
        <button class="btn btn-sm btn-primary js-open-folder">📂 打开解压文件夹</button>
      </div>
    </div>`;
  container.querySelector('.js-open-folder').onclick = () => openPath(dirPath);
  if (Array.isArray(previewItems) && previewItems.length) {
    const more = previewItems.length >= 30 ? '\n…（仅展示前 30 项）' : '';
    container.insertAdjacentHTML('beforeend', `<div class="code-pre">${escHtml(previewItems.slice(0, 12).join('\n'))}${more}</div>`);
  }
}

// ==================== 主题与导航 ====================
function initTheme() {
  const saved = localStorage.getItem('toolbox-theme');
  const preferDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (preferDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
}
initTheme();

$('#btn-theme').onclick = () => {
  const cur = document.documentElement.getAttribute('data-theme');
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('toolbox-theme', next);
};

function activatePanel(id) {
  if (!PAGE_META[id]) return;
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.panel === id));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${id}`));
  $('#page-title').textContent = PAGE_META[id][0];
  $('#page-desc').textContent = PAGE_META[id][1];
  if (id === 'share' && typeof refreshShareStatus === 'function') {
    refreshShareStatus(true);
  }
}

function activateSubtab(groupName, subId) {
  const group = document.querySelector(`.subtabs[data-group="${groupName}"]`);
  if (!group) return;
  const tabs = group.querySelectorAll('.subtab');
  tabs.forEach((t) => t.classList.toggle('active', t.dataset.sub === subId));
  const parent = group.parentElement;
  parent.querySelectorAll(':scope > .subpanel').forEach((sp) => {
    sp.classList.toggle('active', sp.id === subId);
  });
  if (groupName === 'pdf') $('#pdf-result').innerHTML = '';
  if (groupName === 'image') $('#img-result').innerHTML = '';
}

$$('.nav-btn').forEach((btn) => {
  btn.onclick = () => activatePanel(btn.dataset.panel);
});

$$('.subtabs').forEach((group) => {
  const groupName = group.dataset.group;
  group.querySelectorAll('.subtab').forEach((tab) => {
    tab.onclick = () => activateSubtab(groupName, tab.dataset.sub);
  });
});

$('#btn-open-out').onclick = () => openPath(state.outputDir);
$('#btn-shutdown').onclick = async () => {
  if (!confirm('确定要停止 DeskKit 后台服务吗？')) return;
  try { await api('/api/shutdown', {}); } catch (_) {}
  document.body.innerHTML = '<div style="padding:60px;text-align:center;"><h2>DeskKit 已安全退出</h2><p style="color:#64748b;">可以直接关闭此标签页，下次双击「DeskKit.cmd」重新打开。</p></div>';
};

// 初始化环境详情查询（经由鉴权接口获取）
api('/api/env').then((h) => {
  state.outputDir = h.output_dir;
  const nv = h.nvenc ? 'NVENC 硬编可用' : 'CPU x264 编码';
  $('#env-status').innerHTML = `<span class="env-dot"></span>FFmpeg ${h.ffmpeg ? '就绪' : '缺失'}<br>${nv}`;
  if (!h.nvenc) {
    ['#vc-nvenc', '#vcomp-nvenc', '#vtrim-nvenc', '#vrot-nvenc', '#vmerge-nvenc'].forEach((sel) => {
      const el = $(sel);
      if (el) el.checked = false;
    });
  }
}).catch(() => {
  $('#env-status').textContent = '后端连接异常';
});

function setupDropzone(el, onFiles) {
  el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('dragover'); });
  el.addEventListener('dragleave', () => el.classList.remove('dragover'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('dragover');
    const items = Array.from(e.dataTransfer.items || []);
    let files = Array.from(e.dataTransfer.files || []);
    let skippedDirs = 0;
    if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
      const validFiles = [];
      for (const item of items) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry();
        if (entry && entry.isDirectory) {
          skippedDirs++;
          continue;
        }
        const f = item.getAsFile();
        if (f) validFiles.push(f);
      }
      if (validFiles.length || skippedDirs) files = validFiles;
    }
    if (skippedDirs > 0) {
      const tip = files.length
        ? '已跳过拖入的文件夹（浏览器不支持直传目录），仅导入其中的文件'
        : '浏览器不支持直接拖入或发送整个文件夹：请先右键压缩为 ZIP，或打开文件夹全选文件后再拖入';
      toast(tip);
      if (!files.length) return;
    }
    if (files.length) onFiles(files);
  });
}

// ==================== 1. 视频工坊 ====================
async function loadVideo(path) {
  const prevPath = state.videoPath;
  try {
    toast('正在解析视频编码…');
    const info = await api('/api/video/probe', { path });
    if (prevPath && prevPath !== info.path) releaseTempUploads([prevPath]);
    state.videoPath = info.path;
    state.videoDuration = Number(info.duration) || 0;
    $('#video-probe-box').style.display = 'block';
    $('#video-action-card').style.display = 'block';
    $('#v-frames-result').innerHTML = '';
    $('#v-name').textContent = info.name;
    $('#v-vcodec').textContent = info.video_codec.toUpperCase();
    $('#v-pixfmt').textContent = info.pix_fmt;
    $('#v-acodec').textContent = info.audio_codec.toUpperCase();
    $('#v-res').textContent = `${info.width}×${info.height} · ${info.fps}fps`;
    $('#v-dur').textContent = fmtDuration(info.duration);
    $('#v-size').textContent = fmtBytes(info.size_bytes);

    const badge = $('#v-compat-badge');
    const advice = $('#v-advice');
    if (info.compatible) {
      badge.className = 'badge badge-ok';
      badge.textContent = 'Win 已兼容';
      advice.className = 'alert alert-ok';
    } else {
      badge.className = 'badge badge-warn';
      badge.textContent = info.can_remux_video ? '可无损秒换壳' : '需转码兼容';
      advice.className = 'alert alert-warn';
    }
    const issueHtml = info.issues.length ? `<div>原因：${escHtml(info.issues.join('；'))}</div>` : '';
    advice.innerHTML = `${issueHtml}<div style="margin-top:3px;"><strong>建议：</strong>${escHtml(info.advice)}</div>`;

    // 加载 FFmpeg 抽取的封面缩略图（即使浏览器无法直接播 HEVC/MKV 也能看到画面）
    const thumb = $('#v-thumb');
    thumb.style.display = 'none';
    thumb.onload = () => { thumb.style.display = 'block'; };
    thumb.onerror = () => { thumb.style.display = 'none'; };
    thumb.src = `/api/video/thumb?path=${encodeURIComponent(info.path)}&token=${encodeURIComponent(API_TOKEN)}&t=${Date.now()}`;
    $('#v-src-preview').innerHTML = '';
    $('#btn-video-preview').textContent = '▶ 预览原视频';
    if (typeof syncTrimStudio === 'function') syncTrimStudio(info);
  } catch (e) {
    if (path && path !== prevPath) releaseTempUploads([path]);
    toast(e.message);
  }
}

$('#btn-video-preview').onclick = () => {
  if (!state.videoPath) return;
  const box = $('#v-src-preview');
  if (box.innerHTML) {
    box.innerHTML = '';
    $('#btn-video-preview').textContent = '▶ 预览原视频';
  } else {
    box.innerHTML = `<div class="preview-box"><video controls preload="metadata" src="${previewUrl(state.videoPath)}"></video><div style="font-size:12px;color:var(--muted);margin-top:6px;">若原视频为 HEVC/MKV 等浏览器不支持的编码，可能无法直接播放，转码后即可预览</div></div>`;
    $('#btn-video-preview').textContent = '⏹ 收起预览';
  }
};

function clearVideo() {
  const prevPath = state.videoPath;
  state.videoPath = '';
  state.videoDuration = 0;
  if (typeof resetTrimStudio === 'function') resetTrimStudio();
  $('#video-probe-box').style.display = 'none';
  $('#video-action-card').style.display = 'none';
  $('#v-frames-result').innerHTML = '';
  $('#v-src-preview').innerHTML = '';
  releaseTempUploads([prevPath]);
  toast('已移除当前视频（后台运行中的任务不受影响）');
}

$('#btn-video-clear').onclick = clearVideo;

$('#btn-video-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择视频文件',
      filetypes: [['视频文件', '*.mp4 *.mkv *.mov *.flv *.ts *.avi *.webm *.wmv *.m4v'], ['所有文件', '*.*']],
      multiple: false,
    });
    if (res.files.length) loadVideo(res.files[0]);
  } catch (err) { toast(err.message); }
};
$('#btn-video-upload').onclick = (e) => { e.stopPropagation(); $('#video-file-input').click(); };
$('#video-file-input').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    toast('正在接收视频文件…');
    const up = await uploadFile(f);
    loadVideo(up.path);
  } catch (err) { toast(err.message); }
  e.target.value = '';
};
setupDropzone($('#video-drop'), async (files) => {
  try {
    toast('正在接收视频文件…');
    const up = await uploadFile(files[0]);
    loadVideo(up.path);
  } catch (err) { toast(err.message); }
});

function updateVideoTaskCard(entry, cur) {
  const { el } = entry;
  const bar = el.querySelector('.js-t-bar');
  const stat = el.querySelector('.js-t-stat');
  const actions = el.querySelector('.js-t-actions');
  const preview = el.querySelector('.js-t-preview');

  if (cur.status === 'queued') {
    bar.style.width = '0%';
    stat.className = 'badge badge-info';
    stat.textContent = `排队等待中（第 ${cur.queue_pos || 1} 位）…`;
  } else if (cur.status === 'running') {
    bar.style.width = `${Math.max(2, cur.progress)}%`;
    stat.className = 'badge badge-info';
    stat.textContent = `${cur.progress}%${cur.speed ? ' · ' + cur.speed : ''}`;
  } else {
    entry.active = false;
    if (cur.status === 'done') {
      bar.style.width = '100%';
      stat.className = 'badge badge-ok';
      stat.textContent = `完成 · 耗时 ${cur.elapsed}s`;
      const ratio = cur.input_size ? `${fmtBytes(cur.input_size)} → ${fmtBytes(cur.output_size)}` : fmtBytes(cur.output_size);
      actions.innerHTML = `
        <span style="font-size:12px;color:var(--muted);">${escHtml(cur.output_name)} (${escHtml(ratio)})</span>
        <button class="btn btn-sm js-toggle-vprev">👁️ 收起预览</button>
        <button class="btn btn-sm js-open-path">📂 打开所在文件夹</button>
        <a class="btn btn-sm btn-primary" href="${downloadUrl(cur.output_path)}">⬇️ 下载</a>`;
      actions.querySelector('.js-open-path').onclick = () => openPath(cur.output_path);
      preview.innerHTML = buildPreviewHtml(cur.output_path);
      let pvShown = true;
      const pvBtn = actions.querySelector('.js-toggle-vprev');
      pvBtn.onclick = () => {
        pvShown = !pvShown;
        preview.innerHTML = pvShown ? buildPreviewHtml(cur.output_path) : '';
        pvBtn.textContent = pvShown ? '👁️ 收起预览' : '👁️ 预览结果';
      };
      toast(`视频处理完成：${cur.output_name}`);
    } else if (cur.status === 'cancelled') {
      stat.className = 'badge badge-warn';
      stat.textContent = '已取消';
      actions.innerHTML = '';
    } else {
      stat.className = 'badge badge-warn';
      stat.textContent = '失败';
      actions.innerHTML = `<div class="alert alert-err" style="width:100%;">${escHtml(cur.error)}</div>`;
    }
  }
}

function ensureVideoQueuePoller() {
  if (state.videoQueuePoll) return;
  state.videoQueuePoll = setInterval(async () => {
    const activeEntries = state.videoTasks.filter((t) => t.active);
    if (!activeEntries.length) {
      clearInterval(state.videoQueuePoll);
      state.videoQueuePoll = null;
      return;
    }
    for (const entry of activeEntries) {
      try {
        const cur = await api(`/api/video/task/${entry.id}`);
        updateVideoTaskCard(entry, cur);
      } catch (err) {
        entry.active = false;
        toast(err.message);
      }
    }
  }, 450);
}

function addVideoTask(task) {
  const card = $('#video-tasks-card');
  const list = $('#video-task-list');
  card.style.display = 'block';

  const el = document.createElement('div');
  el.className = 'task-card';
  const titlePrefix = task.source_name ? `${task.source_name} · ` : '';
  el.innerHTML = `
    <div class="row" style="justify-content:space-between;">
      <strong style="font-size:13px;word-break:break-all;">${escHtml(titlePrefix + task.mode_desc)}</strong>
      <span class="badge badge-info js-t-stat">${task.status === 'queued' ? `排队等待中（第 ${task.queue_pos || 1} 位）…` : '启动中…'}</span>
    </div>
    <div class="progress-wrap"><div class="progress-bar js-t-bar" style="width:${task.status === 'queued' ? '0%' : '2%'};"></div></div>
    <div class="row js-t-actions"><button class="btn btn-sm btn-danger js-v-cancel">取消任务</button></div>
    <div class="js-t-preview"></div>`;

  el.querySelector('.js-v-cancel').onclick = () => api('/api/video/cancel', { id: task.id }).catch((e) => toast(e.message));
  list.prepend(el);

  state.videoTasks.unshift({ id: task.id, el, active: true });
  ensureVideoQueuePoller();
}

$('#btn-vtasks-clear-done').onclick = () => {
  const kept = [];
  for (const t of state.videoTasks) {
    if (t.active) kept.push(t);
    else t.el.remove();
  }
  state.videoTasks = kept;
  if (!state.videoTasks.length) $('#video-tasks-card').style.display = 'none';
};

async function startVideoJob(mode, options) {
  if (!state.videoPath) return toast('请先选择视频文件');
  try {
    const task = await api('/api/video/start', { path: state.videoPath, mode, options });
    addVideoTask(task);
  } catch (e) {
    toast(e.message);
  }
}

bindAsyncBtn('#btn-run-compat', () => startVideoJob('compat', {
  quality: $('#vc-quality').value,
  use_nvenc: $('#vc-nvenc').checked,
  force_reencode: $('#vc-force').checked,
}));
bindAsyncBtn('#btn-run-compress', () => startVideoJob('compress', {
  quality: $('#vcomp-quality').value,
  max_height: Number($('#vcomp-height').value),
  use_nvenc: $('#vcomp-nvenc').checked,
}));
bindAsyncBtn('#btn-run-trim', () => startVideoJob('trim', {
  start: $('#vtrim-start').value,
  end: $('#vtrim-end').value,
  lossless: $('#vtrim-lossless').checked,
  use_nvenc: $('#vtrim-nvenc').checked,
}));
bindAsyncBtn('#btn-run-rotate', () => startVideoJob('rotate', {
  rotate_op: $('#vrot-op').value,
  quality: $('#vrot-quality').value,
  use_nvenc: $('#vrot-nvenc').checked,
}));
bindAsyncBtn('#btn-run-audio', () => startVideoJob('audio', { audio_format: $('#vaudio-fmt').value }));
bindAsyncBtn('#btn-run-gif', () => startVideoJob('gif', {
  start: $('#vgif-start').value,
  end: $('#vgif-end').value,
  width: Number($('#vgif-width').value),
  fps: Number($('#vgif-fps').value),
}));
bindAsyncBtn('#btn-run-frames', async () => {
  if (!state.videoPath) return toast('请先选择视频文件');
  $('#v-frames-result').innerHTML = '';
  try {
    toast('正在批量截取视频画面…');
    const res = await api('/api/video/frames', {
      path: state.videoPath,
      mode: $('#vfr-mode').value,
      interval: Number($('#vfr-interval').value),
      count: Number($('#vfr-count').value),
      start: $('#vfr-start').value,
      end: $('#vfr-end').value,
      format: $('#vfr-fmt').value,
    });
    renderResultCard(
      $('#v-frames-result'),
      '批量截图导出完成',
      res.path,
      res.name,
      `共 ${res.count} 张 · ${fmtBytes(res.output_size)}`,
      res.preview_path,
    );
  } catch (e) { toast(e.message); }
});

// 多视频合并
const refreshVideoMerge = () => renderFileList($('#vmerge-list'), state.videoMergeFiles, refreshVideoMerge, false, true);
$('#btn-vmerge-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择多个视频文件',
      filetypes: [['视频文件', '*.mp4 *.mkv *.mov *.flv *.ts *.avi *.webm *.wmv *.m4v'], ['所有文件', '*.*']],
      multiple: true,
    });
    res.files.forEach((p) => state.videoMergeFiles.push({ path: p, name: p.split(/[\\/]/).pop() }));
    refreshVideoMerge();
  } catch (err) { toast(err.message); }
};
$('#btn-vmerge-clear').onclick = (e) => {
  e.stopPropagation();
  releaseTempUploads(state.videoMergeFiles.map((f) => f.path));
  state.videoMergeFiles = [];
  refreshVideoMerge();
};
setupDropzone($('#vmerge-drop'), async (files) => {
  try {
    toast('正在接收视频文件…');
    for (const f of files) state.videoMergeFiles.push(await uploadFile(f));
    refreshVideoMerge();
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-run-vmerge', async () => {
  if (state.videoMergeFiles.length < 2) return toast('请至少选择 2 个视频文件');
  try {
    const task = await api('/api/video/merge', {
      paths: state.videoMergeFiles.map((f) => f.path),
      options: {
        reencode: $('#vmerge-reencode').checked,
        use_nvenc: $('#vmerge-nvenc').checked,
      },
    });
    addVideoTask(task);
  } catch (e) { toast(e.message); }
});

// 字幕格式互转
function setVideoSub(path, name, size) {
  if (state.videoSubPath && state.videoSubPath !== path) releaseTempUploads([state.videoSubPath]);
  state.videoSubPath = path;
  $('#vsub-meta').textContent = size ? `${name}（${fmtBytes(size)}）` : name;
  $('#btn-vsub-clear').style.display = 'inline-flex';
  $('#vsub-result').innerHTML = '';
}
$('#btn-vsub-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择字幕文件',
      filetypes: [['字幕文件', '*.srt *.vtt *.ass *.ssa'], ['所有文件', '*.*']],
      multiple: false,
    });
    if (res.files.length) setVideoSub(res.files[0], res.files[0].split(/[\\/]/).pop(), 0);
  } catch (err) { toast(err.message); }
};
$('#btn-vsub-clear').onclick = (e) => {
  e.stopPropagation();
  releaseTempUploads([state.videoSubPath]);
  state.videoSubPath = '';
  $('#vsub-meta').textContent = '';
  $('#btn-vsub-clear').style.display = 'none';
  $('#vsub-result').innerHTML = '';
};
setupDropzone($('#vsub-drop'), async (files) => {
  try {
    const up = await uploadFile(files[0]);
    setVideoSub(up.path, up.name, up.size);
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-vsub-run', async () => {
  if (!state.videoSubPath) return toast('请先选择字幕文件');
  $('#vsub-result').innerHTML = '';
  try {
    const res = await api('/api/video/subtitle', {
      path: state.videoSubPath,
      format: $('#vsub-fmt').value,
    });
    renderResultCard(
      $('#vsub-result'),
      '字幕转换完成',
      res.path,
      res.name,
      `共 ${res.cues} 条字幕 · 源编码 ${res.detected_encoding} → UTF-8 · ${fmtBytes(res.output_size)}`,
    );
  } catch (e) { toast(e.message); }
});

// ==================== 2. 图片工坊 ====================
function renderFileList(el, arr, onChange, showThumb = false, sortable = true) {
  el.innerHTML = arr.map((f, idx) => `
    <div class="file-item" ${sortable ? `draggable="true" data-idx="${idx}"` : ''}>
      <div class="row" style="gap:10px; min-width:0; flex:1;">
        ${sortable ? '<span class="drag-handle" title="拖拽可调整顺序">⋮⋮</span>' : ''}
        ${showThumb ? `<img class="thumb-mini" src="${previewUrl(f.path)}" alt="">` : ''}
        <div style="min-width:0; word-break:break-all;"><strong>${idx + 1}. ${escHtml(f.name)}</strong> <span class="meta">${f.size ? fmtBytes(f.size) : ''}</span></div>
      </div>
      <div class="item-actions">
        ${sortable ? `<button class="btn btn-sm js-up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>` : ''}
        ${sortable ? `<button class="btn btn-sm js-down" data-idx="${idx}" ${idx === arr.length - 1 ? 'disabled' : ''} title="下移">↓</button>` : ''}
        <button class="btn btn-sm js-del" data-idx="${idx}">移除</button>
      </div>
    </div>`).join('');

  el.querySelectorAll('.thumb-mini').forEach((img) => {
    img.addEventListener('error', () => { img.style.display = 'none'; });
  });

  el.querySelectorAll('.js-del').forEach((b) => {
    b.onclick = () => {
      const removed = arr.splice(Number(b.dataset.idx), 1);
      releaseTempUploads(removed.map((x) => x.path));
      onChange();
    };
  });
  if (sortable) {
    el.querySelectorAll('.js-up').forEach((b) => {
      b.onclick = () => {
        const i = Number(b.dataset.idx);
        if (i > 0) { [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; onChange(); }
      };
    });
    el.querySelectorAll('.js-down').forEach((b) => {
      b.onclick = () => {
        const i = Number(b.dataset.idx);
        if (i < arr.length - 1) { [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]]; onChange(); }
      };
    });
    let dragFrom = -1;
    el.querySelectorAll('.file-item[draggable="true"]').forEach((item) => {
      item.addEventListener('dragstart', (e) => {
        dragFrom = Number(item.dataset.idx);
        item.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
      });
      item.addEventListener('dragend', () => {
        item.classList.remove('dragging');
        el.querySelectorAll('.drag-over').forEach((x) => x.classList.remove('drag-over'));
      });
      item.addEventListener('dragover', (e) => {
        e.preventDefault();
        item.classList.add('drag-over');
      });
      item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
      item.addEventListener('drop', (e) => {
        e.preventDefault();
        item.classList.remove('drag-over');
        const to = Number(item.dataset.idx);
        if (dragFrom >= 0 && to >= 0 && dragFrom !== to) {
          const [moved] = arr.splice(dragFrom, 1);
          arr.splice(to, 0, moved);
          onChange();
        }
        dragFrom = -1;
      });
    });
  }
}

const refreshImgList = () => renderFileList($('#img-file-list'), state.imageFiles, refreshImgList, true, true);

$('#btn-img-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择图片',
      filetypes: [['图片文件', '*.png *.jpg *.jpeg *.webp *.heic *.heif *.avif *.bmp *.tiff'], ['所有文件', '*.*']],
      multiple: true,
    });
    res.files.forEach((p) => state.imageFiles.push({ path: p, name: p.split(/[\\/]/).pop() }));
    refreshImgList();
  } catch (err) { toast(err.message); }
};
$('#btn-img-upload').onclick = (e) => { e.stopPropagation(); $('#img-file-input').click(); };
$('#btn-img-clear').onclick = (e) => {
  e.stopPropagation();
  releaseTempUploads(state.imageFiles.map((f) => f.path));
  state.imageFiles = [];
  refreshImgList();
  $('#img-result').innerHTML = '';
};
$('#img-file-input').onchange = async (e) => {
  try {
    for (const f of Array.from(e.target.files)) {
      const up = await uploadFile(f);
      state.imageFiles.push(up);
    }
    refreshImgList();
  } catch (err) { toast(err.message); }
  e.target.value = '';
};
setupDropzone($('#img-drop'), async (files) => {
  try {
    for (const f of files) {
      const up = await uploadFile(f);
      state.imageFiles.push(up);
    }
    refreshImgList();
  } catch (err) { toast(err.message); }
});

bindAsyncBtn('#btn-img-run', async () => {
  if (!state.imageFiles.length) return toast('请先添加图片');
  $('#img-result').innerHTML = '';
  try {
    toast('正在处理图片…');
    const res = await api('/api/image/process', {
      paths: state.imageFiles.map((f) => f.path),
      format: $('#img-fmt').value,
      quality: Number($('#img-quality').value),
      max_width: Number($('#img-maxw').value),
      max_height: Number($('#img-maxh').value),
      strip_exif: $('#img-strip-exif').checked,
    });
    const first = res.files[0];
    const dlPath = res.zip_path || first.path;
    const dlName = res.zip_name || first.name;
    const summary = res.files.length === 1
      ? `${fmtBytes(first.input_size)} → ${fmtBytes(first.output_size)}（节省 ${first.saved_pct}%）`
      : `共处理 ${res.files.length} 张，已同时打包 ZIP`;
    renderResultCard($('#img-result'), '图片处理完成', dlPath, dlName, summary, first.path);
  } catch (e) { toast(e.message); }
});

bindAsyncBtn('#btn-stitch-run', async () => {
  if (state.imageFiles.length < 2) return toast('拼接至少需要 2 张图片');
  $('#img-result').innerHTML = '';
  try {
    toast('正在拼接图片…');
    const res = await api('/api/image/stitch', {
      paths: state.imageFiles.map((f) => f.path),
      mode: $('#stitch-mode').value,
      cols: Number($('#stitch-cols').value),
      gap: Number($('#stitch-gap').value),
      bg_color: $('#stitch-bg').value,
      format: $('#stitch-fmt').value,
    });
    renderResultCard($('#img-result'), '拼接完成', res.path, res.name, `${res.width}×${res.height} · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

bindAsyncBtn('#btn-img-rot-run', async () => {
  if (!state.imageFiles.length) return toast('请先添加图片');
  $('#img-result').innerHTML = '';
  try {
    toast('正在批量旋转/翻转图片…');
    const res = await api('/api/image/rotate', {
      paths: state.imageFiles.map((f) => f.path),
      op: $('#img-rot-op').value,
      format: $('#img-rot-fmt').value,
    });
    const first = res.files[0];
    const dlPath = res.zip_path || first.path;
    const dlName = res.zip_name || first.name;
    const summary = res.files.length === 1
      ? `${first.width}×${first.height} · ${fmtBytes(first.output_size)}`
      : `共处理 ${res.files.length} 张，已打包 ZIP`;
    renderResultCard($('#img-result'), '旋转/翻转完成', dlPath, dlName, summary, first.path);
  } catch (e) { toast(e.message); }
});

bindAsyncBtn('#btn-split-run', async () => {
  if (!state.imageFiles.length) return toast('请先在上方添加至少 1 张图片');
  $('#img-result').innerHTML = '';
  try {
    toast('正在分割图片…');
    const res = await api('/api/image/split', {
      path: state.imageFiles[0].path,
      mode: $('#split-mode').value,
      parts: Number($('#split-parts').value),
      max_piece_height: Number($('#split-maxh').value),
      rows: Number($('#split-rows').value),
      cols: Number($('#split-cols').value),
      format: $('#split-fmt').value,
    });
    renderResultCard(
      $('#img-result'),
      '图片分割完成',
      res.zip_path,
      res.zip_name,
      `共切分 ${res.count} 张并已打包 ZIP · ${fmtBytes(res.output_size)}`,
      res.first_path,
    );
  } catch (e) { toast(e.message); }
});

// ==================== 3. PDF 工坊 ====================
const refreshPdfMerge = () => renderFileList($('#pdf-merge-list'), state.pdfMergeFiles, refreshPdfMerge, false, true);
const refreshPfi = () => renderFileList($('#pfi-list'), state.pdfFromImgFiles, refreshPfi, true, true);

$('#btn-pdf-merge-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', { title: '选择多个 PDF', filetypes: [['PDF 文件', '*.pdf']], multiple: true });
    res.files.forEach((p) => state.pdfMergeFiles.push({ path: p, name: p.split(/[\\/]/).pop() }));
    refreshPdfMerge();
  } catch (err) { toast(err.message); }
};
$('#btn-pdf-merge-clear').onclick = (e) => {
  e.stopPropagation();
  releaseTempUploads(state.pdfMergeFiles.map((f) => f.path));
  state.pdfMergeFiles = [];
  refreshPdfMerge();
  $('#pdf-result').innerHTML = '';
};
setupDropzone($('#pdf-merge-drop'), async (files) => {
  try {
    for (const f of files) state.pdfMergeFiles.push(await uploadFile(f));
    refreshPdfMerge();
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-pdf-merge-run', async () => {
  if (state.pdfMergeFiles.length < 2) return toast('请至少选择 2 个 PDF');
  $('#pdf-result').innerHTML = '';
  try {
    const res = await api('/api/pdf/merge', { paths: state.pdfMergeFiles.map((f) => f.path) });
    renderResultCard($('#pdf-result'), 'PDF 合并完成', res.path, res.name, `共 ${res.pages} 页 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

async function loadSinglePdf(path, metaEl, clearBtn, setter, getter) {
  const prev = getter ? getter() : '';
  const info = await api('/api/pdf/info', { path });
  if (prev && prev !== info.path) releaseTempUploads([prev]);
  setter(info.path);
  const lockTip = info.needs_pass
    ? '🔒 已设打开密码'
    : (info.is_encrypted ? '🔐 含权限限制' : `${info.pages} 页`);
  metaEl.textContent = `${info.name}（${lockTip} · ${fmtBytes(info.size_bytes)}）`;
  clearBtn.style.display = 'inline-flex';
  $('#pdf-result').innerHTML = '';
}
async function pickSinglePdf(metaEl, clearBtn, setter, getter) {
  try {
    const res = await api('/api/pick-files', { title: '选择 PDF 文件', filetypes: [['PDF 文件', '*.pdf']], multiple: false });
    if (!res.files.length) return;
    await loadSinglePdf(res.files[0], metaEl, clearBtn, setter, getter);
  } catch (err) { toast(err.message); }
}
function bindDropSinglePdf(dropEl, metaEl, clearBtn, setter, getter) {
  setupDropzone(dropEl, async (files) => {
    let up = null;
    try {
      up = await uploadFile(files[0]);
      await loadSinglePdf(up.path, metaEl, clearBtn, setter, getter);
    } catch (err) {
      if (up && up.path) releaseTempUploads([up.path]);
      toast(err.message);
    }
  });
}
function bindClearPdf(clearBtn, metaEl, setter, getter) {
  clearBtn.onclick = (e) => {
    if (e) e.stopPropagation();
    const prev = getter ? getter() : '';
    setter('');
    releaseTempUploads([prev]);
    metaEl.textContent = '';
    clearBtn.style.display = 'none';
    $('#pdf-result').innerHTML = '';
    toast('已移除所选文件');
  };
}

$('#btn-pdf-edit-pick').onclick = (e) => { e.stopPropagation(); pickSinglePdf($('#pdf-edit-meta'), $('#btn-pdf-edit-clear'), (p) => state.pdfEditPath = p, () => state.pdfEditPath); };
bindClearPdf($('#btn-pdf-edit-clear'), $('#pdf-edit-meta'), (p) => state.pdfEditPath = p, () => state.pdfEditPath);
bindDropSinglePdf($('#pdf-edit-drop'), $('#pdf-edit-meta'), $('#btn-pdf-edit-clear'), (p) => state.pdfEditPath = p, () => state.pdfEditPath);
bindAsyncBtn('#btn-pdf-edit-run', async () => {
  if (!state.pdfEditPath) return toast('请先选择 PDF');
  $('#pdf-result').innerHTML = '';
  try {
    const res = await api('/api/pdf/edit', {
      path: state.pdfEditPath,
      action: $('#pdf-edit-action').value,
      pages: $('#pdf-edit-pages').value,
      angle: Number($('#pdf-edit-angle').value),
    });
    renderResultCard($('#pdf-result'), 'PDF 处理完成', res.path, res.name, `${res.pages} 页 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

$('#btn-pdf-img-pick').onclick = (e) => { e.stopPropagation(); pickSinglePdf($('#pdf-img-meta'), $('#btn-pdf-img-clear'), (p) => state.pdfImgPath = p, () => state.pdfImgPath); };
bindClearPdf($('#btn-pdf-img-clear'), $('#pdf-img-meta'), (p) => state.pdfImgPath = p, () => state.pdfImgPath);
bindDropSinglePdf($('#pdf-img-drop'), $('#pdf-img-meta'), $('#btn-pdf-img-clear'), (p) => state.pdfImgPath = p, () => state.pdfImgPath);
bindAsyncBtn('#btn-pdf-img-run', async () => {
  if (!state.pdfImgPath) return toast('请先选择 PDF');
  $('#pdf-result').innerHTML = '';
  try {
    toast('正在渲染页面为图片…');
    const res = await api('/api/pdf/to-images', {
      path: state.pdfImgPath,
      format: $('#pdf-img-fmt').value,
      dpi: Number($('#pdf-img-dpi').value),
      pages: $('#pdf-img-pages').value,
    });
    renderResultCard($('#pdf-result'), '导出图片完成', res.path, res.name, `共 ${res.count} 张 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

$('#btn-pfi-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', { title: '选择多张图片', filetypes: [['图片文件', '*.png *.jpg *.jpeg *.webp *.heic *.heif *.avif *.bmp']], multiple: true });
    res.files.forEach((p) => state.pdfFromImgFiles.push({ path: p, name: p.split(/[\\/]/).pop() }));
    refreshPfi();
  } catch (err) { toast(err.message); }
};
$('#btn-pfi-clear').onclick = (e) => {
  e.stopPropagation();
  releaseTempUploads(state.pdfFromImgFiles.map((f) => f.path));
  state.pdfFromImgFiles = [];
  refreshPfi();
  $('#pdf-result').innerHTML = '';
};
setupDropzone($('#pfi-drop'), async (files) => {
  try {
    for (const f of files) state.pdfFromImgFiles.push(await uploadFile(f));
    refreshPfi();
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-pfi-run', async () => {
  if (!state.pdfFromImgFiles.length) return toast('请至少选择 1 张图片');
  $('#pdf-result').innerHTML = '';
  try {
    const res = await api('/api/pdf/from-images', { paths: state.pdfFromImgFiles.map((f) => f.path) });
    renderResultCard($('#pdf-result'), '图片合成 PDF 完成', res.path, res.name, `${res.pages} 页 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

$('#btn-pdf-comp-pick').onclick = (e) => { e.stopPropagation(); pickSinglePdf($('#pdf-comp-meta'), $('#btn-pdf-comp-clear'), (p) => state.pdfCompPath = p, () => state.pdfCompPath); };
bindClearPdf($('#btn-pdf-comp-clear'), $('#pdf-comp-meta'), (p) => state.pdfCompPath = p, () => state.pdfCompPath);
bindDropSinglePdf($('#pdf-comp-drop'), $('#pdf-comp-meta'), $('#btn-pdf-comp-clear'), (p) => state.pdfCompPath = p, () => state.pdfCompPath);
bindAsyncBtn('#btn-pdf-comp-run', async () => {
  if (!state.pdfCompPath) return toast('请先选择 PDF');
  $('#pdf-result').innerHTML = '';
  try {
    toast('正在压缩 PDF…');
    const res = await api('/api/pdf/compress', { path: state.pdfCompPath, level: $('#pdf-comp-level').value });
    renderResultCard($('#pdf-result'), 'PDF 压缩完成', res.path, res.name,
      `${fmtBytes(res.input_size)} → ${fmtBytes(res.output_size)}（节省 ${res.saved_pct}%）`);
  } catch (e) { toast(e.message); }
});

// PDF 加密与解锁
$('#btn-pdf-prot-pick').onclick = (e) => { e.stopPropagation(); pickSinglePdf($('#pdf-prot-meta'), $('#btn-pdf-prot-clear'), (p) => state.pdfProtPath = p, () => state.pdfProtPath); };
bindClearPdf($('#btn-pdf-prot-clear'), $('#pdf-prot-meta'), (p) => state.pdfProtPath = p, () => state.pdfProtPath);
bindDropSinglePdf($('#pdf-prot-drop'), $('#pdf-prot-meta'), $('#btn-pdf-prot-clear'), (p) => state.pdfProtPath = p, () => state.pdfProtPath);
bindAsyncBtn('#btn-pdf-protect-run', async () => {
  if (!state.pdfProtPath) return toast('请先选择 PDF 文件');
  $('#pdf-result').innerHTML = '';
  try {
    const res = await api('/api/pdf/protect', {
      path: state.pdfProtPath,
      user_pw: $('#pdf-user-pw').value,
      owner_pw: $('#pdf-owner-pw').value,
      allow_print: $('#pdf-allow-print').checked,
      allow_copy: $('#pdf-allow-copy').checked,
    });
    renderResultCard($('#pdf-result'), 'PDF 加密完成', res.path, res.name, `${res.pages} 页 · AES-256 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});
bindAsyncBtn('#btn-pdf-unlock-run', async () => {
  if (!state.pdfProtPath) return toast('请先选择 PDF 文件');
  $('#pdf-result').innerHTML = '';
  try {
    const res = await api('/api/pdf/unlock', {
      path: state.pdfProtPath,
      password: $('#pdf-unlock-pw').value,
    });
    renderResultCard($('#pdf-result'), 'PDF 解锁完成', res.path, res.name, `已移除密码与权限限制 · ${res.pages} 页 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

// PDF <-> Word 互转
$('#btn-p2w-pick').onclick = (e) => {
  e.stopPropagation();
  pickSinglePdf($('#p2w-meta'), $('#btn-p2w-clear'), (p) => state.p2wPath = p, () => state.p2wPath);
};
bindClearPdf($('#btn-p2w-clear'), $('#p2w-meta'), (p) => state.p2wPath = p, () => state.p2wPath);
bindDropSinglePdf($('#p2w-drop'), $('#p2w-meta'), $('#btn-p2w-clear'), (p) => state.p2wPath = p, () => state.p2wPath);
bindAsyncBtn('#btn-p2w-run', async () => {
  if (!state.p2wPath) return toast('请先选择 PDF 文件');
  $('#pdf-result').innerHTML = '';
  try {
    toast('正在转换 PDF 为 Word，请稍候…');
    const res = await api('/api/pdf/to-word', { path: state.p2wPath });
    const note = res.is_scanned ? ' · ⚠️ 检测到扫描图片型 PDF，转换后内容仍为图片' : '';
    renderResultCard($('#pdf-result'), 'PDF 转 Word 完成', res.path, res.name,
      `${res.pages} 页 · ${fmtBytes(res.output_size)}${note}`);
  } catch (e) { toast(e.message); }
});

function setW2pFile(path, name, size) {
  if (state.w2pPath && state.w2pPath !== path) releaseTempUploads([state.w2pPath]);
  state.w2pPath = path;
  $('#w2p-meta').textContent = size ? `${name}（${fmtBytes(size)}）` : name;
  $('#btn-w2p-clear').style.display = 'inline-flex';
  $('#pdf-result').innerHTML = '';
}
$('#btn-w2p-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择 Word 文档',
      filetypes: [['Word 文档', '*.docx *.doc'], ['所有文件', '*.*']],
      multiple: false,
    });
    if (res.files.length) setW2pFile(res.files[0], res.files[0].split(/[\\/]/).pop(), 0);
  } catch (err) { toast(err.message); }
};
bindClearPdf($('#btn-w2p-clear'), $('#w2p-meta'), (p) => state.w2pPath = p, () => state.w2pPath);
setupDropzone($('#w2p-drop'), async (files) => {
  try {
    const up = await uploadFile(files[0]);
    setW2pFile(up.path, up.name, up.size);
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-w2p-run', async () => {
  if (!state.w2pPath) return toast('请先选择 Word 文件');
  $('#pdf-result').innerHTML = '';
  try {
    toast('正在调用本机 Word 导出 PDF…');
    const res = await api('/api/pdf/from-word', { path: state.w2pPath });
    renderResultCard($('#pdf-result'), 'Word 转 PDF 完成', res.path, res.name,
      `${res.pages} 页 · ${fmtBytes(res.output_size)}`);
  } catch (e) { toast(e.message); }
});

// ==================== 4. 文本与杂项 ====================
function updateTextStats() {
  const v = $('#tc-input').value;
  $('#st-chars').textContent = v.length;
  $('#st-nospace').textContent = v.replace(/\s/g, '').length;
  $('#st-zh').textContent = (v.match(/[\u4e00-\u9fa5]/g) || []).length;
  $('#st-lines').textContent = v ? v.split(/\r?\n/).length : 0;
}
$('#tc-input').oninput = updateTextStats;
function stripMarkdownText(raw) {
  let text = String(raw || '').replace(/\r\n?/g, '\n');
  // 1. 去掉围栏代码块开关行（如 ```python / ``` / ~~~），保留代码正文
  text = text.replace(/^\s*(?:```|~~~)[^\n]*\n?/gm, '');
  // 2. 去掉纯分隔线（--- / *** / ___）
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, '');
  // 3. 去掉表格对齐分隔行（| --- | :--- |）
  text = text.replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/gm, '');
  // 4. 去掉标题行首 #、引用行首 >、无序列表行首 - / * / +（含任务框）
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]*(?:>[ \t]?)+/gm, '');
  text = text.replace(/^([ \t]*)[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm, '$1');
  // 5. 图片与链接转可读纯文本：![说明](url) -> 说明；[文字](url) -> 文字
  text = text.replace(/!\[([^\]]*)\]\([^)\n]+\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)\n]+\)/g, '$1');
  // 6. 去掉行内代码反引号、粗斜体、加粗、斜体、删除线
  text = text.replace(/`{1,3}([^`\n]+?)`{1,3}/g, '$1');
  text = text.replace(/(\*{3}|_{3})([^\n]+?)\1/g, '$2');
  text = text.replace(/(\*{2}|_{2})([^\n]+?)\1/g, '$2');
  text = text.replace(/~~([^\n]+?)~~/g, '$1');
  text = text.replace(/(^|[^\w*])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?=[^\w*]|$)/g, '$1$2');
  // 7. 去掉 Markdown 转义反斜杠（如 \* \- \#）与表格竖线
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1');
  text = text.replace(/^\s*\|(.+)\|\s*$/gm, (_, inner) => inner.split('|').map((c) => c.trim()).join('  '));
  // 8. 清理行尾空格与过多空行
  text = text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

$$('[data-tact]').forEach((b) => {
  b.onclick = () => {
    const el = $('#tc-input');
    const act = b.dataset.tact;
    const lines = el.value.split(/\r?\n/);
    if (act === 'dedup') el.value = [...new Set(lines)].join('\n');
    else if (act === 'trim') el.value = lines.map((l) => l.trim()).join('\n');
    else if (act === 'noblank') el.value = lines.filter((l) => l.trim() !== '').join('\n');
    else if (act === 'sort') el.value = lines.sort((a, b2) => a.localeCompare(b2, 'zh-CN')).join('\n');
    else if (act === 'strip-md') {
      el.value = stripMarkdownText(el.value);
      toast('已清除 Markdown 排版符号');
    }
    else if (act === 'clear') el.value = '';
    else if (act === 'copy') copyText(el.value, '已复制到剪贴板');
    updateTextStats();
  };
});

$('#btn-json-fmt').onclick = () => {
  try {
    $('#tj-input').value = JSON.stringify(JSON.parse($('#tj-input').value), null, 2);
    $('#tj-msg').innerHTML = '<div class="alert alert-ok">JSON 格式校验通过</div>';
  } catch (e) { $('#tj-msg').innerHTML = `<div class="alert alert-err">语法错误：${escHtml(e.message)}</div>`; }
};
$('#btn-json-min').onclick = () => {
  try {
    $('#tj-input').value = JSON.stringify(JSON.parse($('#tj-input').value));
    $('#tj-msg').innerHTML = '<div class="alert alert-ok">已压缩为单行</div>';
  } catch (e) { $('#tj-msg').innerHTML = `<div class="alert alert-err">语法错误：${escHtml(e.message)}</div>`; }
};
$('#btn-json-copy').onclick = () => copyText($('#tj-input').value, '已复制 JSON');

function genQR() {
  const txt = $('#qr-text').value.trim() || 'DeskKit · 离线二维码';
  try {
    window.drawQRCode($('#qr-canvas'), txt, 240);
    $('#qr-tip').textContent = `纯离线生成 · ${new TextEncoder().encode(txt).length} 字节`;
  } catch (e) { $('#qr-tip').textContent = e.message; }
}
$('#btn-qr-gen').onclick = genQR;
$('#qr-text').oninput = genQR;
$('#btn-qr-dl').onclick = () => {
  const a = document.createElement('a');
  a.download = 'qrcode.png';
  a.href = $('#qr-canvas').toDataURL('image/png');
  a.click();
};
genQR();

function genPasswords() {
  const len = Math.max(6, Math.min(64, Number($('#pw-len').value) || 16));
  const cnt = Math.max(1, Math.min(20, Number($('#pw-cnt').value) || 5));
  let chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  if (!$('#pw-noamb').checked) chars += 'olIO01';
  if ($('#pw-sym').checked) chars += '!@#$%^&*()-_=+[]?';
  const list = [];
  for (let i = 0; i < cnt; i++) {
    const arr = new Uint32Array(len);
    crypto.getRandomValues(arr);
    list.push(Array.from(arr, (n) => chars[n % chars.length]).join(''));
  }
  $('#pw-list').innerHTML = list.map((p, idx) => `
    <div class="file-item">
      <code style="font-size:14px;">${escHtml(p)}</code>
      <button class="btn btn-sm" data-idx="${idx}">复制</button>
    </div>`).join('');
  $('#pw-list').querySelectorAll('button').forEach((btn) => {
    btn.onclick = () => copyText(list[Number(btn.dataset.idx)], '已复制密码');
  });
}
$('#btn-pw-gen').onclick = genPasswords;
genPasswords();

function formatLocalDateTime(d) {
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function formatLocalDate(d) {
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function parseLocalDate(str) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec((str || '').trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function updateTs() {
  const raw = $('#ts-in').value.trim();
  if (!raw) { $('#ts-out').textContent = '—'; return; }
  const num = Number(raw);
  if (Number.isNaN(num)) { $('#ts-out').textContent = '请输入数字时间戳'; return; }
  const ms = Math.abs(num) < 1e11 ? num * 1000 : num;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) { $('#ts-out').textContent = '时间戳超出有效范围'; return; }
  $('#ts-out').textContent = `${formatLocalDateTime(d)}（ISO: ${d.toISOString()}）`;
}
function parseLocalDateTimeInput(raw) {
  const s = (raw || '').trim();
  // 优先按本地时区解析 YYYY-M-D [H:m[:s[.ms]]]（支持 - 或 / 分隔，避免纯日期被 JS 当作 UTC 产生 8 小时偏差）
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?$/.exec(s);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
    const hh = m[4] !== undefined ? Number(m[4]) : 0;
    const mm = m[5] !== undefined ? Number(m[5]) : 0;
    const ss = m[6] !== undefined ? Number(m[6]) : 0;
    const ms = m[7] !== undefined ? Number(m[7].padEnd(3, '0')) : 0;
    const d = new Date(y, mo - 1, day, hh, mm, ss, ms);
    if (d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day
        && d.getHours() === hh && d.getMinutes() === mm && d.getSeconds() === ss) {
      return d;
    }
    return null;
  }
  // 带显式时区（如 Z / +08:00）的 ISO 字符串交由 Date 原生解析
  const fallback = new Date(s);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}
function updateDateToTs() {
  const raw = $('#ts-date-in').value.trim();
  if (!raw) { $('#ts-date-out').textContent = '—'; state.tsLastSec = ''; state.tsLastMs = ''; return; }
  const d = parseLocalDateTimeInput(raw);
  if (!d) {
    $('#ts-date-out').textContent = '日期格式无法识别，示例：2026-11-25 12:30:00';
    state.tsLastSec = '';
    state.tsLastMs = '';
    return;
  }
  state.tsLastMs = String(d.getTime());
  state.tsLastSec = String(Math.floor(d.getTime() / 1000));
  $('#ts-date-out').textContent = `秒级：${state.tsLastSec}  |  毫秒级：${state.tsLastMs}`;
}
$('#ts-in').oninput = updateTs;
$('#ts-date-in').oninput = updateDateToTs;
$('#btn-ts-now').onclick = () => {
  const now = new Date();
  $('#ts-in').value = Math.floor(now.getTime() / 1000);
  $('#ts-date-in').value = formatLocalDateTime(now);
  updateTs();
  updateDateToTs();
};
$('#btn-ts-copy-sec').onclick = () => {
  if (!state.tsLastSec) return toast('请先输入有效日期时间');
  copyText(state.tsLastSec, '已复制秒级时间戳');
};
$('#btn-ts-copy-ms').onclick = () => {
  if (!state.tsLastMs) return toast('请先输入有效日期时间');
  copyText(state.tsLastMs, '已复制毫秒级时间戳');
};
$('#btn-ts-now').click();

let _rxTimer = null;
function updateRegex() {
  const pat = $('#rx-pat').value;
  const txt = $('#rx-text').value;
  if (!pat) { $('#rx-out').textContent = '请输入正则表达式'; return; }
  if (pat.length > 500 || txt.length > 50000) {
    $('#rx-out').textContent = '正则或测试文本过长（上限 500 / 50000 字符），请精简后测试';
    return;
  }
  try {
    const matches = [...txt.matchAll(new RegExp(pat, 'g'))].map((m) => m[0]);
    $('#rx-out').textContent = matches.length ? `匹配到 ${matches.length} 处：${matches.slice(0, 20).join(' | ')}` : '无匹配结果';
  } catch (e) { $('#rx-out').textContent = `正则有误：${e.message}`; }
}
function scheduleRegex() {
  clearTimeout(_rxTimer);
  _rxTimer = setTimeout(updateRegex, 180);
}
$('#rx-pat').oninput = scheduleRegex;
$('#rx-text').oninput = scheduleRegex;

bindAsyncBtn('#btn-rn-folder', async () => {
  try {
    const res = await api('/api/pick-folder', { title: '选择要批量重命名的文件夹' });
    if (res.folder) $('#rn-folder').value = res.folder;
  } catch (err) {
    toast(err.message || '选择文件夹失败，请刷新页面重试');
  }
});
$('#rn-folder').onclick = () => $('#btn-rn-folder').click();
bindAsyncBtn('#btn-rn-preview', async () => {
  try {
    const res = await api('/api/rename/preview', {
      folder: $('#rn-folder').value.trim(),
      find: $('#rn-find').value,
      replace: $('#rn-replace').value,
      prefix: $('#rn-prefix').value,
      suffix: $('#rn-suffix').value,
      use_regex: $('#rn-regex').checked,
      numbering: $('#rn-num').checked,
      start_num: Number($('#rn-start').value) || 1,
      pad_digits: Number($('#rn-pad').value) || 2,
      ext_filter: $('#rn-ext').value,
      new_ext: $('#rn-newext').value,
      ext_case: $('#rn-extcase').value,
    });
    state.renamePreview = res;
    $('#rn-summary').innerHTML = `<div class="alert ${res.conflicts ? 'alert-err' : 'alert-ok'}">共 ${res.total} 个文件，将改名 ${res.changed} 个，重名冲突 ${res.conflicts} 个</div>`;
    $('#rn-table-wrap').style.display = 'block';
    $('#rn-tbody').innerHTML = res.items.map((it) => `
      <tr>
        <td>${escHtml(it.old_name)}</td>
        <td><strong>${escHtml(it.new_name)}</strong></td>
        <td>${it.conflict ? '<span class="badge badge-warn">冲突</span>' : (it.changed ? '<span class="badge badge-info">改名</span>' : '不变')}</td>
      </tr>`).join('');
    $('#btn-rn-exec').disabled = !(res.changed > 0 && res.conflicts === 0);
  } catch (e) { toast(e.message); }
});
$('#btn-rn-exec').onclick = async () => {
  const execBtn = $('#btn-rn-exec');
  if (execBtn.disabled || !state.renamePreview) return;
  if (!confirm(`确定重命名这 ${state.renamePreview.changed} 个文件吗？`)) return;
  execBtn.disabled = true;
  try {
    const res = await api('/api/rename/execute', {
      folder: state.renamePreview.folder,
      items: state.renamePreview.items,
    });
    toast(`已成功重命名 ${res.renamed} 个文件`);
    $('#btn-rn-preview').click();
  } catch (e) {
    execBtn.disabled = !(state.renamePreview && state.renamePreview.changed > 0 && state.renamePreview.conflicts === 0);
    toast(e.message);
  }
};

// 压缩包安全一键解压
function setExtractFile(path, name, size) {
  if (state.extractPath && state.extractPath !== path && state.extractPath !== state.zipFixPath) {
    releaseTempUploads([state.extractPath]);
  }
  state.extractPath = path;
  $('#extract-meta').textContent = size ? `${name}（${fmtBytes(size)}）` : name;
  $('#btn-extract-clear').style.display = 'inline-flex';
  $('#extract-result').innerHTML = '';
}
$('#btn-extract-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择要解压的压缩包',
      filetypes: [['压缩包文件', '*.zip;*.7z;*.rar;*.tar;*.tgz;*.tar.gz;*.tbz2;*.tar.bz2;*.txz;*.tar.xz;*.tar.zst'], ['所有文件', '*.*']],
      multiple: false,
    });
    if (res.files.length) setExtractFile(res.files[0], res.files[0].split(/[\\/]/).pop(), 0);
  } catch (err) { toast(err.message); }
};
$('#btn-extract-clear').onclick = (e) => {
  e.stopPropagation();
  if (state.extractPath && state.extractPath !== state.zipFixPath) {
    releaseTempUploads([state.extractPath]);
  }
  state.extractPath = '';
  $('#extract-meta').textContent = '';
  $('#btn-extract-clear').style.display = 'none';
  $('#extract-result').innerHTML = '';
};
setupDropzone($('#extract-drop'), async (files) => {
  try {
    const up = await uploadFile(files[0]);
    setExtractFile(up.path, up.name, up.size);
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-extract-run', async () => {
  if (!state.extractPath) return toast('请先选择压缩包');
  $('#extract-result').innerHTML = '';
  try {
    toast('正在安全解压压缩包…');
    const res = await api('/api/file/extract', {
      path: state.extractPath,
      source_encoding: $('#extract-enc').value,
    });
    const fixNote = res.fixed_names ? ` · 自动修正 ${res.fixed_names} 个中文文件名` : '';
    renderFolderResultCard(
      $('#extract-result'),
      '压缩包解压完成',
      res.path,
      res.name,
      `共 ${res.files_count} 个文件 · ${fmtBytes(res.total_bytes)}${fixNote}`,
      res.preview || [],
    );
    toast(`已解压 ${res.files_count} 个文件到「${res.name}」`);
  } catch (e) {
    $('#extract-result').innerHTML = `<div class="alert alert-err" style="margin-top:10px;">❌ ${escHtml(e.message)}</div>`;
    toast(e.message);
  }
});

// ZIP 中文文件名乱码修复
function setZipFixFile(path, name, size) {
  if (state.zipFixPath && state.zipFixPath !== path && state.zipFixPath !== state.extractPath) releaseTempUploads([state.zipFixPath]);
  state.zipFixPath = path;
  $('#zipfix-meta').textContent = size ? `${name}（${fmtBytes(size)}）` : name;
  $('#btn-zipfix-clear').style.display = 'inline-flex';
  $('#zipfix-result').innerHTML = '';
}
$('#btn-zipfix-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', { title: '选择 ZIP 压缩包', filetypes: [['ZIP 压缩包', '*.zip']], multiple: false });
    if (res.files.length) setZipFixFile(res.files[0], res.files[0].split(/[\\/]/).pop(), 0);
  } catch (err) { toast(err.message); }
};
$('#btn-zipfix-clear').onclick = (e) => {
  e.stopPropagation();
  if (state.zipFixPath && state.zipFixPath !== state.extractPath) {
    releaseTempUploads([state.zipFixPath]);
  }
  state.zipFixPath = '';
  $('#zipfix-meta').textContent = '';
  $('#btn-zipfix-clear').style.display = 'none';
  $('#zipfix-result').innerHTML = '';
};
setupDropzone($('#zipfix-drop'), async (files) => {
  try {
    const up = await uploadFile(files[0]);
    setZipFixFile(up.path, up.name, up.size);
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-zipfix-run', async () => {
  if (!state.zipFixPath) return toast('请先选择 ZIP 压缩包');
  $('#zipfix-result').innerHTML = '';
  try {
    toast('正在修复 ZIP 文件名编码…');
    const res = await api('/api/file/zip-fix', {
      path: state.zipFixPath,
      source_encoding: $('#zipfix-enc').value,
    });
    renderResultCard(
      $('#zipfix-result'),
      'ZIP 编码修复完成',
      res.path,
      res.name,
      `共 ${res.total} 个条目，修复 ${res.fixed} 个 · ${fmtBytes(res.output_size)}`,
    );
    const changed = res.items.filter((i) => i.changed);
    if (changed.length) {
      const listHtml = changed.slice(0, 10).map((i) => `${escHtml(i.old)}  →  ${escHtml(i.new)}`).join('\n');
      $('#zipfix-result').insertAdjacentHTML('beforeend', `<div class="code-pre">${listHtml}</div>`);
    }
  } catch (e) { toast(e.message); }
});

// 文本 / CSV 编码乱码修复
function setTxtFixFile(path, name, size) {
  if (state.txtFixPath && state.txtFixPath !== path) releaseTempUploads([state.txtFixPath]);
  state.txtFixPath = path;
  $('#txtfix-meta').textContent = size ? `${name}（${fmtBytes(size)}）` : name;
  $('#btn-txtfix-clear').style.display = 'inline-flex';
  $('#txtfix-result').innerHTML = '';
}
$('#btn-txtfix-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择文本/CSV文件',
      filetypes: [['文本与表格文件', '*.txt *.csv *.srt *.lrc *.log *.json *.xml *.html *.md'], ['所有文件', '*.*']],
      multiple: false,
    });
    if (res.files.length) setTxtFixFile(res.files[0], res.files[0].split(/[\\/]/).pop(), 0);
  } catch (err) { toast(err.message); }
};
$('#btn-txtfix-clear').onclick = (e) => {
  e.stopPropagation();
  releaseTempUploads([state.txtFixPath]);
  state.txtFixPath = '';
  $('#txtfix-meta').textContent = '';
  $('#btn-txtfix-clear').style.display = 'none';
  $('#txtfix-result').innerHTML = '';
};
setupDropzone($('#txtfix-drop'), async (files) => {
  try {
    const up = await uploadFile(files[0]);
    setTxtFixFile(up.path, up.name, up.size);
  } catch (err) { toast(err.message); }
});
bindAsyncBtn('#btn-txtfix-run', async () => {
  if (!state.txtFixPath) return toast('请先选择文本文件');
  $('#txtfix-result').innerHTML = '';
  try {
    toast('正在转换编码…');
    const res = await api('/api/file/text-fix', {
      path: state.txtFixPath,
      source_encoding: $('#txtfix-src').value,
      target_encoding: $('#txtfix-dst').value,
    });
    renderResultCard(
      $('#txtfix-result'),
      '文本编码修复完成',
      res.path,
      res.name,
      `识别编码 ${res.detected_encoding} → ${res.target_encoding} · ${fmtBytes(res.output_size)}`,
    );
    if (res.preview) {
      $('#txtfix-result').insertAdjacentHTML('beforeend', `<div class="code-pre">${escHtml(res.preview)}</div>`);
    }
  } catch (e) { toast(e.message); }
});

// 文件哈希校验与比对
function updateHashCompare() {
  const expect = $('#hash-expect').value.trim().toLowerCase().replace(/\s+/g, '');
  const out = $('#hash-compare-out');
  if (!expect || !state.hashData) { out.innerHTML = ''; return; }
  const pairs = [
    ['MD5', state.hashData.md5],
    ['SHA1', state.hashData.sha1],
    ['SHA256', state.hashData.sha256],
    ['CRC32', state.hashData.crc32],
  ];
  const matched = pairs.find(([, v]) => v.toLowerCase() === expect);
  if (matched) {
    out.innerHTML = `<div class="alert alert-ok">✅ 校验通过！与当前文件的 <strong>${matched[0]}</strong> 完全一致。</div>`;
  } else {
    out.innerHTML = `<div class="alert alert-err">❌ 校验不匹配！输入值与该文件的 MD5 / SHA1 / SHA256 / CRC32 均不一致。</div>`;
  }
}
async function runFileHash(path) {
  const prevPath = state.hashData?.path;
  try {
    toast('正在计算文件哈希…');
    const res = await api('/api/file/hash', { path });
    if (prevPath && prevPath !== res.path) releaseTempUploads([prevPath]);
    state.hashData = res;
    $('#hash-meta').textContent = `${res.name}（${fmtBytes(res.size_bytes)}）`;
    const rows = [
      ['MD5', res.md5],
      ['SHA1', res.sha1],
      ['SHA256', res.sha256],
      ['CRC32', res.crc32],
    ];
    $('#hash-values').innerHTML = rows.map(([k, v]) => `
      <div class="file-item">
        <div style="min-width:0; word-break:break-all;"><strong>${k}：</strong><code>${escHtml(v)}</code></div>
        <button class="btn btn-sm js-copy-hash" data-val="${escHtml(v)}">复制</button>
      </div>`).join('');
    $('#hash-values').querySelectorAll('.js-copy-hash').forEach((btn) => {
      btn.onclick = () => copyText(btn.dataset.val, '已复制哈希值');
    });
    updateHashCompare();
  } catch (e) {
    if (path && path !== prevPath) releaseTempUploads([path]);
    toast(e.message);
  }
}
$('#btn-hash-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', { title: '选择要计算哈希的文件', filetypes: [['所有文件', '*.*']], multiple: false });
    if (res.files.length) runFileHash(res.files[0]);
  } catch (err) { toast(err.message); }
};
$('#btn-hash-clear').onclick = (e) => {
  e.stopPropagation();
  if (state.hashData?.path) releaseTempUploads([state.hashData.path]);
  state.hashData = null;
  $('#hash-meta').textContent = '';
  $('#hash-values').innerHTML = '';
  $('#hash-compare-out').innerHTML = '';
};
setupDropzone($('#hash-drop'), async (files) => {
  try {
    toast('正在接收文件…');
    const up = await uploadFile(files[0]);
    runFileHash(up.path);
  } catch (err) { toast(err.message); }
});
$('#hash-expect').oninput = updateHashCompare;

// ==================== 5. 计算与换算 ====================
function fmtMonths(m) {
  const y = Math.floor(m / 12);
  const rem = m % 12;
  if (y && rem) return `${y} 年 ${rem} 个月`;
  if (y) return `${y} 年`;
  return `${rem} 个月`;
}

function calcLoan() {
  const type = $('#ln-type').value;
  const P = (Number($('#ln-amount').value) || 0) * 10000;
  const r = Math.max(0, Number($('#ln-rate').value) || 0) / 100 / 12;
  const years = Math.max(1, Math.min(40, Number($('#ln-years').value) || 30));
  const n = years * 12;
  const prepay = Math.max(0, Number($('#ln-prepay').value) || 0) * 10000;
  const preYear = Math.max(1, Math.floor(Number($('#ln-preyear').value) || 3));
  const preMonth = preYear * 12;

  if (P <= 0) {
    $('#ln-out').innerHTML = '';
    $('#ln-compare').innerHTML = '';
    return;
  }

  let origFirstLabel = '';
  let origFirstVal = 0;
  let totalInterest = 0;
  let remain = 0;
  let oldLeftInterest = 0;
  const invalidPreYear = preMonth >= n;
  const leftN = Math.max(0, n - preMonth);

  // 方案 A（年限不变、减月供）与 方案 B（月供不变、缩年限）
  let newFirstA = 0, savedA = 0;
  let newMonthsB = leftN, cutMonthsB = 0, savedB = 0;

  if (type === 'equal_payment') {
    const monthly = r > 0 ? (P * r * Math.pow(1 + r, n) / (Math.pow(1 + r, n) - 1)) : (P / n);
    origFirstLabel = '原月供（等额本息）';
    origFirstVal = monthly;
    totalInterest = monthly * n - P;
    remain = invalidPreYear ? 0 : (r > 0
      ? P * (Math.pow(1 + r, n) - Math.pow(1 + r, preMonth)) / (Math.pow(1 + r, n) - 1)
      : P * (1 - preMonth / n));
    oldLeftInterest = invalidPreYear ? 0 : Math.max(0, monthly * leftN - remain);

    if (!invalidPreYear && prepay > 0 && remain > 0) {
      const afterP = Math.max(0, remain - prepay);
      // 方案 A：年限不变，减少月供
      newFirstA = afterP > 0
        ? (r > 0 ? afterP * r * Math.pow(1 + r, leftN) / (Math.pow(1 + r, leftN) - 1) : afterP / leftN)
        : 0;
      const newLeftIntA = Math.max(0, newFirstA * leftN - afterP);
      savedA = Math.max(0, oldLeftInterest - newLeftIntA);

      // 方案 B：月供不变，缩短年限（逐月精确模拟）
      if (afterP <= 0) {
        newMonthsB = 0;
        savedB = oldLeftInterest;
      } else {
        let bal = afterP;
        let intB = 0;
        let mCnt = 0;
        while (bal > 0.01 && mCnt < leftN) {
          const interest = bal * r;
          const pay = Math.min(bal + interest, monthly);
          intB += interest;
          bal = bal + interest - pay;
          mCnt++;
        }
        newMonthsB = mCnt;
        savedB = Math.max(0, oldLeftInterest - intB);
      }
      cutMonthsB = Math.max(0, leftN - newMonthsB);
    } else {
      newFirstA = monthly;
    }
  } else {
    // 等额本金
    const mp = P / n;
    const firstM = mp + P * r;
    const dec = mp * r;
    origFirstLabel = `原首月月供（月减 ¥${dec.toFixed(1)}）`;
    origFirstVal = firstM;
    totalInterest = P * r * (n + 1) / 2;
    remain = invalidPreYear ? 0 : Math.max(0, P - mp * preMonth);
    oldLeftInterest = invalidPreYear ? 0 : remain * r * (leftN + 1) / 2;

    if (!invalidPreYear && prepay > 0 && remain > 0) {
      const afterP = Math.max(0, remain - prepay);
      // 方案 A：年限不变，降低每月还本额
      const newMp = afterP / leftN;
      newFirstA = afterP > 0 ? newMp + afterP * r : 0;
      const newLeftIntA = afterP * r * (leftN + 1) / 2;
      savedA = Math.max(0, oldLeftInterest - newLeftIntA);

      // 方案 B：每月还本不变，缩短年限
      if (afterP <= 0) {
        newMonthsB = 0;
        savedB = oldLeftInterest;
      } else {
        let bal = afterP;
        let intB = 0;
        let mCnt = 0;
        while (bal > 0.01 && mCnt < leftN) {
          intB += bal * r;
          bal = Math.max(0, bal - mp);
          mCnt++;
        }
        newMonthsB = mCnt;
        savedB = Math.max(0, oldLeftInterest - intB);
      }
      cutMonthsB = Math.max(0, leftN - newMonthsB);
    } else {
      newFirstA = mp + remain * r;
    }
  }

  $('#ln-out').innerHTML = `
    <div class="stat-box"><div class="k">${escHtml(origFirstLabel)}</div><div class="v">¥ ${origFirstVal.toFixed(2)}</div></div>
    <div class="stat-box"><div class="k">原总利息</div><div class="v">¥ ${(totalInterest / 10000).toFixed(2)} 万</div></div>
    <div class="stat-box"><div class="k">第 ${preYear} 年末剩余本金</div><div class="v">¥ ${(remain / 10000).toFixed(2)} 万</div></div>
    <div class="stat-box"><div class="k">原剩余总利息</div><div class="v">¥ ${(oldLeftInterest / 10000).toFixed(2)} 万</div></div>`;

  if (prepay <= 0) {
    $('#ln-compare').innerHTML = '';
    return;
  }
  if (invalidPreYear) {
    $('#ln-compare').innerHTML = `<div class="alert alert-warn" style="margin-top:10px;">⚠️ 第 ${preYear} 年已不小于贷款总年限（${years} 年），贷款已正常结清，请将“第几年提前还”调小至 ${Math.max(1, years - 1)} 年以内。</div>`;
    return;
  }
  const paidOffTip = prepay >= remain ? '（已一次全额结清！）' : '';
  const extraSave = Math.max(0, savedB - savedA);
  $('#ln-compare').innerHTML = `
    <div class="grid-2" style="margin-top:10px;">
      <div class="card" style="margin:0; box-shadow:none;">
        <h3>方案 A：年限不变，减少月供 ${paidOffTip}</h3>
        <div class="info-grid" style="margin:0;">
          <div class="stat-box"><div class="k">${type === 'equal_payment' ? '新月供' : '新首月月供'}</div><div class="v">¥ ${newFirstA.toFixed(2)}</div></div>
          <div class="stat-box"><div class="k">节省总利息</div><div class="v" style="color:var(--ok);">¥ ${(savedA / 10000).toFixed(2)} 万</div></div>
        </div>
      </div>
      <div class="card" style="margin:0; box-shadow:none;">
        <h3>方案 B：月供不变，缩短年限 ${paidOffTip}</h3>
        <div class="info-grid" style="margin:0;">
          <div class="stat-box"><div class="k">缩短还款期</div><div class="v">${fmtMonths(cutMonthsB)}（余 ${fmtMonths(newMonthsB)}）</div></div>
          <div class="stat-box"><div class="k">节省总利息</div><div class="v" style="color:var(--ok);">¥ ${(savedB / 10000).toFixed(2)} 万</div></div>
        </div>
      </div>
    </div>
    ${extraSave > 100 ? `<div class="alert alert-ok">💡 对比结论：选「月供不变、缩短年限」比「减少月供」可多省利息 <strong>¥ ${(extraSave / 10000).toFixed(2)} 万</strong>。</div>` : ''}`;
}
['#ln-type', '#ln-amount', '#ln-rate', '#ln-years', '#ln-prepay', '#ln-preyear'].forEach((s) => {
  $(s).oninput = calcLoan;
  $(s).onchange = calcLoan;
});
calcLoan();

function calcCompound() {
  const init = Number($('#cp-init').value) || 0;
  const mon = Number($('#cp-month').value) || 0;
  const rate = (Number($('#cp-rate').value) || 0) / 100 / 12;
  const years = Math.max(1, Math.min(100, Number($('#cp-years').value) || 10));
  const months = Math.round(years * 12);
  let total = init;
  for (let i = 0; i < months; i++) total = total * (1 + rate) + mon;
  const principal = init + mon * months;
  const profit = total - principal;
  $('#cp-out').innerHTML = `
    <div class="stat-box"><div class="k">累计投入本金</div><div class="v">¥ ${principal.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}</div></div>
    <div class="stat-box"><div class="k">期末总资产</div><div class="v">¥ ${total.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}</div></div>
    <div class="stat-box"><div class="k">复利净收益</div><div class="v" style="color:var(--ok);">¥ ${profit.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}</div></div>`;
}
['#cp-init', '#cp-month', '#cp-rate', '#cp-years'].forEach((s) => $(s).oninput = calcCompound);
calcCompound();

const nowLocal = new Date();
const after90 = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate() + 90);
$('#dt-start').value = formatLocalDate(nowLocal);
$('#dt-end').value = formatLocalDate(after90);
function calcDate() {
  const d1 = parseLocalDate($('#dt-start').value);
  const d2 = parseLocalDate($('#dt-end').value);
  if (!d1 || !d2) return;
  const diffDays = Math.round((d2 - d1) / 86400000);
  // O(1) 公式计算不含周末的工作日（整周×5 + 余数 0~6 天），跨度几千年也能瞬间算出
  const absDays = Math.abs(diffDays);
  const fullWeeks = Math.floor(absDays / 7);
  const remDays = absDays % 7;
  let workdays = fullWeeks * 5;
  const step = diffDays >= 0 ? 1 : -1;
  const startDow = d1.getDay();
  for (let i = 0; i < remDays; i++) {
    const wd = ((startDow + i * step) % 7 + 7) % 7;
    if (wd !== 0 && wd !== 6) workdays++;
  }
  $('#dt-out').innerHTML = `
    <div class="stat-box"><div class="k">相差自然日</div><div class="v">${diffDays} 天</div></div>
    <div class="stat-box"><div class="k">折合周数</div><div class="v">${(Math.abs(diffDays) / 7).toFixed(1)} 周</div></div>
    <div class="stat-box"><div class="k">约计工作日（不含周末）</div><div class="v">${workdays} 天</div></div>`;
}
$('#dt-start').oninput = calcDate;
$('#dt-end').oninput = calcDate;
calcDate();

function calcUnits() {
  const val = Number($('#u-val').value) || 0;
  const mult = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[$('#u-unit').value];
  const bytes = val * mult;
  $('#u-out').innerHTML = [
    ['KB', bytes / 1024], ['MB', bytes / 1024 ** 2], ['GB', bytes / 1024 ** 3], ['TB', bytes / 1024 ** 4],
  ].map(([k, v]) => `<div class="stat-box"><div class="k">${k}</div><div class="v">${Number(v.toFixed(4))}</div></div>`).join('');
}
$('#u-val').oninput = calcUnits;
$('#u-unit').onchange = calcUnits;
calcUnits();

function updateColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return;
  const h = '#' + m[1].toLowerCase();
  $('#col-pick').value = h;
  $('#col-hex').value = h;
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn), d = max - min;
  let hh = 0, ss = 0, ll = (max + min) / 2;
  if (d) {
    ss = d / (1 - Math.abs(2 * ll - 1));
    if (max === rn) hh = ((gn - bn) / d) % 6;
    else if (max === gn) hh = (bn - rn) / d + 2;
    else hh = (rn - gn) / d + 4;
    hh = Math.round(hh * 60);
    if (hh < 0) hh += 360;
  }
  $('#col-out').innerHTML = `
    <div class="stat-box"><div class="k">RGB</div><div class="v">rgb(${r}, ${g}, ${b})</div></div>
    <div class="stat-box"><div class="k">HSL</div><div class="v">hsl(${hh}, ${Math.round(ss * 100)}%, ${Math.round(ll * 100)}%)</div></div>`;
}
$('#col-pick').oninput = (e) => updateColor(e.target.value);
$('#col-hex').oninput = (e) => updateColor(e.target.value);
updateColor('#2563eb');

// ==================== 6. 视频裁剪可视化预览与双滑块选段（借鉴 LosslessCut） ====================
const trimState = {
  duration: 0,
  start: 0,
  end: 0,
  cur: 0,
  segmentPlaying: false,
  fallbackMode: false,
  thumbTimer: null,
};

function fmtTrimClock(sec) {
  const totalTenths = Math.round(Math.max(0, Number(sec) || 0) * 10);
  const totalWhole = Math.floor(totalTenths / 10);
  const tenth = totalTenths % 10;
  const h = Math.floor(totalWhole / 3600);
  const m = Math.floor((totalWhole % 3600) / 60);
  const s = totalWhole % 60;
  const pad = (x) => String(x).padStart(2, '0');
  const base = `${pad(h)}:${pad(m)}:${pad(s)}`;
  return tenth > 0 ? `${base}.${tenth}` : base;
}

function parseTrimInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const parts = s.split(':');
  if (parts.length > 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => Number.isNaN(n) || !Number.isFinite(n) || n < 0)) return null;
  if (nums.length === 1) return nums[0];
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

function requestTrimFallbackFrame(sec) {
  if (!state.videoPath) return;
  clearTimeout(trimState.thumbTimer);
  trimState.thumbTimer = setTimeout(() => {
    if (!state.videoPath || !trimState.fallbackMode) return;
    const img = $('#vtrim-frame-img');
    const at = Math.max(0, Number(sec) || 0).toFixed(2);
    img.src = `/api/video/thumb?path=${encodeURIComponent(state.videoPath)}&at=${at}&token=${encodeURIComponent(API_TOKEN)}&t=${Date.now()}`;
  }, 160);
}

function showTrimFallback(show, tipText = '') {
  trimState.fallbackMode = Boolean(show);
  const video = $('#vtrim-video');
  const fb = $('#vtrim-fallback');
  if (!video || !fb) return;
  video.style.display = show ? 'none' : 'block';
  fb.style.display = show ? 'block' : 'none';
  if (tipText) $('#vtrim-fallback-tip').textContent = tipText;
}

function renderTrimTimeline(syncInputs = true) {
  const dur = trimState.duration;
  const rs = $('#vtrim-range-start');
  const re = $('#vtrim-range-end');
  const fill = $('#vtrim-fill');
  if (!rs || !re || !fill) return;

  if (dur <= 0) {
    rs.disabled = true;
    re.disabled = true;
    fill.style.left = '0%';
    fill.style.width = '100%';
    $('#vtrim-dur-badge').textContent = '选中时长：—';
    $('#vtrim-label-start').textContent = '起点 00:00:00';
    $('#vtrim-label-cur').textContent = '当前 00:00:00';
    $('#vtrim-label-end').textContent = '终点 —';
    return;
  }

  rs.disabled = false;
  re.disabled = false;
  rs.value = String(trimState.start);
  re.value = String(trimState.end);

  const leftPct = Math.max(0, Math.min(100, (trimState.start / dur) * 100));
  const rightPct = Math.max(leftPct, Math.min(100, (trimState.end / dur) * 100));
  fill.style.left = `${leftPct}%`;
  fill.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;

  const selDur = Math.max(0, trimState.end - trimState.start);
  $('#vtrim-dur-badge').textContent = `选中时长：${fmtTrimClock(selDur)}`;
  $('#vtrim-label-start').textContent = `起点 ${fmtTrimClock(trimState.start)}`;
  $('#vtrim-label-cur').textContent = `当前 ${fmtTrimClock(trimState.cur)}`;
  $('#vtrim-label-end').textContent = `终点 ${fmtTrimClock(trimState.end)}`;

  if (syncInputs) {
    $('#vtrim-start').value = fmtTrimClock(trimState.start);
    $('#vtrim-end').value = Math.abs(trimState.end - dur) < 0.05 ? '' : fmtTrimClock(trimState.end);
  }
}

function seekTrimPreview(sec) {
  const dur = trimState.duration;
  const target = dur > 0 ? Math.max(0, Math.min(dur, sec)) : Math.max(0, sec);
  trimState.cur = target;
  $('#vtrim-label-cur').textContent = `当前 ${fmtTrimClock(target)}`;
  const video = $('#vtrim-video');
  if (!trimState.fallbackMode && video && video.readyState >= 1) {
    try { video.currentTime = target; } catch (_) {}
  } else if (trimState.fallbackMode) {
    requestTrimFallbackFrame(target);
  }
}

function resetTrimStudio() {
  clearTimeout(trimState.thumbTimer);
  trimState.duration = 0;
  trimState.start = 0;
  trimState.end = 0;
  trimState.cur = 0;
  trimState.segmentPlaying = false;
  trimState.fallbackMode = false;
  const video = $('#vtrim-video');
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  const img = $('#vtrim-frame-img');
  if (img) img.removeAttribute('src');
  $('#vtrim-start').value = '';
  $('#vtrim-end').value = '';
  $('#btn-vtrim-play-seg').textContent = '▶ 试播选段';
  showTrimFallback(false);
  renderTrimTimeline(false);
}

function syncTrimStudio(info) {
  resetTrimStudio();
  const dur = Math.max(0, Number(info.duration) || 0);
  trimState.duration = dur;
  trimState.start = 0;
  trimState.end = dur;
  trimState.cur = 0;

  const step = dur <= 30 ? '0.1' : (dur <= 300 ? '0.5' : '1');
  const rs = $('#vtrim-range-start');
  const re = $('#vtrim-range-end');
  rs.min = '0';
  re.min = '0';
  rs.max = String(dur || 100);
  re.max = String(dur || 100);
  rs.step = step;
  re.step = step;

  const video = $('#vtrim-video');
  const vcodec = (info.video_codec || '').toLowerCase();
  const ext = (info.name || '').split('.').pop().toLowerCase();
  const browserNativeLikely = ['mp4', 'm4v', 'webm', 'mov'].includes(ext) && ['h264', 'vp8', 'vp9', 'av1', '无'].includes(vcodec);
  if (browserNativeLikely) {
    showTrimFallback(false);
    video.src = previewUrl(info.path);
  } else {
    showTrimFallback(true, '原视频编码/容器暂不支持网页直播，已自动切换为 FFmpeg 逐帧预览（拖动滑块可看画面）');
    requestTrimFallbackFrame(Math.min(1, dur * 0.1));
  }
  renderTrimTimeline(true);
}

function initTrimStudio() {
  const video = $('#vtrim-video');
  const rs = $('#vtrim-range-start');
  const re = $('#vtrim-range-end');
  if (!video || !rs || !re) return;

  video.addEventListener('error', () => {
    if (!state.videoPath) return;
    showTrimFallback(true, '浏览器无法解码此视频流，已自动切换为 FFmpeg 逐帧预览（拖动滑块可看画面）');
    requestTrimFallbackFrame(trimState.cur || trimState.start || 0);
  });

  video.addEventListener('timeupdate', () => {
    trimState.cur = video.currentTime || 0;
    $('#vtrim-label-cur').textContent = `当前 ${fmtTrimClock(trimState.cur)}`;
    if (trimState.segmentPlaying && trimState.end > 0 && trimState.cur >= trimState.end) {
      video.pause();
      trimState.segmentPlaying = false;
      $('#btn-vtrim-play-seg').textContent = '▶ 试播选段';
    }
  });

  video.addEventListener('pause', () => {
    if (trimState.segmentPlaying) {
      trimState.segmentPlaying = false;
      $('#btn-vtrim-play-seg').textContent = '▶ 试播选段';
    }
  });

  rs.addEventListener('input', () => {
    const dur = trimState.duration;
    if (dur <= 0) return;
    const minGap = Math.min(0.5, dur * 0.05);
    let val = Number(rs.value);
    if (val > trimState.end - minGap) val = Math.max(0, trimState.end - minGap);
    trimState.start = val;
    renderTrimTimeline(true);
    seekTrimPreview(val);
  });

  re.addEventListener('input', () => {
    const dur = trimState.duration;
    if (dur <= 0) return;
    const minGap = Math.min(0.5, dur * 0.05);
    let val = Number(re.value);
    if (val < trimState.start + minGap) val = Math.min(dur, trimState.start + minGap);
    trimState.end = val;
    renderTrimTimeline(true);
    seekTrimPreview(val);
  });

  const syncFromInputs = () => {
    const dur = trimState.duration;
    if (dur <= 0) return;
    const minGap = Math.min(0.5, dur * 0.05);
    const sVal = parseTrimInput($('#vtrim-start').value);
    const eRaw = $('#vtrim-end').value.trim();
    const eVal = eRaw ? parseTrimInput(eRaw) : dur;
    if (sVal !== null) trimState.start = Math.max(0, Math.min(dur - minGap, sVal));
    if (eVal !== null) trimState.end = Math.max(trimState.start + minGap, Math.min(dur, eVal));
    renderTrimTimeline(false);
  };
  $('#vtrim-start').addEventListener('change', () => { syncFromInputs(); seekTrimPreview(trimState.start); });
  $('#vtrim-end').addEventListener('change', () => { syncFromInputs(); seekTrimPreview(trimState.end); });

  $('#btn-vtrim-set-start').onclick = () => {
    const dur = trimState.duration;
    if (dur <= 0) return;
    const minGap = Math.min(0.5, dur * 0.05);
    const cur = trimState.fallbackMode ? trimState.cur : (video.currentTime || 0);
    trimState.start = Math.max(0, Math.min(trimState.end - minGap, cur));
    renderTrimTimeline(true);
    toast(`已设起点：${fmtTrimClock(trimState.start)}`);
  };

  $('#btn-vtrim-set-end').onclick = () => {
    const dur = trimState.duration;
    if (dur <= 0) return;
    const minGap = Math.min(0.5, dur * 0.05);
    const cur = trimState.fallbackMode ? trimState.cur : (video.currentTime || 0);
    trimState.end = Math.min(dur, Math.max(trimState.start + minGap, cur));
    renderTrimTimeline(true);
    toast(`已设终点：${fmtTrimClock(trimState.end)}`);
  };

  $('#btn-vtrim-play-seg').onclick = () => {
    if (trimState.fallbackMode) {
      toast('当前视频编码需转码后才能实时试播，可先拖动滑块查看起点/终点画面');
      return;
    }
    if (trimState.segmentPlaying) {
      video.pause();
      trimState.segmentPlaying = false;
      $('#btn-vtrim-play-seg').textContent = '▶ 试播选段';
      return;
    }
    try { video.currentTime = trimState.start; } catch (_) {}
    trimState.segmentPlaying = true;
    $('#btn-vtrim-play-seg').textContent = '⏸ 停止试播';
    video.play().catch(() => {
      trimState.segmentPlaying = false;
      $('#btn-vtrim-play-seg').textContent = '▶ 试播选段';
    });
  };

  $('#btn-vtrim-reset').onclick = () => {
    if (trimState.duration <= 0) return;
    trimState.start = 0;
    trimState.end = trimState.duration;
    renderTrimTimeline(true);
    seekTrimPreview(0);
    toast('已重置为整段视频');
  };
}
initTrimStudio();

// ==================== 7. 全局拖拽 / 粘贴智能识别入口（借鉴 DevToys） ====================
const EXT_GROUPS = {
  image: new Set(['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif', 'avif', 'bmp', 'tiff', 'tif', 'ico', 'gif']),
  video: new Set(['mp4', 'mkv', 'mov', 'flv', 'ts', 'avi', 'webm', 'wmv', 'm4v']),
  subtitle: new Set(['srt', 'vtt', 'ass', 'ssa']),
  pdf: new Set(['pdf']),
  word: new Set(['docx', 'doc']),
  zip: new Set(['zip']),
  archive: new Set(['7z', 'rar', 'tar', 'tgz', 'gz', 'bz2', 'tbz2', 'xz', 'txz', 'zst', 'tzst']),
  textfile: new Set(['txt', 'csv', 'lrc', 'log', 'json', 'xml', 'html', 'htm', 'md', 'ini', 'yaml', 'yml']),
};

function classifyExt(fileName) {
  const ext = (String(fileName || '').split('.').pop() || '').toLowerCase();
  for (const [kind, set] of Object.entries(EXT_GROUPS)) {
    if (set.has(ext)) return kind;
  }
  return 'other';
}

function setSmartHint(msg, chips = []) {
  const box = $('#smart-hint');
  if (!box) return;
  if (!msg) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'flex';
  box.innerHTML = `<span>${escHtml(msg)}</span>`;
  chips.forEach(({ label, onClick }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'smart-chip';
    btn.textContent = label;
    btn.onclick = onClick;
    box.appendChild(btn);
  });
}

function transferSinglePdfTarget(targetSub, metaSel, clearSel, getter, setter, labelText) {
  const activePath = getter();
  if (!activePath) return toast('当前没有待处理的 PDF');
  const holders = [
    ['pdf-edit', () => state.pdfEditPath, (v) => { state.pdfEditPath = v; }, '#pdf-edit-meta', '#btn-pdf-edit-clear'],
    ['pdf-word', () => state.p2wPath, (v) => { state.p2wPath = v; }, '#p2w-meta', '#btn-p2w-clear'],
    ['pdf-to-img', () => state.pdfImgPath, (v) => { state.pdfImgPath = v; }, '#pdf-img-meta', '#btn-pdf-img-clear'],
    ['pdf-compress', () => state.pdfCompPath, (v) => { state.pdfCompPath = v; }, '#pdf-comp-meta', '#btn-pdf-comp-clear'],
    ['pdf-protect', () => state.pdfProtPath, (v) => { state.pdfProtPath = v; }, '#pdf-prot-meta', '#btn-pdf-prot-clear'],
  ];
  let activeMeta = activePath.split(/[\\/]/).pop();
  holders.forEach(([sub, g, s, mSel, cSel]) => {
    if (sub === targetSub) return;
    if (g() === activePath) {
      activeMeta = $(mSel).textContent || activeMeta;
      s('');
      $(mSel).textContent = '';
      $(cSel).style.display = 'none';
    }
  });
  const prevTarget = getter();
  if (prevTarget && prevTarget !== activePath) releaseTempUploads([prevTarget]);
  setter(activePath);
  $(metaSel).textContent = activeMeta;
  $(clearSel).style.display = 'inline-flex';
  activatePanel('pdf');
  activateSubtab('pdf', targetSub);
  toast(`已带入「${labelText}」`);
}

async function smartRouteEntries(entries) {
  if (!entries || !entries.length) return;
  const firstKind = classifyExt(entries[0].name);
  const allSameKind = entries.every((e) => classifyExt(e.name) === firstKind);
  const kind = allSameKind ? firstKind : 'other';

  if (kind === 'image') {
    entries.forEach((it) => state.imageFiles.push(it));
    refreshImgList();
    activatePanel('image');
    activateSubtab('image', 'img-convert');
    setSmartHint(`⚡ 已识别 ${entries.length} 张图片 → 已带入「图片工坊」`, [
      {
        label: '改为「多图合 PDF」',
        onClick: () => {
          const moved = state.imageFiles.splice(0, state.imageFiles.length);
          moved.forEach((it) => state.pdfFromImgFiles.push(it));
          refreshImgList();
          refreshPfi();
          activatePanel('pdf');
          activateSubtab('pdf', 'pdf-from-img');
          setSmartHint(`⚡ 已将 ${moved.length} 张图片转入「PDF 工坊 · 多图合 PDF」`);
        },
      },
      { label: '去「拼长图 / 宫格」', onClick: () => activateSubtab('image', 'img-stitch') },
      { label: '去「长图分割 / 九宫格」', onClick: () => activateSubtab('image', 'img-split') },
    ]);
    return;
  }

  if (kind === 'video') {
    if (entries.length === 1) {
      activatePanel('video');
      await loadVideo(entries[0].path);
      setSmartHint(`⚡ 已识别视频「${entries[0].name}」→ 已载入「视频工坊」`, [
        { label: '去「时间裁剪」', onClick: () => activateSubtab('video', 'v-trim') },
        { label: '去「压小体积」', onClick: () => activateSubtab('video', 'v-compress') },
        { label: '去「提取音频」', onClick: () => activateSubtab('video', 'v-audio') },
        { label: '去「转 GIF」', onClick: () => activateSubtab('video', 'v-gif') },
      ]);
    } else {
      entries.forEach((it) => state.videoMergeFiles.push(it));
      refreshVideoMerge();
      activatePanel('video');
      activateSubtab('video-extra', 'v-merge');
      setSmartHint(`⚡ 已识别 ${entries.length} 个视频 → 已加入「合并多个视频」队列`);
    }
    return;
  }

  if (kind === 'subtitle') {
    const f = entries[0];
    setVideoSub(f.path, f.name, f.size || 0);
    activatePanel('video');
    activateSubtab('video-extra', 'v-sub');
    setSmartHint(`⚡ 已识别字幕「${f.name}」→ 已带入「字幕格式互转」`);
    return;
  }

  if (kind === 'pdf') {
    if (entries.length === 1) {
      const f = entries[0];
      try {
        await loadSinglePdf(f.path, $('#pdf-edit-meta'), $('#btn-pdf-edit-clear'), (p) => { state.pdfEditPath = p; }, () => state.pdfEditPath);
        activatePanel('pdf');
        activateSubtab('pdf', 'pdf-edit');
        const curPath = () => state.pdfEditPath || state.p2wPath || state.pdfImgPath || state.pdfCompPath || state.pdfProtPath;
        setSmartHint(`⚡ 已识别 PDF「${f.name}」→ 已带入「提取 / 删页 / 旋转 / 拆分」`, [
          {
            label: '改为「PDF → Word」',
            onClick: () => transferSinglePdfTarget('pdf-word', '#p2w-meta', '#btn-p2w-clear', () => state.p2wPath || curPath(), (p) => { state.p2wPath = p; }, 'PDF → Word'),
          },
          {
            label: '改为「PDF 转图片」',
            onClick: () => transferSinglePdfTarget('pdf-to-img', '#pdf-img-meta', '#btn-pdf-img-clear', () => state.pdfImgPath || curPath(), (p) => { state.pdfImgPath = p; }, 'PDF 转图片'),
          },
          {
            label: '改为「PDF 压缩」',
            onClick: () => transferSinglePdfTarget('pdf-compress', '#pdf-comp-meta', '#btn-pdf-comp-clear', () => state.pdfCompPath || curPath(), (p) => { state.pdfCompPath = p; }, 'PDF 压缩'),
          },
          {
            label: '改为「加密 / 解锁」',
            onClick: () => transferSinglePdfTarget('pdf-protect', '#pdf-prot-meta', '#btn-pdf-prot-clear', () => state.pdfProtPath || curPath(), (p) => { state.pdfProtPath = p; }, '加密 / 解锁'),
          },
        ]);
      } catch (err) {
        releaseTempUploads([f.path]);
        toast(err.message);
      }
    } else {
      entries.forEach((it) => state.pdfMergeFiles.push(it));
      refreshPdfMerge();
      activatePanel('pdf');
      activateSubtab('pdf', 'pdf-merge');
      setSmartHint(`⚡ 已识别 ${entries.length} 个 PDF → 已加入「多 PDF 合并」`);
    }
    return;
  }

  if (kind === 'word') {
    const f = entries[0];
    setW2pFile(f.path, f.name, f.size || 0);
    activatePanel('pdf');
    activateSubtab('pdf', 'pdf-word');
    setSmartHint(`⚡ 已识别 Word 文档「${f.name}」→ 已带入「Word → PDF」`);
    return;
  }

  if (kind === 'zip') {
    const f = entries[0];
    setExtractFile(f.path, f.name, f.size || 0);
    setZipFixFile(f.path, f.name, f.size || 0);
    activatePanel('text');
    activateSubtab('text', 't-fix');
    setSmartHint(`⚡ 已识别 ZIP 压缩包「${f.name}」→ 可直接点「📦 一键解压到文件夹」，或下方修复文件名编码`, [
      { label: '改为「计算文件哈希」', onClick: () => { activateSubtab('text', 't-hash'); runFileHash(f.path); } },
    ]);
    return;
  }

  if (kind === 'archive') {
    const f = entries[0];
    setExtractFile(f.path, f.name, f.size || 0);
    activatePanel('text');
    activateSubtab('text', 't-fix');
    setSmartHint(`⚡ 已识别压缩包「${f.name}」→ 已带入「压缩包安全一键解压」`, [
      { label: '改为「计算文件哈希」', onClick: () => { activateSubtab('text', 't-hash'); runFileHash(f.path); } },
    ]);
    return;
  }

  if (kind === 'textfile') {
    const f = entries[0];
    setTxtFixFile(f.path, f.name, f.size || 0);
    activatePanel('text');
    activateSubtab('text', 't-fix');
    setSmartHint(`⚡ 已识别文本文件「${f.name}」→ 已带入「文本 / CSV 编码乱码修复」`, [
      { label: '改为「计算文件哈希」', onClick: () => { activateSubtab('text', 't-hash'); runFileHash(f.path); } },
    ]);
    return;
  }

  // 其他类型或混合类型文件：直接带入哈希校验
  const f = entries[0];
  activatePanel('text');
  activateSubtab('text', 't-hash');
  await runFileHash(f.path);
  setSmartHint(`⚡ 已识别文件「${f.name}」→ 已跳转「文件哈希校验」并自动算出 MD5 / SHA256`);
}

function smartRouteText(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return toast('剪贴板里没有文字或文件');

  // 1. JSON 格式
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      const parsed = JSON.parse(s);
      activatePanel('text');
      activateSubtab('text', 't-json');
      $('#tj-input').value = JSON.stringify(parsed, null, 2);
      $('#tj-msg').innerHTML = '<div class="alert alert-ok">⚡ 已自动识别并格式化 JSON</div>';
      setSmartHint('⚡ 识别为 JSON 数据 → 已自动跳到「JSON 格式化」并完成美化');
      return;
    } catch (_) {}
  }

  // 2. Unix 时间戳（10 位秒或 13 位毫秒）
  if (/^\d{10}$/.test(s) || /^\d{13}$/.test(s)) {
    activatePanel('text');
    activateSubtab('text', 't-time');
    $('#ts-in').value = s;
    updateTs();
    setSmartHint(`⚡ 识别为 ${s.length === 13 ? '毫秒' : '秒'}级 Unix 时间戳 → 已跳到「时间戳转换」`);
    return;
  }

  // 3. 日期时间字符串（YYYY-MM-DD / YYYY/MM/DD）
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{1,2}(?::\d{1,2})?)?$/.test(s) && parseLocalDateTimeInput(s)) {
    activatePanel('text');
    activateSubtab('text', 't-time');
    $('#ts-date-in').value = s;
    updateDateToTs();
    setSmartHint('⚡ 识别为日期时间 → 已跳到「时间戳转换」');
    return;
  }

  // 4. 十六进制颜色值（#RGB 或 #RRGGBB）
  const col3 = /^#?([0-9a-f]{3})$/i.exec(s);
  const col6 = /^#?([0-9a-f]{6})$/i.exec(s);
  if (col6 || col3) {
    const hex6 = col6 ? `#${col6[1]}` : `#${col3[1][0]}${col3[1][0]}${col3[1][1]}${col3[1][1]}${col3[1][2]}${col3[1][2]}`;
    activatePanel('calc');
    activateSubtab('calc', 'c-unit');
    updateColor(hex6);
    setSmartHint(`⚡ 识别为颜色色值 ${hex6.toUpperCase()} → 已跳到「颜色格式换算」`);
    return;
  }

  // 5. 网址 URL → 离线二维码
  if (/^https?:\/\/\S+$/i.test(s)) {
    activatePanel('text');
    activateSubtab('text', 't-qr');
    $('#qr-text').value = s;
    genQR();
    setSmartHint('⚡ 识别为网址链接 → 已跳到「离线二维码」并自动生成', [
      { label: '改为「文本统计」', onClick: () => { activateSubtab('text', 't-clean'); $('#tc-input').value = s; updateTextStats(); } },
    ]);
    return;
  }

  // 6. 普通文本 → 文本处理与统计
  activatePanel('text');
  activateSubtab('text', 't-clean');
  $('#tc-input').value = rawText;
  updateTextStats();
  const chips = [
    { label: '生成二维码', onClick: () => { activateSubtab('text', 't-qr'); $('#qr-text').value = s; genQR(); } },
  ];
  if (/^\s*(?:[-*+]\s+|#{1,6}\s+|>\s+|```)|\*\*[^*\n]+\*\*/m.test(rawText)) {
    chips.unshift({
      label: '✨ 去 Markdown 符号',
      onClick: () => {
        $('#tc-input').value = stripMarkdownText($('#tc-input').value);
        updateTextStats();
        toast('已清除 Markdown 排版符号');
      },
    });
  }
  setSmartHint(`⚡ 识别为文本内容（${rawText.length} 字）→ 已带入「文本处理与统计」`, chips);
}

async function handleSmartBrowserFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  try {
    toast(files.length > 1 ? `正在导入 ${files.length} 个文件…` : `正在识别导入「${files[0].name}」…`);
    const uploaded = [];
    for (const f of files) {
      uploaded.push(await uploadFile(f));
    }
    await smartRouteEntries(uploaded);
  } catch (err) {
    toast(err.message);
  }
}

function initSmartHub() {
  const dropEl = $('#smart-drop');
  if (!dropEl) return;

  setupDropzone(dropEl, handleSmartBrowserFiles);

  $('#btn-smart-pick').onclick = async (e) => {
    e.stopPropagation();
    try {
      const res = await api('/api/pick-files', {
        title: '选择任意文件（自动识别类型并跳转对应工坊）',
        filetypes: [['所有支持文件', '*.*']],
        multiple: true,
      });
      if (res.files && res.files.length) {
        const entries = res.files.map((p) => ({ path: p, name: p.split(/[\\/]/).pop(), size: 0 }));
        await smartRouteEntries(entries);
      }
    } catch (err) {
      toast(err.message);
    }
  };

  $('#btn-smart-paste').onclick = async (e) => {
    e.stopPropagation();
    if (navigator.clipboard && navigator.clipboard.read) {
      try {
        const items = await navigator.clipboard.read();
        const imgFiles = [];
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            const ext = imgType.split('/')[1] || 'png';
            imgFiles.push(new File([blob], `clipboard_${Date.now()}.${ext}`, { type: imgType }));
          }
        }
        if (imgFiles.length) {
          await handleSmartBrowserFiles(imgFiles);
          return;
        }
      } catch (_) {}
    }
    if (navigator.clipboard && navigator.clipboard.readText) {
      try {
        const txt = await navigator.clipboard.readText();
        smartRouteText(txt);
        return;
      } catch (_) {}
    }
    toast('请直接在页面空白处按 Ctrl+V 粘贴文件、截图或文字');
  };

  document.addEventListener('paste', async (e) => {
    const active = document.activeElement;
    if (active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable)) {
      return;
    }
    const cd = e.clipboardData;
    if (!cd) return;
    const files = Array.from(cd.files || []);
    if (!files.length && cd.items) {
      for (const item of Array.from(cd.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length) {
      e.preventDefault();
      // 截图无有效文件名时自动补全
      const normalized = files.map((f, idx) => {
        if (f.name && f.name.includes('.')) return f;
        const ext = (f.type && f.type.includes('/')) ? f.type.split('/')[1] : 'png';
        return new File([f], `clipboard_${Date.now()}_${idx}.${ext}`, { type: f.type || 'image/png' });
      });
      await handleSmartBrowserFiles(normalized);
      return;
    }
    const text = cd.getData('text/plain');
    if (text && text.trim()) {
      e.preventDefault();
      smartRouteText(text);
    }
  });
}
initSmartHub();

// ==================== 8. 局域网手机快传（扫码零安装互传） ====================
const shareState = {
  active: false,
  pollTimer: null,
  lastUrl: '',
  lastSharedSig: '',
  lastRxSig: '',
  lastMsgSig: '',
  shareDir: '',
  firewallAllowed: null,
  firewallBlockedProfiles: [],
  uploadedTempPaths: new Set(),
};

function fmtCountdownMin(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function updateSharePoller(active) {
  if (active && !shareState.pollTimer) {
    shareState.pollTimer = setInterval(() => {
      if (!document.hidden && shareState.active) refreshShareStatus(false);
    }, 1800);
  } else if (!active && shareState.pollTimer) {
    clearInterval(shareState.pollTimer);
    shareState.pollTimer = null;
  }
}

function renderShareSharedFiles(items) {
  const sig = JSON.stringify(items || []);
  if (sig === shareState.lastSharedSig) return;
  shareState.lastSharedSig = sig;
  const box = $('#share-send-list');
  if (!items || !items.length) {
    box.innerHTML = '<div class="empty-tip">拖入或选择要发给手机的文件</div>';
    return;
  }
  box.innerHTML = items.map((it) => `
    <div class="file-item">
      <div class="row" style="gap:8px; min-width:0; flex:1 1 200px; flex-wrap:nowrap;">
        ${it.is_image ? `<img class="thumb-mini" src="${previewUrl(it.path)}" alt="">` : ''}
        <div style="min-width:0; overflow-wrap:anywhere;"><strong>${escHtml(it.name)}</strong> <span class="meta">${fmtBytes(it.size)}</span></div>
      </div>
      <div class="item-actions">
        <button class="btn btn-sm js-share-del" data-id="${escHtml(it.id)}" data-path="${escHtml(it.path)}">移除</button>
      </div>
    </div>`).join('');
  box.querySelectorAll('.thumb-mini').forEach((img) => {
    img.addEventListener('error', () => { img.style.display = 'none'; });
  });
  box.querySelectorAll('.js-share-del').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const path = btn.dataset.path;
        const st = await api('/api/share/remove-file', { id: btn.dataset.id });
        if (shareState.uploadedTempPaths.has(path)) {
          shareState.uploadedTempPaths.delete(path);
          releaseTempUploads([path]);
        }
        applyShareStatus(st);
      } catch (err) { toast(err.message); }
    };
  });
}

function renderShareRxFiles(items) {
  const sig = JSON.stringify(items || []);
  if (sig === shareState.lastRxSig) return;
  shareState.lastRxSig = sig;
  const box = $('#share-rx-list');
  if (!items || !items.length) {
    box.innerHTML = '<div class="empty-tip">手机上传文件后会自动出现在这里</div>';
    return;
  }
  box.innerHTML = '';
  items.forEach((it) => {
    const kind = classifyExt(it.name);
    const isArchive = (kind === 'zip' || kind === 'archive');
    let jumpLabel = '';
    if (kind === 'video') jumpLabel = '🎬 去视频工坊';
    else if (kind === 'image') jumpLabel = '🖼️ 去图片工坊';
    else if (kind === 'pdf') jumpLabel = '📄 去 PDF 工坊';
    else if (kind === 'word') jumpLabel = '📄 Word转PDF';
    else if (kind === 'zip' || kind === 'textfile') jumpLabel = '🔧 去乱码修复';

    const row = document.createElement('div');
    row.className = 'file-item';
    row.innerHTML = `
      <div class="row" style="gap:8px; min-width:0; flex:1 1 200px; flex-wrap:nowrap;">
        ${it.is_image ? `<img class="thumb-mini" src="${previewUrl(it.path)}" alt="">` : ''}
        <div style="min-width:0; overflow-wrap:anywhere;">
          <strong>${escHtml(it.name)}</strong>
          <div class="meta">${fmtBytes(it.size)} · ${escHtml(it.time_str || '')}</div>
        </div>
      </div>
      <div class="item-actions">
        ${isArchive ? '<button class="btn btn-sm btn-primary js-rx-extract">📦 一键解压</button>' : ''}
        ${jumpLabel ? `<button class="btn btn-sm ${isArchive ? '' : 'btn-primary'} js-rx-jump">${escHtml(jumpLabel)}</button>` : ''}
        <button class="btn btn-sm js-rx-open">📂 定位</button>
      </div>`;
    const thumb = row.querySelector('.thumb-mini');
    if (thumb) thumb.addEventListener('error', () => { thumb.style.display = 'none'; });
    row.querySelector('.js-rx-open').onclick = () => openPath(it.path);
    const extractBtn = row.querySelector('.js-rx-extract');
    if (extractBtn) {
      extractBtn.onclick = async () => {
        const outBox = $('#share-rx-extract-out');
        extractBtn.disabled = true;
        extractBtn.textContent = '解压中…';
        try {
          toast(`正在解压「${it.name}」…`);
          const res = await api('/api/file/extract', { path: it.path, source_encoding: 'auto' });
          const fixNote = res.fixed_names ? ` · 自动修正 ${res.fixed_names} 个中文文件名` : '';
          renderFolderResultCard(
            outBox,
            `已解压「${it.name}」`,
            res.path,
            res.name,
            `共 ${res.files_count} 个文件 · ${fmtBytes(res.total_bytes)}${fixNote}`,
            res.preview || [],
          );
          toast(`已解压 ${res.files_count} 个文件到「${res.name}」`);
        } catch (err) {
          if (outBox) outBox.innerHTML = `<div class="alert alert-err" style="margin-top:10px;">❌ ${escHtml(err.message)}</div>`;
          toast(err.message);
        } finally {
          extractBtn.disabled = false;
          extractBtn.textContent = '📦 一键解压';
        }
      };
    }
    const jumpBtn = row.querySelector('.js-rx-jump');
    if (jumpBtn) {
      jumpBtn.onclick = () => smartRouteEntries([{ path: it.path, name: it.name, size: it.size }]);
    }
    box.appendChild(row);
  });
}

function renderShareMessages(items) {
  const sig = JSON.stringify(items || []);
  if (sig === shareState.lastMsgSig) return;
  shareState.lastMsgSig = sig;
  const box = $('#share-msg-list');
  if (!items || !items.length) {
    box.innerHTML = '<div class="empty-tip">暂无文字记录（支持手机发链接/验证码，收到后可直接复制或智能识别）</div>';
    return;
  }
  box.innerHTML = '';
  items.forEach((m) => {
    const row = document.createElement('div');
    row.className = 'file-item';
    row.style.alignItems = 'flex-start';
    const who = m.sender === 'phone' ? '📱 手机发来' : '💻 电脑发出';
    row.innerHTML = `
      <div style="min-width:0; flex:1;">
        <div class="meta" style="margin-bottom:3px;">${who} · ${escHtml(m.time_str || '')}</div>
        <div style="white-space:pre-wrap; word-break:break-word;">${escHtml(m.text)}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-sm js-msg-copy">📋 复制</button>
        ${m.sender === 'phone' ? '<button class="btn btn-sm btn-primary js-msg-smart">⚡ 智能使用</button>' : ''}
      </div>`;
    row.querySelector('.js-msg-copy').onclick = () => copyText(m.text, '已复制文字');
    const smartBtn = row.querySelector('.js-msg-smart');
    if (smartBtn) smartBtn.onclick = () => smartRouteText(m.text);
    box.appendChild(row);
  });
}

function setShareError(msg) {
  const box = $('#share-err-box');
  if (!box) return;
  if (msg) {
    box.style.display = '';
    box.textContent = `❌ ${msg}`;
  } else {
    box.style.display = 'none';
    box.textContent = '';
  }
}

function applyShareStatus(st) {
  if (!st) return;
  shareState.active = Boolean(st.active);
  shareState.shareDir = st.share_dir || shareState.shareDir;
  updateSharePoller(shareState.active);

  if (st.active && !st.url) {
    setShareError('未检测到可用的局域网/热点 IP：请先让电脑连接 Wi-Fi 或手机热点，或开启电脑「Windows 移动热点」后点击「🔄 刷新网卡」。');
  } else if (Array.isArray(st.ips) && st.ips.filter((x) => !x.virtual).length === 0) {
    setShareError('当前仅检测到虚拟机/代理网卡，请先连接真实 Wi-Fi 或开启热点后点「🔄 刷新网卡」。');
  } else {
    setShareError('');
  }

  const badge = $('#share-status-badge');
  const toggleBtn = $('#btn-share-toggle');
  const liveBox = $('#share-live-box');
  if (st.active) {
    badge.className = 'badge badge-ok';
    badge.textContent = `🟢 运行中 · ${fmtCountdownMin(st.expires_in)} 后自动关闭`;
    toggleBtn.textContent = '🛑 关闭通道';
    toggleBtn.className = 'btn btn-danger';
    liveBox.style.display = 'grid';
  } else {
    badge.className = 'badge badge-info';
    badge.textContent = '未开启（局域网零暴露）';
    toggleBtn.textContent = '🚀 开启手机快传';
    toggleBtn.className = 'btn btn-primary';
    liveBox.style.display = 'none';
    shareState.lastUrl = '';
  }

  if (typeof st.firewall_allowed === 'boolean') {
    shareState.firewallAllowed = st.firewall_allowed;
  }
  if (Array.isArray(st.firewall_blocked_profiles)) {
    shareState.firewallBlockedProfiles = st.firewall_blocked_profiles;
  }
  if (shareState.firewallAllowed !== null) {
    const fwBadge = $('#share-fw-badge');
    const fwTip = $('#share-fw-tip');
    const pubBlocked = shareState.firewallBlockedProfiles.includes('Public');
    const privBlocked = shareState.firewallBlockedProfiles.includes('Private');
    const isHotspot = st.selected_ip === '192.168.137.1';
    if (shareState.firewallAllowed) {
      if (isHotspot && pubBlocked) {
        fwBadge.className = 'badge badge-warn';
        fwBadge.textContent = '⚠️ 公用网络强拦截';
        if (fwTip) {
          fwTip.className = 'alert alert-warn';
          fwTip.textContent = '⚠️ Windows「公用网络」勾选了「阻止所有传入连接（包括位于允许的应用列表中的应用）」，会让移动热点被拦截。直接点上方「🛡️ 一键放行防火墙」即可自动解除，或让手机开热点给电脑连。';
        }
      } else if (!isHotspot && (privBlocked || pubBlocked)) {
        const profText = [pubBlocked ? '公用网络' : '', privBlocked ? '专用网络' : ''].filter(Boolean).join(' / ');
        fwBadge.className = 'badge badge-warn';
        fwBadge.textContent = `⚠️ ${profText}强拦截`;
        if (fwTip) {
          fwTip.className = 'alert alert-warn';
          fwTip.textContent = `⚠️ 你的 Windows「${profText}」开启了「阻止所有传入连接（包括位于允许的应用列表中的应用）」，请点上方「🛡️ 一键放行防火墙」自动解除（或到 Windows 安全中心取消勾选）。`;
        }
      } else {
        fwBadge.className = 'badge badge-ok';
        fwBadge.textContent = '🛡️ 防火墙已放行';
        if (fwTip) {
          fwTip.className = 'alert alert-ok';
          if (st.selected_ip && st.selected_ip.startsWith('10.')) {
            fwTip.textContent = '✅ 已放行 Windows 防火墙（手机开热点或普通 Wi-Fi 下可直接微信/相机扫码连接；仅部分校园网/公司 Wi-Fi 会禁止设备互访，扫不开时可改用手机开热点）。';
          } else {
            fwTip.textContent = '✅ 已放行 Windows 防火墙，手机与电脑在同一局域网/热点下可直接微信/相机扫码连接。';
          }
        }
      }
    } else {
      fwBadge.className = 'badge badge-warn';
      fwBadge.textContent = '⚠️ 未放行防火墙';
      if (fwTip) {
        fwTip.className = 'alert alert-warn';
        fwTip.textContent = '💡 若手机扫码转圈打不开，点上方「🛡️ 一键放行防火墙」授权一次即可，无需关闭系统总防火墙。';
      }
    }
  }

  if (st.ips && $('#share-ip-select')) {
    const sel = $('#share-ip-select');
    const realIps = st.ips.filter((x) => !x.virtual);
    const shownIps = realIps.length ? realIps : st.ips;
    const curSig = shownIps.map((x) => x.ip).join(',');
    if (sel.dataset.sig !== curSig) {
      sel.dataset.sig = curSig;
      sel.innerHTML = shownIps.length
        ? shownIps.map((x) => `<option value="${escHtml(x.ip)}">${escHtml(x.label)}</option>`).join('')
        : '<option value="">未检测到局域网网卡（请连接 Wi-Fi 或手机热点）</option>';
    }
    if (st.selected_ip && shownIps.some((x) => x.ip === st.selected_ip)) {
      sel.value = st.selected_ip;
    }
  }

  if (st.active && st.url) {
    $('#share-url').value = st.url;
    if (st.url !== shareState.lastUrl) {
      shareState.lastUrl = st.url;
      try {
        window.drawQRCode($('#share-qr'), st.url, 208);
      } catch (_) {}
    }
  }

  renderShareSharedFiles(st.shared_files);
  renderShareRxFiles(st.received_files);
  renderShareMessages(st.messages);
}

async function refreshShareStatus(checkFw = false, autoIp = false) {
  try {
    const st = await api(`/api/share/status?fw=${checkFw ? '1' : '0'}&auto_ip=${autoIp ? '1' : '0'}`);
    applyShareStatus(st);
  } catch (_) {}
}

bindAsyncBtn('#btn-share-toggle', async () => {
  try {
    setShareError('');
    if (shareState.active) {
      const st = await api('/api/share/stop', {});
      applyShareStatus(st);
      toast('已关闭局域网手机快传通道');
    } else {
      const ip = $('#share-ip-select')?.value || '';
      const st = await api('/api/share/start', { ip });
      applyShareStatus(st);
      toast(st.url ? '手机快传已开启，请用手机扫一扫' : '已开启，请先连接 Wi-Fi 或手机热点');
    }
  } catch (err) {
    setShareError(`开启/关闭失败：${err.message}`);
    toast(err.message);
  }
});

bindAsyncBtn('#btn-share-fw', async () => {
  try {
    setShareError('');
    toast('请在弹出的系统授权框中点击「是」…');
    const res = await api('/api/share/firewall', {});
    await refreshShareStatus(true);
    const leftBlocked = (res.blocked_profiles || []).filter((p) => p === 'Public' || p === 'Private');
    if (res.cancelled) {
      setShareError('已取消系统管理员授权，暂未写入防火墙放行规则。若手机打不开，请再点一次「🛡️ 一键放行防火墙」并点「是」。');
      toast('已取消授权');
    } else if (res.allowed && leftBlocked.length === 0) {
      toast('防火墙已放行并解除全拦截限制，手机可直接扫码连入');
    } else if (res.allowed) {
      setShareError(`规则已添加，但 Windows「${leftBlocked.join('/')}」仍开启了「阻止所有传入连接」，请在 Windows 安全中心取消勾选。`);
      toast('规则已放行，请留意上方提示');
    } else {
      setShareError('未检测到完整放行规则（可能是安全软件拦截或授权未生效），请重试授权。');
      toast('未检测到放行规则，如连接受阻请重试授权');
    }
  } catch (err) {
    setShareError(`防火墙设置失败：${err.message}`);
    toast(err.message);
  }
});

$('#share-ip-select').onchange = async () => {
  try {
    const st = await api('/api/share/select-ip', { ip: $('#share-ip-select').value });
    applyShareStatus(st);
  } catch (err) { toast(err.message); }
};
$('#btn-share-refresh-ip').onclick = async () => {
  await refreshShareStatus(true, true);
  const ip = $('#share-ip-select')?.value;
  toast(ip ? `已刷新网卡，当前地址：${ip}` : '未检测到可用局域网网卡');
};
$('#btn-share-copy-url').onclick = () => {
  const u = $('#share-url').value;
  if (u) copyText(u, '已复制手机快传链接');
};

$('#btn-share-pick').onclick = async (e) => {
  e.stopPropagation();
  try {
    const res = await api('/api/pick-files', {
      title: '选择要发给手机的文件（支持多选，零拷贝大文件）',
      filetypes: [['所有文件', '*.*']],
      multiple: true,
    });
    if (res.files && res.files.length) {
      const st = await api('/api/share/add-files', { paths: res.files });
      applyShareStatus(st);
      toast(`已分享 ${res.files.length} 个文件到手机列表`);
    }
  } catch (err) { toast(err.message); }
};

setupDropzone($('#share-send-drop'), async (files) => {
  try {
    toast(files.length > 1 ? `正在加入 ${files.length} 个文件…` : `正在加入「${files[0].name}」…`);
    const paths = [];
    for (const f of files) {
      const up = await uploadFile(f);
      shareState.uploadedTempPaths.add(up.path);
      paths.push(up.path);
    }
    const st = await api('/api/share/add-files', { paths });
    applyShareStatus(st);
  } catch (err) { toast(err.message); }
});

$('#btn-share-clear-files').onclick = async () => {
  try {
    const st = await api('/api/share/clear-files', {});
    const temps = Array.from(shareState.uploadedTempPaths);
    shareState.uploadedTempPaths.clear();
    releaseTempUploads(temps);
    applyShareStatus(st);
  } catch (err) { toast(err.message); }
};

$('#btn-share-open-dir').onclick = () => openPath(shareState.shareDir || state.outputDir);

async function sendShareText() {
  const ta = $('#share-msg-in');
  const txt = ta.value.trim();
  if (!txt) return toast('请先输入要发给手机的文字');
  try {
    const st = await api('/api/share/send-text', { text: txt });
    ta.value = '';
    applyShareStatus(st);
    toast('已发到手机快传列表');
  } catch (err) { toast(err.message); }
}
$('#btn-share-send-msg').onclick = sendShareText;
$('#share-msg-in').addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'Enter') {
    e.preventDefault();
    sendShareText();
  }
});
$('#btn-share-clear-msg').onclick = async () => {
  try {
    const st = await api('/api/share/clear-messages', {});
    applyShareStatus(st);
  } catch (err) { toast(err.message); }
};
