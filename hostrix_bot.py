"""Hostrix 免费服保活 — 两阶段.

阶段 1（纯 requests，日常跑）：
  - 会话保活（session cookie 滑动续期）
  - 服务器状态监控（stats 轮询，离线自动开机可选）
  - 电源控制 start/stop/restart/kill
  - 剩余时长解析（服务器页面 .pella-renew-card）
  - 加时槽冷却倒计时读取
  - 领取触发判断（可领且冷却清零 → 调阶段 2）

阶段 2（Camoufox 浏览器，只在要领加时时拉起）：
  - 打开面板页找可领的 cutty 短链 → 新标签页进 cutty 三步门禁
  - first → captcha（Turnstile 浏览器内自动过）→ show → /go/ 302 回 claim
  - 回面板验证剩余时长涨了才算成功

用法：
  python hostrix_bot.py --check      单轮只读：状态+剩余+冷却，不动任何东西
  python hostrix_bot.py --power start|stop|restart|kill
  python hostrix_bot.py --run        守护循环（保活 + 自动加时 + 自动开机）
  python hostrix_bot.py --claim      立即拉浏览器领一轮加时

环境变量（或写 .env 放同目录）：
  HX_SESSION     面板 session cookie 值（浏览器 DevTools 抄）
  HX_CSRF        页面 meta csrf-token（保活轮自动刷新缓存，初次给一个即可）
  HX_UUID        服务器短 ID（bacb8e88f7e1 形状）
  TG_TOKEN/TG_CHAT  可选，TG 通知
"""

import os
import re
import sys
import json
import time
import pathlib
import urllib.parse
import urllib.request

# ---------- .env 加载（os.environ 已有键永不覆盖；文件不存在静默跳过） ----------
def load_env():
    p = pathlib.Path(__file__).parent / ".env"
    if not p.exists():
        return
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        k, v = k.strip(), v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v

load_env()

# ---------- 配置 ----------
BASE = "https://hostrix.website"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0"
UUID = os.environ.get("HX_UUID", "")
SESSION = os.environ.get("HX_SESSION", "")
CSRF0 = os.environ.get("HX_CSRF", "")

STATE = pathlib.Path(__file__).parent / "state.json"   # csrf 缓存 + 加时标记
TG_TOKEN = os.environ.get("TG_TOKEN", "")
TG_CHAT = os.environ.get("TG_CHAT", "")

RUN_EVERY = 30 * 60          # 守护循环间隔 30min（会话窗口 12h+，30min 稳压）
CLAIM_COOLDOWN_CHK = 20 * 60  # 可领判断后实际冷却余量 < 20min 才拉浏览器

# ---------- 基础请求 ----------
def req(method, path, *, body=None, headers=None, form=False, timeout=30):
    url = path if path.startswith("http") else BASE + path
    h = {"User-Agent": UA}
    if SESSION:
        h["Cookie"] = "session=" + SESSION
    if headers:
        h.update(headers)
    data = None
    if body is not None:
        if form:
            data = urllib.parse.urlencode(body).encode()
            h.setdefault("Content-Type", "application/x-www-form-urlencoded")
        else:
            data = json.dumps(body).encode()
            h.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode("utf-8", "replace")

def api_headers():
    csrf = load_state().get("csrf") or CSRF0
    return {"X-CSRF-Token": csrf, "Referer": f"{BASE}/servers/{UUID}", "Origin": BASE}

def load_state():
    if STATE.exists():
        try:
            return json.loads(STATE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}

def save_state(d):
    STATE.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")

# ---------- TG 通知（单账号简洁模板） ----------
def bj_time():
    try:
        from zoneinfo import ZoneInfo
        return time.strftime("%m-%d %H:%M", time.gmtime(time.time() + 8 * 3600))
    except Exception:
        return time.strftime("%m-%d %H:%M")

def tg(msg):
    if not (TG_TOKEN and TG_CHAT):
        print("[tg skip]", msg)
        return
    try:
        u = f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage"
        d = urllib.parse.urlencode({"chat_id": TG_CHAT, "text": msg}).encode()
        urllib.request.urlopen(urllib.request.Request(u, data=d), timeout=15)
    except Exception as e:
        print("[tg fail]", e)

def mask(s):
    return s[:1] + "****" + s[-1:] if len(s) > 4 else "****"

# ---------- 阶段 1：API 操作 ----------
def get_stats():
    st, _, body = req("GET", f"/api/servers/{UUID}/stats")
    return json.loads(body) if st == 200 else None

