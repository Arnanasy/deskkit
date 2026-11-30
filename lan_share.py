"""局域网手机快传（安全隔离通道）：仅在用户主动开启时临时监听局域网端口，支持免装 App 扫码互传文件与文字。"""
import ctypes
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, quote, urlparse
import uuid

from tools_files import (
    OUTPUT_DIR, clean_stem, ensure_dirs, is_within, safe_filename,
    touch_upload_if_temp, unique_path,
)

IS_FROZEN = getattr(sys, 'frozen', False)
APP_DIR = Path(sys.executable).resolve().parent if IS_FROZEN else Path(__file__).resolve().parent
RESOURCE_DIR = Path(getattr(sys, '_MEIPASS', APP_DIR)) if IS_FROZEN else APP_DIR
WEB_DIR = RESOURCE_DIR / 'web'

SHARE_OUT_DIR = OUTPUT_DIR / '手机快传'
SHARE_PORT_START = 18680
SHARE_PORT_SPAN = 20
DEFAULT_TIMEOUT_SECONDS = 900      # 无活动 15 分钟后自动关闭通道
MAX_SHARE_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024
MAX_TEXT_LEN = 20000
MAX_MESSAGES = 50
FIREWALL_RULE_NAME = 'DeskKit-LAN-Share'
_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)

_IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.heif', '.avif'}
_VIRTUAL_ADAPTER_HINTS = (
    'vmware', 'virtualbox', 'vbox', 'vethernet', 'hyper-v', 'wsl', 'docker',
    'loopback', 'bluetooth', 'clash', 'mihomo', 'popcat', 'v2ray', 'nekoray',
    'sing-box', 'shadowsocks', 'wintun', 'tailscale', 'zerotier', 'wireguard',
    'openvpn', 'tap-', 'tun', 'vpn', 'sangfor', 'easyconnect', 'radmin',
    '未知适配器', 'unknown adapter', '虚拟',
)
_VIRTUAL_DEFAULT_IPS = {'192.168.56.1'}
_LAN_CSP = (
    "default-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; media-src 'self' blob:"
)


def _is_usable_lan_ip(ip_str):
    """过滤非局域网、链路本地（169.254.*）及常见代理基准网段（198.18.*）。"""
    try:
        ip = ipaddress.IPv4Address(ip_str)
    except ValueError:
        return False
    if ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    # 198.18.0.0/15 常用于本地透明代理/Clash TUN 虚拟网卡，手机无法直连
    if ip in ipaddress.IPv4Network('198.18.0.0/15'):
        return False
    return ip.is_private


def _default_route_ip():
    """通过系统路由表探测当前默认出口局域网 IP（纯本地 UDP connect，不发送任何网络数据包）。"""
    for probe in ('223.5.5.5', '119.29.29.29', '8.8.8.8'):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.settimeout(0.3)
            sock.connect((probe, 80))
            ip = sock.getsockname()[0]
            if _is_usable_lan_ip(ip):
                return ip
        except OSError:
            pass
        finally:
            sock.close()
    return ''


def _parse_ipconfig_adapters(text):
    """从 Windows ipconfig 输出提取 [(adapter_name, ip_str, has_gateway), ...]。"""
    results = []
    cur_adapter = '网络适配器'
    cur_ips = []
    cur_has_gw = False
    ipv4_re = re.compile(r'(?:IPv4[^:]*|IP Address[^:]*)\s*:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})')
    gw_re = re.compile(r'(?:默认网关|Default Gateway)\s*:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})')

    def flush():
        for ip in cur_ips:
            results.append((cur_adapter, ip, cur_has_gw))

    for raw_line in (text or '').splitlines():
        line = raw_line.rstrip()
        if not line.strip():
            continue
        if not line[0].isspace() and line.endswith(':'):
            flush()
            cur_adapter = line[:-1].strip()
            cur_ips = []
            cur_has_gw = False
            continue
        m_ip = ipv4_re.search(line)
        if m_ip:
            ip = m_ip.group(1)
            if _is_usable_lan_ip(ip):
                cur_ips.append(ip)
            continue
        if gw_re.search(line):
            cur_has_gw = True
    flush()
    return results


