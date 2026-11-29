# Hostrix 保活

只打了基线,未实测，慎用！！！！！


免费服自动加时 + 电源控制。requests 保活/监控，Camoufox 无头浏览器过 cutty 门禁领加时。

## 部署

```bash
pip install "camoufox[geoip]"
python -m camoufox fetch
cp .env.example .env
```

## 变量填法（.env）

```ini
# 面板 Cookie 头里 session= 后面的整串（DevTools → Network → 任意请求 → Cookie）
HX_SESSION=
# 页面 URL /servers/xxxx 里那段短 ID
HX_UUID=
# 页面源码 <meta name="csrf-token" content="..."> 的值（首次填一个，脚本自动维护）
HX_CSRF=
# 可选：TG 通知
TG_TOKEN=
TG_CHAT=
# 可选：代理出口（本机调试留空；VPS/GH 被风控时填代理地址）
HX_PROXY=127.0.0.1:1080
```

## GitHub Actions（推荐跑法）

Secrets 填：`HX_SESSION`（同 .env）、`HX_UUID`、`HX_CSRF`、`GH_PAT`（细粒度 PAT，`Contents: read + write`，用于回写轮换 session）、`TG_TOKEN`/`TG_CHAT` 可选、`HX_PROXY` 可选。

 每天 2 跳（北京 11:17 / 23:17）：`--gate` 只读判可领（顺带续 session）→ 可领才拉 Camoufox 领加时 → session 若轮换用 PAT 回写 Secret（会话永续）。不可领 = exit 2 跳过浏览器，不烧 Actions 分钟数。

## 命令

```bash
python hostrix_bot.py --check          # 只读检查
python hostrix_bot.py --power start    # start|stop|restart|kill
python hostrix_bot.py --claim          # 立即领加时（拉浏览器）
python hostrix_bot.py --run            # 守护循环：保活+离线自动开机+冷却到点自动领
```

VPS：systemd `Restart=always`。GitHub Actions：cron 每天 2 次 `--claim`（对齐 24h 冷却）。

session cookie 自动轮换回写 `.env`；加时叠加不重置，两槽（24h/32h）各 24h 冷却。

`hostrix.website通用任务-1.0.0.user.js`：油猴备用版（浏览器挂机用，装进 Tampermonkey，功能同上）。
