# H5 微信 JSSDK 凭证边界（2026-11-30）

## 1. 结论

H5 微信内相机扫码/录音的代码已上线，但**生产当前没有公众号 JSSDK 凭证**：

```text
GET /api/v1/wechat/jssdk-config?url=https://youfu.banerz.cn/h5/
503 {"code":"WECHAT_CFG","message":"微信 JSSDK 未配置（请设置公众号 WECHAT_APPID/WECHAT_APPSECRET；MP_* 是小程序凭证，不可代替）"}
```

因此 H5 在微信内会**回退手输/USB 扫码枪**，不会假装相机可用。小程序 5.10.5 的 `wx.scanCode` 不受影响。

## 2. 为什么不能用 MP_APPID

生产 `.env` 只有：

```text
MP_APPID=<mini program appid>
MP_APPSECRET=<mini program secret>
WX_MP_TEMPLATE_ID=...
WX_MP_TEMPLATE_KEYS=...
```

`MP_APPID` 是**微信小程序** appid（`miniprogram-ci` 已用同一 appid 上传成功），用于：

- 小程序登录 `code2Session`；
- 订阅消息 access_token。

H5 的 `wx.config` 必须使用**公众号** appid + appsecret 换 `jsapi_ticket`。把 `MP_*` 别名进 JSSDK 可能让签名接口返回 200，但微信端会 `invalid signature`，属于假可用。r11.18.2 曾做过这个错误别名，r11.18.3 已回退并加负控制测试。

## 3. 启用 H5 相机扫码的正确步骤

1. 在微信公众平台确认公众号（服务号）appid/appsecret；
2. 公众号后台 → 设置与开发 → 公众号设置 → 功能设置 → JS 接口安全域名，加入 `youfu.banerz.cn`；
3. 在 ECS `/opt/youfu/backend/.env` 增加：

```text
WECHAT_APPID=<公众号 appid>
WECHAT_APPSECRET=<公众号 appsecret>
```

4. 重启后端：

```bash
systemctl restart youfu-backend.service
```

5. 验证：

```bash
curl -s "http://127.0.0.1:4001/api/v1/wechat/jssdk-config?url=https%3A%2F%2Fyoufu.banerz.cn%2Fh5%2F" | head -c 300
# 期望 200，含 appId/timestamp/nonceStr/signature
```

6. 微信内打开 `/h5/`，盘点页/扫码查询页出现「扫码」按钮；失败会回退手输。

## 4. 安全

- appsecret 只放服务端 `.env`，不得下发前端/仓库/日志；
- `WECHAT_*` 与 `MP_*` 是两套账号，不得互相替代；
- 未配置时保持 503，前端回退，不制造“扫码不可用但看起来可用”的假象。

## 5. 当前状态

| 项 | 状态 |
| --- | --- |
| H5 扫码代码 | 已上线（h5 r3，asset `index-CTZdbm9j.js`；503 时按钮自动隐藏） |
| 公众号 JSSDK 凭证 | **未配置** |
| H5 微信内相机 | 不可用，回退手输/USB |
| 小程序相机扫码 | 5.10.5 开发版已上传，待设体验版 |
| 后端 | r11.18.3，诚实 503 |