def list_lan_ips():
    """列出本机可用的局域网 IPv4 地址（自动过滤虚拟机/VPN/TUN 网卡并将真实 Wi-Fi/物理网卡排在首位）。"""
    primary_ip = _default_route_ip()
    candidates = []
    seen = set()

    try:
        run = subprocess.run(
            ['ipconfig'],
            capture_output=True, text=True, encoding='mbcs', errors='replace',
            timeout=3, creationflags=_NO_WINDOW,
        )
        if run.returncode == 0 and run.stdout:
            for adapter, ip, has_gw in _parse_ipconfig_adapters(run.stdout):
                if ip in seen:
                    continue
                low = adapter.lower()
                is_virtual = (ip in _VIRTUAL_DEFAULT_IPS) or any(h in low for h in _VIRTUAL_ADAPTER_HINTS)
                seen.add(ip)
                candidates.append({
                    'ip': ip,
                    'adapter': adapter,
                    'virtual': is_virtual,
                    'has_gw': has_gw,
                    'primary': ip == primary_ip,
                })
    except Exception:
        pass

    if primary_ip and primary_ip not in seen:
        seen.add(primary_ip)
        candidates.append({
            'ip': primary_ip,
            'adapter': '默认网卡',
            'virtual': primary_ip in _VIRTUAL_DEFAULT_IPS,
            'has_gw': True,
            'primary': True,
        })

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in seen and _is_usable_lan_ip(ip):
                seen.add(ip)
                candidates.append({
                    'ip': ip,
                    'adapter': '本机网卡',
                    'virtual': ip in _VIRTUAL_DEFAULT_IPS,
                    'has_gw': False,
                    'primary': ip == primary_ip,
                })
    except OSError:
        pass

    def _score(item):
        low = item['adapter'].lower()
        ip = item['ip']
        is_win_hotspot = (ip == '192.168.137.1')
        is_wlan = ('wlan' in low or 'wi-fi' in low or '无线' in low or 'wireless' in low)
        return (
            1 if item['virtual'] else 0,
            0 if is_win_hotspot else 1,
            0 if item.get('has_gw') else 1,
            0 if is_wlan else 1,
            0 if item['primary'] else 1,
            0 if ip.startswith('192.168.') else 1,
        )

    candidates.sort(key=_score)
    out = []
    for idx, item in enumerate(candidates):
        tag = item['adapter']
        if item['ip'] == '192.168.137.1':
            tag = 'Windows 移动热点'
        if idx == 0:
            label = f"{item['ip']} · {tag}（推荐）"
        elif item['virtual']:
            label = f"{item['ip']} · {tag}（虚拟/代理网卡）"
        else:
            label = f"{item['ip']} · {tag}"
        out.append({
            'ip': item['ip'],
            'adapter': item['adapter'],
            'virtual': item['virtual'],
            'primary': idx == 0,
            'label': label,
        })
    return out


def _decode_cmd_output(out):
    if out is None:
        return ''
    if isinstance(out, str):
        return out
    try:
        return out.decode('utf-8')
    except UnicodeDecodeError:
        return out.decode('mbcs', errors='replace')


def firewall_rule_exists():
    """检查当前程序与快传端口是否均已在 Windows 防火墙配置入站放行规则（无需管理员权限）。"""
    try:
        exe_norm = os.path.normcase(str(Path(sys.executable).resolve()))
        port_rule = f'{FIREWALL_RULE_NAME}-Port'
        for idx, rule_name in enumerate((FIREWALL_RULE_NAME, port_rule)):
            run = subprocess.run(
                ['netsh', 'advfirewall', 'firewall', 'show', 'rule', f'name={rule_name}'],
                capture_output=True, timeout=3, creationflags=_NO_WINDOW,
            )
            if run.returncode != 0:
                return False
            out_norm = os.path.normcase(_decode_cmd_output(run.stdout))
            if idx == 0:
                if exe_norm not in out_norm and FIREWALL_RULE_NAME.lower() not in out_norm:
                    return False
            elif port_rule.lower() not in out_norm:
                return False
        return True
    except Exception:
        return False


