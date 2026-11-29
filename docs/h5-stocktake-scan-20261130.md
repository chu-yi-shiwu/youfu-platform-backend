# H5 微信内相机扫码（2026-11-30）

> **当前生产状态**：代码已上线，但未配置公众号 `WECHAT_APPID/WECHAT_APPSECRET`，`/wechat/jssdk-config` 返回 503，H5 实际回退手输/USB。`MP_*` 是小程序凭证，不能代替。启用步骤见 `docs/h5-jssdk-credentials-20261130.md`。

## 1. 背景

H5 盘点执行页此前只有手输/USB 扫码枪；微信内置浏览器没有相机扫码入口。小程序有 `wx.scanCode`，但 H5 也需要一个可用的相机路径，否则现场用 H5 的 worker 只能手输。

## 2. 实现

新增 `h5/wxJssdk.ts`，把微信 JSSDK 配置收敛为共享模块：

- 一次 `wx.config` 配置超集 `jsApiList`：
  `startRecord`、`stopRecord`、`onVoiceRecordEnd`、`uploadVoice`、`playVoice`、`scanQRCode`；
- `RepairReport` 录音与 `StocktakeDetail` 扫码共用同一份 ready promise；
- 避免两个页面各自 `wx.config` 互相覆盖（一个页面只能成功配置一次）；
- 非微信浏览器直接 fallback 手输/USB，不加载 JSSDK；
- 扫码结果剥掉 barcode 的 `CODE_128,` 前缀。

`StocktakeDetail` 在微信内显示「扫码」按钮，扫码结果直接走单条扫码/离线队列，与手输同一路径；`Scan` 资产查询页也复用同一扫码入口，扫到码后自动查询。

## 3. 发布

| 项 | 值 |
| --- | --- |
| 前端 commit | `9818094` |
| tag | `release-20261130-h5-r3` |
| H5 asset | `assets/index-CTZdbm9j.js` |
| 部署 | `/opt/youfu/h5-dist` |
| H5 页面 | `/h5/` 200、`/h5/login` 200 |
| 后端 | r11.18.3，未改 |
| 前端全量 | 46 文件 / 301 用例 |

能力探测：微信内先请求 `/wechat/jssdk-config`；200 才显示「扫码」，503 隐藏按钮并提示手输/USB。当前生产是 503，不会出现点了必失败的按钮。

## 4. 测试

- `h5WxJssdk.test.ts`：非微信 reject；微信内一次 `wx.config` 包含 `scanQRCode`/`startRecord`；`CODE_128,` 前缀剥离；
- `h5StocktakePage.test.tsx`：微信内显示扫码按钮，扫码结果直接提交 `/mobile/stocktakes/:id/scan`；
- 原有在线/离线扫码测试保持通过。

## 5. 边界

- 微信外浏览器（含 iOS Safari）没有可靠的 `BarcodeDetector`，仍手输/USB；
- H5 扫码依赖 `/wechat/jssdk-config` 签名，公众号 JS 安全域名必须包含 `youfu.banerz.cn`；
- 若签名失败，页面自动回退手输，不阻塞盘点；
- pilot 小程序、H5 相机在非微信环境的原生支持未做。