def power(action):
    st, _, body = req("POST", f"/api/servers/{UUID}/power",
                      body={"action": action}, headers=api_headers())
    print(f"[power {action}] HTTP {st} {body[:120]}")
    return st == 200

def panel_page():
    """GET 服务器页面：拿 csrf（meta）+ 剩余时长 + 冷却槽。"""
    st, hdrs, html = req("GET", f"/servers/{UUID}")
    if st != 200:
        print(f"[panel] HTTP {st}（session 可能死了）")
        return None
    m = re.search(r'<meta name="csrf-token" content="([^"]+)"', html)
    if m:
        d = load_state()
        if d.get("csrf") != m.group(1):
            d["csrf"] = m.group(1)
            save_state(d)
    remain_h = None
    m = re.search(r'expiring in\s*(\d+)\s*Hours?\s*(\d+)?\s*Minutes?', html)
    if m:
        remain_h = int(m.group(1)) + (int(m.group(2)) if m.group(2) else 0) / 60
    cooldowns = re.findall(r'Next redemption:\s*\((\d{1,2}:\d{2})\)', html)
    claimable = len(re.findall(r'href="https?://[^"]*(?:cutt|cuty)[^"]*"', html))
    # 可领按钮形态未实证：冷却=disabled button 无链接。可领时可能是 <a> 或 active button
    if claimable == 0 and remain_h is not None:
        # 卡片区内的非 disabled button 才算可领（全页按钮形态各异，绝不能出卡片数）
        card = re.search(r'class="pella-renew-card[^"]*".*?</div>\s*</div>', html, re.S)
        if card:
            claimable = len(re.findall(r'<button(?![^>]*\bdisabled\b)[^>]*>', card.group(0)))
    return {"remain_h": remain_h, "cooldowns": cooldowns, "claimable": claimable, "html": html}

def keepalive():
    global SESSION
    st, hdrs, _ = req("GET", f"/api/servers/{UUID}/stats")
    # Set-Cookie 里的新 session 值：GH 模式回传 workflow（写 GITHUB_STATE），本地模式回写 .env
    new_sess = None
    for k, v in (hdrs or {}).items():
        if k.lower() == "set-cookie" and v.startswith("session="):
            cand = v.split(";")[0].split("=", 1)[1]
            if cand and cand != SESSION:
                new_sess = cand
    if new_sess:
        if os.environ.get("GH_MODE"):
            pathlib.Path(os.environ.get("GH_STATE", "gh_state.json")).write_text(
                json.dumps({"session": new_sess, "ts": time.time()}), encoding="utf-8")
            print("[keepalive] session 已轮换 → gh_state.json（workflow 回传）")
        else:
            print("[keepalive] session 已轮换，回写 .env")
            env_path = pathlib.Path(__file__).parent / ".env"
            txt = env_path.read_text(encoding="utf-8") if env_path.exists() else ""
            txt = re.sub(r'HX_SESSION=.*', 'HX_SESSION=' + new_sess, txt)
            if 'HX_SESSION=' not in txt:
                txt += "\nHX_SESSION=" + new_sess
            env_path.write_text(txt, encoding="utf-8")
        SESSION = new_sess
    print(f"[keepalive] stats HTTP {st}")
    return st == 200