def blocked_all_profiles(raw_text=None):
    """检测开启了「阻止所有传入连接（含允许列表）」(BlockInboundAlways) 的 Windows 防火墙配置档。"""
    if raw_text is None:
        try:
            run = subprocess.run(
                ['netsh', 'advfirewall', 'show', 'allprofiles'],
                capture_output=True, timeout=3, creationflags=_NO_WINDOW,
            )
            if run.returncode != 0:
                return []
            raw_text = _decode_cmd_output(run.stdout)
        except Exception:
            return []

    blocked = []
    cur_profile = ''
    is_on = True
    for line in raw_text.splitlines():
        low = line.strip().lower()
        if not low:
            continue
        if 'domain profile' in low or '域配置文件' in low:
            cur_profile = 'Domain'
            is_on = True
        elif 'private profile' in low or '专用配置文件' in low:
            cur_profile = 'Private'
            is_on = True
        elif 'public profile' in low or '公用配置文件' in low:
            cur_profile = 'Public'
            is_on = True
        elif cur_profile and (low.startswith('state') or low.startswith('状态')):
            is_on = ('off' not in low and '关闭' not in low and '禁用' not in low)
        elif cur_profile and is_on and 'blockinboundalways' in low:
            if cur_profile not in blocked:
                blocked.append(cur_profile)
    return blocked


class _SHELLEXECUTEINFOW(ctypes.Structure):
    _fields_ = [
        ('cbSize', wintypes.DWORD),
        ('fMask', ctypes.c_ulong),
        ('hwnd', wintypes.HWND),
        ('lpVerb', wintypes.LPCWSTR),
        ('lpFile', wintypes.LPCWSTR),
        ('lpParameters', wintypes.LPCWSTR),
        ('lpDirectory', wintypes.LPCWSTR),
        ('nShow', ctypes.c_int),
        ('hInstApp', wintypes.HINSTANCE),
        ('lpIDList', ctypes.c_void_p),
        ('lpClass', wintypes.LPCWSTR),
        ('hkeyClass', wintypes.HKEY),
        ('dwHotKey', wintypes.DWORD),
        ('hIcon', wintypes.HANDLE),
        ('hProcess', wintypes.HANDLE),
    ]


def _build_firewall_elevated_cmd(prog, port_end, blocked_profiles=()):
    """构建提权防火墙配置命令：写入程序与端口放行规则，并解除阻塞规则的公用/专用全拦截策略。"""
    port_rule = f'{FIREWALL_RULE_NAME}-Port'
    cmds = [
        f'netsh advfirewall firewall delete rule name="{FIREWALL_RULE_NAME}" >nul 2>&1',
        f'netsh advfirewall firewall delete rule name="{port_rule}" >nul 2>&1',
        (
            f'netsh advfirewall firewall add rule name="{FIREWALL_RULE_NAME}" '
            f'dir=in action=allow program="{prog}" enable=yes profile=any'
        ),
        (
            f'netsh advfirewall firewall add rule name="{port_rule}" '
            f'dir=in action=allow protocol=TCP localport={SHARE_PORT_START}-{port_end} enable=yes profile=any'
        ),
    ]
    profile_map = {'Public': 'publicprofile', 'Private': 'privateprofile'}
    for prof in (blocked_profiles or ()):
        netsh_prof = profile_map.get(prof)
        if netsh_prof:
            cmds.append(f'netsh advfirewall set {netsh_prof} firewallpolicy blockinbound,allowoutbound')
    return ' & '.join(cmds)