# ---------- 阶段 2：Camoufox 领加时 ----------
def claim_via_browser():
    print("[claim] 拉起 Camoufox…")
    try:
        from camoufox.sync_api import Camoufox
    except ImportError:
        print("camoufox 未安装：pip install 'camoufox[geoip]' && python -m camoufox fetch")
        return False

    # 可选代理出口（VPS/GH 跑时用；本机直连留空）
    # HX_PROXY=sing-box 本地 mixed 入站（127.0.0.1:1080）或任意 socks5/http 代理
    proxy = None
    px = os.environ.get("HX_PROXY", "").strip()
    if px:
        proxy = {"server": px if "://" in px else "socks5://" + px}
        print("[claim] 出口代理:", proxy["server"])
    else:
        print("[claim] 直连出口（本机模式，住宅 IP 自动过 CF）")

    state_d = load_state()
    claimed = False
    with Camoufox(headless=True,
                  geoip=True,            # 指纹（时区/语言/地理/WebRTC IP）自动对齐出口 IP
                  proxy=proxy,
                  humanize=True,
                  i_know_what_im_doing=True) as browser:
        page = browser.new_page()
        # 1) 面板页：注入 session cookie → 找可领的 cutty 链接
        page.goto(f"{BASE}/servers/{UUID}", timeout=60000)
        page.context.add_cookies([{
            "name": "session", "value": SESSION,
            "domain": "hostrix.website", "path": "/", "secure": True, "httpOnly": True,
        }])
        page.reload(timeout=60000)
        page.wait_for_selector(".pella-renew-card", timeout=30000)
        # 可领链接：卡片里指向 cutty 的 <a>（冷却槽是 disabled button 无链接，HAR 实证）
        link = page.query_selector(".pella-renew-card a[href*='cutt']")
        if not link:
            link = page.query_selector(".pella-renew-card button:not([disabled])")
        if not link:
            print("[claim] 无可领槽（都在冷却/无卡片）")
            return False
        print("[claim] 找到可领槽，点击…")
        link.click()
        # 2) 跳 cutty 三步门禁（同一标签页跟着 302 走）
        for step in range(3):
            try:
                page.wait_for_load_state("domcontentloaded", timeout=45000)
            except Exception:
                pass
            url = page.url
            if "hostrix.website" in url:
                break                                                     # 已回跳
            print(f"[claim] cutty 第 {step + 1} 步 {url[:80]}")
            btn = None
            try:
                btn = page.wait_for_selector("#submit-button, form button[data-ref]", timeout=30000)
            except Exception:
                pass
            if not btn:
                print("[claim] 门禁页无按钮，中止")
                return False
            ref = btn.get_attribute("data-ref") or ""
            if ref == "captcha":
                # Turnstile token 出现才点（浏览器内自动过，机房 IP 可能升交互式）
                print("[claim] Turnstile 验证中…")
                try:
                    page.wait_for_function(
                        "() => { const i = document.querySelector('[name=\"cf-turnstile-response\"]');"
                        " return i && i.value && i.value.trim().length > 10; }", timeout=180000)
                except Exception:
                    print("[claim] 180s 未出 Turnstile token（可能升交互式/被风控），中止")
                    page.screenshot(path=str(pathlib.Path(__file__).parent / "claim_fail.png"))
                    return False
            if btn.is_disabled():
                btn.wait_for_element_state("enabled", timeout=90000)
            time.sleep(1.0)                                              # 服务端校验余量
            try:
                btn.click()
            except Exception as e:
                print("[claim] 点击失败", e)
                return False
            page.wait_for_load_state("domcontentloaded", timeout=45000)
        # 3) 回到 hostrix → 验证剩余涨了
        if "hostrix.website" not in page.url:
            print("[claim] 未回到 hostrix，失败")
            return False
        page.wait_for_selector(".pella-renew-card", timeout=30000)
        txt = page.inner_text(".pella-renew-card")
        m = re.search(r'expiring in\s*(\d+)\s*Hours?\s*(\d+)?\s*Minutes?', txt)
        now_h = int(m.group(1)) + (int(m.group(2)) if m.group(2) else 0) / 60 if m else None
        before = state_d.get("remain_before")
        if now_h and before and now_h - before > 0.2:
            print(f"[claim] ✅ +{now_h - before:.1f}h，剩余 {now_h:.0f}h")
            tg(f"✅ Hostrix 加时 +{now_h - before:.0f}h，剩余 {now_h:.0f}h · {bj_time()} 北京")
            claimed = True
        elif now_h:
            print(f"[claim] ⚠️ 回跳后 {now_h:.1f}h（领取前 {before}）——差值不足，可能没入账")
            tg(f"⚠️ Hostrix 加时未确认：剩 {now_h:.0f}h（前 {before and f'{before:.0f}'}）· {bj_time()} 北京")
        # 4) 顺手把新 session cookie 带出来（浏览器里轮换过）：GH 模式写 gh_state.json，本地回写 .env
        cookies = page.context.cookies("https://hostrix.website")
        for c in cookies:
            if c["name"] == "session" and c["value"] != SESSION:
                if os.environ.get("GH_MODE"):
                    d2 = load_state()
                    d2["session"] = c["value"]
                    gh_state = os.environ.get("GH_STATE", "gh_state.json")
                    existing = {}
                    p2 = pathlib.Path(gh_state)
                    if p2.exists():
                        try: existing = json.loads(p2.read_text(encoding="utf-8"))
                        except Exception: pass
                    existing.update({"session": c["value"], "ts": time.time()})
                    p2.write_text(json.dumps(existing), encoding="utf-8")
                    print("[claim] session 轮换 → gh_state.json（workflow 回传）")
                else:
                    env_path = pathlib.Path(__file__).parent / ".env"
                    txt = env_path.read_text(encoding="utf-8") if env_path.exists() else ""
                    txt = re.sub(r'HX_SESSION=.*', 'HX_SESSION=' + c["value"], txt)
                    env_path.write_text(txt, encoding="utf-8")
                    print("[claim] session 轮换已回写 .env")
                SESSION = c["value"]
    return claimed