def allow_firewall_rule():
    """请求 UAC 授权放行当前程序与快传端口，并顺带解除 Windows 公用/专用网络「阻止所有传入连接」总闸（保持防火墙开启）。"""
    prog = str(Path(sys.executable).resolve())
    port_end = SHARE_PORT_START + SHARE_PORT_SPAN - 1
    blocked = blocked_all_profiles()
    ps_cmd = _build_firewall_elevated_cmd(prog, port_end, blocked)
    shell32 = ctypes.WinDLL('shell32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    shell32.ShellExecuteExW.argtypes = [ctypes.POINTER(_SHELLEXECUTEINFOW)]
    shell32.ShellExecuteExW.restype = wintypes.BOOL
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    sei = _SHELLEXECUTEINFOW()
    sei.cbSize = ctypes.sizeof(_SHELLEXECUTEINFOW)
    sei.fMask = 0x00000040   # SEE_MASK_NOCLOSEPROCESS
    sei.lpVerb = 'runas'
    sei.lpFile = 'cmd.exe'
    sei.lpParameters = f'/c {ps_cmd}'
    sei.nShow = 0            # SW_HIDE

    if not shell32.ShellExecuteExW(ctypes.byref(sei)):
        err = ctypes.get_last_error()
        if err == 1223:      # ERROR_CANCELLED：用户在 UAC 弹窗点击了取消
            return {'allowed': firewall_rule_exists(), 'cancelled': True, 'blocked_profiles': blocked}
        raise OSError(f'请求管理员授权失败 (错误码 {err})')

    if sei.hProcess:
        try:
            kernel32.WaitForSingleObject(sei.hProcess, 15000)
        finally:
            kernel32.CloseHandle(sei.hProcess)
    return {'allowed': firewall_rule_exists(), 'cancelled': False, 'blocked_profiles': blocked_all_profiles()}


class _LanHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def setup(self):
        super().setup()
        self.request.settimeout(60)

    def log_message(self, fmt, *args):
        pass

    def _mgr(self):
        return self.server.manager

    def _send_json(self, payload, status=200):
        if status >= 400:
            self.close_connection = True
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        if getattr(self, 'close_connection', False):
            self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def _check_token(self, qs):
        mgr = self._mgr()
        tok = (self.headers.get('X-Share-Token') or qs.get('k', [''])[0] or '').strip()
        if not mgr.verify_token(tok):
            self._send_json({'error': '访问令牌无效或通道已关闭，请重新扫码'}, 403)
            return False
        mgr.touch()
        return True

    def _serve_share_page(self, qs):
        if not self._check_token(qs):
            return
        html_path = (WEB_DIR / 'share.html').resolve()
        if not html_path.is_file():
            self._send_json({'error': '手机快传页面缺失'}, 404)
            return
        tok = self._mgr().token
        data = html_path.read_text(encoding='utf-8')
        meta = f'<meta name="share-token" content="{tok}">\n</head>'
        body = data.replace('</head>', meta, 1).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Security-Policy', _LAN_CSP)
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()
        self.wfile.write(body)

    def _serve_share_js(self):
        js_path = (WEB_DIR / 'share.js').resolve()
        if not js_path.is_file():
            self._send_json({'error': '脚本资源缺失'}, 404)
            return
        body = js_path.read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', 'application/javascript; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _serve_download(self, file_id, qs):
        if not self._check_token(qs):
            return
        entry = self._mgr().get_shared_entry(file_id)
        if not entry:
            self._send_json({'error': '文件不存在或已取消分享'}, 404)
            return
        target = Path(entry['path'])
        if not target.is_file():
            self._send_json({'error': '原文件已被移动或删除'}, 404)
            return

        size = target.stat().st_size
        ctype, _ = mimetypes.guess_type(str(target))
        ext = target.suffix.lower()
        if ext == '.webp':
            ctype = 'image/webp'
        elif ext == '.avif':
            ctype = 'image/avif'
        ctype = ctype or 'application/octet-stream'

        range_hdr = self.headers.get('Range')
        start, end = 0, max(0, size - 1)
        status = 200
        if range_hdr and range_hdr.startswith('bytes=') and size > 0:
            spec = range_hdr[6:].split(',')[0].strip()
            a, _, b = spec.partition('-')
            try:
                if a:
                    start = int(a)
                    end = int(b) if b else size - 1
                elif b:
                    start = max(0, size - int(b))
                start = max(0, min(start, size - 1))
                end = max(start, min(end, size - 1))
                status = 206
            except ValueError:
                start, end, status = 0, size - 1, 200

        length = max(0, end - start + 1) if size > 0 else 0
        inline = qs.get('inline', ['0'])[0] == '1' and ext in _IMAGE_EXTS
        disp_type = 'inline' if inline else 'attachment'
        encoded_name = quote(entry['name'])

        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(length))
        self.send_header('Content-Disposition', f"{disp_type}; filename*=UTF-8''{encoded_name}")
        if status == 206 and size > 0:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        if length == 0:
            return
        with open(target, 'rb') as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(262144, left))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except OSError:
                    break
                left -= len(chunk)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        try:
            if path in ('', '/'):
                self._serve_share_page(qs)
                return
            if path == '/share.js':
                self._serve_share_js()
                return
            if path == '/api/state':
                if not self._check_token(qs):
                    return
                self._send_json(self._mgr().phone_snapshot())
                return
            if path.startswith('/dl/'):
                file_id = path[4:].strip('/')
                self._serve_download(file_id, qs)
                return
            self._send_json({'error': '未知路径'}, 404)
        except Exception:
            self._send_json({'error': '服务处理失败'}, 500)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        if not self._check_token(qs):
            return
        mgr = self._mgr()
        try:
            if path == '/api/upload':
                ensure_dirs()
                SHARE_OUT_DIR.mkdir(parents=True, exist_ok=True)
                raw_name = qs.get('name', ['手机文件'])[0]
                safe_name = safe_filename(Path(raw_name).name)
                stem = Path(safe_name).stem or '手机文件'
                ext = Path(safe_name).suffix
                remaining = int(self.headers.get('Content-Length') or 0)
                if remaining < 0 or remaining > MAX_SHARE_UPLOAD_BYTES:
                    self._send_json({'error': '单文件大小超出 4GB 上限'}, 413)
                    return

                target = mgr.reserve_received_path(stem, ext)
                try:
                    with open(target, 'wb') as f:
                        while remaining > 0:
                            chunk = self.rfile.read(min(remaining, 1048576))
                            if not chunk:
                                raise IOError('上传连接意外中断')
                            f.write(chunk)
                            remaining -= len(chunk)
                            mgr.touch()
                except Exception:
                    self.close_connection = True
                    target.unlink(missing_ok=True)
                    raise
                finally:
                    mgr.release_reserved_path(target)

                item = mgr.record_received(target)
                self._send_json({'ok': True, 'file': item})
                return

            if path == '/api/text':
                length = int(self.headers.get('Content-Length') or 0)
                if length < 0 or length > 1024 * 1024:
                    self._send_json({'error': '内容过长'}, 400)
                    return
                raw = self.rfile.read(length) if length > 0 else b'{}'
                data = json.loads(raw.decode('utf-8'))
                msg = mgr.add_message('phone', data.get('text', ''))
                self._send_json({'ok': True, 'message': msg})
                return

            self._send_json({'error': '未知接口'}, 404)
        except ValueError as err:
            self._send_json({'error': str(err)}, 400)
        except Exception:
            self._send_json({'error': '上传或发送失败'}, 500)