# ---------- 单轮检查 ----------
def check():
    s = get_stats()
    if not s:
        print("❌ stats 拿不到（session 死了/UUID 错）")
        return
    print(f"服务器: {s['status']}  up {s['uptime']}s  cpu {s['cpu']}%/{s['cpu_limit']}%  ram {s['ram_mb']}/{s['ram_limit']}MB")
    p = panel_page()
    if p:
        print(f"剩余: {p['remain_h'] and f'{p['remain_h']:.1f}'}h  冷却槽: {p['cooldowns'] or '无'}  可领: {p['claimable']}")
    print(f"csrf 缓存: {'有' if (load_state().get('csrf') or CSRF0) else '无（首次 --run 会自动抓）'}")

# ---------- 守护循环 ----------
def run():
    if not UUID:
        sys.exit("缺 HX_UUID")
    fail_n = 0
    while True:
        try:
            if not keepalive():
                fail_n += 1
                if fail_n >= 3:
                    tg(f"❌ Hostrix 保活连续 {fail_n} 次失败（session 疑似过期，重导 cookie）· {bj_time()} 北京")
                    fail_n = 0
            else:
                fail_n = 0
            s = get_stats()
            p = panel_page()
            if s and s["status"] == "offline":
                print("[run] 离线 → 自动开机")
                power("start")
            if p and p["remain_h"] is not None:
                d = load_state()
                d["remain_before"] = p["remain_h"]
                save_state(d)
                # 冷却全空或可领 > 0 且冷却余量小 → 拉浏览器领
                cd_h = [int(mm) * 60 + int(ss) for mm, ss in
                        (re.match(r'(\d+):(\d+)', c).groups() for c in p["cooldowns"])]
                if p["claimable"] and (not cd_h or min(cd_h) < CLAIM_COOLDOWN_CHK * 60):
                    print("[run] 有可领槽 → 领加时")
                    claim_via_browser()
                elif not p["claimable"] and p["remain_h"] < 26:
                    print(f"[run] 剩余 {p['remain_h']:.0f}h 但槽都在冷却，等下轮")
        except Exception as e:
            print("[run err]", e)
        time.sleep(RUN_EVERY)

# ---------- 入口 ----------
if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="单轮只读检查")
    ap.add_argument("--power", help="start|stop|restart|kill")
    ap.add_argument("--run", action="store_true", help="守护循环")
    ap.add_argument("--claim", action="store_true", help="立即拉浏览器领加时")
    ap.add_argument("--gate", action="store_true",
                    help="GH 门禁模式：只读判可领/剩余，可领→exit 0 拉浏览器，否则 exit 2")
    a = ap.parse_args()

    if a.check:
        check()
    elif a.power:
        ok = power(a.power)
        sys.exit(0 if ok else 1)
    elif a.gate:
        # 每天 2 跳的 workflow 用：先 keepalive 续会话，再判可领。
        # 可领 → exit 0（同一 job 继续跑 --claim）；不可领 → exit 2（跳过浏览器步）
        if not keepalive():
            print("[gate] 保活失败（session 死了），拉一次浏览器也不救 —— 人工重导")
            sys.exit(3)
        p = panel_page()
        if not p:
            sys.exit(3)
        if p["remain_h"] is not None:
            d = load_state()
            d["remain_before"] = p["remain_h"]
            save_state(d)
        print(f"[gate] 剩余 {p['remain_h'] and f'{p['remain_h']:.1f}'}h 冷却 {p['cooldowns'] or '无'} 可领 {p['claimable']}")
        if p["claimable"]:
            sys.exit(0)
        # 兜底：两槽冷却都 <= 10min（马上解锁）也拉一次，下一跳太晚
        cd_s = []
        for c in p["cooldowns"]:
            m = re.match(r'(\d+):(\d+)', c)
            if m:
                cd_s.append(int(m.group(1)) * 60 + int(m.group(2)))
        if cd_s and min(cd_s) <= 600:
            print(f"[gate] 冷却 {min(cd_s)//60}min 内解锁，兜底拉一次")
            sys.exit(0)
        sys.exit(2)
    elif a.claim:
        # 先记当前剩余，再拉浏览器
        p = panel_page()
        if p and p["remain_h"]:
            d = load_state()
            d["remain_before"] = p["remain_h"]
            save_state(d)
        sys.exit(0 if claim_via_browser() else 1)
    elif a.run:
        run()
    else:
        ap.print_help()