class LanShareManager:
    """按需开启的局域网手机快传控制器（默认关闭，超时自动销毁）。"""

    def __init__(self, timeout_seconds=DEFAULT_TIMEOUT_SECONDS):
        self._lock = threading.Lock()
        self._server = None
        self._port = 0
        self._token = ''
        self._selected_ip = ''
        self._manual_ip = False
        self._ips = []
        self._last_touch = 0.0
        self._timeout = max(60, int(timeout_seconds))
        self._shared = []
        self._received = []
        self._reserved_rx = set()
        self._messages = []
        self._watchdog = None

    @property
    def token(self):
        return self._token

    def verify_token(self, cand):
        with self._lock:
            return bool(self._server and self._token and cand and secrets.compare_digest(cand, self._token))

    def touch(self):
        with self._lock:
            self._last_touch = time.monotonic()

    def _schedule_watchdog(self):
        with self._lock:
            if not self._server:
                return
            t = threading.Timer(15.0, self._check_idle)
            t.daemon = True
            self._watchdog = t
            t.start()

    def _check_idle(self):
        expired = False
        with self._lock:
            if self._server and (time.monotonic() - self._last_touch >= self._timeout):
                expired = True
        if expired:
            self.stop()
        else:
            self._schedule_watchdog()

    def start(self, preferred_ip=None, port_start=SHARE_PORT_START):
        with self._lock:
            ips = list_lan_ips()
            self._ips = ips
            top_ip = ips[0]['ip'] if ips else ''
            if preferred_ip and any(x['ip'] == preferred_ip for x in ips):
                self._selected_ip = preferred_ip
                self._manual_ip = bool(top_ip and preferred_ip != top_ip)
            elif not self._manual_ip or not self._selected_ip or not any(x['ip'] == self._selected_ip for x in ips):
                self._selected_ip = top_ip
                self._manual_ip = False

            if self._server:
                self._last_touch = time.monotonic()
                return self._status_locked()

            httpd = None
            bound_port = 0
            for port in range(port_start, port_start + SHARE_PORT_SPAN):
                try:
                    srv = ThreadingHTTPServer(('0.0.0.0', port), _LanHandler)
                    srv.daemon_threads = True
                    srv.manager = self
                    httpd = srv
                    bound_port = port
                    break
                except OSError:
                    continue
            if httpd is None:
                raise RuntimeError('找不到可用的局域网快传端口')

            self._server = httpd
            self._port = bound_port
            self._token = secrets.token_urlsafe(12)
            self._last_touch = time.monotonic()
            threading.Thread(target=httpd.serve_forever, name='deskkit-lan-share', daemon=True).start()

        self._schedule_watchdog()
        return self.status(refresh_ips=False)

    def stop(self):
        with self._lock:
            srv = self._server
            wd = self._watchdog
            self._server = None
            self._watchdog = None
            self._port = 0
            self._token = ''
            self._manual_ip = False
        if wd:
            try:
                wd.cancel()
            except Exception:
                pass
        if srv:
            try:
                srv.shutdown()
            except Exception:
                pass
            try:
                srv.server_close()
            except Exception:
                pass
        return self.status(refresh_ips=False)

    def select_ip(self, ip_str):
        with self._lock:
            if not self._ips:
                self._ips = list_lan_ips()
            if any(x['ip'] == ip_str for x in self._ips):
                self._selected_ip = ip_str
                self._manual_ip = True
            return self._status_locked()

    def add_shared_files(self, paths):
        added = []
        with self._lock:
            existing_norm = {os.path.normcase(str(Path(it['path']).resolve())): it for it in self._shared}
            for raw_p in (paths or []):
                p = Path(raw_p).resolve()
                if not p.is_file():
                    continue
                touch_upload_if_temp(p)
                norm = os.path.normcase(str(p))
                if norm in existing_norm:
                    added.append(existing_norm[norm])
                    continue
                ext = p.suffix.lower()
                item = {
                    'id': uuid.uuid4().hex[:10],
                    'path': str(p),
                    'name': clean_stem(p) + p.suffix,
                    'size': p.stat().st_size,
                    'ext': ext.lstrip('.'),
                    'is_image': ext in _IMAGE_EXTS,
                }
                self._shared.append(item)
                existing_norm[norm] = item
                added.append(item)
            self._last_touch = time.monotonic()
            return self._status_locked()

    def remove_shared_file(self, file_id):
        with self._lock:
            self._shared = [x for x in self._shared if x['id'] != file_id]
            return self._status_locked()

    def clear_shared_files(self):
        with self._lock:
            self._shared.clear()
            return self._status_locked()

    def shared_paths(self):
        with self._lock:
            return [x['path'] for x in self._shared]

    def get_shared_entry(self, file_id):
        with self._lock:
            for it in self._shared:
                if it['id'] == file_id:
                    return dict(it)
            return None

    def reserve_received_path(self, stem, ext):
        with self._lock:
            SHARE_OUT_DIR.mkdir(parents=True, exist_ok=True)
            out_path = unique_path(SHARE_OUT_DIR, stem, ext, reserved=self._reserved_rx)
            self._reserved_rx.add(os.path.normcase(str(out_path.resolve())))
            return out_path

    def release_reserved_path(self, path_obj):
        with self._lock:
            self._reserved_rx.discard(os.path.normcase(str(Path(path_obj).resolve())))

    def record_received(self, path_obj):
        p = Path(path_obj).resolve()
        ext = p.suffix.lower()
        item = {
            'id': uuid.uuid4().hex[:10],
            'path': str(p),
            'name': p.name,
            'size': p.stat().st_size if p.exists() else 0,
            'ext': ext.lstrip('.'),
            'is_image': ext in _IMAGE_EXTS,
            'time_str': time.strftime('%H:%M:%S'),
        }
        with self._lock:
            self._received.insert(0, item)
            if len(self._received) > 60:
                self._received = self._received[:60]
            self._last_touch = time.monotonic()
        return item

    def remove_received_entry(self, file_id):
        with self._lock:
            self._received = [x for x in self._received if x['id'] != file_id]
            return self._status_locked()

    def add_message(self, sender, text):
        cleaned = str(text or '').strip()
        if not cleaned:
            raise ValueError('发送内容不能为空')
        if len(cleaned) > MAX_TEXT_LEN:
            cleaned = cleaned[:MAX_TEXT_LEN]
        msg = {
            'id': uuid.uuid4().hex[:10],
            'sender': 'phone' if sender == 'phone' else 'pc',
            'text': cleaned,
            'time_str': time.strftime('%H:%M:%S'),
        }
        with self._lock:
            self._messages.insert(0, msg)
            if len(self._messages) > MAX_MESSAGES:
                self._messages = self._messages[:MAX_MESSAGES]
            self._last_touch = time.monotonic()
        return msg

    def clear_messages(self):
        with self._lock:
            self._messages.clear()
            return self._status_locked()

    def phone_snapshot(self):
        """供手机网页轮询的状态快照（绝不暴露电脑真实绝对路径）。"""
        with self._lock:
            rem = max(0, int(self._timeout - (time.monotonic() - self._last_touch))) if self._server else 0
            shared_pub = [
                {
                    'id': it['id'],
                    'name': it['name'],
                    'size': it['size'],
                    'ext': it['ext'],
                    'is_image': it['is_image'],
                }
                for it in self._shared
                if Path(it['path']).is_file()
            ]
            received_pub = [
                {
                    'id': it['id'],
                    'name': it['name'],
                    'size': it['size'],
                    'time_str': it['time_str'],
                }
                for it in self._received
            ]
            return {
                'ok': True,
                'expires_in': rem,
                'shared_files': shared_pub,
                'received_files': received_pub,
                'messages': list(self._messages),
            }

    def _status_locked(self):
        active = bool(self._server)
        rem = max(0, int(self._timeout - (time.monotonic() - self._last_touch))) if active else 0
        url = f'http://{self._selected_ip}:{self._port}/?k={self._token}' if (active and self._selected_ip) else ''
        return {
            'active': active,
            'port': self._port,
            'token': self._token,
            'selected_ip': self._selected_ip,
            'ips': list(self._ips),
            'url': url,
            'expires_in': rem,
            'share_dir': str(SHARE_OUT_DIR),
            'shared_files': [dict(x) for x in self._shared],
            'received_files': [dict(x) for x in self._received],
            'messages': list(self._messages),
        }

    def status(self, refresh_ips=True, check_firewall=False, auto_ip=False):
        ips = list_lan_ips() if refresh_ips else None
        fw = firewall_rule_exists() if check_firewall else None
        blocked_profiles = blocked_all_profiles() if check_firewall else None
        with self._lock:
            if auto_ip:
                self._manual_ip = False
            if ips is not None:
                self._ips = ips
                if not self._manual_ip or not self._selected_ip or not any(x['ip'] == self._selected_ip for x in ips):
                    self._selected_ip = ips[0]['ip'] if ips else ''
            st = self._status_locked()
        if fw is not None:
            st['firewall_allowed'] = fw
            st['firewall_blocked_profiles'] = blocked_profiles or []
        return st


lan_share = LanShareManager()
